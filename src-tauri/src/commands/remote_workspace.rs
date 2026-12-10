//! MilierX terminal and SFTP sessions. Sessions are owned by their creating window;
//! credentials are used only while opening the SSH transport and are never persisted.
use base64::{engine::general_purpose::STANDARD, Engine};
use dbx_core::db::ssh_tunnel::connect_and_authenticate;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct RemoteWorkspace {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    transfers: Mutex<HashMap<String, Transfer>>,
}
struct Session {
    owner: String,
    cancel: CancellationToken,
    control: Mutex<Option<ControlSender>>,
    sftp: Mutex<Option<Arc<SftpSession>>>,
    sequence: AtomicU64,
    event_lock: Mutex<()>,
    exited: AtomicBool,
}
struct Transfer {
    owner: String,
    session_id: String,
    cancel: CancellationToken,
}
enum ControlSender {
    Local(std::sync::mpsc::SyncSender<Control>),
    Ssh(tokio::sync::mpsc::Sender<Control>),
}
enum Control {
    Write(Vec<u8>),
    Resize(u16, u16),
    Close,
}

impl Session {
    fn install_control(&self, sender: ControlSender) -> Result<(), String> {
        let mut control = self.control.lock().map_err(err)?;
        if self.cancel.is_cancelled() {
            return Err("连接已取消".into());
        }
        *control = Some(sender);
        Ok(())
    }
    fn send(&self, control: Control) -> Result<(), String> {
        if self.cancel.is_cancelled() {
            return Err("会话已关闭".into());
        }
        match self.control.lock().map_err(err)?.as_ref() {
            Some(ControlSender::Local(sender)) => sender.try_send(control).map_err(err),
            Some(ControlSender::Ssh(sender)) => sender.try_send(control).map_err(err),
            None => Err("会话尚未连接".into()),
        }
    }
    fn close(&self) {
        self.cancel.cancel();
        if let Ok(mut control) = self.control.lock() {
            if let Some(sender) = control.take() {
                match sender {
                    ControlSender::Local(tx) => {
                        let _ = tx.try_send(Control::Close);
                    }
                    ControlSender::Ssh(tx) => {
                        let _ = tx.try_send(Control::Close);
                    }
                }
            }
        }
    }
    fn emit(&self, app: &AppHandle, id: &str, mut payload: serde_json::Value) {
        // The PTY reader and child waiter run on separate threads. Serialize
        // their events so exit is final, even if a descendant holds the PTY open.
        let Ok(_guard) = self.event_lock.lock() else { return };
        if self.exited.load(Ordering::Relaxed) {
            return;
        }
        if payload["type"] == "exit" {
            self.exited.store(true, Ordering::Relaxed);
        }
        payload["sessionId"] = id.into();
        payload["seq"] = self.sequence.fetch_add(1, Ordering::Relaxed).into();
        let _ = app.emit_to(&self.owner, "milierx-terminal", payload);
    }
}

fn remove_session(app: &AppHandle, id: &str, session: &Arc<Session>) {
    session.close();
    if let Some(state) = app.try_state::<RemoteWorkspace>() {
        if let Ok(mut sessions) = state.sessions.lock() {
            // A tab can reopen using the same UUID while an old worker drains.
            if sessions.get(id).is_some_and(|current| Arc::ptr_eq(current, session)) {
                sessions.remove(id);
            }
        }
    }
}

struct PendingOpen {
    app: AppHandle,
    id: String,
    session: Arc<Session>,
    armed: bool,
}
impl Drop for PendingOpen {
    fn drop(&mut self) {
        if self.armed {
            remove_session(&self.app, &self.id, &self.session);
        }
    }
}

type SshHandle = russh::client::Handle<dbx_core::db::ssh_tunnel::SshClient>;
type LocalMaster = Arc<Mutex<Option<Box<dyn portable_pty::MasterPty + Send>>>>;

fn close_local_master(master: &LocalMaster) {
    let master = master.lock().ok().and_then(|mut master| master.take());
    // ConPTY teardown may wait for its output reader; never hold the lock
    // during teardown, and never make it wait for a blocked input writer.
    drop(master);
}

