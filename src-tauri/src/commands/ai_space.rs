//! User-scoped AI workspace. Only the local profile and the encrypted credential
//! store contain account details. Sync only ever enumerates documents and knowledge.
use dbx_core::{cloud_sync::NextcloudAccount, connection::AppState};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{Manager, State, WebviewWindow};
use tokio::sync::Mutex;

mod account;
mod sync;
#[cfg(test)]
mod tests;

const LOCAL: &str = "local";
const INVALID: &str = "个人空间数据校验失败，请保留本地文件并检查版本。";
const IO: &str = "无法读写个人空间，请检查磁盘空间和文件权限。";
const SWITCHED: &str = "个人空间已切换，请重新载入。";
const MAX_DOC: usize = 24 * 1024 * 1024;
const MAX_META: usize = 48 * 1024 * 1024;
// Only held during short, local operations. Remote I/O never blocks a local save.
static LOCAL_IO: Mutex<()> = Mutex::const_new(());
static SYNC: Mutex<()> = Mutex::const_new(());

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 120 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(super) fn check_window(window: &WebviewWindow) -> Result<(), String> {
    const DENIED: &str = "仅允许在 MilierX 工作台访问个人空间。";
    let url = window.url().map_err(|_| DENIED)?;
    let local = matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("http" | "https", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    );
    let dev = tauri::is_dev() && window.config().build.dev_url.as_ref().is_some_and(|u| u.origin() == url.origin());
    if (!local && !dev)
        || !crate::is_workspace_window_label(window.label())
        || window.get_webview_window(window.label()).is_none()
    {
        return Err(DENIED.into());
    }
    Ok(())
}

fn ensure_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir).map_err(|_| IO)?;
    if !dir.symlink_metadata().map_err(|_| IO)?.is_dir() {
        return Err(IO.into());
    }
    Ok(())
}

fn read_bytes(path: &Path, max: usize) -> Result<Option<Vec<u8>>, String> {
    let meta = match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => result.map_err(|_| IO)?,
    };
    if !meta.is_file() || meta.len() > max as u64 {
        return Err(INVALID.into());
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path).map_err(|_| IO)?.take(max as u64 + 1).read_to_end(&mut buf).map_err(|_| IO)?;
    if buf.len() > max {
        return Err(INVALID.into());
    }
    Ok(Some(buf))
}

fn read_or_default<T: DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match read_bytes(path, MAX_META)? {
        Some(b) => serde_json::from_slice(&b).map_err(|_| INVALID.into()),
        None => Ok(T::default()),
    }
}

fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().ok_or(IO)?).map_err(|_| IO)?;
    f.write_all(bytes).map_err(|_| IO)?;
    f.as_file().sync_all().map_err(|_| IO)?;
    f.persist(path).map_err(|_| IO)?;
    Ok(())
}

fn write_json(path: &Path, data: &impl Serialize) -> Result<(), String> {
    let buf = serde_json::to_vec(data).map_err(|_| INVALID)?;
    if buf.len() > MAX_META {
        return Err(INVALID.into());
    }
    replace(path, &buf)
}

fn base(state: &AppState) -> PathBuf {
    state.storage.data_dir().join("ai-workspace")
}

fn active(state: &AppState) -> Result<account::Session, String> {
    let root = base(state);
    ensure_dir(&root)?;
    let session: account::Session = read_or_default(&root.join("active.json"))?;
    session.validate()?;
    Ok(session)
}

fn directory(root: &Path, session: &account::Session, workspace: &str) -> Result<PathBuf, String> {
    if workspace != session.workspace {
        return Err(SWITCHED.into());
    }
    let dir = root.join(&session.workspace);
    ensure_dir(&dir)?;
    Ok(dir)
}

pub(super) fn workspace_dir(state: &AppState, workspace: &str) -> Result<PathBuf, String> {
    directory(&base(state), &active(state)?, workspace)
}

fn has_secret(data: &Value) -> bool {
    match data {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let key = k.to_ascii_lowercase().replace(['_', '-'], "");
            (matches!(
                key.as_str(),
                "password"
                    | "apppassword"
                    | "token"
                    | "apikey"
                    | "secret"
                    | "accesstoken"
                    | "refreshtoken"
                    | "authorization"
                    | "privatekey"
                    | "bearer"
                    | "cookie"
            ) && !v.is_null()
                && v.as_str() != Some(""))
                || has_secret(v)
        }),
        Value::Array(a) => a.iter().any(has_secret),
        _ => false,
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Document {
    id: String,
    kind: String,
    updated_at: i64,
    #[serde(default)]
    data: Value,
    #[serde(default)]
    deleted: bool,
}

