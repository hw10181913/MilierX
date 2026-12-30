//! Window-owned TCP streams for the embedded VNC client. The RFB protocol,
//! including authentication, stays in the client. No local proxy or data logs.
use super::remote_tcp;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    ipc::{Channel, InvokeBody, Request, Response},
    Manager, State, WebviewWindow,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::tcp::{OwnedReadHalf, OwnedWriteHalf},
    sync::{watch, Mutex as AsyncMutex},
};
use tokio_util::sync::CancellationToken;

const READ_SIZE: usize = 64 * 1024;
const MAX_WRITE: usize = 256 * 1024;
const MAX_IN_FLIGHT: usize = 16;
const TIMEOUT: Duration = Duration::from_secs(15);
const CLOSED: &str = "VNC 会话已关闭";

type Sessions = Arc<Mutex<HashMap<String, Arc<Session>>>>;

#[derive(Default)]
pub struct RemoteVnc {
    sessions: Sessions,
}

struct Session {
    owner: String,
    cancel: CancellationToken,
    writer: AsyncMutex<Option<OwnedWriteHalf>>,
    pending: watch::Sender<usize>,
}

// Installed before DNS resolution, then moved into the reader task. Dropping a
// failed or cancelled open must not remove a replacement with the same ID.
struct Lease {
    sessions: Sessions,
    id: String,
    session: Arc<Session>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.session.cancel.cancel();
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if sessions.get(&self.id).is_some_and(|s| Arc::ptr_eq(s, &self.session)) {
            sessions.remove(&self.id);
        }
    }
}

impl RemoteVnc {
    fn reserve(&self, owner: &str, id: String) -> Result<Lease, String> {
        if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Err("无效的 VNC 会话标识".into());
        }
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if sessions.contains_key(&id) {
            return Err("VNC 会话标识已存在".into());
        }
        if sessions.values().filter(|s| s.owner == owner).count() >= 32 {
            return Err("每个窗口最多打开 32 个 VNC 会话".into());
        }
        let session = Arc::new(Session {
            owner: owner.into(),
            cancel: CancellationToken::new(),
            writer: AsyncMutex::new(None),
            pending: watch::Sender::new(0),
        });
        sessions.insert(id.clone(), session.clone());
        Ok(Lease { sessions: self.sessions.clone(), id, session })
    }

    fn session(&self, owner: &str, id: &str) -> Result<Arc<Session>, String> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|s| s.owner == owner)
            .cloned()
            .ok_or_else(|| "找不到当前窗口的 VNC 会话".into())
    }

    fn close(&self, owner: &str, id: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get(id) {
            if session.owner != owner {
                return Err("VNC 会话属于其他窗口".into());
            }
            session.cancel.cancel();
            sessions.remove(id);
        }
        Ok(())
    }

    pub fn cleanup_window(&self, owner: &str) {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, s| {
            if s.owner == owner {
                s.cancel.cancel();
                return false;
            }
            true
        });
    }

    pub fn cleanup_all(&self) {
        for (_, s) in self.sessions.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            s.cancel.cancel();
        }
    }
}

impl Drop for RemoteVnc {
    fn drop(&mut self) {
        self.cleanup_all();
    }
}

impl Lease {
    async fn connect(
        self,
        host: &str,
        port: u16,
        data: Channel<Response>,
        close: Channel<String>,
    ) -> Result<(), String> {
        let stream = tokio::select! {
            biased;
            _ = self.session.cancel.cancelled() => return Err(CLOSED.into()),
            result = remote_tcp::connect(host, port, TIMEOUT) => result.map_err(|e| e.message())?,
        };
        stream.set_nodelay(true).map_err(|e| format!("无法初始化 VNC 连接：{e}"))?;
        let (reader, writer) = stream.into_split();
        *self.session.writer.lock().await = Some(writer);
        if self.session.cancel.is_cancelled() {
            return Err(CLOSED.into());
        }
        tokio::spawn(async move {
            let result = self.session.receive(reader, data).await;
            drop(self);
            let _ = close.send(result.err().unwrap_or_default());
        });
        Ok(())
    }
}

