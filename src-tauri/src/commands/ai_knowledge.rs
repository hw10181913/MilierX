//! Per-person Confluence knowledge store. Only validated shards under knowledge/
//! are eligible for Nextcloud sync. Credentials and the derived index stay local.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};
use tokio_util::sync::CancellationToken;

mod confluence;
mod index;
mod picture;
mod rich;
// Includes base64 for an 8 MiB image and one bounded text shard.
pub(super) const MAX_SHARD: usize = 13 * 1024 * 1024;
#[cfg(windows)]
mod ocr;
pub(super) mod scope;
#[cfg(test)]
mod tests;
mod text;
use index::{Hit, Index};

type Result<T> = std::result::Result<T, String>;
const IO: &str = "本机无法读写知识工作区。";
const STOPPED: &str = "已停止学习";
const CREDENTIAL: &str = "请重新绑定 Confluence 账号，本机无法读取或保存知识源凭据。";

fn hash(value: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(value))
}
fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or(IO)?).map_err(|_| IO)?;
    tmp.write_all(bytes).map_err(|_| IO)?;
    // Windows can temporarily block replacement while another process reads a shard.
    // Keep the original and reuse the same completed temp file until rename succeeds.
    #[cfg(windows)]
    for delay in [25, 50, 100, 200, 400, 800] {
        match tmp.persist(path) {
            Ok(_) => return Ok(()),
            Err(e) if matches!(e.error.raw_os_error(), Some(5 | 32 | 33)) => {
                tmp = e.file;
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            Err(_) => return Err(IO.into()),
        }
    }
    tmp.persist(path).map_err(|_| IO)?;
    Ok(())
}

