//! Content-addressed immutable batches. Only an ETag-guarded index publishes a
//! new version. A failed upload can safely resume without a partial cloud view.
use super::super::ai_knowledge;
use super::*;
use dbx_core::cloud_sync::WebDavConfig;
use reqwest::{header, Method, StatusCode};
use std::collections::BTreeMap;

const BATCH: usize = 4 * 1024 * 1024;
const MAX_PACK: usize = MAX_DOC + 4;
const MAX_SHARD: usize = ai_knowledge::MAX_SHARD;
const CONCURRENT: &str = "同步期间内容发生变化，已保留本地文件，将重新比较。";
const NETWORK: &str = "连接 Nextcloud 失败，待同步变更已保留。";
const NO_INDEX: &str = "云端版本索引丢失，已停止同步以保护本地数据。";

struct Dav {
    http: reqwest::Client,
    config: WebDavConfig,
    path: String,
}

impl Dav {
    fn new(config: WebDavConfig, workspace: &str) -> Result<Self, String> {
        if !workspace.starts_with("user-") || !is_hash(&workspace[5..]) {
            return Err(INVALID.into());
        }
        Ok(Self { http: account::client()?, config, path: format!("MilierX/ai-workspace/{workspace}") })
    }

    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.config.endpoint))
            .basic_auth(self.config.username.as_deref().unwrap_or_default(), self.config.password.as_deref())
    }

    async fn ensure(&self) -> Result<(), String> {
        let method = Method::from_bytes(b"MKCOL").expect("WebDAV method");
        for folder in ["MilierX", "MilierX/ai-workspace", &self.path] {
            let response = self.request(method.clone(), folder).send().await.map_err(|_| NETWORK)?;
            if !response.status().is_success() && response.status() != StatusCode::METHOD_NOT_ALLOWED {
                return Err("无法创建 Nextcloud 个人目录，请检查写权限。".into());
            }
        }
        Ok(())
    }

    async fn remote(&self, root: &Path, workspace: &str, ledger: &Ledger) -> Result<(Index, Option<String>), String> {
        let mut req = self.request(Method::GET, &format!("{}/index.json", self.path));
        if let Some(etag) = ledger.etag.as_ref().filter(|s| strong(s)) {
            req = req.header(header::IF_NONE_MATCH, etag);
        }
        let response = req.send().await.map_err(|_| NETWORK)?;
        match response.status() {
            StatusCode::NOT_MODIFIED if ledger.etag.is_some() => Ok((ledger.base.clone(), ledger.etag.clone())),
            StatusCode::NOT_FOUND if ledger.base.is_empty() && !root.join("published").exists() => {
                Ok((Index::new(), None))
            }
            StatusCode::NOT_FOUND => Err(NO_INDEX.into()),
            StatusCode::OK => {
                let etag = revision(&response)?;
                let manifest: Manifest =
                    serde_json::from_slice(&account::response_bytes(response, MAX_META).await?).map_err(|_| INVALID)?;
                if manifest.schema != 1
                    || manifest.workspace != workspace
                    || !manifest.items.iter().all(|(id, item)| item.valid(id))
                {
                    return Err(INVALID.into());
                }
                if !ledger.base.keys().all(|id| manifest.items.contains_key(id)) {
                    return Err(NO_INDEX.into());
                }
                Ok((manifest.items, Some(etag)))
            }
            _ => Err(NETWORK.into()),
        }
    }

    async fn publish(&self, workspace: &str, items: &Index, prev: Option<&str>) -> Result<String, String> {
        let data = serde_json::to_vec(&Manifest { schema: 1, workspace: workspace.to_owned(), items: items.clone() })
            .map_err(|_| INVALID)?;
        if data.len() > MAX_META {
            return Err("个人空间版本索引超过 48 MiB。".into());
        }
        let route = format!("{}/index.json", self.path);
        let mut req = self.request(Method::PUT, &route).header(header::CONTENT_TYPE, "application/json");
        req = match prev {
            Some(tag) if strong(tag) => req.header(header::IF_MATCH, tag),
            None => req.header(header::IF_NONE_MATCH, "*"),
            _ => return Err(INVALID.into()),
        };
        let response = req.body(data.clone()).send().await.map_err(|_| NETWORK)?;
        if response.status() == StatusCode::PRECONDITION_FAILED {
            return Err(CONCURRENT.into());
        }
        if !response.status().is_success() {
            return Err(NETWORK.into());
        }
        if let Ok(tag) = revision(&response) {
            return Ok(tag);
        }
        let verify = self.request(Method::GET, &route).send().await.map_err(|_| NETWORK)?;
        if verify.status() != StatusCode::OK {
            return Err(NETWORK.into());
        }
        let tag = revision(&verify)?;
        if account::response_bytes(verify, MAX_META).await? != data {
            return Err(CONCURRENT.into());
        }
        Ok(tag)
    }

    async fn fetch(&self, sha: &str) -> Result<Vec<u8>, String> {
        if !is_hash(sha) {
            return Err(INVALID.into());
        }
        let response =
            self.request(Method::GET, &format!("{}/{sha}.bin", self.path)).send().await.map_err(|_| NETWORK)?;
        if response.status() != StatusCode::OK {
            return Err(NETWORK.into());
        }
        let bytes = account::response_bytes(response, MAX_PACK).await?;
        if digest(&bytes) != sha {
            return Err(INVALID.into());
        }
        Ok(bytes)
    }

    async fn upload(&self, bytes: Vec<u8>) -> Result<String, String> {
        let sha = digest(&bytes);
        let response = self
            .request(Method::PUT, &format!("{}/{sha}.bin", self.path))
            .header(header::IF_NONE_MATCH, "*")
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .map_err(|_| NETWORK)?;
        match response.status() {
            status if status.is_success() => {}
            StatusCode::PRECONDITION_FAILED => {
                self.fetch(&sha).await?;
            }
            _ => return Err("Nextcloud 写入失败，请检查权限和剩余空间。".into()),
        }
        Ok(sha)
    }
}