struct PendingSsh(Option<SshHandle>);
impl PendingSsh {
    fn handle(&self) -> &SshHandle {
        self.0.as_ref().expect("pending SSH transport")
    }
    fn finish(mut self) -> SshHandle {
        self.0.take().expect("pending SSH transport")
    }
}
impl Drop for PendingSsh {
    fn drop(&mut self) {
        let Some(handle) = self.0.take() else { return };
        // Dropping russh's public handle alone does not disconnect its task.
        // This also covers cancellation during channel/SFTP initialization.
        tauri::async_runtime::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(3), async {
                let _ = handle.disconnect(Disconnect::ByApplication, "MilierX opening canceled", "").await;
                let _ = handle.await;
            })
            .await;
        });
    }
}

struct PendingChannel(Option<russh::Channel<russh::client::Msg>>);
impl Drop for PendingChannel {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            // Channel itself has no close-on-drop behavior; ChannelStream does.
            drop(channel.into_stream());
        }
    }
}
impl RemoteWorkspace {
    fn session(&self, id: &str, owner: &str) -> Result<Arc<Session>, String> {
        self.sessions
            .lock()
            .map_err(err)?
            .get(id)
            .filter(|s| s.owner == owner)
            .cloned()
            .ok_or_else(|| "找不到当前窗口的会话".into())
    }
    pub fn close_window(&self, owner: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.retain(|_, session| {
                if session.owner == owner {
                    session.close();
                    false
                } else {
                    true
                }
            });
        }
        if let Ok(transfers) = self.transfers.lock() {
            for transfer in transfers.values().filter(|t| t.owner == owner) {
                transfer.cancel.cancel();
            }
        }
    }
    pub fn shutdown(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for session in sessions.drain().map(|(_, s)| s) {
                session.close();
            }
        }
        if let Ok(transfers) = self.transfers.lock() {
            for transfer in transfers.values() {
                transfer.cancel.cancel();
            }
        }
    }
}
impl Drop for RemoteWorkspace {
    fn drop(&mut self) {
        self.shutdown();
    }
}
fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.clamp(1, 500), cols: cols.clamp(2, 1000), pixel_width: 0, pixel_height: 0 }
}
fn validate_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id).map(|_| ()).map_err(|_| "无效的会话标识".into())
}
fn valid_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.contains('\0') {
        Err("无效的文件路径".into())
    } else {
        Ok(())
    }
}

async fn transfer_step<T, E: std::fmt::Display>(
    cancel: &CancellationToken,
    future: impl Future<Output = Result<T, E>>,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err("传输已取消".into()),
        result = future => result.map_err(err),
    }
}

async fn commit_download(part: &str, target: &str, overwrite: bool) -> Result<(), String> {
    if overwrite {
        tokio::fs::rename(part, target).await.map_err(err)?;
    } else {
        // Unlike an existence check followed by rename, link creation cannot
        // replace a file created by another application during the download.
        tokio::fs::hard_link(part, target).await.map_err(err)?;
        // Once the link commits, failure to remove the extra temp name must not
        // report the successfully downloaded destination as a failed transfer.
        let _ = tokio::fs::remove_file(part).await;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConfig {
    session_id: String,
    kind: String,
    #[serde(default)]
    shell: String,
    #[serde(default)]
    host: String,
    #[serde(default = "ssh_port")]
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default)]
    auth_method: String,
    #[serde(default)]
    key_path: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    passphrase: String,
    cols: u16,
    rows: u16,
}
fn ssh_port() -> u16 {
    22
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    sftp_available: bool,
    sftp_error: Option<String>,
}

#[tauri::command]
pub async fn milierx_terminal_open(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    config: OpenConfig,
) -> Result<OpenResult, String> {
    validate_id(&config.session_id)?;
    let session = Arc::new(Session {
        owner: window.label().into(),
        cancel: CancellationToken::new(),
        control: Mutex::new(None),
        sftp: Mutex::new(None),
        sequence: AtomicU64::new(0),
        event_lock: Mutex::new(()),
        exited: AtomicBool::new(false),
    });
    {
        let mut sessions = state.sessions.lock().map_err(err)?;
        if sessions.contains_key(&config.session_id) {
            return Err("会话标识已存在".into());
        }
        if sessions.values().filter(|s| s.owner == window.label()).count() >= 32 {
            return Err("每个窗口最多打开 32 个终端会话".into());
        }
        sessions.insert(config.session_id.clone(), session.clone());
    }
    let id = config.session_id.clone();
    let mut pending = PendingOpen { app: app.clone(), id, session: session.clone(), armed: true };
    let canceled = session.cancel.clone();
    let result = tokio::select! {
        _ = canceled.cancelled() => Err("连接已取消".into()),
        result = async {
            match config.kind.as_str() {
                "local" => open_local(app.clone(), session.clone(), config).await,
                "ssh" => open_ssh(app.clone(), session.clone(), config).await,
                _ => Err("不支持的终端类型".into()),
            }
        } => result,
    };
    pending.armed = result.is_err();
    result
}

