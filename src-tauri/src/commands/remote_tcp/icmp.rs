use super::{remote_address, ConnectError, HostProbeResult, PROBE_TIMEOUT};
use std::mem::size_of_val;
use std::net::SocketAddr;
use std::ptr::{null, null_mut};
use std::time::Instant;
use windows_sys::Win32::Foundation::{GetLastError, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    Icmp6CreateFile, Icmp6SendEcho2, IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho,
    ICMPV6_ECHO_REPLY_LH, ICMP_ECHO_REPLY, IP_REQ_TIMED_OUT, IP_SUCCESS,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET6, SOCKADDR_IN6};

pub(super) async fn ping(host: &str, port: u16) -> Result<HostProbeResult, String> {
    let host = match remote_address(host, port) {
        Ok(host) => host,
        Err(detail) => return Ok(HostProbeResult::Invalid { detail }),
    };
    let deadline = Instant::now() + PROBE_TIMEOUT;
    // Resolve once using the system's preferred address. ICMP never opens the service port.
    let lookup = tokio::net::lookup_host((host.trim_matches(['[', ']']), 0));
    let address = match tokio::time::timeout(PROBE_TIMEOUT, lookup).await {
        Err(_) => return Ok(HostProbeResult::Timeout),
        Ok(Err(error)) => return Ok(ConnectError::Network(error).into()),
        Ok(Ok(mut addrs)) => addrs.next().ok_or("主机名没有可用的 IP 地址。")?,
    };
    tokio::task::spawn_blocking(move || {
        let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
        if remaining == 0 {
            return Ok(HostProbeResult::Timeout);
        }
        echo(address, remaining)
    })
    .await
    .map_err(|_| "无法执行 Ping 测试。".to_owned())?
}

fn result(status: u32, ms: u32) -> HostProbeResult {
    match status {
        IP_SUCCESS => HostProbeResult::Reachable { ms: ms.into() },
        IP_REQ_TIMED_OUT => HostProbeResult::Timeout,
        _ => HostProbeResult::Unreachable { detail: format!("ICMP 未收到目标主机的成功响应（系统状态码 {status}）。") },
    }
}

// IP Helper needs room for the reply header, echoed payload and 8 extra error bytes.
#[repr(C)]
#[derive(Default)]
struct Reply<T> {
    header: T,
    data: [u8; 16],
}

fn echo(address: SocketAddr, timeout: u32) -> Result<HostProbeResult, String> {
    let payload = [0u8; 8];
    // SAFETY: Both calls are synchronous (no event or callback). The typed, aligned
    // buffers and all addresses live through the call. Close the handle after reading
    // the thread-local error, and never use the data pointer inside the IPv4 reply.
    unsafe {
        let handle = if address.is_ipv4() { IcmpCreateFile() } else { Icmp6CreateFile() };
        if handle == INVALID_HANDLE_VALUE {
            return Err("系统无法创建 Ping 请求。".into());
        }
        let (count, status, ms) = match address {
            SocketAddr::V4(addr) => {
                let mut reply = Reply::<ICMP_ECHO_REPLY>::default();
                let count = IcmpSendEcho(
                    handle, u32::from_ne_bytes(addr.ip().octets()), payload.as_ptr().cast(),
                    payload.len() as u16, null(), (&raw mut reply).cast(), size_of_val(&reply) as u32, timeout,
                );
                (count, reply.header.Status, reply.header.RoundTripTime)
            }
            SocketAddr::V6(addr) => {
                let source = SOCKADDR_IN6 { sin6_family: AF_INET6, ..Default::default() };
                let mut destination = source;
                destination.sin6_addr.u.Byte = addr.ip().octets();
                destination.Anonymous.sin6_scope_id = addr.scope_id();
                let mut reply = Reply::<ICMPV6_ECHO_REPLY_LH>::default();
                let count = Icmp6SendEcho2(
                    handle, null_mut(), None, null(), &source, &destination, payload.as_ptr().cast(),
                    payload.len() as u16, null(), (&raw mut reply).cast(), size_of_val(&reply) as u32, timeout,
                );
                (count, reply.header.Status, reply.header.RoundTripTime)
            }
        };
        let error = if count == 0 { Some(GetLastError()) } else { None };
        IcmpCloseHandle(handle);
        match error {
            Some(IP_SUCCESS) => Err("系统没有返回 Ping 结果。".into()),
            Some(code) => Ok(result(code, 0)),
            None => Ok(result(status, ms)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn echoes_ipv4_and_ipv6_loopback_without_a_listening_service() {
        for host in ["127.0.0.1", "[::1]", "localhost"] {
            assert!(matches!(ping(host, 1).await.unwrap(), HostProbeResult::Reachable { .. }), "{host}");
        }
    }

    #[tokio::test]
    async fn rejects_invalid_addresses_before_lookup() {
        assert!(matches!(ping("ssh://localhost", 22).await.unwrap(), HostProbeResult::Invalid { .. }));
    }

    #[test]
    fn distinguishes_timeout_and_error_replies_from_success() {
        assert!(matches!(result(IP_REQ_TIMED_OUT, 0), HostProbeResult::Timeout));
        assert!(matches!(result(11003, 0), HostProbeResult::Unreachable { .. }));
        assert!(matches!(result(IP_SUCCESS, 19), HostProbeResult::Reachable { ms: 19 }));
    }
}