fn strong(s: &str) -> bool {
    s.len() <= 512
        && s.strip_prefix('"')
            .and_then(|t| t.strip_suffix('"'))
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_graphic() && b != b'"'))
}

fn revision(response: &reqwest::Response) -> Result<String, String> {
    response
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .filter(|s| strong(s))
        .map(str::to_owned)
        .ok_or_else(|| "Nextcloud 未返回有效的强 ETag，已停止覆盖。".to_string())
}

fn is_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Item {
    kind: String,
    hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pack: String,
}
impl Item {
    fn valid(&self, id: &str) -> bool {
        let kb = id.strip_prefix("kb-");
        valid_id(id)
            && valid_id(&self.kind)
            && kb.is_none_or(|key| is_hash(key) && self.kind == "knowledge")
            && ((is_hash(&self.hash) && is_hash(&self.pack))
                || (kb.is_some() && self.hash.is_empty() && self.pack.is_empty()))
    }
}

type Index = BTreeMap<String, Item>;

#[derive(Serialize, Deserialize)]
struct Manifest {
    schema: u8,
    workspace: String,
    items: Index,
}

#[derive(Serialize, Deserialize, Default)]
struct Ledger {
    etag: Option<String>,
    base: Index,
    // Local-only. A filtered cloud item is still present in the remote index.
    #[serde(default)]
    hidden: BTreeSet<String>,
    #[serde(default)]
    scope: u32,
}

// Bump when the knowledge visibility policy changes to recheck old snapshots.
const KNOWLEDGE_SCOPE: u32 = 2;

#[derive(Serialize, Deserialize, PartialEq, Clone)]
struct Piece {
    doc: String,
    version: String,
    parts: u64,
}

#[derive(Serialize, Deserialize, PartialEq, Clone)]
struct Stamp {
    size: u64,
    modified: u128,
    hash: String,
    #[serde(default)]
    hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    piece: Option<Piece>,
    #[serde(default)]
    incomplete: bool,
}

fn location(root: &Path, id: &str) -> PathBuf {
    match id.strip_prefix("kb-") {
        Some(key) => root.join("knowledge").join(format!("{key}.json")),
        None => doc_path(root, id),
    }
}

fn validate_visible(id: &str, kind: &str, bytes: &[u8]) -> Result<(bool, Option<Piece>), String> {
    if let Some(key) = id.strip_prefix("kb-") {
        if kind != "knowledge" || !is_hash(key) || bytes.len() > MAX_SHARD {
            return Err(INVALID.into());
        }
        let json = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
        if !ai_knowledge::validate_knowledge(key, &json) {
            return Err(INVALID.into());
        }
        let parts = json["parts"].as_u64().ok_or(INVALID)?;
        let piece = (parts > 1 && ai_knowledge::scope::limited(json["url"].as_str().ok_or(INVALID)?)).then(|| Piece {
            doc: digest(
                format!(
                    "{}:{}:{}",
                    json["source"].as_str().unwrap_or_default(),
                    json["kind"].as_str().unwrap_or_default(),
                    json["contentId"].as_str().unwrap_or_default()
                )
                .as_bytes(),
            ),
            version: json["version"].as_str().unwrap_or_default().to_string(),
            parts,
        });
        return Ok((ai_knowledge::knowledge_visible(&json), piece));
    }
    let doc: Document = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    doc.validate()?;
    if doc.id != id || doc.kind != kind {
        return Err(INVALID.into());
    }
    Ok((true, None))
}