async fn open_local(app: AppHandle, session: Arc<Session>, config: OpenConfig) -> Result<OpenResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pair = native_pty_system().openpty(size(config.cols, config.rows)).map_err(err)?;
        let program = match config.shell.as_str() {
            "powershell" | "" => {
                if cfg!(windows) {
                    "powershell.exe"
                } else {
                    "/bin/sh"
                }
            }
            "cmd" if cfg!(windows) => "cmd.exe",
            "wsl" if cfg!(windows) => "wsl.exe",
            _ => return Err("不支持的本地 Shell".into()),
        };
        let mut command = CommandBuilder::new(program);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if program == "powershell.exe" {
            command.arg("-NoLogo");
        }
        if let Some(home) = dirs::home_dir() {
            command.cwd(home);
        }
        if session.cancel.is_cancelled() {
            return Err("连接已取消".into());
        }
        let mut child = pair.slave.spawn_command(command).map_err(err)?;
        let mut killer = child.clone_killer();
        drop(pair.slave);
        let mut reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = killer.kill();
                let _ = child.wait();
                return Err(err(e));
            }
        };
        let mut writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = killer.kill();
                let _ = child.wait();
                return Err(err(e));
            }
        };
        let (tx, rx) = std::sync::mpsc::sync_channel(256);
        if let Err(error) = session.install_control(ControlSender::Local(tx)) {
            let _ = killer.kill();
            let _ = child.wait();
            return Err(error);
        }
        let master: LocalMaster = Arc::new(Mutex::new(Some(pair.master)));
        // A large paste can block the writer while the shell is not reading.
        // Termination must not depend on that writer reaching its next command.
        let cancel = session.cancel.clone();
        let child_exited = CancellationToken::new();
        let stop_when_exited = child_exited.clone();
        let mut cancel_killer = child.clone_killer();
        let cancel_master = master.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                biased;
                _ = stop_when_exited.cancelled() => return,
                _ = cancel.cancelled() => {},
            }
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = cancel_killer.kill();
                close_local_master(&cancel_master);
            })
            .await;
        });
        let (reader_done_tx, reader_done_rx) = std::sync::mpsc::channel();
        let read_session = session.clone();
        let read_app = app.clone();
        let read_id = config.session_id.clone();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 16384];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Err(error) => {
                        if !read_session.cancel.is_cancelled() {
                            read_session.emit(
                                &read_app,
                                &read_id,
                                serde_json::json!({"type":"error","message":err(error)}),
                            );
                            read_session.cancel.cancel();
                        }
                        break;
                    }
                    Ok(n) => read_session.emit(
                        &read_app,
                        &read_id,
                        serde_json::json!({"type":"data","dataBase64":STANDARD.encode(&buffer[..n])}),
                    ),
                }
            }
            let _ = reader_done_tx.send(());
        });
        let wait_session = session.clone();
        let wait_app = app.clone();
        let wait_id = config.session_id.clone();
        let wait_exited = child_exited.clone();
        let wait_master = master.clone();
        std::thread::spawn(move || {
            let exit = child.wait();
            wait_exited.cancel();
            wait_session.cancel.cancel();
            close_local_master(&wait_master);
            // Let the PTY reader drain bytes already written before publishing
            // exit. Bound this for shells whose descendants inherited the PTY.
            let _ = reader_done_rx.recv_timeout(Duration::from_secs(2));
            wait_session.emit(
                &wait_app,
                &wait_id,
                serde_json::json!({"type":"exit","exitCode":exit.map(|s| s.exit_code()).unwrap_or(1)}),
            );
            remove_session(&wait_app, &wait_id, &wait_session);
        });
        std::thread::spawn(move || {
            while !session.cancel.is_cancelled() {
                match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(Control::Write(bytes)) => {
                        if writer.write_all(&bytes).and_then(|_| writer.flush()).is_err() {
                            break;
                        }
                    }
                    Ok(Control::Resize(cols, rows)) => {
                        if let Ok(master) = master.lock() {
                            if let Some(master) = master.as_ref() {
                                let _ = master.resize(size(cols, rows));
                            }
                        }
                    }
                    Ok(Control::Close) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
            if !child_exited.is_cancelled() {
                let _ = killer.kill();
            }
            drop(writer);
            close_local_master(&master);
            session.cancel.cancel();
        });
        Ok(OpenResult { sftp_available: false, sftp_error: None })
    })
    .await
    .map_err(err)?
}