#[derive(Default, Deserialize)]
pub struct Source {
    url: String,
    username: String,
    password: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Status {
    bound: bool,
    product_only: bool,
    check_references: bool,
    url: String,
    username: String,
    running: bool,
    phase: String,
    scanned: usize,
    updated: usize,
    skipped: usize,
    failed: usize,
    documents: usize,
    chunks: usize,
    metadata_only: usize,
    last_success: Option<i64>,
    error: Option<String>,
    last_source: Option<String>,
    ocr_pending: usize,
    ocr_skipped: usize,
    ocr_pages: u32,
}

impl Status {
    fn source_id(&self) -> Option<String> {
        if self.bound {
            Some(hash(format!("{}\n{}", self.url, self.username.to_lowercase())))
        } else {
            self.last_source.clone()
        }
    }
    fn read(root: &Path) -> Result<Self> {
        let mut s: Self = match fs::read(root.join("knowledge-local.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| IO)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self { phase: "未绑定".into(), ..Self::default() },
            Err(_) => return Err(IO.into()),
        };
        s.check_references |= s.product_only || scope::limited(&s.url);
        if s.running && fs::File::open(root.join("knowledge-local.lock")).is_ok() {
            s.running = false;
            s.phase = "上次学习未完成，可继续".into();
        }
        Ok(s)
    }
    fn persist(&self, root: &Path) -> Result<()> {
        atomic(&root.join("knowledge-local.json"), &serde_json::to_vec(self).map_err(|_| IO)?)
    }
    fn counts(&mut self, index: &Index) -> Result<()> {
        self.product_only = (!self.bound && self.product_only) || scope::limited(&self.url) || index.product_only()?;
        self.check_references |= self.product_only || index.contains_product_source()?;
        (self.documents, self.chunks, self.metadata_only) = index.stats()?;
        (self.ocr_pending, self.ocr_skipped) = index.ocr_stats()?;
        Ok(())
    }
}

#[cfg(windows)]
fn credential(root: &Path, url: &str, username: &str) -> Result<keyring::Entry> {
    let path = root.canonicalize().map_err(|_| IO)?.to_string_lossy().trim_start_matches(r"\\?\").to_lowercase();
    let key = hash(serde_json::to_vec(&(path, url, username)).map_err(|_| CREDENTIAL)?);
    keyring::Entry::new("com.milier.milierx.confluence", &key).map_err(|_| CREDENTIAL.into())
}
fn forget(root: &Path, s: &Status) -> Result<()> {
    #[cfg(windows)]
    if s.bound {
        match credential(root, &s.url, &s.username)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err(CREDENTIAL.into()),
        }
    }
    Ok(())
}
fn bind(root: &Path, source: &Source) -> Result<()> {
    #[cfg(windows)]
    {
        let old = Status::read(root)?;
        credential(root, &source.url, &source.username)?.set_password(&source.password).map_err(|_| CREDENTIAL)?;
        if old.bound && (old.url != source.url || old.username != source.username) {
            forget(root, &old)?;
        }
    }
    Ok(())
}
fn resolve(root: &Path, source: Option<Source>) -> Result<Source> {
    let mut source = if let Some(source) = source {
        source
    } else {
        let old = Status::read(root)?;
        if !old.bound {
            return Err("请先绑定 Confluence 知识源。".into());
        }
        #[cfg(windows)]
        let password = credential(root, &old.url, &old.username)?.get_password().map_err(|_| CREDENTIAL)?;
        #[cfg(not(windows))]
        let password = String::new();
        Source { url: old.url, username: old.username, password }
    };
    confluence::normalize(&mut source)?;
    Ok(source)
}

#[derive(Clone)]
struct Job {
    status: Arc<Mutex<Status>>,
    token: CancellationToken,
    ocr: bool,
}
impl Job {
    fn new(last: Status) -> Self {
        let s = Status {
            check_references: last.check_references || last.product_only || scope::limited(&last.url),
            product_only: last.product_only || scope::limited(&last.url),
            running: true,
            phase: "验证身份".into(),
            scanned: 0,
            updated: 0,
            skipped: 0,
            failed: 0,
            error: None,
            ocr_pages: 0,
            ..last
        };
        Self { status: Arc::new(Mutex::new(s)), token: CancellationToken::new(), ocr: false }
    }
    fn update(&self, f: impl FnOnce(&mut Status)) {
        f(&mut self.status.lock().unwrap_or_else(|e| e.into_inner()));
    }
    fn snapshot(&self) -> Status {
        self.status.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn counts(&self, index: &Index) -> Result<()> {
        let counts = index.stats()?;
        self.update(|s| (s.documents, s.chunks, s.metadata_only) = counts);
        Ok(())
    }
    fn persist(&self, root: &Path) -> Result<()> {
        self.snapshot().persist(root)
    }
    async fn run(&self, root: &Path, source: &Source, active: impl Fn() -> Result<()>) -> Result<()> {
        fs::create_dir_all(root).map_err(|_| IO)?;
        let _guard = knowledge_lock(root)?;
        let result = confluence::ingest(root, source, self, active).await;
        if let Ok(index) = Index::open(root) {
            self.update(|s| {
                let _ = s.counts(&index);
            });
        }
        self.update(|s| {
            s.running = false;
            match &result {
                Ok(()) if self.ocr => {
                    s.phase = if s.ocr_pending > 0 { "本批文字识别完成" } else { "文字识别已结束" }.into();
                }
                Ok(()) => {
                    s.phase = "学习完成".into();
                    s.last_success = Some(chrono::Utc::now().timestamp_millis());
                }
                Err(e) if e == STOPPED => s.phase = STOPPED.into(),
                Err(e) => {
                    s.phase = "学习未完成".into();
                    s.error = Some(e.clone());
                }
            }
        });
        self.persist(root)?;
        result
    }
}

pub(super) fn knowledge_visible(json: &serde_json::Value) -> bool {
    let Some(url) = json["url"].as_str() else { return false };
    if !scope::limited(url) {
        return true;
    }
    let Ok(shard) = serde_json::from_value::<index::Shard>(json.clone()) else { return false };
    shard.product_visible()
}

#[derive(Deserialize)]
pub struct Reference {
    id: Option<String>,
    url: Option<String>,
}

pub(super) fn validate_knowledge(id: &str, json: &serde_json::Value) -> bool {
    serde_json::from_value::<index::Shard>(json.clone()).is_ok_and(|s| s.valid(id))
}

const IMAGE_BUSY: &str = "正在学习知识库，请稍后重试。";
static JOBS: LazyLock<Mutex<HashMap<PathBuf, Job>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn import_picture(shard: &index::Shard, name: &str, data: &str, job: &Job) -> Result<picture::Picture> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    if !shard.title.eq_ignore_ascii_case(name) || name.contains(['/', '\\']) {
        return Err("文件名不一致，请选择当前附件的同名原图。".into());
    }
    let parent = shard.preview_parent().ok_or("无法确认图片所属页面，请从已绑定的知识源获取。")?;
    let size = shard.image_size().ok_or("缺少原图大小信息。")?;
    const WRONG_SIZE: &str = "文件大小与原图不符，请选择未经修改的原图。";
    if size > picture::LIMIT || data.len() != size.div_ceil(3) * 4 {
        return Err(WRONG_SIZE.into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| "无法读取图片文件。")?;
    if bytes.len() != size {
        return Err(WRONG_SIZE.into());
    }
    let pic = picture::Picture::new(parent, &bytes).ok_or("图片格式不支持或尺寸超出限制。")?;
    confluence::verify_picture(shard, &pic, job)?;
    Ok(pic)
}

// The webview may supply a document ID and optional file contents. The source,
// account, attachment ID and destination always come from this workspace.
async fn recover_picture(
    root: &Path,
    index: &mut Index,
    id: &str,
    file: Option<(String, String)>,
    active: impl Fn() -> Result<()>,
) -> Result<String> {
    active()?;
    if file.is_none() {
        if let Some(uri) = index.image(id)? {
            return Ok(uri);
        }
    }
    let status = Status::read(root)?;
    if status.running || JOBS.lock().unwrap_or_else(|e| e.into_inner()).contains_key(root) {
        return Err(IMAGE_BUSY.into());
    }
    let shard = index.recoverable(id)?;
    if let Some(parent) = shard.preview_parent() {
        index.verify_parent(&shard, &parent)?;
    }
    let job = Job::new(status.clone());
    let online = file.is_none();
    let pic = match file {
        Some((name, data)) => import_picture(&shard, &name, &data, &job)?,
        None => {
            let source = resolve(root, None)?;
            confluence::restore_image(&source, &shard, index, &job).await?
        }
    };

    // No locks are held during downloads or OCR. Re-check permissions and the
    // active binding after waiting, then serialize only the local commit.
    active()?;
    let jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if jobs.contains_key(root) {
        return Err(IMAGE_BUSY.into());
    }
    let _lock = knowledge_lock(root)?;
    let now = Status::read(root)?;
    if now.source_id() != status.source_id() || now.bound != status.bound || (online && !now.bound) {
        return Err("知识源已切换，请重新打开附件。".into());
    }
    let current = index.recoverable(id)?;
    if current.version != shard.version
        || current.title != shard.title
        || current.url != shard.url
        || current.image_size() != shard.image_size()
    {
        return Err("附件已变更，请重新打开。".into());
    }
    index.verify_parent(&current, &pic.parent)?;
    if let Some(uri) = index.image(id)? {
        return Ok(uri);
    }
    index.add_picture(id, &shard.source, &shard.version, pic)?;
    index.image(id)?.ok_or_else(|| "原图保存后无法读取。".into())
}

fn knowledge_lock(root: &Path) -> Result<fs::File> {
    let mut lock = fs::OpenOptions::new();
    lock.write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        lock.share_mode(0);
    }
    lock.open(root.join("knowledge-local.lock")).map_err(|_| "此空间已有知识学习任务，稍后重试。".into())
}

// Desktop commands
use super::ai_space::{check_window, workspace_dir};
use dbx_core::connection::AppState;
use tauri::{State, WebviewWindow};

static INDEXED: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub(super) fn invalidate_index(workspace: &str) {
    INDEXED.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| p.file_name().is_some_and(|n| n != workspace));
}

fn open_index(root: &Path) -> Result<Index> {
    let mut ready = INDEXED.lock().unwrap_or_else(|e| e.into_inner());
    let mut index = Index::open(root)?;
    if !ready.contains(root) {
        index.refresh()?;
        ready.insert(root.to_owned());
    }
    Ok(index)
}

async fn local<T: Send + 'static>(op: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(op).await.map_err(|_| IO.to_string())?
}