// The local knowledge cache can hold many thousands of files. Enumerate file
// metadata once and read only new/changed shards, one shard at a time.
fn scan(dir: &Path, ledger: &Ledger) -> Result<(Index, BTreeSet<String>), String> {
    let base = &ledger.base;
    let mut hidden = if ledger.scope == KNOWLEDGE_SCOPE { ledger.hidden.clone() } else { BTreeSet::new() };
    let mut local = Index::new();
    let docs = dir.join("documents");
    ensure_dir(&docs)?;
    for entry in fs::read_dir(docs).map_err(|_| IO)? {
        let path = entry.map_err(|_| IO)?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let buf = read_bytes(&path, MAX_DOC)?.ok_or(CONCURRENT)?;
        let doc: Document = serde_json::from_slice(&buf).map_err(|_| INVALID)?;
        doc.validate()?;
        if doc_path(dir, &doc.id) != path {
            return Err(INVALID.into());
        }
        local.insert(doc.id, Item { kind: doc.kind, hash: digest(&buf), ..Item::default() });
    }
    let folder = dir.join("knowledge");
    if !folder.exists()
        && base.iter().any(|(id, row)| id.starts_with("kb-") && !row.hash.is_empty() && !ledger.hidden.contains(id))
    {
        return Err(IO.into());
    }
    ensure_dir(&folder)?;
    let stamp_path = dir.join("shards.json");
    let previous: BTreeMap<String, Stamp> =
        if ledger.scope == KNOWLEDGE_SCOPE { read_or_default(&stamp_path)? } else { BTreeMap::new() };
    let mut stamps = BTreeMap::new();
    let mut groups = BTreeMap::new();
    for entry in fs::read_dir(folder).map_err(|_| IO)? {
        let entry = entry.map_err(|_| IO)?;
        let file = entry.file_name();
        let Some(key) = file.to_str().and_then(|v| v.strip_suffix(".json")).filter(|s| is_hash(s)) else {
            continue;
        };
        let id = format!("kb-{key}");
        let m = entry.metadata().map_err(|_| IO)?;
        if !m.is_file() || m.len() > MAX_SHARD as u64 {
            return Err(INVALID.into());
        }
        let modified =
            m.modified().ok().and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |v| v.as_nanos());
        let stamp = match previous
            .get(key)
            .filter(|s| s.modified == modified && modified != 0 && s.size == m.len() && is_hash(&s.hash))
        {
            Some(stamp) => stamp.clone(),
            None => {
                let data = read_bytes(&entry.path(), MAX_SHARD)?.ok_or(CONCURRENT)?;
                let (visible, piece) = validate_visible(&id, "knowledge", &data)?;
                Stamp { modified, size: m.len(), hash: digest(&data), hidden: !visible, piece, incomplete: false }
            }
        };
        // Validation binds the filename to the document and part number, so
        // matching the count also proves each distinct part is present.
        if let Some(piece) = &stamp.piece {
            let (first, count, valid) = groups.entry(piece.doc.clone()).or_insert_with(|| (piece.clone(), 0u64, true));
            *count += 1;
            *valid &= !stamp.hidden && first == piece;
        }
        stamps.insert(key.to_string(), stamp);
    }
    // An absent sibling of an incomplete document is not a user deletion.
    for (doc, (first, count, valid)) in &groups {
        if !valid || *count != first.parts {
            for part in 0..first.parts {
                let key = digest(format!("{doc}:{part}").as_bytes());
                let id = format!("kb-{key}");
                if base.contains_key(&id) {
                    hidden.insert(id);
                }
            }
        }
    }
    for (key, stamp) in &mut stamps {
        let id = format!("kb-{key}");
        stamp.incomplete = stamp.piece.as_ref().is_some_and(|piece| {
            let (_, count, valid) = &groups[&piece.doc];
            !valid || *count != piece.parts
        });
        local.insert(id.clone(), Item { kind: "knowledge".into(), hash: stamp.hash.clone(), ..Item::default() });
        if stamp.hidden || stamp.incomplete {
            hidden.insert(id);
        } else if previous.get(key).is_none_or(|old| old.hidden || old.incomplete || old.hash != stamp.hash) {
            // An old client may have published an out-of-scope revision of
            // this ID. Don't publish an unchanged local copy over it.
            hidden.remove(&id);
        }
    }
    if stamps != previous || (ledger.scope != KNOWLEDGE_SCOPE && stamp_path.exists()) {
        write_json(&stamp_path, &stamps)?;
    }
    for id in base.keys().filter(|id| id.starts_with("kb-")) {
        if !ledger.hidden.contains(id) {
            local.entry(id.to_owned()).or_insert_with(|| Item { kind: "knowledge".into(), ..Item::default() });
        }
    }
    Ok((local, hidden))
}

#[derive(Default)]
struct Plan {
    pushes: Vec<String>,
    pulls: BTreeMap<String, Vec<String>>,
    conflicts: Vec<Conflict>,
}

fn plan(
    base: &Index,
    local: &Index,
    cloud: &Index,
    hidden: &BTreeSet<String>,
    choices: Vec<Resolution>,
) -> Result<Plan, String> {
    let mut p = Plan::default();
    let mut choices: BTreeMap<_, _> = choices.into_iter().map(|r| (r.id, (r.version, r.choice))).collect();
    for id in local.keys().chain(cloud.keys().filter(|id| !local.contains_key(*id))) {
        let old = base.get(id).map(|v| &v.hash);
        let remote = cloud.get(id).map(|v| &v.hash);
        let disk = local.get(id).map(|v| &v.hash);
        let kind = &cloud.get(id).or_else(|| local.get(id)).ok_or(INVALID)?.kind;
        if local.get(id).is_some_and(|v| v.kind != *kind) || base.get(id).is_some_and(|v| v.kind != *kind) {
            return Err(INVALID.into());
        }
        if disk == remote || (disk.is_none() && remote.is_some_and(|s| s.is_empty())) {
            continue;
        }
        let choose_local = if id.starts_with("kb-") && hidden.contains(id) {
            // Recheck a changed remote version in case it has entered scope.
            if old == remote || remote.is_none_or(|hash| hash.is_empty()) {
                continue;
            }
            false
        } else if disk.is_none() || old == disk {
            false
        } else if remote.is_none() || old == remote {
            true
        } else {
            let version = digest(format!("{id}:{disk:?}:{remote:?}").as_bytes());
            match choices.remove(id).filter(|(v, _)| v == &version) {
                Some((_, Choice::Local)) => true,
                Some((_, Choice::Cloud)) => false,
                None => {
                    p.conflicts.push(Conflict { id: id.clone(), kind: kind.clone(), version });
                    continue;
                }
            }
        };
        if choose_local {
            p.pushes.push(id.clone());
        } else if let Some(row) = cloud.get(id) {
            p.pulls.entry(row.pack.clone()).or_default().push(id.clone());
        }
    }
    Ok(p)
}

fn unpack(mut bytes: &[u8]) -> Result<BTreeMap<String, &[u8]>, String> {
    let mut map = BTreeMap::new();
    while !bytes.is_empty() {
        let size = u32::from_be_bytes(bytes.get(..4).ok_or(INVALID)?.try_into().map_err(|_| INVALID)?) as usize;
        if size == 0 || size > MAX_DOC {
            return Err(INVALID.into());
        }
        let item = bytes.get(4..4 + size).ok_or(INVALID)?;
        map.insert(digest(item), item);
        bytes = &bytes[4 + size..];
    }
    Ok(map)
}