impl Document {
    fn validate(&self) -> Result<(), String> {
        if !valid_id(&self.id) || self.id.starts_with("kb-") || !valid_id(&self.kind) || self.updated_at < 0 {
            return Err(INVALID.into());
        }
        if has_secret(&self.data) {
            return Err("个人空间文档不得包含密码、令牌或私钥。".into());
        }
        Ok(())
    }
}

fn doc_path(root: &Path, id: &str) -> PathBuf {
    root.join("documents").join(format!("{}.json", digest(id.as_bytes())))
}

fn load_docs(dir: &Path, include_deleted: bool) -> Result<Vec<Document>, String> {
    let folder = dir.join("documents");
    ensure_dir(&folder)?;
    let mut docs = vec![];
    for entry in fs::read_dir(&folder).map_err(|_| IO)? {
        let path = entry.map_err(|_| IO)?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let buf = read_bytes(&path, MAX_DOC)?.ok_or(IO)?;
        let doc: Document = serde_json::from_slice(&buf).map_err(|_| INVALID)?;
        doc.validate()?;
        if doc_path(dir, &doc.id) != path {
            return Err(INVALID.into());
        }
        if include_deleted || !doc.deleted {
            docs.push(doc);
        }
    }
    Ok(docs)
}

fn save_docs(dir: &Path, workspace: &str, documents: Vec<Document>) -> Result<(), String> {
    ensure_dir(&dir.join("documents"))?;
    let mut queue = read_journal(dir)?;
    let mut writes = Vec::new();
    let mut seen = BTreeSet::new();
    for mut doc in documents {
        doc.validate()?;
        if doc.deleted {
            doc.data = Value::Null;
        }
        let path = doc_path(dir, &doc.id);
        let buf = serde_json::to_vec(&doc).map_err(|_| INVALID)?;
        if buf.len() > MAX_DOC {
            return Err("单个工作区文件超过 24 MiB。".into());
        }
        if !seen.insert(doc.id.clone()) {
            return Err(INVALID.into());
        }
        if let Some(old) = read_bytes(&path, MAX_DOC)? {
            if old == buf {
                continue;
            }
            let prev: Document = serde_json::from_slice(&old).map_err(|_| INVALID)?;
            if prev.updated_at > doc.updated_at || prev.kind != doc.kind {
                return Err("该项目已在其他窗口更新，请重新加载。".into());
            }
        }
        queue.dirty.insert(doc.id);
        writes.push((path, buf));
    }
    if !writes.is_empty() && workspace != LOCAL {
        queue.seq = queue.seq.wrapping_add(1);
        write_json(&dir.join("queue.json"), &queue)?;
    }
    for (path, buf) in writes {
        replace(&path, &buf)?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Clone)]
