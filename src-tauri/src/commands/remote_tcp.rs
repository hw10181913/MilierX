use super::remote_desktop::remote_address;
use serde::Serialize;
use std::io::{self, ErrorKind};
use std::time::{Duration, Instant};
use tauri::WebviewWindow;
use tokio::net::TcpStream;

#[cfg(windows)]
mod icmp;

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProbeMode {
    Tcp,
    Icmp,
}

pub(super) enum ConnectError {
    Invalid(String),
    Timeout,
    Network(io::Error),
}

impl ConnectError {
    pub(super) fn message(self) -> String {
        match self {
            Self::Invalid(message) => message,
            Self::Timeout => "连接超时".into(),
            Self::Network(error) => format!("连接失败：{error}"),
        }
    }
}

pub(super) async fn connect(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, ConnectError> {
    let host = remote_address(host, port).map_err(ConnectError::Invalid)?;
    tokio::time::timeout(timeout, TcpStream::connect((host.trim_matches(['[', ']']), port)))
        .await
        .map_err(|_| ConnectError::Timeout)?
        .map_err(ConnectError::Network)
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum HostProbeResult {
    Reachable { ms: u64 },
    Timeout,
    Refused,
    Unreachable { detail: String },
    Invalid { detail: String },
}

impl From<ConnectError> for HostProbeResult {
    fn from(error: ConnectError) -> Self {
        match error {
            ConnectError::Invalid(detail) => Self::Invalid { detail },
            ConnectError::Timeout => Self::Timeout,
            ConnectError::Network(error) => match error.kind() {
                ErrorKind::TimedOut => Self::Timeout,
                ErrorKind::ConnectionRefused => Self::Refused,
                _ => Self::Unreachable { detail: error.to_string() },
            },
        }
    }
}

async fn probe(host: &str, port: u16) -> HostProbeResult {
    let start = Instant::now();
    match connect(host, port, PROBE_TIMEOUT).await {
        Ok(_stream) => HostProbeResult::Reachable { ms: start.elapsed().as_millis() as u64 },
        Err(error) => error.into(),
    }
}

#[tauri::command]
pub async fn milierx_host_probe(
    window: WebviewWindow,
    host: String,
    port: u16,
    mode: Option<ProbeMode>,
) -> Result<HostProbeResult, String> {
    if window.label() != "main" {
        return Err("请在终端工作台测试主机。".into());
    }
    match mode.unwrap_or(ProbeMode::Tcp) {
        ProbeMode::Tcp => Ok(probe(&host, port).await),
        #[cfg(windows)]
        ProbeMode::Icmp => icmp::ping(&host, port).await,
        #[cfg(not(windows))]
        ProbeMode::Icmp => Err("当前平台仅支持 TCP 延迟测试。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn checks_a_port_without_sending_session_data() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(matches!(probe("127.0.0.1", port).await, HostProbeResult::Reachable { .. }));
        let (stream, _) = listener.accept().await.unwrap();
        assert_eq!(stream.peek(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn rejects_invalid_addresses_and_reports_closed_ports() {
        assert!(matches!(probe("ssh://localhost", 22).await, HostProbeResult::Invalid { .. }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(matches!(probe("127.0.0.1", port).await, HostProbeResult::Refused));
    }

    #[test]
    fn maps_timeouts_and_other_network_failures() {
        assert!(matches!(HostProbeResult::from(ConnectError::Timeout), HostProbeResult::Timeout));
        assert!(matches!(HostProbeResult::from(ConnectError::Network(ErrorKind::TimedOut.into())), HostProbeResult::Timeout));
        assert!(matches!(HostProbeResult::from(ConnectError::Network(ErrorKind::AddrNotAvailable.into())), HostProbeResult::Unreachable { .. }));
    }
}