fn apply(dir: &Path, id: &str, prev: Option<&Item>, row: &Item, data: Option<&[u8]>) -> Result<bool, String> {
    let path = location(dir, id);
    if !row.valid(id) {
        return Err(INVALID.into());
    }
    let current = read_bytes(&path, MAX_DOC)?.map(|v| digest(&v)).unwrap_or_default();
    if current != prev.map(|v| v.hash.as_str()).unwrap_or_default() {
        return Err(CONCURRENT.into());
    }
    if row.hash.is_empty() {
        if !current.is_empty() {
            fs::remove_file(path).map_err(|_| IO)?;
        }
    } else {
        let bytes = data.ok_or(INVALID)?;
        if digest(bytes) != row.hash {
            return Err(INVALID.into());
        }
        if !validate_visible(id, &row.kind, bytes)?.0 {
            return Ok(false);
        }
        replace(&path, bytes)?;
    }
    Ok(true)
}

pub(super) struct Summary {
    pub up: usize,
    pub down: usize,
    pub conflicts: Vec<Conflict>,
}

pub(super) async fn run(
    state: &AppState,
    dir: &Path,
    session: &account::Session,
    choices: Vec<Resolution>,
) -> Result<Summary, String> {
    let dav = Dav::new(account::refresh(state, session).await?, &session.workspace)?;
    reconcile(dir, &session.workspace, &dav, choices, || session.still_current(state)).await
}

