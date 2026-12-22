use std::net::IpAddr;

pub(super) fn remote_address(host: &str, port: u16) -> Result<String, String> {
    let host = host.trim();
    if port == 0 || host.len() > 253 {
        return Err("请输入有效的主机地址和端口。".into());
    }
    let ip = host.strip_prefix('[').and_then(|value| value.strip_suffix(']')).unwrap_or(host);
    match ip.parse::<IpAddr>() {
        Ok(IpAddr::V6(ip)) => Ok(format!("[{ip}]")),
        Ok(IpAddr::V4(ip)) if ip.to_string() == host => Ok(host.into()),
        _ if host.trim_end_matches('.').split('.').all(|label| {
            !label.is_empty() && label.len() <= 63 && !label.starts_with('-') && !label.ends_with('-')
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        }) && !host.ends_with("..") => Ok(host.into()),
        _ => Err("请输入 IP 或主机名，端口请填在独立的端口栏。".into()),
    }
}

#[cfg(windows)]
fn start_viewer(executable: &std::path::Path, argument: &str, label: &str) -> Result<String, String> {
    std::process::Command::new(executable)
        .arg(argument)
        .spawn()
        .map_err(|error| format!("无法打开 {label}：{error}"))?;
    Ok(label.into())
}

#[tauri::command]
pub async fn milierx_remote_desktop_open(protocol: String, host: String, port: u16) -> Result<String, String> {
    let address = remote_address(&host, port)?;
    if !matches!(protocol.as_str(), "rdp" | "vnc") {
        return Err("不支持的图形连接协议。".into());
    }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        if protocol == "rdp" {
            let windows = std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录。")?;
            return start_viewer(
                &std::path::PathBuf::from(windows).join("System32/mstsc.exe"),
                &format!("/v:{address}:{port}"),
                "Windows 远程桌面",
            );
        }
        let viewers = [
            ("TigerVNC/vncviewer.exe", "TigerVNC Viewer"),
            ("TightVNC/tvnviewer.exe", "TightVNC Viewer"),
        ];
        for directory in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"].into_iter().filter_map(std::env::var_os) {
            for (relative, label) in viewers {
                let executable = std::path::Path::new(&directory).join(relative);
                if executable.is_file() {
                    return start_viewer(&executable, &format!("{address}::{port}"), label);
                }
            }
        }
        Err("找不到 VNC 客户端。请将 TigerVNC Viewer 或 TightVNC Viewer 安装到 Windows 的默认程序目录后重试。".into())
    })
    .await
    .map_err(|error| format!("无法启动图形连接：{error}"))?;
    #[cfg(not(windows))]
    {
        let _ = address;
        Err("此版本的 RDP 和 VNC 客户端集成需要 Windows。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::remote_address;

    #[test]
    fn validates_desktop_and_terminal_targets() {
        for (input, expected) in [("server.example.", "server.example."), ("127.0.0.1", "127.0.0.1"), ("::1", "[::1]"), ("[::1]", "[::1]")] {
            assert_eq!(remote_address(input, 3389).unwrap(), expected);
        }
        for input in ["", "-flag", "foo:3389", "vnc://server", "host..", "app.exe /arg", "host\r\nparameter", "[::1]:3389"] {
            assert!(remote_address(input, 3389).is_err(), "{input:?}");
        }
        assert!(remote_address("localhost", 0).is_err());
    }
}