fn request_reply(message: Option<ChannelMsg>, pending: &mut VecDeque<ChannelMsg>) -> Result<bool, String> {
    match message {
        Some(ChannelMsg::Success) => Ok(true),
        Some(ChannelMsg::Failure) => Err("SSH 服务端拒绝了终端或子系统请求".into()),
        Some(ChannelMsg::Close | ChannelMsg::Eof) | None => Err("SSH 通道已关闭".into()),
        Some(
            message @ (ChannelMsg::Data { .. }
            | ChannelMsg::ExtendedData { .. }
            | ChannelMsg::ExitStatus { .. }
            | ChannelMsg::ExitSignal { .. }),
        ) => {
            // Some servers send the shell banner before SSH_MSG_CHANNEL_SUCCESS.
            // Keep these bytes and exit status for the terminal reader.
            if pending.len() >= 1024 {
                return Err("SSH 通道在确认请求前返回了过多数据".into());
            }
            pending.push_back(message);
            Ok(false)
        }
        Some(_) => Ok(false),
    }
}

async fn request_success(
    channel: &mut russh::Channel<russh::client::Msg>,
    pending: &mut VecDeque<ChannelMsg>,
) -> Result<(), String> {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if request_reply(channel.wait().await, pending)? {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| "SSH 通道请求超时".to_string())?
}

