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
#[path = "remote_desktop/rdp.rs"]
mod rdp;
#[cfg(windows)]
pub(crate) use rdp::cleanup_rdp_files;

#[tauri::command]
pub async fn milierx_remote_desktop_open(
    data: tauri::State<'_, crate::data_dir::DataDirResolution>,
    protocol: String,
    host: String,
    port: u16,
    username: Option<String>,
    password: Option<String>,
    saved_profile_id: Option<String>,
) -> Result<String, String> {
    let address = remote_address(&host, port)?;
    if protocol != "rdp" {
        return Err("Windows 远程桌面仅支持 RDP。".into());
    }
    #[cfg(windows)]
    {
        use super::remote_credentials::{load, CredentialScope};
        let username = username.unwrap_or_default().trim().to_owned();
        let mut password = password.unwrap_or_default();
        if password.is_empty() && !username.is_empty() {
            if let Some(profile_id) = saved_profile_id.filter(|id| !id.trim().is_empty()) {
                let scope = CredentialScope {
                    profile_id,
                    host,
                    port,
                    username: username.clone(),
                    auth_method: "rdp".into(),
                    key_path: String::new(),
                };
                password = load(data.single_instance_secret(), scope).await?.password;
            }
        }
        tauri::async_runtime::spawn_blocking(move || rdp::launch(&address, port, &username, password))
            .await
            .map_err(|_| "Windows 远程桌面启动任务异常结束。".to_string())??;
        Ok("Windows 远程桌面".into())
    }
    #[cfg(not(windows))]
    {
        let _ = (data, address, username, password, saved_profile_id);
        Err("此版本的 RDP 客户端集成需要 Windows。".into())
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