#[tauri::command]
pub async fn ai_knowledge_status(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
) -> Result<Status> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    if let Some(job) = JOBS.lock().unwrap_or_else(|e| e.into_inner()).get(&root) {
        return Ok(job.snapshot());
    }
    let result = local(move || {
        let mut s = Status::read(&root)?;
        s.counts(&open_index(&root)?)?;
        Ok(s)
    })
    .await?;
    workspace_dir(&state, &workspace)?;
    Ok(result)
}

#[tauri::command]
pub async fn ai_knowledge_start(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    source: Option<Source>,
    ocr: Option<bool>,
) -> Result<Status> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    if ocr.unwrap_or(false) && source.is_some() {
        return Err("请先完成知识源绑定。".into());
    }
    let source = resolve(&root, source)?;
    let mut job = Job::new(Status::read(&root)?);
    job.ocr = ocr.unwrap_or(false);
    if scope::limited(&source.url) {
        job.update(|s| {
            s.product_only = true;
            s.check_references = true;
        });
    }
    let start = job.snapshot();
    {
        let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.contains_key(&root) {
            return Err("已在学习此知识源。".into());
        }
        jobs.insert(root.clone(), job.clone());
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let dir = root.clone();
        let task = job.clone();
        let _ = local(move || {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| IO)?;
            runtime.block_on(task.run(&dir, &source, || workspace_dir(&state, &workspace).map(|_| ())))
        })
        .await;
        JOBS.lock().unwrap_or_else(|e| e.into_inner()).remove(&root);
    });
    Ok(start)
}