async fn open_ssh(app: AppHandle, session: Arc<Session>, config: OpenConfig) -> Result<OpenResult, String> {
    if config.host.trim().is_empty() || config.username.trim().is_empty() || config.port == 0 {
        return Err("请填写主机、端口和用户名".into());
    }
    let known_hosts = app.state::<crate::data_dir::DataDirResolution>().data_dir.join("known_hosts");
    let auth_method = match config.auth_method.as_str() {
        "key" => "key",
        "agent" => "agent",
        _ => "password",
    };
    let pending_ssh = PendingSsh(Some(
        connect_and_authenticate(
            &config.host,
            config.port,
            &config.host,
            config.port,
            &config.username,
            &config.password,
            &config.key_path,
            &config.passphrase,
            config.auth_method == "agent",
            "",
            "",
            auth_method,
            20,
            &known_hosts,
            "",
        )
        .await?,
    ));
    let handle = pending_ssh.handle();
    let mut channel = tokio::time::timeout(Duration::from_secs(15), handle.channel_open_session())
        .await
        .map_err(|_| "SSH 通道创建超时".to_string())?
        .map_err(err)?;
    let mut pending = VecDeque::new();
    channel
        .request_pty(
            true,
            "xterm-256color",
            config.cols.clamp(2, 1000) as u32,
            config.rows.clamp(1, 500) as u32,
            0,
            0,
            &[],
        )
        .await
        .map_err(err)?;
    request_success(&mut channel, &mut pending).await?;
    channel.request_shell(true).await.map_err(err)?;
    request_success(&mut channel, &mut pending).await?;
    let sftp = tokio::time::timeout(Duration::from_secs(15), async {
        let mut opening = PendingChannel(Some(handle.channel_open_session().await.map_err(err)?));
        let channel = opening.0.as_mut().expect("opening SFTP channel");
        channel.request_subsystem(true, "sftp").await.map_err(err)?;
        let mut pending = VecDeque::new();
        request_success(channel, &mut pending).await?;
        // SFTP sends nothing before receiving INIT. Never silently consume
        // unexpected protocol bytes while waiting for the subsystem reply.
        if !pending.is_empty() {
            return Err("SFTP 子系统返回了意外的数据".into());
        }
        SftpSession::new(opening.0.take().expect("opening SFTP channel").into_stream()).await.map_err(err)
    })
    .await
    .map_err(|_| "SFTP 初始化超时".to_string())
    .and_then(|r| r);
    let sftp_available = sftp.is_ok();
    let sftp_error = sftp.as_ref().err().cloned();
    if let Ok(sftp) = sftp {
        *session.sftp.lock().map_err(err)? = Some(Arc::new(sftp));
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel(256);
    session.install_control(ControlSender::Ssh(tx))?;
    let handle = pending_ssh.finish();
    let session_id = config.session_id.clone();
    drop(config);
    tauri::async_runtime::spawn(async move {
        // Missing exit status (for example a severed transport) is not success.
        let mut exit_code = 1;
        let mut failure = None;
        loop {
            tokio::select! {
                _ = session.cancel.cancelled() => break,
                command = rx.recv() => {
                    let result = tokio::select! {
                        _ = session.cancel.cancelled() => break,
                        result = async {
                            match command {
                                Some(Control::Write(bytes)) => channel.data(&bytes[..]).await,
                                Some(Control::Resize(cols, rows)) => channel.window_change(cols as u32,rows as u32,0,0).await,
                                Some(Control::Close) | None => return Ok(false),
                            }.map(|_| true)
                        } => result,
                    };
                    match result {
                        Ok(true) => {},
                        Ok(false) => break,
                        Err(error) => { failure = Some(err(error)); break; },
                    }
                },
                message = async {
                    if let Some(message) = pending.pop_front() { Some(message) }
                    else { channel.wait().await }
                } => {
                    match message {
                        Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => session.emit(&app, &session_id, serde_json::json!({"type":"data","dataBase64":STANDARD.encode(&data)})),
                        Some(ChannelMsg::ExitStatus { exit_status }) => { exit_code = exit_status; },
                        Some(ChannelMsg::ExitSignal { .. }) => { exit_code = 1; },
                        Some(ChannelMsg::Close) | None => break,
                        _ => {},
                    }
                }
            }
        }
        session.cancel.cancel();
        let sftp = session.sftp.lock().ok().and_then(|mut s| s.take());
        if let Some(sftp) = sftp {
            let _ = tokio::time::timeout(Duration::from_secs(2), sftp.close()).await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = channel.close().await;
            let _ = handle.disconnect(Disconnect::ByApplication, "MilierX session closed", "").await;
        })
        .await;
        if let Some(message) = failure {
            session.emit(&app, &session_id, serde_json::json!({"type":"error","message":message}));
        }
        session.emit(&app, &session_id, serde_json::json!({"type":"exit","exitCode":exit_code}));
        remove_session(&app, &session_id, &session);
    });
    Ok(OpenResult { sftp_available, sftp_error })
}

#[tauri::command]
pub fn milierx_terminal_write(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
    data_base64: String,
) -> Result<(), String> {
    if data_base64.len() > 90000 {
        return Err("单次输入过大".into());
    }
    let bytes = STANDARD.decode(data_base64).map_err(err)?;
    state.session(&session_id, window.label())?.send(Control::Write(bytes))
}
#[tauri::command]
pub fn milierx_terminal_resize(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let s = size(cols, rows);
    state.session(&session_id, window.label())?.send(Control::Resize(s.cols, s.rows))
}
#[tauri::command]
pub fn milierx_terminal_close(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(err)?;
    if let Some(session) = sessions.get(&session_id) {
        if session.owner != window.label() {
            return Err("会话属于其他窗口".into());
        }
        session.close();
        sessions.remove(&session_id);
    }
    for transfer in state
        .transfers
        .lock()
        .map_err(err)?
        .values()
        .filter(|t| t.session_id == session_id && t.owner == window.label())
    {
        transfer.cancel.cancel();
    }
    Ok(())
}
fn get_sftp(state: &RemoteWorkspace, id: &str, owner: &str) -> Result<(Arc<Session>, Arc<SftpSession>), String> {
    let session = state.session(id, owner)?;
    if session.cancel.is_cancelled() {
        return Err("SSH 会话已断开".into());
    }
    let sftp = session.sftp.lock().map_err(err)?.clone().ok_or("此会话的 SFTP 不可用")?;
    Ok((session, sftp))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    name: String,
    is_dir: bool,
    is_symlink: bool,
    size: u64,
    modified: Option<u32>,
}
#[derive(Serialize)]
pub struct Listing {
    path: String,
    entries: Vec<RemoteEntry>,
}