struct Log {
    at: i64,
    message: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct Conflict {
    id: String,
    kind: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Choice {
    Local,
    Cloud,
}

#[derive(Deserialize)]
pub struct Resolution {
    id: String,
    version: String,
    choice: Choice,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Journal {
    seq: u64,
    dirty: BTreeSet<String>,
    error: Option<String>,
    last_sync: Option<i64>,
    conflicts: Vec<Conflict>,
    logs: Vec<Log>,
}

impl Journal {
    fn log(&mut self, message: String) {
        self.logs.insert(0, Log { at: now(), message });
        self.logs.truncate(40);
    }
}

fn read_journal(dir: &Path) -> Result<Journal, String> {
    read_or_default(&dir.join("queue.json"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceStatus {
    workspace: String,
    mode: account::Mode,
    display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<NextcloudAccount>,
    profile: account::Profile,
    pending: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_sync: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    conflicts: Vec<Conflict>,
    logs: Vec<Log>,
}

fn status(state: &AppState) -> Result<SpaceStatus, String> {
    let session = active(state)?;
    let dir = directory(&base(state), &session, &session.workspace)?;
    let q = read_journal(&dir)?;
    let pending = q.dirty.len().max(q.conflicts.len()).max(usize::from(q.error.is_some()));
    Ok(SpaceStatus {
        workspace: session.workspace,
        mode: session.mode,
        display_name: session.display_name,
        account: session.account,
        profile: session.profile,
        pending,
        last_sync: q.last_sync,
        error: q.error,
        conflicts: q.conflicts,
        logs: q.logs,
    })
}

#[tauri::command]
pub async fn ai_space_status(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Result<SpaceStatus, String> {
    check_window(&window)?;
    let _lock = LOCAL_IO.lock().await;
    status(&state)
}

#[tauri::command]
pub async fn ai_space_login(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    request: account::Login,
) -> Result<SpaceStatus, String> {
    check_window(&window)?;
    let _lock = SYNC.lock().await;
    account::login(&state, request).await?;
    status(&state)
}

#[tauri::command]
pub async fn ai_space_logout(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
) -> Result<SpaceStatus, String> {
    check_window(&window)?;
    let _lock = LOCAL_IO.lock().await;
    let session = active(&state)?;
    if session.workspace != workspace {
        return Err(SWITCHED.into());
    }
    write_json(&base(&state).join("active.json"), &account::Session::default())?;
    if account::forget_login(&state, &session).await.is_err() {
        log::warn!("MilierX 个人空间已退出，无法完成设备凭据清理。");
    }
    status(&state)
}

#[tauri::command]
pub async fn ai_space_load(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
) -> Result<Vec<Document>, String> {
    check_window(&window)?;
    let _lock = LOCAL_IO.lock().await;
    let docs = load_docs(&workspace_dir(&state, &workspace)?, false)?;
    workspace_dir(&state, &workspace)?;
    Ok(docs)
}

#[tauri::command]
pub async fn ai_space_save(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    documents: Vec<Document>,
) -> Result<(), String> {
    check_window(&window)?;
    let _lock = LOCAL_IO.lock().await;
    save_docs(&workspace_dir(&state, &workspace)?, &workspace, documents)
}

pub(super) async fn save_secret(state: &AppState, workspace: &str, key: &str, value: &str) -> Result<(), String> {
    let _lock = LOCAL_IO.lock().await;
    workspace_dir(state, workspace)?;
    if !valid_id(key) || value.len() > 16384 || value.chars().any(char::is_control) {
        return Err(INVALID.into());
    }
    account::set(state, workspace, key, value).await
}

pub(super) async fn load_secret(state: &AppState, workspace: &str, key: &str) -> Result<Option<String>, String> {
    let _lock = LOCAL_IO.lock().await;
    workspace_dir(state, workspace)?;
    if !valid_id(key) {
        return Err(INVALID.into());
    }
    account::get(state, workspace, key).await
}

#[tauri::command]
pub async fn ai_space_secret_set(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    key: String,
    value: String,
) -> Result<(), String> {
    check_window(&window)?;
    if !(key.starts_with("model-") || key.starts_with("mcp-")) {
        return Err(INVALID.into());
    }
    save_secret(&state, &workspace, &key, &value).await
}

#[tauri::command]
pub async fn ai_space_secret_get(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    key: String,
) -> Result<Option<String>, String> {
    check_window(&window)?;
    if key.starts_with("auth-") {
        let _lock = LOCAL_IO.lock().await;
        let session = active(&state)?;
        if session.workspace != workspace || !session.profile.allows(&key) {
            return Err(SWITCHED.into());
        }
        return account::get(&state, &workspace, &key).await;
    }
    if !(key.starts_with("model-") || key.starts_with("mcp-")) {
        return Err(INVALID.into());
    }
    load_secret(&state, &workspace, &key).await
}

#[tauri::command]
pub async fn ai_space_sync(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    resolutions: Option<Vec<Resolution>>,
) -> Result<SpaceStatus, String> {
    check_window(&window)?;
    sync_space(&state, workspace, resolutions.unwrap_or_default()).await
}

async fn sync_space(state: &AppState, workspace: String, resolutions: Vec<Resolution>) -> Result<SpaceStatus, String> {
    let _lock = SYNC.try_lock().map_err(|_| "另一个窗口正在同步，请稍后重试。")?;
    let session = active(state)?;
    let dir = directory(&base(state), &session, &workspace)?;
    if session.mode == account::Mode::Local {
        return status(state);
    }
    let seq = read_journal(&dir)?.seq;
    let result = sync::run(state, &dir, &session, resolutions).await;
    let _lock = LOCAL_IO.lock().await;
    let mut q = read_journal(&dir)?;
    match result {
        Ok(summary) => {
            if q.seq == seq {
                q.dirty.clear();
            }
            q.last_sync = Some(now());
            let recovered = q.error.take().is_some();
            if recovered || summary.up + summary.down > 0 || !summary.conflicts.is_empty() || q.logs.is_empty() {
                q.log(format!(
                    "上传 {} 项，下载 {} 项，{} 项待选择。",
                    summary.up,
                    summary.down,
                    summary.conflicts.len()
                ));
            }
            q.conflicts = summary.conflicts;
        }
        Err(error) => {
            if q.error.as_ref() != Some(&error) {
                q.log(error.clone());
            }
            q.error = Some(error);
        }
    }
    write_json(&dir.join("queue.json"), &q)?;
    workspace_dir(state, &workspace)?;
    status(state)
}