async fn reconcile(
    dir: &Path,
    workspace: &str,
    dav: &Dav,
    choices: Vec<Resolution>,
    ensure: impl Fn() -> Result<(), String>,
) -> Result<Summary, String> {
    let ledger_path = dir.join("versions.json");
    let ledger: Ledger = read_or_default(&ledger_path)?;
    let (mut cloud, etag) = dav.remote(dir, workspace, &ledger).await?;
    ensure()?;
    let here = dir.to_owned();
    let (mut ledger, local, mut hidden) = tokio::task::spawn_blocking(move || {
        let (local, hidden) = scan(&here, &ledger)?;
        Ok::<_, String>((ledger, local, hidden))
    })
    .await
    .map_err(|_| IO)??;
    let change = plan(&ledger.base, &local, &cloud, &hidden, choices)?;
    let mut down = 0;
    for (pack, ids) in change.pulls {
        ensure()?;
        let raw = if pack.is_empty() { vec![] } else { dav.fetch(&pack).await? };
        let data = unpack(&raw)?;
        let _guard = LOCAL_IO.lock().await;
        ensure()?;
        for id in ids {
            let row = cloud.get(&id).ok_or(INVALID)?;
            if !apply(dir, &id, local.get(&id), row, data.get(&row.hash).copied())? {
                hidden.insert(id);
                continue;
            }
            hidden.remove(&id);
            if id.starts_with("kb-") {
                ai_knowledge::invalidate_index(workspace);
            }
            down += 1;
        }
    }
    let mut revision = etag;
    if !change.pushes.is_empty() {
        ensure()?;
        if revision.is_none() {
            dav.ensure().await?;
        }
        let mut remaining = change.pushes.iter().peekable();
        while remaining.peek().is_some() {
            let mut batch = Vec::new();
            let mut members = vec![];
            while let Some(&id) = remaining.peek() {
                let item = local.get(id).ok_or(INVALID)?;
                if item.hash.is_empty() {
                    cloud.insert(id.clone(), item.clone());
                    remaining.next();
                    continue;
                }
                let bytes = read_bytes(&location(dir, id), MAX_DOC)?.ok_or(CONCURRENT)?;
                if !batch.is_empty() && batch.len() + bytes.len() + 4 > BATCH {
                    break;
                }
                if digest(&bytes) != item.hash {
                    return Err(CONCURRENT.into());
                }
                if !validate_visible(id, &item.kind, &bytes)?.0 {
                    return Err(CONCURRENT.into());
                }
                batch.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                batch.extend_from_slice(&bytes);
                members.push(id);
                remaining.next();
            }
            if !batch.is_empty() {
                ensure()?;
                let pack = dav.upload(batch).await?;
                for id in members {
                    let mut row = local.get(id).ok_or(INVALID)?.clone();
                    row.pack.clone_from(&pack);
                    cloud.insert(id.clone(), row);
                }
            }
        }
        ensure()?;
        revision = Some(dav.publish(workspace, &cloud, revision.as_deref()).await?);
    }
    ensure()?;
    if revision.is_some() && !dir.join("published").exists() {
        replace(&dir.join("published"), b"1")?;
    }
    // Never advance a conflict's base until the exact pair shown to the user is resolved.
    for c in &change.conflicts {
        if let Some(before) = ledger.base.get(&c.id) {
            cloud.insert(c.id.clone(), before.clone());
        } else {
            cloud.remove(&c.id);
        }
    }
    if !change.conflicts.is_empty() {
        revision = None;
    }
    hidden.retain(|id| cloud.contains_key(id));
    if ledger.scope != KNOWLEDGE_SCOPE
        || ledger.hidden != hidden
        || ledger.etag != revision
        || !change.conflicts.is_empty()
        || !change.pushes.is_empty()
        || down > 0
    {
        ledger.scope = KNOWLEDGE_SCOPE;
        ledger.hidden = hidden;
        ledger.base = cloud;
        ledger.etag = revision;
        write_json(&ledger_path, &ledger)?;
    }
    Ok(Summary { up: change.pushes.len(), down, conflicts: change.conflicts })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Bytes,
        extract::State as AxumState,
        http::{HeaderMap, Uri},
        response::{IntoResponse, Response},
        Router,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct Cloud {
        files: BTreeMap<String, Vec<u8>>,
        generation: u64,
        writes: usize,
        downloads: usize,
        stale: bool,
        damaged: bool,
    }
    type Server = Arc<Mutex<Cloud>>;

    async fn handle(
        AxumState(server): AxumState<Server>,
        method: Method,
        uri: Uri,
        h: HeaderMap,
        body: Bytes,
    ) -> Response {
        let mut server = server.lock().await;
        let path = uri.path();
        let auth = format!("Basic {}", STANDARD.encode("test:fixture"));
        if !path.starts_with("/cloud/remote.php/dav/files/test/")
            || h.get(header::AUTHORIZATION).is_none_or(|v| v != auth.as_str())
        {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let etag = format!("\"{}\"", server.generation);
        let index = path.ends_with("/index.json");
        match method.as_str() {
            "PROPFIND" => StatusCode::MULTI_STATUS.into_response(),
            "MKCOL" => StatusCode::CREATED.into_response(),
            "GET" => {
                if index
                    && server.files.contains_key(path)
                    && h.get(header::IF_NONE_MATCH).is_some_and(|v| v == etag.as_str())
                {
                    return StatusCode::NOT_MODIFIED.into_response();
                }
                let Some(mut file) = server.files.get(path).cloned() else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                if !index {
                    server.downloads += 1;
                    if server.damaged {
                        file[0] ^= 1;
                    }
                }
                ([(header::ETAG, etag)], file).into_response()
            }
            "PUT" => {
                if server.files.contains_key(path) {
                    if !index || server.stale || h.get(header::IF_MATCH).is_none_or(|v| v != etag.as_str()) {
                        return StatusCode::PRECONDITION_FAILED.into_response();
                    }
                } else if h.get(header::IF_NONE_MATCH).is_none_or(|v| v != "*") {
                    return StatusCode::PRECONDITION_FAILED.into_response();
                }
                server.files.insert(path.into(), body.to_vec());
                if index {
                    server.generation += 1;
                } else {
                    server.writes += 1;
                }
                // No ETag on PUT: a conditional write still needs a byte-exact readback.
                StatusCode::CREATED.into_response()
            }
            _ => StatusCode::BAD_REQUEST.into_response(),
        }
    }

    async fn fixture() -> (Dav, Server, String) {
        let server = Server::default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let host = format!("http://{}/cloud", listener.local_addr().unwrap());
        let router = Router::new().fallback(handle).with_state(server.clone());
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let account = NextcloudAccount { server_url: host, username: "test".into() }.normalize().unwrap();
        let ws = format!("user-{}", digest(b"fixture"));
        let cfg = account.webdav_config(Some("fixture".into())).unwrap();
        let wrong = account.webdav_config(Some("wrong".into())).unwrap();
        assert!(dbx_core::cloud_sync::NextcloudClient::new(wrong).unwrap().test().await.is_err());
        dbx_core::cloud_sync::NextcloudClient::new(account.webdav_config(Some("fixture".into())).unwrap())
            .unwrap()
            .test()
            .await
            .unwrap();
        (Dav::new(cfg, &ws).unwrap(), server, ws)
    }

    fn doc(id: &str, version: i64) -> Document {
        Document {
            id: id.into(),
            kind: "session".into(),
            updated_at: version,
            data: json!({"title":id,"messages":[]}),
            deleted: false,
        }
    }
    fn version(root: &Path) -> i64 {
        load_docs(root, false).unwrap().iter().find(|d| d.id == "a").unwrap().updated_at
    }

    #[tokio::test]
    async fn inherited_binding_revalidates_and_failed_sync_persists_until_retry() {
        let (dav, server, _) = fixture().await;
        let address = dav.config.endpoint.split("/remote.php").next().unwrap();
        let account =
            NextcloudAccount { server_url: address.to_string(), username: "test".into() }.normalize().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("test.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.path().join("plugins"),
            dir.path().join("agents"),
            "test",
        );
        let config = super::super::super::nextcloud_sync::credential_scope(&account).unwrap();
        let bind = || async {
            dbx_core::cloud_sync::save_webdav_password(&state.storage, &config, "fixture").await.unwrap();
        };
        bind().await;
        let login = serde_json::from_value(json!({"mode":"nextcloud","serverUrl":address,"username":"test"})).unwrap();
        account::login(&state, login).await.unwrap();
        let user = active(&state).unwrap().workspace;
        assert!(account::get(&state, &user, "dav").await.unwrap().is_none());
        let root = workspace_dir(&state, &user).unwrap();
        save_docs(&root, &user, vec![doc("a", 1)]).unwrap();
        dbx_core::cloud_sync::forget_webdav_password(&state.storage, &config).await.unwrap();
        let failed = sync_space(&state, user.clone(), vec![]).await.unwrap();
        assert!(failed.error.is_some());
        assert_eq!(failed.pending, 1);
        assert!(read_journal(&root).unwrap().dirty.contains("a"));
        assert_eq!(server.lock().await.generation, 0);
        bind().await;
        let ok = sync_space(&state, user.clone(), vec![]).await.unwrap();
        assert!(ok.error.is_none());
        assert!(ok.last_sync.is_some());
        assert_eq!(ok.pending, 0);
        assert_eq!(ok.logs.len(), 2);
        assert!(read_journal(&root).unwrap().dirty.is_empty());
        assert_eq!(server.lock().await.generation, 1);
        assert!(sync_space(&state, LOCAL.into(), vec![]).await.is_err());
    }

    #[tokio::test]
    async fn two_devices_merge_changes_recheck_conflicts_and_keep_tombstones() {
        let (dav, server, ws) = fixture().await;
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (a, b) = (a.path(), b.path());
        save_docs(a, &ws, vec![doc("a", 1), doc("b", 1)]).unwrap();
        assert_eq!(read_journal(a).unwrap().dirty.len(), 2);
        let sync = |dir, choices| reconcile(dir, &ws, &dav, choices, || Ok(()));
        assert_eq!(sync(a, vec![]).await.unwrap().up, 2);
        assert_eq!(server.lock().await.writes, 1);
        assert_eq!(sync(b, vec![]).await.unwrap().down, 2);
        assert_eq!(sync(b, vec![]).await.unwrap().down, 0);
        assert_eq!(server.lock().await.downloads, 1);
        save_docs(a, &ws, vec![doc("a", 2)]).unwrap();
        save_docs(b, &ws, vec![doc("a", 3), doc("c", 3)]).unwrap();
        sync(a, vec![]).await.unwrap();
        let unresolved = sync(b, vec![]).await.unwrap();
        assert_eq!(unresolved.up, 1);
        assert_eq!(unresolved.conflicts.len(), 1);
        let resolve =
            |r: &Summary, choice| vec![Resolution { id: "a".into(), version: r.conflicts[0].version.clone(), choice }];
        save_docs(a, &ws, vec![doc("a", 4)]).unwrap();
        assert_eq!(sync(a, vec![]).await.unwrap().down, 1);
        let newer = sync(b, resolve(&unresolved, Choice::Local)).await.unwrap();
        assert_eq!(newer.conflicts.len(), 1);
        assert_eq!(version(b), 3);
        assert!(sync(b, resolve(&newer, Choice::Cloud)).await.unwrap().conflicts.is_empty());
        assert_eq!(version(b), 4);
        save_docs(a, &ws, vec![doc("a", 5)]).unwrap();
        let mut gone = doc("b", 6);
        gone.deleted = true;
        save_docs(b, &ws, vec![doc("a", 6), gone]).unwrap();
        sync(a, vec![]).await.unwrap();
        let conflict = sync(b, vec![]).await.unwrap();
        assert_eq!(sync(b, resolve(&conflict, Choice::Local)).await.unwrap().up, 1);
        sync(a, vec![]).await.unwrap();
        assert_eq!(version(a), 6);
        assert_eq!(load_docs(a, false).unwrap().len(), 2);
    }

    #[tokio::test]
    async fn corrupted_download_and_interrupted_publication_never_replace_local_state() {
        let (dav, server, ws) = fixture().await;
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let sync = |dir| reconcile(dir, &ws, &dav, vec![], || Ok(()));
        save_docs(a.path(), &ws, vec![doc("a", 1)]).unwrap();
        sync(a.path()).await.unwrap();
        save_docs(a.path(), &ws, vec![doc("a", 2)]).unwrap();
        server.lock().await.stale = true;
        assert!(sync(a.path()).await.is_err());
        assert_eq!(server.lock().await.generation, 1);
        assert_eq!(version(a.path()), 2);
        server.lock().await.stale = false;
        sync(a.path()).await.unwrap();
        server.lock().await.damaged = true;
        assert!(sync(b.path()).await.is_err());
        assert!(load_docs(b.path(), true).unwrap().is_empty());
        server.lock().await.damaged = false;
        sync(b.path()).await.unwrap();
        assert_eq!(version(b.path()), 2);
        server.lock().await.files.clear();
        assert!(sync(b.path()).await.is_err());
        assert_eq!(version(b.path()), 2);
    }

    #[tokio::test]
    async fn filtered_knowledge_is_neither_uploaded_nor_deleted_and_old_batches_still_sync() {
        let (dav, server, ws) = fixture().await;
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let sync = |dir| reconcile(dir, &ws, &dav, vec![], || Ok(()));
        let shard = |n: &str, title: &str, url: &str| {
            let source = digest(url.as_bytes());
            let key = digest(format!("{}:0", digest(format!("{source}:page:{n}").as_bytes())).as_bytes());
            let data = json!({"schema":1,"source":source,"contentId":n,"title":title,"kind":"page","version":"1","url":url,"part":0,"parts":1,"partial":false,"chunks":[{"text":"test","vector":STANDARD.encode([0u8;256])}]});
            (format!("kb-{key}"), data)
        };
        let site = "http://10.0.0.1:8090/pages/1";
        let (filtered, legacy) = shard("1", "产品介绍项目日报", site);
        let (faq, allowed) = shard("2", "FAQ 产品使用手册", site);
        let (other, outside) = shard("3", "产品介绍项目日报", "https://docs.invalid/page");
        ensure_dir(&a.path().join("knowledge")).unwrap();
        write_json(&location(a.path(), &filtered), &legacy).unwrap();
        // An old, metadata-matching cache has no visibility information.
        let stamp_path = a.path().join("shards.json");
        scan(a.path(), &Ledger::default()).unwrap();
        let mut stamps: Value = read_or_default(&stamp_path).unwrap();
        stamps[&filtered[3..]].as_object_mut().unwrap().remove("hidden");
        write_json(&stamp_path, &stamps).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 0);
        assert_eq!(server.lock().await.writes, 0);
        write_json(&location(a.path(), &faq), &allowed).unwrap();
        write_json(&location(a.path(), &other), &outside).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 2);
        // Simulate an older client publishing a mixed batch before filtering.
        let (mut index, tag) = dav.remote(a.path(), &ws, &Ledger::default()).await.unwrap();
        assert!(!index.contains_key(&filtered));
        let mut bytes = Vec::new();
        let mut add = |data: &[u8]| {
            bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
            bytes.extend_from_slice(data);
            digest(data)
        };
        let hash = add(&serde_json::to_vec(&legacy).unwrap());
        let session = add(&serde_json::to_vec(&doc("a", 1)).unwrap());
        let pack = dav.upload(bytes).await.unwrap();
        index.insert(filtered.clone(), Item { kind: "knowledge".into(), hash, pack: pack.clone() });
        index.insert("a".into(), Item { kind: "session".into(), hash: session, pack });
        dav.publish(&ws, &index, tag.as_deref()).await.unwrap();
        assert_eq!(sync(b.path()).await.unwrap().down, 3);
        assert!(!location(b.path(), &filtered).exists());
        assert!(location(b.path(), &faq).exists());
        assert!(location(b.path(), &other).exists());
        assert_eq!(version(b.path()), 1);
        let downloads = server.lock().await.downloads;
        save_docs(b.path(), &ws, vec![doc("a", 2)]).unwrap();
        assert_eq!(sync(b.path()).await.unwrap().up, 1);
        assert_eq!(server.lock().await.downloads, downloads);
        let (updated, _) = dav.remote(b.path(), &ws, &Ledger::default()).await.unwrap();
        assert_eq!(updated[&filtered].hash, index[&filtered].hash);
        assert_eq!(sync(a.path()).await.unwrap().down, 1);
        assert_eq!(version(a.path()), 2);
        fs::remove_file(location(a.path(), &filtered)).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 0);
        let (_, visible) = shard("1", "FAQ 产品使用手册", site);
        write_json(&location(a.path(), &filtered), &visible).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 1);
        assert_eq!(sync(b.path()).await.unwrap().down, 1);
        assert!(location(b.path(), &filtered).exists());
        fs::remove_file(location(a.path(), &filtered)).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 1);
        assert_eq!(sync(b.path()).await.unwrap().down, 1);
        assert!(!location(b.path(), &filtered).exists());
        write_json(&location(a.path(), &filtered), &visible).unwrap();
        assert_eq!(sync(a.path()).await.unwrap().up, 1);
        assert_eq!(sync(b.path()).await.unwrap().down, 1);
        let (mut next, tag) = dav.remote(a.path(), &ws, &Ledger::default()).await.unwrap();
        next.insert(filtered.clone(), index[&filtered].clone());
        dav.publish(&ws, &next, tag.as_deref()).await.unwrap();
        assert_eq!(sync(a.path()).await.unwrap().down, 0);
        assert_eq!(sync(a.path()).await.unwrap().up, 0);
    }

    #[tokio::test]
    async fn rich_faq_syncs_with_its_png_but_not_weekly_reports_or_disguised_images() {
        // Distinct synthetic 16 x 16 RGB PNGs let us check the actual uploaded
        // batches for the restricted image, not just the published manifest.
        const GUIDE: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNw6VhFEmIY1TCqYfhqAABulHYQp2ubCgAAAABJRU5ErkJggg==";
        const REPORT: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNY5WJMEmIY1TCqYfhqAAAcBSEQig+C0gAAAABJRU5ErkJggg==";
        let (dav, server, ws) = fixture().await;
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let sync = |dir| reconcile(dir, &ws, &dav, vec![], || Ok(()));
        let source = digest(b"rich-faq-fixture");
        let doc_id = |kind: &str, id: &str| digest(format!("{source}:{kind}:{id}").as_bytes());
        let shard_id = |kind: &str, id: &str| format!("kb-{}", digest(format!("{}:0", doc_id(kind, id)).as_bytes()));
        let shard = |kind: &str, id: &str, title: &str, text: &str| {
            json!({
                "schema":1, "source":source, "contentId":id, "kind":kind, "title":title,
                "url":format!("http://10.0.0.1:8090/pages/{id}"), "version":"1",
                "part":0, "parts":1, "partial":false, "chunks":[{"text":text,"vector":STANDARD.encode([0u8;256])}]
            })
        };
        let mut page = shard("page", "3", "FAQ 产品使用手册", "如何切换视图？\n点击按钮。");
        page["blocks"] = json!([
            {"kind":"heading","level":2,"text":"如何切换视图？"},
            {"kind":"image","id":doc_id("attachment", "4"),"alt":"切换视图示意图"},
            {"kind":"paragraph","text":"点击按钮。"}
        ]);
        let picture = |id: &str, owner: &str, data: &str| {
            let mut row = shard("attachment", id, "guide.png", &format!("guide.png\n{owner}\nimage/png"));
            row["picture"] = json!({"parent":doc_id("page", "3"),"data":data});
            row
        };
        let image = picture("4", "FAQ 产品使用手册", GUIDE);
        let weekly = picture("5", "项目工作周报", REPORT);
        let mut denied = shard("page", "6", "FAQ 常见问题", "说明");
        denied["blocks"] = json!([
            {"kind":"paragraph","text":"说明"},
            {"kind":"image","id":doc_id("attachment", "5"),"alt":"工作周报图表"}
        ]);
        let faq_id = shard_id("page", "3");
        let image_id = shard_id("attachment", "4");
        let weekly_id = shard_id("attachment", "5");
        let denied_id = shard_id("page", "6");
        ensure_dir(&a.path().join("knowledge")).unwrap();
        for (id, value) in [(&faq_id, &page), (&image_id, &image), (&weekly_id, &weekly), (&denied_id, &denied)] {
            write_json(&location(a.path(), id), value).unwrap();
        }
        let fake = picture("7", "FAQ 产品使用手册", &STANDARD.encode(b"<svg width='16' height='16'/>"));
        let fake_path = location(a.path(), &shard_id("attachment", "7"));
        write_json(&fake_path, &fake).unwrap();
        assert!(sync(a.path()).await.is_err());
        assert!(server.lock().await.files.is_empty());
        fs::remove_file(fake_path).unwrap();

        assert_eq!(sync(a.path()).await.unwrap().up, 2);
        let (manifest, _) = dav.remote(a.path(), &ws, &Ledger::default()).await.unwrap();
        assert_eq!(manifest.len(), 2);
        assert!(manifest.contains_key(&faq_id) && manifest.contains_key(&image_id));
        for bytes in server.lock().await.files.values() {
            let body = String::from_utf8_lossy(bytes);
            assert!(!body.contains(REPORT) && !body.contains("周报"));
        }
        assert_eq!(sync(b.path()).await.unwrap().down, 2);
        for (id, value) in [(&faq_id, &page), (&image_id, &image)] {
            let copy: Value = read_or_default(&location(b.path(), id)).unwrap();
            assert_eq!(&copy, value);
        }
        assert!(!location(b.path(), &weekly_id).exists());
        assert!(!location(b.path(), &denied_id).exists());
        assert!(!location(b.path(), &shard_id("attachment", "7")).exists());
        assert_eq!(sync(b.path()).await.unwrap().up, 0);
        assert_eq!(server.lock().await.generation, 1);
    }

    #[tokio::test]
    async fn scoped_attachment_requires_all_parts_of_one_approved_revision() {
        let (dav, server, ws) = fixture().await;
        let a = tempfile::tempdir().unwrap();
        let dir = a.path();
        let source = digest(b"fixture-site");
        let doc = digest(format!("{source}:attachment:1").as_bytes());
        let file = |part| location(dir, &format!("kb-{}", digest(format!("{doc}:{part}").as_bytes())));
        let save = |part, version: &str, text: &str| {
            let data = json!({
                "schema":1, "source":source, "contentId":"1", "title":"manual.pdf", "kind":"attachment",
                "url":"http://10.0.0.1:8090/pages/1", "version":version, "part":part, "parts":2,
                "partial":false, "chunks":[{"text":text,"vector":STANDARD.encode([0u8;256])}]
            });
            write_json(&file(part), &data).unwrap();
        };
        let sync = || reconcile(dir, &ws, &dav, vec![], || Ok(()));
        ensure_dir(&dir.join("knowledge")).unwrap();
        save(1, "1", "第二片");
        assert_eq!(sync().await.unwrap().up, 0);
        save(0, "1", "manual.pdf\n业务流程");
        assert_eq!(sync().await.unwrap().up, 0);
        save(0, "2", "manual.pdf\n产品使用手册");
        assert_eq!(sync().await.unwrap().up, 0);
        save(1, "2", "项目日报内容");
        assert_eq!(sync().await.unwrap().up, 0);
        assert_eq!(server.lock().await.writes, 0);
        save(1, "2", "后续步骤");
        assert_eq!(sync().await.unwrap().up, 2);
        fs::remove_file(file(0)).unwrap();
        assert_eq!(sync().await.unwrap().up, 0);
        assert_eq!(server.lock().await.generation, 1);
    }

    #[tokio::test]
    async fn only_valid_knowledge_shards_sync_and_are_removed_after_deletion() {
        let (dav, server, ws) = fixture().await;
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let source = digest(b"source");
        let key = digest(format!("{}:0", digest(format!("{source}:page:1").as_bytes())).as_bytes());
        let data = json!({"schema":1,"source":source,"contentId":"1","title":"Fixture","kind":"page","version":"1","url":"https://docs.invalid/page","part":0,"parts":1,"partial":false,"chunks":[{"text":"test","vector":STANDARD.encode([0u8;256])}]});
        let file = |dir: &Path| dir.join("knowledge").join(format!("{key}.json"));
        let sync = |dir| reconcile(dir, &ws, &dav, vec![], || Ok(()));
        ensure_dir(&a.path().join("knowledge")).unwrap();
        write_json(&a.path().join("binding.json"), &json!({"token":"never-upload"})).unwrap();
        write_json(&file(a.path()), &data).unwrap();
        sync(a.path()).await.unwrap();
        sync(b.path()).await.unwrap();
        assert_eq!(fs::read(file(a.path())).unwrap(), fs::read(file(b.path())).unwrap());
        assert!(!b.path().join("binding.json").exists());
        assert!(server.lock().await.files.values().all(|b| !String::from_utf8_lossy(b).contains("never-upload")));
        fs::remove_file(file(a.path())).unwrap();
        sync(a.path()).await.unwrap();
        sync(b.path()).await.unwrap();
        assert!(!file(b.path()).exists());
        write_json(&file(a.path()), &json!({"unvalidated":true})).unwrap();
        assert!(sync(a.path()).await.is_err());
    }
    #[test]
    fn rejects_weak_revisions_and_untrusted_batch_paths() {
        assert!(!strong("W/\"v1\""));
        assert!(!strong("*"));
        assert!(strong("\"v1\""));
        assert!(!Item { hash: digest(b"ok"), pack: "../../other".into(), kind: "prompt".into() }.valid("id"));
        assert!(!Item { hash: digest(b"ok"), pack: digest(b"ok"), kind: "knowledge".into() }.valid("kb-../src"));
        assert!(unpack(&[0, 0, 0, 8, 1]).is_err());
    }
}
