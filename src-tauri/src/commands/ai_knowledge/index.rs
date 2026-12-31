use super::{
    atomic, hash, picture,
    rich::{self, Block},
    scope, text, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Shard {
    pub schema: u8,
    pub source: String,
    pub content_id: String,
    pub kind: String,
    pub title: String,
    pub url: String,
    pub version: String,
    pub part: u32,
    pub parts: u32,
    pub partial: bool,
    pub chunks: Vec<text::Chunk>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<Block>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<picture::Picture>,
}
pub(super) fn doc_key(source: &str, kind: &str, id: &str) -> String {
    hash(format!("{source}:{kind}:{id}"))
}
fn file_key(doc: &str, part: u32) -> String {
    hash(format!("{doc}:{part}"))
}
fn valid_file_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
// Legacy Confluence previews carry both IDs. Titles alone are not unique.
fn preview_parent(url: &str, source: &str, name: &str, doc: &str) -> Option<String> {
    let url = reqwest::Url::parse(url).ok()?;
    let mut previews = url.query_pairs().filter(|(key, _)| key == "preview");
    let (_, path) = previews.next()?;
    if previews.next().is_some() || name.contains(['/', '\\']) || !picture::candidate(name) {
        return None;
    }
    let mut parts = path.strip_prefix('/')?.split('/');
    let (owner, id) = (parts.next()?, parts.next()?);
    if parts.next()? != name
        || parts.next().is_some()
        || [owner, id].iter().any(|v| v.is_empty() || v.len() > 128 || !v.bytes().all(|b| b.is_ascii_digit()))
        || doc_key(source, "attachment", id) != doc
    {
        return None;
    }
    Some(doc_key(source, "page", owner))
}
impl Shard {
    pub fn preview_parent(&self) -> Option<String> {
        if self.kind != "attachment" || self.part != 0 {
            return None;
        }
        preview_parent(&self.url, &self.source, &self.title, &self.doc())
    }

    pub fn image_size(&self) -> Option<usize> {
        let header = self.chunks.first()?.text.lines().nth(2)?;
        header.strip_suffix(" B")?.split_whitespace().last()?.parse().ok()
    }

    pub fn product_visible(&self) -> bool {
        let body = self.chunks.iter().map(|c| c.text.as_str()).collect::<Vec<_>>().join("\n");
        scope::visible(&self.kind, &self.title, &self.version, &body, self.part)
            && (self.blocks.is_empty() || (!scope::report(&rich::body(&self.blocks)) &&
                !self.blocks.iter().any(|b| matches!(b,Block::Image {alt,id,..} if scope::forbidden(alt) || id.as_ref().and_then(|s|s.strip_prefix("file:")).is_some_and(scope::forbidden)))))
    }
    fn doc(&self) -> String {
        doc_key(&self.source, &self.kind, &self.content_id)
    }
    pub fn valid(&self, id: &str) -> bool {
        let url = match reqwest::Url::parse(&self.url) {
            Ok(v) => v,
            Err(_) => return false,
        };
        self.schema == 1
            && valid_file_id(&self.source)
            && !self.content_id.is_empty()
            && self.content_id.len() <= 128
            && matches!(self.kind.as_str(), "space" | "page" | "blogpost" | "attachment" | "comment")
            && self.title.len() <= 4096
            && self.version.len() <= 256
            && self.url.len() <= 8192
            && url.has_host()
            && matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && self.part < self.parts
            && self.parts <= 1024
            && (self.blocks.is_empty() || (self.part == 0 && self.kind == "page" && rich::valid(&self.blocks)))
            && self.picture.as_ref().is_none_or(|p| {
                self.part == 0
                    && self.kind == "attachment"
                    && picture::candidate(&self.title)
                    && valid_file_id(&p.parent)
                    && p.valid()
            })
            && file_key(&self.doc(), self.part) == id
            && !self.chunks.is_empty()
            && self.chunks.len() <= 256
            && self.chunks.iter().all(|c| {
                c.text.len() <= 2560
                    && c.vector.len() <= 344
                    && STANDARD.decode(&c.vector).is_ok_and(|v| v.len() == text::DIMS)
            })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    pub title: String,
    pub url: String,
    pub text: String,
    pub kind: String,
    pub score: f32,
    pub partial: bool,
    pub title_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub text: String,
    pub partial: bool,
    pub title_only: bool,
    pub related: Vec<Hit>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) blocks: Vec<Block>,
}

// text::chunk carries 48 characters forward and trims whitespace. Check the
// actual shared prefix instead of discarding a fixed number of UTF-8 bytes.
fn append_chunk(body: &mut String, chunk: &str) {
    if !body.is_empty() {
        let mut overlap = chunk.char_indices().nth(48).map_or(chunk.len(), |(i, _)| i);
        while overlap > 0 {
            if body.ends_with(&chunk[..overlap]) {
                body.push_str(&chunk[overlap..]);
                return;
            }
            overlap = chunk[..overlap].char_indices().next_back().unwrap().0;
        }
        body.push('\n');
    }
    body.push_str(chunk);
}

const ERR: &str = "无法访问本地知识索引，请检查工作区目录和可用空间。";
const MAX_FILE: usize = super::MAX_SHARD;
fn db<T>(r: rusqlite::Result<T>) -> Result<T> {
    r.map_err(|_| ERR.to_string())
}

pub(super) struct Index {
    directory: PathBuf,
    db: Connection,
    source: Option<String>,
}
#[cfg(windows)]
pub(super) struct PendingOcr {
    pub shard: Shard,
    pub offset: u32,
    pub text: String,
}

impl Index {
    pub fn open(root: &Path) -> Result<Self> {
        let directory = root.join("knowledge");
        fs::create_dir_all(&directory).map_err(|_| ERR)?;
        let database = root.join("knowledge-local.sqlite3");
        if !directory.symlink_metadata().map_err(|_| ERR)?.is_dir()
            || database.symlink_metadata().is_ok_and(|m| !m.is_file())
        {
            return Err(ERR.into());
        }
        let mut conn = db(Connection::open(database))?;
        db(conn.busy_timeout(std::time::Duration::from_secs(12)))?;
        db(conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS shards (key TEXT PRIMARY KEY, doc TEXT, source TEXT, kind TEXT, title TEXT, url TEXT,
                version TEXT, part INTEGER, parts INTEGER, partial INTEGER, chunks INTEGER, bytes INTEGER, modified TEXT);
            CREATE INDEX IF NOT EXISTS lookup ON shards(doc);
            CREATE INDEX IF NOT EXISTS source ON shards(source);
            CREATE INDEX IF NOT EXISTS source_doc ON shards(source,doc);
            CREATE INDEX IF NOT EXISTS source_url ON shards(source,url) WHERE part=0;
            CREATE TABLE IF NOT EXISTS reading_v1 (
                key TEXT PRIMARY KEY REFERENCES shards(key) ON DELETE CASCADE, parent TEXT, layout TEXT);
            CREATE INDEX IF NOT EXISTS image_parents ON reading_v1(parent) WHERE parent IS NOT NULL;
            CREATE TABLE IF NOT EXISTS chunks (rowid INTEGER PRIMARY KEY,key TEXT REFERENCES shards(key) ON DELETE CASCADE, text TEXT, vector BLOB);
            CREATE INDEX IF NOT EXISTS reverse_lookup ON chunks(key);
            CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(title, body);
            CREATE TABLE IF NOT EXISTS ocr (doc TEXT PRIMARY KEY,version TEXT,page INTEGER,text TEXT,skipped INTEGER);
            CREATE TABLE IF NOT EXISTS product_policy_v1 (
                key TEXT PRIMARY KEY REFERENCES shards(key) ON DELETE CASCADE,
                doc TEXT NOT NULL, scoped INTEGER NOT NULL, visible INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS denied_v1 ON product_policy_v1(doc) WHERE visible=0;
            CREATE INDEX IF NOT EXISTS restricted_v1 ON product_policy_v1(key) WHERE scoped=1;
            CREATE VIEW IF NOT EXISTS readable_shards_v1 AS
                SELECT s.* FROM shards s JOIN product_policy_v1 p ON s.key=p.key
                WHERE p.visible=1 AND (p.scoped=0 OR s.parts=1 OR
                    (SELECT count(*) FROM shards m WHERE m.doc=s.doc AND m.version=s.version)=s.parts)
                AND NOT EXISTS (
                    SELECT 1 FROM product_policy_v1 h WHERE h.doc=s.doc AND h.visible=0);
            CREATE VIEW IF NOT EXISTS ocr_queue AS
                SELECT s.source,s.key,s.doc,s.title,o.page,o.skipped
                FROM shards s LEFT JOIN ocr o ON s.doc=o.doc AND s.version=o.version
                WHERE s.part=0 AND s.kind='attachment' AND s.partial=1 AND s.version<>''
                  AND (s.title LIKE '%.pdf' OR s.title LIKE '%.png' OR s.title LIKE '%.jpg'
                      OR s.title LIKE '%.jpeg' OR s.title LIKE '%.bmp' OR s.title LIKE '%.webp');
            CREATE TRIGGER IF NOT EXISTS discard_ocr AFTER DELETE ON shards WHEN old.part=0
                BEGIN DELETE FROM ocr WHERE doc=old.doc; END;
            CREATE TRIGGER IF NOT EXISTS discard_chunk AFTER DELETE ON chunks BEGIN DELETE FROM terms WHERE rowid=old.rowid; END;"))?;
        Self::classify_existing(&mut conn)?;
        Self::index_previews(&mut conn)?;
        Ok(Self { directory, db: conn, source: super::Status::read(root)?.source_id() })
    }

    // Derived links for pre-rich imports. Migrate once, without opening every JSON
    // file or implying the binary is present (only reading_v1 records a cache hit).
    fn index_previews(conn: &mut Connection) -> Result<()> {
        if db(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='preview_links_v1')",
            [],
            |row| row.get::<_, bool>(0),
        ))? {
            return Ok(());
        }
        let tx = db(conn.transaction())?;
        db(tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS preview_links_v1 (
            key TEXT PRIMARY KEY REFERENCES shards(key) ON DELETE CASCADE, parent TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS preview_parents ON preview_links_v1(parent);",
        ))?;
        {
            let mut q = db(tx.prepare(
                "SELECT key,url,source,title,doc FROM shards
                WHERE kind='attachment' AND part=0 AND instr(url,'preview=')>0",
            ))?;
            let mut rows = db(q.query([]))?;
            let mut add = db(tx.prepare("INSERT OR IGNORE INTO preview_links_v1 VALUES(?1,?2)"))?;
            while let Some(row) = db(rows.next())? {
                let field = |i| db(row.get::<_, String>(i));
                if let Some(parent) = preview_parent(&field(1)?, &field(2)?, &field(3)?, &field(4)?) {
                    db(add.execute(params![field(0)?, parent]))?;
                }
            }
        }
        db(tx.commit())
    }

    // Upgrade old indexes in place. Never rewrite original files, FTS data or
    // recognition checkpoints just because a content filter was introduced.
    fn classify_existing(conn: &mut Connection) -> Result<()> {
        let tx = db(conn.transaction())?;
        let missing = {
            let mut q = db(tx.prepare(
                "SELECT s.key,s.doc,s.url,s.kind,s.title,s.version,s.part FROM shards s
                 LEFT JOIN product_policy_v1 p ON p.key=s.key WHERE p.key IS NULL",
            ))?;
            let rows = db(q.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, u32>(6)?,
                ))
            }))?;
            db(rows.collect::<rusqlite::Result<Vec<_>>>())?
        };
        if !missing.is_empty() {
            let mut body = db(tx.prepare(
                "SELECT coalesce(group_concat(text,char(10)),'') FROM
                    (SELECT text FROM chunks WHERE key=?1 ORDER BY rowid)",
            ))?;
            let mut add = db(tx.prepare("INSERT INTO product_policy_v1 VALUES(?,?,?,?)"))?;
            for (key, doc, url, kind, title, version, part) in missing {
                let scoped = scope::limited(&url);
                let visible = if scoped && matches!(kind.as_str(), "page" | "attachment") {
                    let data = db(body.query_row([&key], |r| r.get::<_, String>(0)))?;
                    scope::visible(&kind, &title, &version, &data, part)
                } else {
                    !scoped
                };
                db(add.execute(params![key, doc, scoped, visible]))?;
            }
        }
        db(tx.commit())
    }

    // Chats from an earlier binding can remain after switching sites.
    pub fn contains_product_source(&self) -> Result<bool> {
        db(self.db.query_row("SELECT EXISTS(SELECT 1 FROM product_policy_v1 WHERE scoped=1)", [], |r| r.get(0)))
    }

    pub fn product_only(&self) -> Result<bool> {
        db(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM product_policy_v1 p JOIN shards s ON s.key=p.key
                WHERE p.scoped=1 AND (s.source=?1 OR ?1=''))",
            [self.origin()?],
            |r| r.get(0),
        ))
    }

    // A synced workspace on a new device may have no local credentials yet.
    // A single origin can still be read offline; with multiple origins require
    // an explicit binding instead of combining source accounts in one result.
    fn origin(&self) -> Result<String> {
        if let Some(source) = &self.source {
            return Ok(source.clone());
        }
        let mut q = db(self.db.prepare("SELECT DISTINCT source FROM shards LIMIT 2"))?;
        let sources = db(q.query_map([], |r| r.get::<_, String>(0)))?;
        let sources = db(sources.collect::<rusqlite::Result<Vec<_>>>())?;
        match sources.as_slice() {
            [source] => Ok(source.clone()),
            _ => Ok(String::new()),
        }
    }

    fn remove(&self, key: &str) -> Result<()> {
        match fs::remove_file(self.directory.join(format!("{key}.json"))) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(ERR.into()),
        }
        db(self.db.execute("DELETE FROM shards WHERE key=?1", [key]))?;
        Ok(())
    }

    // The JSON documents are authoritative. SQLite is a disposable local search cache.
    // Scan metadata only at startup and after a cloud merge, not on every query.
    pub fn refresh(&mut self) -> Result<()> {
        let mut local = HashMap::new();
        {
            let mut q = db(self.db.prepare("SELECT key,bytes,modified FROM shards"))?;
            let rows =
                db(q.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, u64>(1)?, row.get::<_, String>(2)?))
                }))?;
            for r in rows {
                let (key, size, time) = db(r)?;
                local.insert(key, (size, time));
            }
        }
        let tx = db(self.db.transaction())?;
        for file in fs::read_dir(&self.directory).map_err(|_| ERR)? {
            let file = file.map_err(|_| ERR)?;
            let name = file.file_name();
            let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".json")).filter(|key| valid_file_id(key))
            else {
                continue;
            };
            let meta = file.metadata().map_err(|_| ERR)?;
            if !file.file_type().map_err(|_| ERR)?.is_file() || meta.len() > MAX_FILE as u64 {
                continue;
            }
            if local.remove(key) == Some((meta.len(), modified(&meta))) {
                continue;
            }
            let payload = fs::read(file.path()).map_err(|_| ERR)?;
            if let Some(s) = serde_json::from_slice::<Shard>(&payload).ok().filter(|s| s.valid(key)) {
                Self::insert(&tx, key, &s, &meta)?;
            } else {
                db(tx.execute("DELETE FROM shards WHERE key=?1", [key]))?;
            }
        }
        for key in local.keys() {
            db(tx.execute("DELETE FROM shards WHERE key=?1", [key]))?;
        }
        db(tx.commit())
    }

    pub fn stats(&self) -> Result<(usize, usize, usize)> {
        db(self.db.query_row("SELECT count(CASE WHEN part=0 THEN 1 END),coalesce(sum(chunks),0),count(CASE WHEN part=0 AND partial=1 AND key NOT IN (SELECT key FROM reading_v1 WHERE parent IS NOT NULL) THEN 1 END)
            FROM readable_shards_v1 WHERE source=?1",[self.origin()?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))))
    }
    pub fn ocr_stats(&self) -> Result<(usize, usize)> {
        db(self.db.query_row(
            "SELECT count(CASE WHEN coalesce(skipped,0)=0 THEN 1 END),count(CASE WHEN skipped=1 THEN 1 END)
            FROM ocr_queue WHERE source=?1 AND key IN (SELECT key FROM readable_shards_v1)",
            [self.origin()?],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ))
    }
    #[cfg(windows)]
    pub fn pending_ocr(&self) -> Result<Vec<String>> {
        let mut q = db(self.db.prepare(
            "SELECT key FROM ocr_queue WHERE source=?1 AND key IN (SELECT key FROM readable_shards_v1) AND coalesce(skipped,0)=0 ORDER BY
            coalesce(page,0) DESC,(title LIKE '%.pdf') DESC,key LIMIT 96",
        ))?;
        let rows = db(q.query_map([self.origin()?], |r| r.get::<_, String>(0)))?;
        db(rows.collect())
    }
    #[cfg(windows)]
    pub fn read_ocr(&self, key: &str) -> Result<PendingOcr> {
        if !valid_file_id(key) {
            return Err(ERR.into());
        }
        let path = self.directory.join(format!("{key}.json"));
        let metadata = path.symlink_metadata().map_err(|_| ERR)?;
        if !metadata.is_file() || metadata.len() > MAX_FILE as u64 {
            return Err(ERR.into());
        }
        let shard: Shard = serde_json::from_slice(&fs::read(path).map_err(|_| ERR)?).map_err(|_| ERR)?;
        if !shard.valid(key)
            || shard.source != self.origin()?
            || shard.kind != "attachment"
            || !shard.partial
            || !self.visible(Some(&shard.doc()), None)?
            || (scope::limited(&shard.url) && !shard.product_visible())
        {
            return Err("本地文件已变化，请重新增量学习。".into());
        }
        let (offset, text) = db(self
            .db
            .query_row(
                "SELECT page,text FROM ocr WHERE doc=?1 AND version=?2",
                params![shard.doc(), shard.version],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional())?
        .unwrap_or_default();
        Ok(PendingOcr { shard, offset, text })
    }
    #[cfg(windows)]
    pub fn checkpoint(&self, item: &PendingOcr, skipped: bool) -> Result<()> {
        db(self.db.execute(
            "INSERT OR REPLACE INTO ocr VALUES(?,?,?,?,?)",
            params![item.shard.doc(), item.shard.version, item.offset, if skipped { "" } else { &item.text }, skipped],
        ))?;
        Ok(())
    }

    // Only approved first parts of an attachment and its parent in this
    // source can be displayed. Resolve filenames at read time because the
    // pages pass runs before the attachment pass, even during offline sync.
    fn blocks(&self, doc: &str, source: &str, kind: &str, title: &str, version: &str) -> Result<Vec<Block>> {
        if kind != "page" {
            return Ok(vec![]);
        }
        let layout = db(self
            .db
            .query_row(
                "SELECT r.layout FROM reading_v1 r JOIN readable_shards_v1 s ON s.key=r.key
                WHERE s.doc=?1 AND s.source=?2 AND s.part=0 AND s.version=?3 AND r.layout IS NOT NULL",
                params![doc, source, version],
                |row| row.get::<_, String>(0),
            )
            .optional())?;
        let mut blocks: Vec<Block> = match layout {
            Some(ref json) => serde_json::from_str(json).map_err(|_| ERR)?,
            None if version.contains(":rich1") => return Ok(vec![]),
            None => vec![],
        };
        if layout.is_some() && !blocks.iter().any(|b| matches!(b, Block::Image { .. })) {
            return Ok(blocks);
        }
        let mut q = db(self.db.prepare(
            "WITH links AS (
                SELECT key FROM reading_v1 WHERE parent=?1
                UNION SELECT l.key FROM preview_links_v1 l WHERE l.parent=?1 AND NOT EXISTS
                    (SELECT 1 FROM reading_v1 r WHERE r.key=l.key AND r.parent IS NOT NULL)
            ) SELECT a.title,a.doc FROM links JOIN readable_shards_v1 a ON a.key=links.key
              WHERE a.source=?2 AND a.kind='attachment' AND a.part=0 ORDER BY a.title,a.doc",
        ))?;
        let rows = db(q.query_map(params![doc, source], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))))?;
        let mut names = HashMap::new();
        let mut files = HashMap::new();
        for row in rows {
            let (name, id) = db(row)?;
            if layout.is_none() {
                // Old pages lack image positions. Append verified attachments after the text.
                blocks.push(Block::Image { id: Some(id), filename: Some(name.clone()), alt: name });
            } else {
                names.entry(name.clone()).and_modify(|v| *v = None).or_insert_with(|| Some(id.clone()));
                files.insert(id, name);
            }
        }
        if layout.is_none() {
            if !blocks.is_empty() {
                return Ok(blocks);
            }
            // A title alone can indicate a missing image but can never link it.
            if !version.contains(":rich1")
                && !title.is_empty()
                && db(self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM readable_shards_v1 a JOIN chunks c ON a.key=c.key
                 WHERE a.source=?1 AND a.part=0 AND a.kind='attachment'
                 AND NOT EXISTS (SELECT 1 FROM preview_links_v1 l WHERE l.key=a.key)
                 AND (a.title LIKE '%.png' OR a.title LIKE '%.jpg' OR a.title LIKE '%.jpeg'
                       OR a.title LIKE '%.webp' OR a.title LIKE '%.gif')
                 AND c.rowid=(SELECT min(rowid) FROM chunks WHERE key=a.key)
                 AND instr(c.text,char(10) || ?2 || char(10))>0)",
                    params![source, title],
                    |r| r.get::<_, bool>(0),
                ))?
            {
                return Ok(vec![Block::Image { id: None, alt: String::new(), filename: None }]);
            }
            return Ok(vec![]);
        }
        for block in &mut blocks {
            if let Block::Image { id, alt, filename } = block {
                *id = id.take().and_then(|s| {
                    if let Some(name) = s.strip_prefix("file:") {
                        names.get(name).cloned().flatten()
                    } else {
                        files.contains_key(&s).then_some(s)
                    }
                });
                *filename = id.as_ref().and_then(|key| files.get(key)).cloned();
                if id.is_none() {
                    alt.clear();
                }
            }
        }
        Ok(blocks)
    }

    fn has_picture(&self, doc: &str, source: &str) -> Result<bool> {
        db(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM readable_shards_v1 a JOIN reading_v1 r ON a.key=r.key
                JOIN readable_shards_v1 p ON p.doc=r.parent AND p.source=a.source
                WHERE a.doc=?1 AND a.source=?2 AND a.kind='attachment' AND p.kind='page' AND p.part=0)",
            params![doc, source],
            |r| r.get(0),
        ))
    }
    pub fn picture_matches(&self, doc: &str, parent: &str) -> Result<bool> {
        db(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM reading_v1 WHERE key=?1 AND parent=?2)",
            params![file_key(doc, 0), parent],
            |r| r.get(0),
        ))
    }

    fn first_shard(&self, doc: &str, source: &str) -> Result<Option<Shard>> {
        if !valid_file_id(doc) {
            return Ok(None);
        }
        let key = file_key(doc, 0);
        let version = db(self
            .db
            .query_row("SELECT version FROM readable_shards_v1 WHERE key=?1 AND source=?2", params![key, source], |r| {
                r.get::<_, String>(0)
            })
            .optional())?;
        let Some(version) = version else { return Ok(None) };
        let path = self.directory.join(format!("{key}.json"));
        let meta = path.symlink_metadata().map_err(|_| ERR)?;
        if !meta.is_file() || meta.len() > MAX_FILE as u64 {
            return Err(ERR.into());
        }
        let shard: Shard = serde_json::from_slice(&fs::read(path).map_err(|_| ERR)?).map_err(|_| ERR)?;
        if !shard.valid(&key)
            || shard.source != source
            || shard.version != version
            || (scope::limited(&shard.url) && !shard.product_visible())
        {
            return Ok(None);
        }
        Ok(Some(shard))
    }
    pub fn image(&self, doc: &str) -> Result<Option<String>> {
        let source = self.origin()?;
        if !valid_file_id(doc) || !self.has_picture(doc, &source)? {
            return Ok(None);
        }
        let Some(shard) = self.first_shard(doc, &source)? else { return Ok(None) };
        let Some(pic) = shard.picture else { return Ok(None) };
        if !self.picture_matches(doc, &pic.parent)? || !self.visible(Some(&pic.parent), None)? {
            return Ok(None);
        }
        Ok(pic.data_uri())
    }

    pub fn recoverable(&self, id: &str) -> Result<Shard> {
        let shard = self.first_shard(id, &self.origin()?)?.ok_or("原图记录已失效或不可见。")?;
        if shard.kind != "attachment"
            || !picture::candidate(&shard.title)
            || shard.version.is_empty()
            || !shard.content_id.bytes().all(|b| b.is_ascii_digit())
            || !shard.image_size().is_some_and(|n| (1..=picture::LIMIT).contains(&n))
        {
            return Err("原图记录不完整或超过 8 MiB，无法单独恢复。".into());
        }
        Ok(shard)
    }
    pub fn verify_parent(&self, shard: &Shard, parent: &str) -> Result<()> {
        const UNAVAILABLE: &str = "所属页面已变更或不可见，无法保存原图。";
        let page = self.first_shard(parent, &shard.source)?.ok_or(UNAVAILABLE)?;
        let origin = |s: &Shard| reqwest::Url::parse(&s.url).map(|url| url.origin()).map_err(|_| UNAVAILABLE);
        if page.kind != "page"
            || origin(&page)? != origin(shard)?
            || !self.current(parent, &page.version)?
            || shard.preview_parent().is_some_and(|id| id != parent)
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    // Upgrade a cached image in place, including already OCR'ed screenshots.
    // Keep the revision, text, vectors, siblings and any OCR checkpoint.
    pub fn add_picture(&mut self, doc: &str, source: &str, version: &str, pic: picture::Picture) -> Result<()> {
        let mut item = self.first_shard(doc, source)?.ok_or(ERR)?;
        if item.version != version || item.kind != "attachment" {
            return Err(ERR.into());
        }
        item.picture = Some(pic);
        let key = file_key(doc, 0);
        let path = self.directory.join(format!("{key}.json"));
        let bytes = serde_json::to_vec(&item).map_err(|_| ERR)?;
        if !item.valid(&key) || bytes.len() > MAX_FILE {
            return Err(ERR.into());
        }
        let tx = db(self.db.transaction())?;
        atomic(&path, &bytes)?;
        let meta = fs::metadata(&path).map_err(|_| ERR)?;
        db(tx.execute(
            "UPDATE shards SET bytes=?2,modified=?3 WHERE key=?1",
            params![key, meta.len(), modified(&meta)],
        ))?;
        db(tx.execute(
            "INSERT OR REPLACE INTO reading_v1(key,parent) VALUES(?1,?2)",
            params![key, item.picture.as_ref().map(|p| p.parent.as_str())],
        ))?;
        db(tx.commit())
    }

    pub fn current(&self, doc: &str, version: &str) -> Result<bool> {
        db(self
            .db
            .query_row(
                "SELECT max(parts)=count(*) FROM readable_shards_v1 WHERE doc=?1 AND version=?2 GROUP BY doc",
                params![doc, version],
                |row| row.get::<_, bool>(0),
            )
            .optional())
        .map(|v| v.unwrap_or(false))
    }

    pub fn save(&mut self, mut s: Shard) -> Result<()> {
        let doc = s.doc();
        let parts = std::mem::take(&mut s.chunks);
        s.parts = parts.len().div_ceil(256) as u32;
        if s.parts == 0 || s.parts > 1024 {
            return Err("文档内容超出可索引范围。".into());
        }
        let mut iter = parts.into_iter();
        let tx = db(self.db.transaction())?;
        let previous =
            db(tx.query_row("SELECT max(parts) FROM shards WHERE doc=?1", [&doc], |r| r.get::<_, Option<u32>>(0)))?
                .unwrap_or(0);
        for part in 0..s.parts {
            s.part = part;
            if part > 0 {
                s.blocks.clear();
                s.picture = None;
            }
            s.chunks = iter.by_ref().take(256).collect();
            let key = file_key(&doc, part);
            if !s.valid(&key) {
                return Err("文档格式不适用于知识库。".into());
            }
            let path = self.directory.join(format!("{key}.json"));
            let bytes = serde_json::to_vec(&s).map_err(|_| ERR)?;
            if bytes.len() > MAX_FILE {
                return Err("知识分片超过大小限制。".into());
            }
            atomic(&path, &bytes)?;
            Self::insert(&tx, &key, &s, &fs::metadata(&path).map_err(|_| ERR)?)?;
        }
        db(tx.commit())?;
        for part in s.parts..previous {
            self.remove(&file_key(&doc, part))?;
        }
        Ok(())
    }

    fn insert(tx: &rusqlite::Transaction<'_>, key: &str, s: &Shard, meta: &fs::Metadata) -> Result<()> {
        db(tx.execute("DELETE FROM shards WHERE key=?1", [key]))?;
        db(tx.execute(
            "INSERT INTO shards VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                key,
                s.doc(),
                s.source,
                s.kind,
                s.title,
                s.url,
                s.version,
                s.part,
                s.parts,
                s.partial,
                s.chunks.len(),
                meta.len(),
                modified(meta)
            ],
        ))?;
        if let Some(parent) = s.preview_parent() {
            db(tx.execute("INSERT INTO preview_links_v1 VALUES(?1,?2)", params![key, parent]))?;
        }
        if !s.blocks.is_empty() || s.picture.is_some() {
            let layout =
                if s.blocks.is_empty() { None } else { Some(serde_json::to_string(&s.blocks).map_err(|_| ERR)?) };
            db(tx.execute(
                "INSERT INTO reading_v1(key,parent,layout) VALUES(?,?,?)",
                params![key, s.picture.as_ref().map(|p| p.parent.as_str()), layout],
            ))?;
        }
        let scoped = scope::limited(&s.url);
        db(tx.execute(
            "INSERT INTO product_policy_v1 VALUES(?,?,?,?)",
            params![key, s.doc(), scoped, !scoped || s.product_visible()],
        ))?;
        let title = text::terms(&s.title).join(" ");
        let mut add = db(tx.prepare_cached("INSERT INTO chunks(key,text,vector) VALUES(?,?,?)"))?;
        let mut fts = db(tx.prepare_cached("INSERT INTO terms(rowid,title,body) VALUES(?,?,?)"))?;
        for chunk in &s.chunks {
            let vector = STANDARD.decode(&chunk.vector).map_err(|_| ERR)?;
            db(add.execute(params![key, chunk.text, vector]))?;
            db(fts.execute(params![tx.last_insert_rowid(), title, text::terms(&chunk.text).join(" ")]))?;
        }
        Ok(())
    }

    // A product can move to an excluded branch without changing its own
    // revision. Keep its local text but retire that revision from search and
    // sync, including on the next full rebuild of this disposable index.
    pub fn prune_scoped(&mut self, source: &str, seen: &HashSet<String>, listed: &HashSet<String>) -> Result<()> {
        let retired = {
            let mut q = db(self.db.prepare("SELECT doc,key FROM readable_shards_v1 WHERE source=?1"))?;
            let rows = db(q.query_map([source], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))))?;
            let mut retired = Vec::new();
            for row in rows {
                let (doc, key) = db(row)?;
                if !seen.contains(&doc) && listed.contains(&doc) {
                    retired.push(key);
                }
            }
            retired
        };
        for key in retired {
            if !valid_file_id(&key) {
                return Err(ERR.into());
            }
            let path = self.directory.join(format!("{key}.json"));
            let meta = path.symlink_metadata().map_err(|_| ERR)?;
            if !meta.is_file() || meta.len() > MAX_FILE as u64 {
                return Err(ERR.into());
            }
            let mut item: Shard = serde_json::from_slice(&fs::read(&path).map_err(|_| ERR)?).map_err(|_| ERR)?;
            if item.source != source || !item.valid(&key) {
                return Err(ERR.into());
            }
            item.version = scope::WITHDRAWN.into();
            let tx = db(self.db.transaction())?;
            atomic(&path, &serde_json::to_vec(&item).map_err(|_| ERR)?)?;
            Self::insert(&tx, &key, &item, &fs::metadata(&path).map_err(|_| ERR)?)?;
            db(tx.commit())?;
        }
        self.prune(source, listed)
    }

    pub fn prune(&self, source: &str, seen: &HashSet<String>) -> Result<()> {
        let mut q = db(self.db.prepare("SELECT doc,key FROM readable_shards_v1 WHERE source=?1"))?;
        let mut removals = Vec::new();
        for row in db(q.query_map([source], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))))? {
            let (doc, key) = db(row)?;
            if !seen.contains(&doc) {
                removals.push(key);
            }
        }
        drop(q);
        for key in removals {
            self.remove(&key)?;
        }
        Ok(())
    }

    /// Resolve only identifiers in the selected local source. Older conversations
    /// retained a URL but no document ID. It is an exact lookup key, never fetched.
    fn lookup(&self, source: &str, id: Option<&str>, url: Option<&str>) -> Result<Option<String>> {
        match (id, url) {
            (Some(id), _) if valid_file_id(id) => db(self
                .db
                .query_row(
                    "SELECT doc FROM readable_shards_v1 WHERE source=?1 AND doc=?2 LIMIT 1",
                    params![source, id],
                    |r| r.get(0),
                )
                .optional()),
            (None, Some(url)) if !url.is_empty() && url.len() <= 8192 => db(self
                .db
                .query_row(
                    "SELECT min(doc) FROM readable_shards_v1 WHERE source=?1 AND url=?2 AND part=0 HAVING count(*)=1",
                    params![source, url],
                    |r| r.get(0),
                )
                .optional()),
            _ => Ok(None),
        }
    }
    pub fn visible(&self, id: Option<&str>, url: Option<&str>) -> Result<bool> {
        Ok(self.lookup(&self.origin()?, id, url)?.is_some())
    }
    pub fn read_document(&self, id: Option<&str>, url: Option<&str>) -> Result<Option<Reading>> {
        let source = self.origin()?;
        let Some(doc) = self.lookup(&source, id, url)? else { return Ok(None) };
        let mut stmt = db(self.db.prepare(
            "SELECT s.title,s.kind,s.partial,s.part,s.parts,s.chunks,s.version,c.text
             FROM readable_shards_v1 s LEFT JOIN chunks c ON c.key=s.key
             WHERE s.source=?1 AND s.doc=?2 ORDER BY s.part,c.rowid",
        ))?;
        let mut rows = db(stmt.query(params![source, doc]))?;
        let mut body = String::new();
        let mut header = None;
        let mut part = 0;
        let mut left = 0;
        const INCOMPLETE: &str = "本地正文尚未完整同步，请稍后重试。";
        while let Some(row) = db(rows.next())? {
            let parts: usize = db(row.get(4))?;
            let version: String = db(row.get(6))?;
            let (_, _, _, count, revision) = header.get_or_insert((
                db(row.get::<_, String>(0))?,
                db(row.get::<_, String>(1))?,
                db(row.get::<_, bool>(2))?,
                parts,
                version.clone(),
            ));
            if part != db(row.get::<_, usize>(3))? || parts != *count || version != *revision {
                return Err(INCOMPLETE.into());
            }
            if left == 0 {
                left = db(row.get::<_, usize>(5))?;
            }
            let chunk = db(row.get::<_, Option<String>>(7))?.ok_or(INCOMPLETE)?;
            if left == 0 || chunk.is_empty() {
                return Err(INCOMPLETE.into());
            }
            append_chunk(&mut body, &chunk);
            if body.len() > 16 * 1024 * 1024 {
                return Err("文档过大，无法在阅读器中完整显示。".into());
            }
            left -= 1;
            if left == 0 {
                part += 1;
            }
        }
        let Some((title, kind, partial, parts, revision)) = header else { return Ok(None) };
        if left != 0 || part != parts {
            return Err(INCOMPLETE.into());
        }
        let mut blocks = self.blocks(&doc, &source, &kind, &title, &revision)?;
        let mut partial = partial;
        if kind == "attachment" && picture::candidate(&title) {
            let cached = self.has_picture(&doc, &source)?;
            // OCR remains searchable. Avoid duplicating the filename, media type and byte count as body text.
            if let Some((_, ocr)) = body.split_once("本机文字识别\n") {
                body = ocr.to_owned();
            } else if partial {
                body.clear();
            }
            blocks.push(Block::Image { id: Some(doc.clone()), alt: String::new(), filename: Some(title.clone()) });
            if !body.is_empty() {
                blocks.push(Block::Paragraph { text: body.clone() });
            }
            if cached {
                partial = false;
            }
        } else if !blocks.is_empty() {
            if !revision.contains(":rich1") && blocks.iter().all(|b| matches!(b, Block::Image { .. })) {
                if body.trim() != title.trim() {
                    blocks.insert(0, Block::Paragraph { text: body.clone() });
                }
            } else {
                body = rich::body(&blocks);
            }
        }
        let title_only = blocks.is_empty() && body.trim() == title.trim();
        let related = if partial || title_only {
            self.search(&title, 12)?
                .into_iter()
                .filter(|item| item.id != doc && !item.partial && !item.title_only)
                .take(5)
                .collect()
        } else {
            vec![]
        };
        Ok(Some(Reading { id: doc, title, kind, text: body, partial, title_only, related, blocks }))
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<Hit>> {
        let input = query.trim().chars().take(512).collect::<String>();
        if scope::forbidden(&input) && self.product_only()? {
            return Ok(Vec::new());
        }
        let terms = text::terms(&input);
        let vector = text::vector(&terms);
        let mut unique = HashSet::new();
        let words = terms
            .iter()
            .filter(|word| terms.len() <= 2 || word.len() > 3 || word.is_ascii())
            .chain(terms.iter())
            .filter(|term| unique.insert(term.as_str()))
            .take(48)
            .map(|word| format!("\"{word}\""))
            .collect::<Vec<_>>();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = db(self.db.prepare(
            "SELECT s.doc,s.title,s.url,s.kind,c.text,c.vector,bm25(terms,5.0,1.0) AS relevance,
            s.partial AND NOT EXISTS (SELECT 1 FROM reading_v1 r WHERE r.key=s.key AND r.parent IS NOT NULL),
            s.parts=1 AND s.chunks=1 AND c.text=s.title AND NOT EXISTS (SELECT 1 FROM reading_v1 r WHERE r.key=s.key)
            FROM terms JOIN chunks c ON c.rowid=terms.rowid JOIN readable_shards_v1 s ON s.key=c.key
            WHERE terms MATCH ?1 AND s.source=?2 ORDER BY relevance LIMIT 128",
        ))?;
        let mut rows = db(stmt.query([words.join(" OR "), self.origin()?]))?;
        let mut candidates = Vec::new();
        while let Some(row) = db(rows.next())? {
            let text: String = db(row.get(4))?;
            let title: String = db(row.get(1))?;
            let v: Vec<u8> = db(row.get(5))?;
            let rank: f32 = -db(row.get::<_, f32>(6))?;
            let sim = text::similarity(&vector, &v).max(0.);
            let exact = if title.contains(&input) || text.contains(&input) { 0.20 } else { 0. };
            let kind: String = db(row.get(3))?;
            let partial = db(row.get::<_, bool>(7))?;
            let title_only = db(row.get::<_, bool>(8))?;
            // Empty Confluence index pages and file metadata can strongly match
            // the query but have nothing to read. Prefer useful body matches.
            let mut score = 0.5 * rank / (rank + 2.) + 0.30 * sim + exact;
            if partial || title_only {
                score *= 0.52;
            } else if kind == "page" {
                // Prefer a readable article to an equally ranked screenshot.
                score += 0.035;
            }
            candidates.push(Hit {
                id: db(row.get(0))?,
                title,
                url: db(row.get(2))?,
                kind,
                text,
                score,
                partial,
                title_only,
            });
        }
        candidates.sort_by(|a, b| b.score.total_cmp(&a.score));
        let mut found = HashSet::new();
        Ok(candidates.into_iter().filter(|hit| found.insert(hit.id.clone())).take(limit.clamp(1, 20)).collect())
    }
}

fn modified(meta: &fs::Metadata) -> String {
    meta.modified()
        .ok()
        .and_then(|s| s.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().to_string())
        .unwrap_or_default()
}