#[tauri::command]
pub async fn milierx_sftp_list(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
    path: String,
) -> Result<Listing, String> {
    valid_path(&path)?;
    let (session, sftp) = get_sftp(&state, &session_id, window.label())?;
    let path = transfer_step(&session.cancel, sftp.canonicalize(path))
        .await?
        .into_string()
        .map_err(|_| "远程目录名称不是有效的 UTF-8".to_string())?;
    let entries = transfer_step(&session.cancel, sftp.read_dir(path.clone())).await?;
    let mut entries: Vec<_> = entries
        .map(|entry| {
            let m = entry.metadata();
            Ok(RemoteEntry {
                name: entry.file_name().into_string().map_err(|_| "远程文件名不是有效的 UTF-8".to_string())?,
                is_dir: m.is_dir(),
                is_symlink: m.is_symlink(),
                size: m.len(),
                modified: m.mtime,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(Listing { path, entries })
}

#[tauri::command]
pub async fn milierx_sftp_mutate(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
    operation: String,
    path: String,
    target: Option<String>,
) -> Result<(), String> {
    valid_path(&path)?;
    let (_, sftp) = get_sftp(&state, &session_id, window.label())?;
    match operation.as_str() {
        "mkdir" => sftp.create_dir(path).await.map_err(err),
        "rename" => {
            let target = target.ok_or("缺少目标路径")?;
            valid_path(&target)?;
            sftp.rename(path, target).await.map_err(err)
        }
        "removeFile" => sftp.remove_file(path).await.map_err(err),
        "removeDir" => {
            if path == "/" || path == "." || path == ".." {
                return Err("不能删除该目录".into());
            }
            sftp.remove_dir(path).await.map_err(err)
        }
        _ => Err("不支持的文件操作".into()),
    }
}

fn progress(
    app: &AppHandle,
    owner: &str,
    id: &str,
    transfer: &str,
    transferred: u64,
    total: u64,
    state: &str,
    message: Option<String>,
) {
    let _ = app.emit_to(owner, "milierx-transfer", serde_json::json!({"sessionId":id,"transferId":transfer,"transferred":transferred,"total":total,"state":state,"message":message}));
}
#[tauri::command]
pub async fn milierx_sftp_transfer(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    session_id: String,
    transfer_id: String,
    direction: String,
    remote_path: String,
    local_path: String,
    overwrite: bool,
) -> Result<(), String> {
    validate_id(&transfer_id)?;
    valid_path(&remote_path)?;
    valid_path(&local_path)?;
    if direction != "upload" && direction != "download" {
        return Err("不支持的传输方向".into());
    }
    let (session, sftp) = get_sftp(&state, &session_id, window.label())?;
    let cancel = session.cancel.child_token();
    {
        let mut transfers = state.transfers.lock().map_err(err)?;
        if transfers.len() >= 16 {
            return Err("同时传输任务过多".into());
        }
        if transfers.contains_key(&transfer_id) {
            return Err("传输标识已存在".into());
        }
        transfers.insert(
            transfer_id.clone(),
            Transfer { owner: window.label().into(), session_id: session_id.clone(), cancel: cancel.clone() },
        );
    }
    let owner = window.label().to_string();
    let part = format!("{local_path}.milierx-{transfer_id}.part");
    let remote_part = format!("{remote_path}.milierx-{transfer_id}.part");
    let mut transferred = 0u64;
    let mut total = 0u64;
    let mut local_part_created = false;
    let mut remote_part_created = false;
    let result: Result<(), String> = async {
        let mut buffer = vec![0u8; 65536];
        let mut last = std::time::Instant::now() - Duration::from_secs(1);
        if direction == "upload" {
            let mut source = transfer_step(&cancel, tokio::fs::File::open(&local_path)).await?;
            total = transfer_step(&cancel, source.metadata()).await?.len();
            if !overwrite && transfer_step(&cancel, sftp.try_exists(remote_path.clone())).await? { return Err("远程文件已存在，请确认覆盖".into()); }
            if cancel.is_cancelled() { return Err("传输已取消".into()); }
            // Do not abandon the CREATE request mid-flight: wait for the reply
            // so cleanup knows whether this task actually owns the temp file.
            let mut destination = sftp.open_with_flags(remote_part.clone(), russh_sftp::protocol::OpenFlags::WRITE | russh_sftp::protocol::OpenFlags::CREATE | russh_sftp::protocol::OpenFlags::EXCLUDE).await.map_err(err)?;
            remote_part_created = true;
            loop {
                let n = tokio::select! { _ = cancel.cancelled() => return Err("传输已取消".into()), n = source.read(&mut buffer) => n.map_err(err)? };
                if n == 0 { break; }
                tokio::select! { _ = cancel.cancelled() => return Err("传输已取消".into()), r = destination.write_all(&buffer[..n]) => r.map_err(err)? };
                transferred += n as u64;
                if last.elapsed() >= Duration::from_millis(100) { progress(&app,&owner,&session_id,&transfer_id,transferred,total,"running",None); last = std::time::Instant::now(); }
            }
            transfer_step(&cancel, destination.close()).await?;
            if cancel.is_cancelled() { return Err("传输已取消".into()); }
            // POSIX rename replaces atomically when the server supports it. The
            // standard rename rejects existing targets rather than deleting them.
            if overwrite {
                if !sftp.posix_rename(remote_part.clone(), remote_path.clone()).await.map_err(err)? {
                    return Err("服务端不支持安全覆盖；请另存为新文件名".into());
                }
            }
            else { sftp.rename(remote_part.clone(), remote_path.clone()).await.map_err(err)?; }
            remote_part_created = false;
        } else if direction == "download" {
            total = transfer_step(&cancel, sftp.metadata(remote_path.clone())).await?.len();
            if !overwrite && transfer_step(&cancel, tokio::fs::try_exists(&local_path)).await? { return Err("本地文件已存在，请确认覆盖".into()); }
            // Let OPEN finish before observing cancellation so its returned
            // remote handle is always closed by File::drop.
            let mut source = sftp.open(remote_path.clone()).await.map_err(err)?;
            if cancel.is_cancelled() { return Err("传输已取消".into()); }
            let mut destination = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&part).await.map_err(err)?;
            local_part_created = true;
            loop {
                let n = tokio::select! { _ = cancel.cancelled() => return Err("传输已取消".into()), n = source.read(&mut buffer) => n.map_err(err)? };
                if n == 0 { break; }
                transfer_step(&cancel, destination.write_all(&buffer[..n])).await?; transferred += n as u64;
                if last.elapsed() >= Duration::from_millis(100) { progress(&app,&owner,&session_id,&transfer_id,transferred,total,"running",None); last = std::time::Instant::now(); }
            }
            transfer_step(&cancel, source.close()).await?; transfer_step(&cancel, destination.sync_all()).await?; drop(destination);
            if cancel.is_cancelled() { return Err("传输已取消".into()); }
            commit_download(&part, &local_path, overwrite).await?;
            local_part_created = false;
        } else { return Err("不支持的传输方向".into()); }
        Ok(())
    }.await;
    if result.is_err() {
        if local_part_created {
            let _ = tokio::fs::remove_file(&part).await;
        }
        if remote_part_created {
            let _ = tokio::time::timeout(Duration::from_secs(3), sftp.remove_file(remote_part)).await;
        }
    }
    state.transfers.lock().map_err(err)?.remove(&transfer_id);
    let status = if result.is_ok() {
        "completed"
    } else if cancel.is_cancelled() {
        "canceled"
    } else {
        "failed"
    };
    progress(&app, &owner, &session_id, &transfer_id, transferred, total, status, result.as_ref().err().cloned());
    result
}
#[tauri::command]
pub fn milierx_transfer_cancel(
    window: WebviewWindow,
    state: State<'_, RemoteWorkspace>,
    transfer_id: String,
) -> Result<(), String> {
    let transfers = state.transfers.lock().map_err(err)?;
    if let Some(transfer) = transfers.get(&transfer_id) {
        if transfer.owner != window.label() {
            return Err("传输任务属于其他窗口".into());
        }
        transfer.cancel.cancel();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_size_and_id_validation() {
        assert_eq!((size(0, 0).cols, size(0, 0).rows), (2, 1));
        assert_eq!((size(65535, 65535).cols, size(65535, 65535).rows), (1000, 500));
        assert!(validate_id("../../other-session").is_err());
    }
    #[test]
    fn window_ownership_and_close_are_isolated() {
        let manager = RemoteWorkspace::default();
        let session = Arc::new(Session {
            owner: "main".into(),
            cancel: CancellationToken::new(),
            control: Mutex::new(None),
            sftp: Mutex::new(None),
            sequence: AtomicU64::new(0),
            event_lock: Mutex::new(()),
            exited: AtomicBool::new(false),
        });
        manager.sessions.lock().unwrap().insert("one".into(), session.clone());
        assert!(manager.session("one", "other").is_err());
        manager.close_window("other");
        assert!(!session.cancel.is_cancelled());
        manager.close_window("main");
        assert!(session.cancel.is_cancelled());
        manager.close_window("main");
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn canceled_open_cannot_publish_a_late_control_sender() {
        let session = Session {
            owner: "main".into(),
            cancel: CancellationToken::new(),
            control: Mutex::new(None),
            sftp: Mutex::new(None),
            sequence: AtomicU64::new(0),
            event_lock: Mutex::new(()),
            exited: AtomicBool::new(false),
        };
        session.close();
        let (tx, _rx) = std::sync::mpsc::sync_channel(1);
        assert!(session.install_control(ControlSender::Local(tx)).is_err());
        assert!(session.control.lock().unwrap().is_none());
    }

    #[test]
    fn ssh_reply_keeps_early_output_and_rejects_eof() {
        let mut pending = VecDeque::new();
        let banner = b"\x1b[32mhello\xe4\xb8\xad\xe6\x96\x87\x1b[0m";
        assert!(!request_reply(Some(ChannelMsg::Data { data: banner.to_vec().into() }), &mut pending).unwrap());
        assert!(!request_reply(Some(ChannelMsg::ExitStatus { exit_status: 7 }), &mut pending).unwrap());
        assert!(request_reply(Some(ChannelMsg::Success), &mut pending).unwrap());
        assert!(matches!(pending.pop_front(), Some(ChannelMsg::Data { data }) if data.as_ref() == banner));
        assert!(matches!(pending.pop_front(), Some(ChannelMsg::ExitStatus { exit_status: 7 })));
        assert!(request_reply(Some(ChannelMsg::Eof), &mut pending).is_err());
        assert!(request_reply(Some(ChannelMsg::Failure), &mut pending).is_err());
    }

    #[tokio::test]
    async fn cancellation_interrupts_a_pending_transfer_operation() {
        let cancel = CancellationToken::new();
        let operation = transfer_step(&cancel, std::future::pending::<Result<(), std::io::Error>>());
        cancel.cancel();
        assert_eq!(operation.await.unwrap_err(), "传输已取消");
    }

    #[tokio::test]
    async fn no_overwrite_download_preserves_a_destination_created_during_transfer() {
        let folder = tempfile::tempdir().unwrap();
        let part = folder.path().join("file.part");
        let target = folder.path().join("file.txt");
        tokio::fs::write(&part, b"downloaded").await.unwrap();
        // Simulate another process creating the destination after the initial
        // existence check, while the transfer was still writing the temp file.
        tokio::fs::write(&target, b"keep me").await.unwrap();
        assert!(commit_download(part.to_str().unwrap(), target.to_str().unwrap(), false).await.is_err());
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"keep me");
        assert_eq!(tokio::fs::read(&part).await.unwrap(), b"downloaded");
    }

    #[tokio::test]
    async fn confirmed_overwrite_commits_complete_file() {
        let folder = tempfile::tempdir().unwrap();
        let part = folder.path().join("file.part");
        let target = folder.path().join("file.txt");
        tokio::fs::write(&part, b"complete download").await.unwrap();
        tokio::fs::write(&target, b"old file").await.unwrap();
        commit_download(part.to_str().unwrap(), target.to_str().unwrap(), true).await.unwrap();
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"complete download");
        assert!(!part.exists());
    }
}