impl Session {
    // Channel::send queues IPC without waiting for the webview to consume it.
    // Stop reading at 1 MiB outstanding and drain the final acknowledgements
    // before signalling EOF on a separate channel.
    async fn receive(&self, mut reader: OwnedReadHalf, data: Channel<Response>) -> Result<(), String> {
        let mut pending = self.pending.subscribe();
        let mut buf = vec![0; READ_SIZE];
        let mut end = None;
        loop {
            let count = *pending.borrow_and_update();
            if count == 0 {
                if let Some(result) = end {
                    return result;
                }
            }
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Ok(()),
                _ = pending.changed(), if count > 0 => {}
                read = reader.read(&mut buf), if end.is_none() && count < MAX_IN_FLIGHT => match read {
                    Ok(0) => end = Some(Ok(())),
                    Err(e) => end = Some(Err(format!("VNC 接收失败：{e}"))),
                    Ok(n) => {
                        self.pending.send_modify(|n| *n += 1);
                        data.send(Response::new(buf[..n].to_vec())).map_err(|_| "VNC 窗口不可用")?;
                    }
                },
                _ = tokio::time::sleep(TIMEOUT), if count > 0 => return Err("VNC 窗口响应超时".into()),
            }
        }
    }

    fn ack(&self) -> Result<(), String> {
        if !self.pending.send_if_modified(|count| {
            if *count == 0 {
                return false;
            }
            *count -= 1;
            true
        }) {
            return Err("没有待确认的 VNC 数据".into());
        }
        Ok(())
    }

    async fn write(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() || bytes.len() > MAX_WRITE {
            return Err("VNC 发送数据大小无效".into());
        }
        // The frontend awaits each write. Never enqueue unbounded input or
        // interleave two partially written RFB messages.
        let mut writer = self.writer.try_lock().map_err(|_| "前一段 VNC 数据尚未写完")?;
        let writer = writer.as_mut().ok_or("VNC 尚未连接")?;
        let abort = self.cancel.clone().drop_guard();
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => return Err(CLOSED.into()),
            result = tokio::time::timeout(TIMEOUT, writer.write_all(bytes)) => {
                result.map_err(|_| "VNC 发送超时")?.map_err(|e| format!("VNC 发送失败：{e}"))?;
            }
        }
        abort.disarm();
        Ok(())
    }
}

#[tauri::command]
pub async fn milierx_vnc_open(
    window: WebviewWindow,
    state: State<'_, RemoteVnc>,
    session_id: String,
    host: String,
    port: u16,
    on_data: Channel<Response>,
    on_close: Channel<String>,
) -> Result<(), String> {
    let lease = state.reserve(window.label(), session_id)?;
    if !crate::is_workspace_window_label(window.label()) || window.get_webview_window(window.label()).is_none() {
        return Err("请在终端工作台打开 VNC。".into());
    }
    lease.connect(&host, port, on_data, on_close).await
}

#[tauri::command]
pub async fn milierx_vnc_write(
    window: WebviewWindow,
    state: State<'_, RemoteVnc>,
    request: Request<'_>,
) -> Result<(), String> {
    let id = request.headers().get("x-session-id").and_then(|v| v.to_str().ok()).ok_or("缺少 VNC 会话标识")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("VNC 数据必须使用二进制格式".into());
    };
    state.session(window.label(), id)?.write(bytes).await
}

#[tauri::command]
pub fn milierx_vnc_ack(window: WebviewWindow, state: State<'_, RemoteVnc>, session_id: String) -> Result<(), String> {
    state.session(window.label(), &session_id)?.ack()
}

#[tauri::command]
pub fn milierx_vnc_close(window: WebviewWindow, state: State<'_, RemoteVnc>, session_id: String) -> Result<(), String> {
    state.close(window.label(), &session_id)
}

#[cfg(test)]
#[path = "remote_vnc/tests.rs"]
mod tests;