#[tauri::command]
pub async fn ai_knowledge_cancel(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
) -> Result<Status> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    if let Some(job) = JOBS.lock().unwrap_or_else(|e| e.into_inner()).get(&root) {
        job.token.cancel();
        job.update(|s| s.phase = "正在停止".into());
        return Ok(job.snapshot());
    }
    Status::read(&root)
}

#[tauri::command]
pub async fn ai_knowledge_unbind(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
) -> Result<Status> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    let jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if jobs.contains_key(&root) {
        return Err("请先停止当前学习任务。".into());
    }
    let mut s = Status::read(&root)?;
    if s.running {
        return Err("请先停止当前学习任务。".into());
    }
    forget(&root, &s)?;
    s.product_only |= scope::limited(&s.url);
    s.last_source = s.source_id();
    s.bound = false;
    s.username.clear();
    s.url.clear();
    s.error = None;
    s.phase = "已解除绑定".into();
    s.persist(&root)?;
    Ok(s)
}

#[tauri::command]
pub async fn ai_knowledge_visible(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    references: Vec<Reference>,
) -> Result<Vec<bool>> {
    check_window(&window)?;
    if references.len() > 128 {
        return Err("单次引用数量过多。".into());
    }
    let root = workspace_dir(&state, &workspace)?;
    let matches = local(move || {
        let index = open_index(&root)?;
        references.iter().map(|r| index.visible(r.id.as_deref(), r.url.as_deref())).collect::<Result<Vec<_>>>()
    })
    .await?;
    workspace_dir(&state, &workspace)?;
    Ok(matches)
}

#[tauri::command]
pub async fn ai_knowledge_read(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    id: Option<String>,
    url: Option<String>,
) -> Result<Option<index::Reading>> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    let doc = local(move || open_index(&root)?.read_document(id.as_deref(), url.as_deref())).await?;
    workspace_dir(&state, &workspace)?;
    Ok(doc)
}

#[tauri::command]
pub async fn ai_knowledge_image(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    id: String,
) -> Result<Option<String>> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    let data = local(move || open_index(&root)?.image(&id)).await?;
    workspace_dir(&state, &workspace)?;
    Ok(data)
}

async fn load_original(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    id: String,
    file: Option<(String, String)>,
) -> Result<String> {
    static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    let _permit = DOWNLOADS.acquire().await.map_err(|_| IO)?;
    let handle = state.inner().clone();
    let owner = workspace.clone();
    let image = local(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| IO)?;
        let mut index = open_index(&root)?;
        runtime.block_on(recover_picture(&root, &mut index, &id, file, || {
            if workspace_dir(&handle, &owner)? != root {
                return Err(IO.into());
            }
            Ok(())
        }))
    })
    .await?;
    workspace_dir(&state, &workspace)?;
    Ok(image)
}

#[tauri::command]
pub async fn ai_knowledge_restore_image(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    id: String,
) -> Result<String> {
    load_original(window, state, workspace, id, None).await
}

#[tauri::command]
pub async fn ai_knowledge_import_image(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    id: String,
    name: String,
    data: String,
) -> Result<String> {
    load_original(window, state, workspace, id, Some((name, data))).await
}

#[tauri::command]
pub async fn ai_knowledge_search(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    workspace: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<Hit>> {
    check_window(&window)?;
    let root = workspace_dir(&state, &workspace)?;
    let hits = local(move || open_index(&root)?.search(&query, limit.unwrap_or(5))).await?;
    workspace_dir(&state, &workspace)?;
    Ok(hits)
}
