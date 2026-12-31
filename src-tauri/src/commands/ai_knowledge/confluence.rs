use super::{
    hash,
    index::{doc_key, Index, Shard},
    picture, rich, scope, text, Job, Result, Source, STOPPED,
};
use reqwest::{Client, Url};
use serde_json::Value;
use std::{collections::HashSet, path::Path, time::Duration};

const INVALID: &str = "Confluence 响应格式不符合 REST 接口要求。";
const LOGIN: &str = "无法验证 Confluence 身份，请检查账号、密码和访问权限。";
const FAILED: &str = "Confluence 暂时不可达，已保留进度。";
const GONE: &str = "Confluence 条目不存在或账号无权读取。";
const LARGE: &str = "响应超出安全大小限制。";
const CHANGED: &str = "图片或所属页面与本地记录不一致，请重新增量学习。";
const NOT_IMAGE: &str = "图片格式或字节数与原附件不符。";
const EXCLUDED: &str = "此图片不在当前产品资料范围内。";

pub(super) fn normalize(source: &mut Source) -> Result<()> {
    let url = Url::parse(source.url.trim()).map_err(|_| "请填写完整的 Confluence 站点地址。")?;
    let internal = url.host_str().is_some_and(|h| {
        let h = h.trim_matches(['[', ']']);
        h == "localhost"
            || h.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_private() || ip.is_loopback())
            || h.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unique_local())
    });
    if !url.has_host()
        || !(url.scheme() == "https" || (url.scheme() == "http" && internal))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 2048
    {
        return Err("请使用 HTTPS 站点地址。仅输入内网 IP 或本机地址时允许 HTTP。".into());
    }
    source.url = url.as_str().trim_end_matches('/').to_string();
    source.username = source.username.trim().to_string();
    if source.username.is_empty()
        || source.username.contains(':')
        || source.username.chars().any(char::is_control)
        || source.username.len() > 256
        || source.password.is_empty()
        || source.password.len() > 2048
    {
        return Err("请填写有效的 Confluence 账号和密码。".into());
    }
    Ok(())
}

struct Api<'a> {
    http: Client,
    source: &'a Source,
    job: &'a Job,
    product_only: bool,
    #[cfg(windows)]
    engine: std::cell::OnceCell<Option<super::ocr::Engine>>,
}
impl Api<'_> {
    fn url(&self, path: &str) -> Result<Url> {
        Url::parse(&format!("{}/rest/api/{path}", self.source.url)).map_err(|_| INVALID.into())
    }
    fn link(&self, path: &str) -> Option<Url> {
        let base = Url::parse(&format!("{}/", self.source.url)).ok()?;
        let mut url = base.join(path).ok()?;
        if url.origin() != base.origin()
            || !url.path().starts_with(base.path())
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        url.set_fragment(None);
        Some(url)
    }
    async fn fetch(&self, url: Url, limit: usize) -> Result<Vec<u8>> {
        for attempt in 0..3 {
            let cancelled = self.job.token.cancelled();
            let request = async {
                let mut response = self
                    .http
                    .get(url.clone())
                    .basic_auth(&self.source.username, Some(&self.source.password))
                    .send()
                    .await
                    .map_err(|_| FAILED)?;
                match response.status().as_u16() {
                    200 => {}
                    401 => return Err(LOGIN),
                    403 | 404 | 410 => return Err(GONE),
                    429 | 500..=599 => return Err(FAILED),
                    _ => return Err("Confluence 拒绝了请求，已停止跟随重定向。"),
                }
                if response.content_length().is_some_and(|n| n > limit as u64) {
                    return Err(LARGE);
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
                    if bytes.len() + chunk.len() > limit {
                        return Err(LARGE);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(bytes)
            };
            let result = tokio::select! {_=cancelled=>return Err(STOPPED.into()),r=request=>r};
            match result {
                Ok(data) => return Ok(data),
                Err(FAILED) if attempt < 2 => tokio::time::sleep(Duration::from_millis(500 * (1 << attempt))).await,
                Err(e) => return Err(e.into()),
            }
        }
        Err(FAILED.into())
    }
    // Only trusted attachment metadata supplies a path. Check the site,
    // context, parent ID and decoded file name before attaching credentials.
    fn picture_url(&self, row: &Value, owner: &str, title: &str) -> Option<Url> {
        let target = self.link(field(row, "/_links/download"))?;
        let base = Url::parse(&self.source.url).ok()?;
        let expected = format!("{}/download/attachments/{owner}/", base.path().trim_end_matches('/'));
        let name = target.path().strip_prefix(&expected)?;
        let filename = percent_encoding::percent_decode_str(name).decode_utf8().ok()?;
        if filename.contains(['/', '\\']) || (filename != title && filename.replace('+', " ") != title) {
            return None;
        }
        Some(target)
    }

    async fn picture(
        &self,
        row: &Value,
        source: &str,
        title: &str,
        seen: &HashSet<String>,
        index: &Index,
        doc: &str,
        current: bool,
    ) -> Result<Option<picture::Picture>> {
        let Some(owner) = content_id(&row["container"]) else { return Ok(None) };
        let parent = doc_key(source, "page", &owner);
        if row["container"]["type"].as_str().is_some_and(|kind| kind != "page")
            || !seen.contains(&parent)
            || row["extensions"]["fileSize"].as_u64().is_some_and(|n| n > picture::LIMIT as u64)
            || (current && index.picture_matches(doc, &parent)?)
        {
            return Ok(None);
        }
        let Some(target) = self.picture_url(row, &owner, title) else { return Ok(None) };
        match self.fetch(target, picture::LIMIT).await {
            Ok(bytes) => Ok(picture::Picture::new(parent, &bytes)),
            Err(e) if e == GONE || e == LARGE => Ok(None),
            Err(e) if e == FAILED => {
                self.job.update(|s| s.failed += 1);
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    #[cfg(windows)]
    fn screen_text(&self, image: &picture::Picture) -> Option<String> {
        let engine = self.engine.get_or_init(super::ocr::Engine::new).as_ref()?;
        let batch = engine.recognize(&image.bytes()?, false, 0, 1, &self.job.token)?;
        (!batch.text.trim().is_empty()).then_some(batch.text)
    }

    async fn json(&self, url: Url) -> Result<Value> {
        let bytes = self.fetch(url, 32 * 1024 * 1024).await?;
        serde_json::from_slice(&bytes).map_err(|_| INVALID.into())
    }
    async fn verify(&self) -> Result<()> {
        let user = self.json(self.url("user/current")?).await?;
        if user["type"] == "anonymous"
            || !user["username"].as_str().is_some_and(|u| u.eq_ignore_ascii_case(&self.source.username))
        {
            return Err(LOGIN.into());
        }
        Ok(())
    }
    async fn count(&self, kind: &str) -> Result<usize> {
        let mut url = self.url("search")?;
        url.query_pairs_mut().append_pair("cql", &format!("type={kind}")).append_pair("limit", "1");
        self.json(url).await?["totalSize"].as_u64().map(|x| x as usize).ok_or_else(|| INVALID.into())
    }
    async fn batch(&self, kind: &str, start: usize, limit: usize, incremental: bool) -> Result<Value> {
        let mut url = self.url(if kind == "space" { "space" } else { "content/search" })?;
        let expand = match kind {
            "space" => "description.plain",
            "attachment" => "version,space,container",
            "page" if self.product_only => "version,space,ancestors",
            "comment" if incremental => "version,container",
            "comment" => "version,container,body.view",
            _ if incremental => "version,space",
            _ => "version,space,body.view",
        };
        if kind != "space" {
            url.query_pairs_mut().append_pair("cql", &format!("type={kind}"));
        }
        url.query_pairs_mut()
            .append_pair("start", &start.to_string())
            .append_pair("limit", &limit.to_string())
            .append_pair("expand", expand);
        self.json(url).await
    }
}

fn field<'a>(item: &'a Value, path: &str) -> &'a str {
    item.pointer(path).and_then(Value::as_str).unwrap_or("").trim()
}

fn content_id(row: &Value) -> Option<String> {
    let id = match &row["id"] {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return None,
    };
    (!id.is_empty() && id.bytes().all(|n| n.is_ascii_digit())).then_some(id)
}

fn forbidden_metadata(row: &Value) -> bool {
    ["/title", "/space/name", "/space/key", "/container/title"].iter().any(|path| scope::forbidden(field(row, path)))
}

// None excludes the page. A true flag marks an otherwise unclassified title
// as eligible by virtue of its authenticated, checked parent chain.
fn product_page(row: &Value) -> Result<Option<bool>> {
    if forbidden_metadata(row) {
        return Ok(None);
    }
    let direct = scope::category(field(row, "/title"));
    let mut inherited = scope::category(field(row, "/space/name"));
    for parent in row["ancestors"].as_array().ok_or(INVALID)? {
        let title = parent["title"].as_str().ok_or(INVALID)?;
        if scope::forbidden(title) {
            return Ok(None);
        }
        inherited |= scope::category(title);
    }
    Ok((direct || inherited).then_some(!direct))
}

fn product_parent(row: &Value) -> Option<String> {
    if forbidden_metadata(row) || row["container"]["type"].as_str().is_some_and(|kind| kind != "page") {
        return None;
    }
    content_id(&row["container"])
}

fn revision(row: &Value, title: &str, owner: &str, xmind: bool, inherited: bool, page: bool) -> Result<String> {
    let number = row["version"]["number"].as_u64().ok_or(INVALID)?;
    let mut version = format!("{number}:{}", hash(format!("{title}:{owner}")));
    // Revisit old metadata-only maps once without invalidating OCR results.
    if xmind {
        version.push_str(":xmind1");
    }
    if page {
        version.push_str(":rich1");
    }
    if inherited {
        version.push_str(scope::INHERITED);
    }
    Ok(version)
}

pub(super) fn verify_picture(shard: &Shard, pic: &picture::Picture, job: &Job) -> Result<()> {
    if job.token.is_cancelled() {
        return Err(STOPPED.into());
    }
    if shard.kind != "attachment" || shard.part != 0 || shard.preview_parent().is_some_and(|key| key != pic.parent) {
        return Err(CHANGED.into());
    }
    let bytes = pic.bytes().ok_or(NOT_IMAGE)?;
    if bytes.len() > picture::LIMIT
        || shard.image_size() != Some(bytes.len())
        || !picture::matches_name(&shard.title, &bytes)
    {
        return Err(NOT_IMAGE.into());
    }
    if job.snapshot().product_only || scope::limited(&shard.url) {
        if !shard.product_visible() {
            return Err(EXCLUDED.into());
        }
        #[cfg(windows)]
        {
            let batch = super::ocr::Engine::new()
                .and_then(|engine| engine.recognize(&bytes, false, 0, 1, &job.token))
                .ok_or("无法在本机核对图片内容，请检查 Windows 文字识别语言包和图片尺寸。")?;
            if scope::report(&batch.text) {
                return Err(EXCLUDED.into());
            }
        }
        #[cfg(not(windows))]
        return Err("当前平台无法核对受限图片的文字内容。".into());
    }
    if job.token.is_cancelled() {
        return Err(STOPPED.into());
    }
    Ok(())
}

pub(super) async fn restore_image(
    source: &Source,
    shard: &Shard,
    index: &Index,
    job: &Job,
) -> Result<picture::Picture> {
    let product_only = scope::limited(&source.url) || scope::limited(&shard.url) || job.snapshot().product_only;
    if product_only && !shard.product_visible() {
        return Err(EXCLUDED.into());
    }
    if product_only {
        job.update(|s| s.product_only = true);
    }
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .user_agent("MilierX/Knowledge")
        .connect_timeout(Duration::from_secs(4))
        .build()
        .map_err(|_| FAILED)?;
    let api = Api {
        http,
        source,
        job,
        product_only,
        #[cfg(windows)]
        engine: Default::default(),
    };
    // A single deadline covers authentication, metadata, retries and transfer.
    // Never dereference shard.url, which may be a historical preview link.
    tokio::time::timeout(Duration::from_secs(12), async {
        api.verify().await?;
        let (bytes, parent) = checked_picture(&api, shard, index).await?;
        let pic = picture::Picture::new(parent, &bytes).ok_or(NOT_IMAGE)?;
        verify_picture(shard, &pic, job)?;
        Ok(pic)
    })
    .await
    .map_err(|_| "恢复原图超时，请稍后重试。".to_owned())?
}

fn current_page(index: &Index, parent: &str, page: &Value, title: &str, inherited: bool) -> Result<bool> {
    // Plain-text and structured pages share the same source revision.
    Ok(index.current(parent, &revision(page, title, "", false, inherited, true)?)?
        || index.current(parent, &revision(page, title, "", false, inherited, false)?)?)
}

// Recovery and OCR use the same authenticated metadata, version and byte checks.
// Return the original raster, never a thumbnail or the result of OCR.
async fn checked_picture(api: &Api<'_>, shard: &Shard, index: &Index) -> Result<(Vec<u8>, String)> {
    let source = api.source;
    let product_only = api.product_only || scope::limited(&shard.url);
    let id = &shard.content_id;
    if shard.kind != "attachment"
        || shard.part != 0
        || !picture::candidate(&shard.title)
        || id.is_empty()
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_digit())
        || shard.source != hash(format!("{}\n{}", source.url, source.username.to_lowercase()))
    {
        return Err(CHANGED.into());
    }
    if product_only && !shard.product_visible() {
        return Err(EXCLUDED.into());
    }
    let meta = api.json(api.url(&format!("content/{id}?expand=version,space,container"))?).await?;
    let size = shard.image_size().ok_or(NOT_IMAGE)?;
    if !(1..=picture::LIMIT).contains(&size) {
        return Err(LARGE.into());
    }
    if meta["type"] != "attachment"
        || content_id(&meta).as_ref() != Some(id)
        || meta["container"]["type"] != "page"
        || field(&meta, "/title") != shard.title
        || meta["extensions"]["fileSize"].as_u64() != Some(size as u64)
    {
        return Err(CHANGED.to_owned());
    }
    let owner = content_id(&meta["container"]).ok_or(INVALID)?;
    let parent = doc_key(&shard.source, "page", &owner);
    if shard.preview_parent().is_some_and(|key| key != parent) {
        return Err(CHANGED.to_owned());
    }
    if product_only && forbidden_metadata(&meta) {
        return Err(EXCLUDED.to_owned());
    }
    let title = text::plain(field(&meta, "/container/title"));
    let inherited = product_only && !scope::category(&shard.title) && !scope::category(&title);
    if title.is_empty() || revision(&meta, &shard.title, &title, false, inherited, false)? != shard.version {
        return Err(CHANGED.to_owned());
    }
    let page = api.json(api.url(&format!("content/{owner}?expand=version,space,ancestors"))?).await?;
    if page["type"] != "page"
        || content_id(&page).as_ref() != Some(&owner)
        || text::plain(field(&page, "/title")) != title
    {
        return Err(CHANGED.to_owned());
    }
    let inherited = if product_only { product_page(&page)?.ok_or(EXCLUDED)? } else { false };
    if !current_page(index, &parent, &page, &title, inherited)? {
        return Err(CHANGED.to_owned());
    }
    let bytes = if let Some(pic) = &shard.picture {
        if pic.parent != parent {
            return Err(CHANGED.into());
        }
        pic.bytes().ok_or(NOT_IMAGE)?
    } else {
        let target = api.picture_url(&meta, &owner, &shard.title).ok_or(CHANGED)?;
        if target.query_pairs().any(|(key, val)| {
            key.eq_ignore_ascii_case("version") && val.parse::<u64>().ok() != meta["version"]["number"].as_u64()
        }) {
            return Err(CHANGED.into());
        }
        api.fetch(target, size).await?
    };
    if bytes.len() != size || !picture::matches_name(&shard.title, &bytes) {
        return Err(NOT_IMAGE.into());
    }
    Ok((bytes, parent))
}

#[cfg(test)]
#[tokio::test]
async fn restores_only_the_authenticated_matching_picture_and_parent() {
    use axum::{
        extract::{OriginalUri, Query},
        http::HeaderMap,
        response::IntoResponse,
        routing::get,
        Json, Router,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    // 192 x 96 blank raster: a valid diagram can have no recognizable words.
    let png = STANDARD
        .decode(concat!(
            "iVBORw0KGgoAAAANSUhEUgAAAMAAAABgCAIAAADEouq+AAAAvUlEQVR42u3SMQ0AAAzDsPIn3YLYsceGECWFg0iAgTAQ",
            "BsJAYCAMhIEwEBgIA2EgDAQGwkAYCAOBgTAQBsJAGAgMhIEwEAYCA2EgDISBwEAYCANhIDAQBsJAGAgDgYEwEAbCQGAg",
            "DISBMBAYCANhIAwEBsJAGAgDgYEwEAbCQBgIDISBMBAGAgNhIAyEgcBAGAgDYSAwEAbCQBgIA4GBMBAGwkBgIAyEgTAQ",
            "GAgDYSAMBAbCQBgIA2EgMBA/Bo6UNJq67Z7hAAAAAElFTkSuQmCC"
        ))
        .unwrap();
    let state = Arc::new(Mutex::new(("ok", Vec::new())));
    let requests = state.clone();
    let bytes = png.clone();
    let handler = move |OriginalUri(uri): OriginalUri,
                        Query(query): Query<HashMap<String, String>>,
                        headers: HeaderMap| {
        let mut bytes = bytes.clone();
        let requests = requests.clone();
        async move {
            assert!(headers.contains_key("authorization"));
            let mode = {
                let mut calls = requests.lock().unwrap();
                calls.1.push(uri.path().to_owned());
                calls.0
            };
            match uri.path() {
                "/rest/api/user/current" => {
                    Json(json!({"username":if mode=="identity" {"other"} else {"fixture"}})).into_response()
                }
                "/rest/api/content/4" => {
                    assert_eq!(query["expand"], "version,space,container");
                    let mut meta = json!({"id":"4","type":"attachment","title":"guide.png","version":{"number":1},
                        "container":{"id":"3","type":"page","title":"设备 FAQ"},
                        "extensions":{"fileSize":bytes.len()},"_links":{"download":"/download/attachments/3/guide.png?version=1"}});
                    match mode {
                        "id" => meta["id"] = json!("5"),
                        "name" => meta["title"] = json!("other.png"),
                        "moved" => meta["container"]["id"] = json!("9"),
                        "version" => meta["version"]["number"] = json!(2),
                        "size" => meta["extensions"]["fileSize"] = json!(bytes.len() + 1),
                        "external" => {
                            meta["_links"]["download"] = json!("http://127.0.0.1:1/download/attachments/3/guide.png")
                        }
                        "path" => meta["_links"]["download"] = json!("/download/attachments/3/other.png"),
                        "wrong-version" => {
                            meta["_links"]["download"] = json!("/download/attachments/3/guide.png?version=2")
                        }
                        _ => {}
                    }
                    Json(meta).into_response()
                }
                "/rest/api/content/3" => {
                    assert_eq!(query["expand"], "version,space,ancestors");
                    let mut page =
                        json!({"type":"page","id":"3","title":"设备 FAQ","ancestors":[],"version":{"number":1}});
                    match mode {
                        "new-page" => page["version"]["number"] = json!(2),
                        "different-page" => page["id"] = json!("8"),
                        "forbidden" => page["ancestors"] = json!([{"title":"研发周报"}]),
                        _ => {}
                    }
                    Json(page).into_response()
                }
                // Without a legacy preview link the remote metadata is the
                // first source of the new parent ID. A same-title page is
                // insufficient if this parent has no approved local revision.
                "/rest/api/content/9" if mode == "moved" => {
                    Json(json!({"type":"page","id":"9","title":"设备 FAQ","ancestors":[],"version":{"number":1}}))
                        .into_response()
                }
                "/download/attachments/3/guide.png" => {
                    if mode == "truncated" {
                        bytes.pop();
                    }
                    bytes.into_response()
                }
                _ => panic!("unexpected endpoint: {uri}"),
            }
        }
    };
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let source = Source {
        url: format!("http://{}", socket.local_addr().unwrap()),
        username: "fixture".into(),
        password: "test-only".into(),
    };
    let server =
        tokio::spawn(async move { axum::serve(socket, Router::new().route("/{*path}", get(handler))).await.unwrap() });
    let origin = hash(format!("{}\nfixture", source.url));
    let parent = doc_key(&origin, "page", "3");
    let root = tempfile::tempdir().unwrap();
    let mut index = Index::open(root.path()).unwrap();
    let job = Job::new(Default::default());
    let mut item = Shard {
        schema: 1,
        source: origin.clone(),
        content_id: "4".into(),
        kind: "attachment".into(),
        title: "guide.png".into(),
        url: format!("{}/pages/3?preview=/3/4/guide.png", source.url),
        version: format!("1:{}", hash("guide.png:设备 FAQ")),
        part: 0,
        parts: 1,
        partial: false,
        chunks: text::chunk(&format!("guide.png\n设备 FAQ\nimage/png {} B\n本机文字识别\n旧版识别结果", png.len())),
        picture: None,
        blocks: vec![],
    };
    for suffix in ["", ":rich1"] {
        index
            .save(Shard {
                schema: 1,
                source: origin.clone(),
                content_id: "3".into(),
                kind: "page".into(),
                title: "设备 FAQ".into(),
                url: format!("{}/pages/3", source.url),
                version: format!("1:{}{suffix}", hash("设备 FAQ:")),
                part: 0,
                parts: 1,
                partial: false,
                chunks: text::chunk("产品示例"),
                picture: None,
                blocks: vec![],
            })
            .unwrap();
        let pic = restore_image(&source, &item, &index, &job).await.unwrap();
        assert_eq!(pic.parent, parent);
        assert_eq!(pic.bytes().as_ref(), Some(&png));
        verify_picture(&item, &pic, &job).unwrap();
        item.title = "guide.jpg".into();
        assert!(verify_picture(&item, &pic, &job).is_err());
        item.title = "guide.png".into();
        #[cfg(windows)]
        if let Some(_engine) = super::ocr::Engine::new() {
            // Reproduce the pre-picture attachment in the actual OCR queue.
            // Exercise both parent revisions and both kinds of preview link.
            let image = doc_key(&origin, "attachment", "4");
            let mut partial: Shard = serde_json::from_value(serde_json::to_value(&item).unwrap()).unwrap();
            partial.partial = true;
            partial.chunks = text::chunk(&format!("guide.png\n设备 FAQ\nimage/png {} B", png.len()));
            index.save(partial).unwrap();
            assert_eq!(index.ocr_stats().unwrap().0, 1);
            state.lock().unwrap().1.clear();
            for _ in 0..2 {
                let mut ocr = Job::new(Default::default());
                ocr.ocr = true;
                ingest_scope(root.path(), &source, &ocr, || Ok(()), true).await.unwrap();
                assert_eq!(index.ocr_stats().unwrap().0, 0);
                assert_eq!(
                    index.image(&image).unwrap(),
                    Some(format!("data:image/png;base64,{}", STANDARD.encode(&png)))
                );
            }
            assert_eq!(state.lock().unwrap().1.iter().filter(|s| s.starts_with("/download/")).count(), 1);
        }
        // Older attachment links may not contain preview metadata.
        item.url = format!("{}/pages/4", source.url);
    }
    for mode in [
        "identity",
        "id",
        "name",
        "moved",
        "version",
        "size",
        "external",
        "path",
        "wrong-version",
        "new-page",
        "different-page",
        "truncated",
        "forbidden",
    ] {
        *state.lock().unwrap() = (mode, vec![]);
        job.update(|s| s.product_only = mode == "forbidden");
        assert!(restore_image(&source, &item, &index, &job).await.is_err(), "{mode}");
        let calls = state.lock().unwrap();
        assert_eq!(calls.1.iter().any(|s| s.starts_with("/download/")), mode == "truncated", "{mode}");
        if mode == "moved" {
            assert_eq!(calls.1.iter().filter(|path| *path == "/rest/api/content/9").count(), 1);
        }
    }
    server.abort();
}

#[cfg(test)]
#[tokio::test]
async fn upgrades_only_legacy_xmind_once_even_if_unsupported() {
    let root = tempfile::tempdir().unwrap();
    let mut index = Index::open(root.path()).unwrap();
    let source = Source { url: "https://example.org".into(), ..Default::default() };
    let job = Job::new(Default::default());
    let api = Api {
        http: Client::new(),
        source: &source,
        job: &job,
        product_only: false,
        #[cfg(windows)]
        engine: Default::default(),
    };
    let origin = hash("fixture");
    for (id, title, partial) in [("1", "计划.XMind", true), ("2", "表格.pdf", false)] {
        index
            .save(Shard {
                schema: 1,
                source: origin.clone(),
                content_id: id.into(),
                kind: "attachment".into(),
                title: title.into(),
                url: source.url.clone(),
                version: format!("1:{}", hash(format!("{title}:"))),
                part: 0,
                parts: 1,
                partial,
                picture: None,
                blocks: vec![],
                chunks: text::chunk(if partial { "元信息" } else { "已识别文字" }),
            })
            .unwrap();
        // No download link. A failed extraction should not run again on every pass.
        let row = serde_json::json!({"id":id, "title":title, "version":{"number":1}});
        for expected in [partial, false] {
            let changed = document(&api, &mut index, &row, "attachment", &origin, &mut HashSet::new()).await.unwrap();
            assert_eq!(changed, expected);
        }
    }
    assert_eq!(index.stats().unwrap(), (2, 2, 1));
    assert_eq!(index.search("已识别文字", 3).unwrap().len(), 1);
}

async fn document(
    api: &Api<'_>,
    index: &mut Index,
    row: &Value,
    kind: &str,
    source: &str,
    seen: &mut HashSet<String>,
) -> Result<bool> {
    let id = content_id(row).ok_or(INVALID)?;
    let key = doc_key(source, kind, &id);
    let inherited = if !api.product_only {
        false
    } else {
        match kind {
            "page" => match product_page(row)? {
                Some(flag) => flag,
                None => return Ok(false),
            },
            "attachment" => {
                let Some(parent) = product_parent(row) else { return Ok(false) };
                // The pages pass precedes attachments. Its accepted set already
                // excludes report bodies and forbidden ancestors, even for files
                // whose own names would otherwise match a product keyword.
                if !seen.contains(&doc_key(source, "page", &parent)) {
                    return Ok(false);
                }
                !scope::category(field(row, "/title")) && !scope::category(field(row, "/container/title"))
            }
            _ => return Ok(false),
        }
    };
    let mut title = text::plain(field(row, if kind == "space" { "/name" } else { "/title" }));
    let owner = text::plain(field(row, "/container/title"));
    if kind == "comment" {
        title = format!("{owner} · 评论 {id}");
    }
    if title.is_empty() {
        title = format!("{kind} {id}");
    }
    title = title.chars().take(768).collect();
    let xmind = kind == "attachment" && title.to_ascii_lowercase().ends_with(".xmind");
    let version = if kind == "space" {
        hash(format!("{title}\n{}", field(row, "/description/plain/value")))
    } else {
        revision(row, &title, &owner, xmind, inherited, kind == "page")?
    };
    let link = field(row, "/_links/webui");
    let url = if !link.is_empty() { api.link(link).map(|u| u.to_string()) } else { None }
        .unwrap_or_else(|| format!("{}/pages/viewpage.action?pageId={id}", api.source.url));
    let current = index.current(&key, &version)?;
    let mut blocks = Vec::new();
    let picture = if kind == "attachment" && picture::candidate(&title) {
        api.picture(row, source, &title, seen, index, &key, current).await?
    } else {
        None
    };
    if api.job.token.is_cancelled() {
        return Err(STOPPED.into());
    }
    // Check newly downloaded screenshots for excluded reports before exposing
    // their pixels. This includes old metadata-only entries without OCR.
    #[cfg(windows)]
    let screenshot_text = if api.product_only { picture.as_ref().and_then(|pic| api.screen_text(pic)) } else { None };
    #[cfg(not(windows))]
    let screenshot_text: Option<String> = None;
    if screenshot_text.as_deref().is_some_and(scope::report) {
        return Ok(false);
    }
    if current {
        let changed = picture.is_some();
        if let Some(pic) = picture {
            index.add_picture(&key, source, &version, pic)?;
        }
        seen.insert(key);
        return Ok(changed);
    }
    let mut partial = false;
    let mut retry = false;
    let body = match kind {
        "space" => text::plain(field(row, "/description/plain/value")),
        "attachment" => {
            let size = row["extensions"]["fileSize"].as_u64();
            let mime = field(row, "/metadata/mediaType");
            let meta = format!("{title}\n{owner}\n{mime} {}", size.map(|s| format!("{s} B")).unwrap_or_default());
            let mut content = screenshot_text.map(|s| format!("本机文字识别\n{s}"));
            if text::supported(&title) && size.is_none_or(|s| s <= text::MAX_ATTACHMENT as u64) {
                let path = field(row, "/_links/download");
                if let Some(target) = api.link(path).filter(|u| u.path().contains("/download/attachments/")) {
                    match api.fetch(target, text::MAX_ATTACHMENT).await {
                        Ok(data) => content = text::extract(&title, &data),
                        Err(err) if err == STOPPED => return Err(err),
                        Err(err) if xmind && matches!(err.as_str(), GONE | LARGE) => {}
                        Err(_) => retry = true,
                    }
                }
            }
            partial = content.is_none();
            if let Some(data) = content {
                format!("{meta}\n{data}")
            } else {
                meta
            }
        }
        _ => {
            let detail;
            let html = if let Some(html) = row.pointer("/body/view/value").and_then(Value::as_str) {
                html
            } else {
                // An incremental pass retrieves version headers first. Resolve the body
                // only after proving that the document is new or has changed.
                detail = api.json(api.url(&format!("content/{id}?expand=body.view,version"))?).await?;
                if detail["id"] != row["id"] || detail["version"]["number"] != row["version"]["number"] {
                    return Err(INVALID.into());
                }
                detail.pointer("/body/view/value").and_then(Value::as_str).ok_or(INVALID)?
            };
            if kind == "page" {
                blocks = rich::parse(html, &id, &api.source.url, source);
            }
            if blocks.is_empty() {
                text::markup(html)
            } else {
                rich::body(&blocks)
            }
        }
    };
    if api.product_only && scope::report(&body) {
        return Ok(false);
    }
    let chunks = text::chunk(if body.is_empty() { &title } else { &body });
    index.save(Shard {
        schema: 1,
        source: source.into(),
        content_id: id,
        kind: kind.into(),
        title,
        url,
        version: if retry { String::new() } else { version },
        part: 0,
        parts: 1,
        partial,
        chunks,
        blocks,
        picture,
    })?;
    seen.insert(key);
    if retry {
        api.job.update(|s| s.failed += 1);
    }
    Ok(true)
}

pub(super) async fn ingest(root: &Path, source: &Source, job: &Job, active: impl Fn() -> Result<()>) -> Result<()> {
    ingest_scope(root, source, job, active, scope::limited(&source.url)).await
}

async fn ingest_scope(
    root: &Path,
    source: &Source,
    job: &Job,
    active: impl Fn() -> Result<()>,
    product_only: bool,
) -> Result<()> {
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .user_agent("MilierX/Knowledge")
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(50))
        .build()
        .map_err(|_| FAILED)?;
    let api = Api {
        http,
        source,
        job,
        product_only,
        #[cfg(windows)]
        engine: Default::default(),
    };
    active()?;
    api.verify().await?;
    active()?;
    job.update(|s| s.product_only = product_only);
    if job.ocr {
        #[cfg(windows)]
        return recognize_queue(&api, root, active).await;
        #[cfg(not(windows))]
        return Err("当前系统不支持本地文字识别。".into());
    }
    #[cfg(not(test))]
    super::bind(root, source)?;
    job.update(|s| {
        if s.url != source.url || s.username != source.username {
            s.last_success = None;
        }
        s.bound = true;
        s.url = source.url.clone();
        s.username = source.username.clone();
        s.phase = "核对本地索引".into();
    });
    job.persist(root)?;
    let incremental = job.snapshot().last_success.is_some();
    let origin = hash(format!("{}\n{}", source.url, source.username.to_lowercase()));
    let mut index = Index::open(root)?;
    index.refresh()?;
    job.counts(&index)?;
    let mut seen = HashSet::new();
    let mut listed = HashSet::new();
    for (kind, label) in
        [("space", "空间"), ("page", "页面"), ("blogpost", "博客"), ("comment", "评论"), ("attachment", "附件")]
    {
        if product_only && !matches!(kind, "page" | "attachment") {
            continue;
        }
        active()?;
        job.update(|s| {
            s.product_only = product_only;
            s.phase = if product_only { format!("筛选产品{label}") } else { format!("读取{label}") };
        });
        let expected = if kind == "space" { None } else { Some(api.count(kind).await?) };
        // Track *all* unique metadata IDs for pagination and count validation.
        // Only accepted, complete records participate in the final prune.
        let previous = listed.len();
        let mut start = 0;
        let mut limit = if !product_only && !incremental && matches!(kind, "page" | "blogpost") { 25 } else { 100 };
        loop {
            active()?;
            let batch = match api.batch(kind, start, limit, incremental).await {
                Ok(v) => v,
                Err(e) if e == LARGE && limit > 1 => {
                    limit = (limit / 2).max(1);
                    continue;
                }
                Err(e) => return Err(e),
            };
            let results = batch["results"].as_array().ok_or(INVALID)?;
            if batch["start"].as_u64() != Some(start as u64) || batch["size"].as_u64() != Some(results.len() as u64) {
                return Err(INVALID.into());
            }
            if results.is_empty() {
                break;
            }
            let old = listed.len();
            for row in results {
                if job.token.is_cancelled() {
                    return Err(STOPPED.into());
                }
                if kind == "attachment"
                    && (text::supported(field(row, "/title")) || picture::candidate(field(row, "/title")))
                {
                    active()?;
                }
                let result = match content_id(row) {
                    Some(id) if listed.insert(doc_key(&origin, kind, &id)) => {
                        document(&api, &mut index, row, kind, &origin, &mut seen).await
                    }
                    Some(_) => Ok(false),
                    None => Err(INVALID.into()),
                };
                let changed = match result {
                    Ok(v) => v,
                    Err(e) if e == INVALID => {
                        job.update(|s| s.failed += 1);
                        false
                    }
                    Err(e) => return Err(e),
                };
                job.update(|s| {
                    s.scanned += 1;
                    if changed {
                        s.updated += 1
                    } else {
                        s.skipped += 1
                    }
                });
            }
            if old == listed.len() {
                return Err("Confluence 分页没有返回新条目，已停止以避免重复读取。".into());
            }
            start += results.len();
            job.counts(&index)?;
            job.persist(root)?;
            if field(&batch, "/_links/next").is_empty() && expected.is_none_or(|e| start >= e) {
                break;
            }
        }
        if expected.is_some_and(|n| n != listed.len() - previous) {
            job.update(|s| s.failed += 1);
        }
    }
    active()?;
    if job.snapshot().failed > 0 {
        return Err("部分条目读取失败或学习期间源站有变动，请重新增量学习。".into());
    }
    // Only prune on a complete permission-checked pass. A failed page must never delete a whole space.
    api.verify().await?;
    active()?;
    if product_only {
        index.prune_scoped(&origin, &seen, &listed)?;
    } else {
        index.prune(&origin, &seen)?;
    }
    job.counts(&index)?;
    Ok(())
}

#[cfg(windows)]
async fn ocr_attachment(api: &Api<'_>, shard: &Shard, pages: &Index) -> Result<Option<(Vec<u8>, Option<String>)>> {
    const FILE_BYTES: usize = 16 * 1024 * 1024;
    if picture::candidate(&shard.title) {
        let (data, parent) = checked_picture(api, shard, pages).await?;
        return Ok(Some((data, Some(parent))));
    }
    let id = &shard.content_id;
    if !id.bytes().all(|b| b.is_ascii_digit()) || (api.product_only && !shard.product_visible()) {
        return Ok(None);
    }
    // Never download a URL from a synced shard. Ask the authenticated source for
    // a fresh link. A deleted, changed or invalid item must not stall the queue.
    let expand = if api.product_only { "version,space,container" } else { "version,container" };
    let meta = api.json(api.url(&format!("content/{id}?expand={expand}"))?).await?;
    let number = meta["version"]["number"].as_u64().ok_or(INVALID)?;
    if meta["type"] != "attachment"
        || !shard.version.starts_with(&format!("{number}:"))
        || meta["extensions"]["fileSize"].as_u64().is_some_and(|n| n > FILE_BYTES as u64)
    {
        return Ok(None);
    }
    if api.product_only {
        let Some(parent) = product_parent(&meta) else { return Ok(None) };
        if content_id(&meta).as_deref() != Some(id.as_str()) || text::plain(field(&meta, "/title")) != shard.title {
            return Ok(None);
        }
        // The file or its parent may have moved since the last full pass.
        // Recheck live ancestry and require the current, already approved page.
        let page = api.json(api.url(&format!("content/{parent}?expand=version,space,ancestors"))?).await?;
        let Some(inherited) = product_page(&page)? else { return Ok(None) };
        let title = text::plain(field(&page, "/title"));
        if page["type"] != "page"
            || content_id(&page).as_deref() != Some(parent.as_str())
            || !current_page(pages, &doc_key(&shard.source, "page", &parent), &page, &title, inherited)?
        {
            return Ok(None);
        }
    }
    let Some(target) =
        api.link(field(&meta, "/_links/download")).filter(|u| u.path().contains("/download/attachments/"))
    else {
        return Ok(None);
    };
    api.fetch(target, FILE_BYTES).await.map(|data| Some((data, None)))
}

#[cfg(windows)]
async fn recognize_queue(api: &Api<'_>, root: &Path, active: impl Fn() -> Result<()>) -> Result<()> {
    use super::ocr;
    use futures::{stream::FuturesOrdered, StreamExt};
    const BATCH_BYTES: usize = 128 * 1024 * 1024;
    const FILE_BYTES: usize = 16 * 1024 * 1024;
    const PAGES: u32 = 96;
    let mut index = Index::open(root)?;
    index.refresh()?;
    let pages_index = Index::open(root)?;
    let mut engine = None;
    let mut bytes = 0;
    let mut pages = 0;
    api.job.update(|s| s.phase = "本机识别图片和 PDF".into());
    // Overlap image downloads on high-latency networks. Reserve the full file
    // limit for every in-flight request. PDF page counts are unknown until opened.
    let mut keys = index.pending_ocr()?.into_iter().peekable();
    let mut downloads = FuturesOrdered::new();
    let mut reading_pdf = false;
    while pages < PAGES {
        if api.job.token.is_cancelled() {
            return Err(STOPPED.into());
        }
        while !reading_pdf
            && downloads.len() < 4
            && bytes + (downloads.len() + 1) * FILE_BYTES <= BATCH_BYTES
            && pages as usize + downloads.len() < PAGES as usize
        {
            active()?;
            let Some(key) = keys.peek() else { break };
            let item = index.read_ocr(key)?;
            let pdf = item.shard.title.to_ascii_lowercase().ends_with(".pdf");
            if pdf && !downloads.is_empty() {
                break;
            }
            keys.next();
            reading_pdf = pdf;
            let pages_index = &pages_index;
            downloads.push_back(async move {
                let response = ocr_attachment(api, &item.shard, pages_index).await;
                (item, pdf, response)
            });
        }
        let Some((mut item, pdf, response)) = downloads.next().await else { break };
        reading_pdf = false;
        active()?;
        if api.job.token.is_cancelled() {
            return Err(STOPPED.into());
        }
        let attachment = match response {
            Ok(value) => value,
            Err(e) if matches!(e.as_str(), GONE | INVALID | LARGE | NOT_IMAGE | CHANGED | EXCLUDED) => None,
            Err(e) => return Err(e),
        };
        let result = if let Some((data, _)) = &attachment {
            bytes += data.len();
            if engine.is_none() {
                engine = ocr::Engine::new();
            }
            engine.as_ref().ok_or("未发现 Windows 文字识别语言包，请在系统语言设置中安装。")?.recognize(
                data,
                pdf,
                item.offset,
                PAGES - pages,
                &api.job.token,
            )
        } else {
            None
        };
        let mut saved = false;
        if let Some(batch) = result {
            pages += batch.pages;
            item.text.push_str(&batch.text);
            item.offset += batch.pages;
            if (api.product_only || scope::limited(&item.shard.url)) && scope::report(&item.text) {
                // Clear any earlier pending pages and retire a cached bitmap too.
                index.checkpoint(&item, true)?;
                if picture::candidate(&item.shard.title) {
                    item.shard.version = scope::WITHDRAWN.into();
                    item.shard.picture = None;
                    index.save(item.shard)?;
                }
            } else if !batch.complete {
                index.checkpoint(&item, false)?;
            } else {
                // Encode only after the complete OCR pass has cleared the scope check.
                let picture = match attachment {
                    Some((data, Some(parent))) if item.shard.picture.is_none() => picture::Picture::new(parent, &data),
                    _ => None,
                };
                if item.text.trim().is_empty() {
                    // No searchable text, but a diagram is still useful offline.
                    // add_picture leaves this version's completed checkpoint intact.
                    if let Some(pic) = picture {
                        let s = &item.shard;
                        index.add_picture(
                            &doc_key(&s.source, "attachment", &s.content_id),
                            &s.source,
                            &s.version,
                            pic,
                        )?;
                        saved = true;
                    }
                    index.checkpoint(&item, true)?;
                } else {
                    let header = &item.shard.chunks[0].text;
                    item.shard.chunks = text::chunk(&format!("{header}\n本机文字识别\n{}", item.text));
                    item.shard.partial = false;
                    if let Some(pic) = picture {
                        item.shard.picture = Some(pic);
                    }
                    index.save(item.shard)?;
                    saved = true;
                }
            }
        } else {
            index.checkpoint(&item, true)?;
        }
        api.job.update(|s| {
            s.scanned += 1;
            s.ocr_pages = pages;
            if saved {
                s.updated += 1
            } else {
                s.skipped += 1
            }
        });
        if api.job.token.is_cancelled() {
            return Err(STOPPED.into());
        }
    }
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn product_pass_checks_metadata_before_body_download_and_owner_before_attachment() {
    use axum::{
        extract::{OriginalUri, Query},
        response::IntoResponse,
        routing::get,
        Json, Router,
    };
    use serde_json::json;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    let page = |id: &str, title: &str, space: &str, parents: &[&str]| {
        json!({"type":"page","id":id,"title":title,"space":{"name":space},"version":{"number":1},
          "ancestors":parents.iter().map(|v|json!({"title":v})).collect::<Vec<_>>()})
    };
    let attachment = |id: &str, title: &str, owner: &str, owner_type: &str| {
        json!({"type":"attachment","id":id,"title":title,"space":{"name":"公开资料"},"version":{"number":1},
            "container":{"type":owner_type,"id":owner,"title":"设备清点"},
            "_links":{"download":format!("/download/attachments/{owner}/{id}.txt")}})
    };
    let pages = vec![
        // The first two pages of results contain no eligible records.
        page("1", "FAQ 工作周报", "资料", &[]),
        page("2", "产品介绍", "资料", &["产品手册", "内部通知"]),
        page("3", "使用手册", "人事管理", &[]),
        page("4", "办公椅搬迁", "资料", &[]),
        page("5", "设备清点", "资料", &["产品介绍", "仓储"]),
        page("6", "产品手册", "资料", &[]),
        page("7", "设备清点", "产品资料", &[]),
    ];
    let attachments = vec![
        attachment("11", "产品介绍.txt", "2", "page"),
        attachment("12", "交付功能单.txt", "6", "page"),
        attachment("13", "FAQ.txt", "5", "blogpost"),
        attachment("14", "工作日报.txt", "5", "page"),
        attachment("15", "设备登记.txt", "5", "page"),
        attachment("16", "交付功能单.txt", "7", "page"),
        attachment("17", "操作说明.txt", "5", "page"),
    ];
    let requested = Arc::new(Mutex::new(Vec::new()));
    let calls = requested.clone();
    let handler = move |OriginalUri(uri): OriginalUri, Query(query): Query<HashMap<String, String>>| {
        let calls = calls.clone();
        let pages = pages.clone();
        let attachments = attachments.clone();
        async move {
            let path = uri.path();
            match path {
                "/rest/api/user/current" => Json(json!({"username":"fixture"})).into_response(),
                "/rest/api/search" | "/rest/api/content/search" => {
                    let (items, expand) = match query["cql"].as_str() {
                        "type=page" => (pages, "version,space,ancestors"),
                        "type=attachment" => (attachments, "version,space,container"),
                        _ => panic!("unexpected category request {uri}"),
                    };
                    if path == "/rest/api/search" {
                        return Json(json!({"totalSize":items.len()})).into_response();
                    }
                    assert_eq!(query["expand"], expand);
                    let start = query["start"].parse::<usize>().unwrap();
                    let batch = items.iter().skip(start).take(2).collect::<Vec<_>>();
                    Json(json!({"start":start,"size":batch.len(),"results":batch})).into_response()
                }
                _ => {
                    calls.lock().unwrap().push(path.to_owned());
                    if let Some(id) = path.strip_prefix("/rest/api/content/") {
                        assert_eq!(query["expand"], "body.view,version");
                        let body =
                            if id == "6" { "今日工作：整理会议记录" } else { "设备登记与盘点流程" };
                        return Json(json!({"id":id,"version":{"number":1},"body":{"view":{"value":body}}}))
                            .into_response();
                    }
                    if path.ends_with("/17.txt") { "本周工作：安排场地" } else { "交付示例文本" }.into_response()
                }
            }
        }
    };
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let source = Source {
        url: format!("http://{}", socket.local_addr().unwrap()),
        username: "fixture".into(),
        password: "fixture-only".into(),
    };
    let server = tokio::spawn(async move {
        axum::serve(socket, Router::new().route("/{*path}", get(handler))).await.unwrap();
    });
    let root = tempfile::tempdir().unwrap();
    let job = Job::new(Default::default());
    // Force the same policy on an ephemeral local fixture; no intranet connection.
    ingest_scope(root.path(), &source, &job, || Ok(()), true).await.unwrap();
    server.abort();
    assert_eq!(
        *requested.lock().unwrap(),
        [
            "/rest/api/content/5",
            "/rest/api/content/6",
            "/rest/api/content/7",
            "/download/attachments/5/15.txt",
            "/download/attachments/7/16.txt",
            "/download/attachments/5/17.txt",
        ]
    );
    let status = job.snapshot();
    assert_eq!((status.scanned, status.failed, status.documents), (14, 0, 4));
    let origin = hash(format!("{}\nfixture", source.url));
    let index = Index::open(root.path()).unwrap();
    for (kind, id, title, owner) in [("page", "5", "设备清点", ""), ("attachment", "15", "设备登记.txt", "设备清点")]
    {
        let key = doc_key(&origin, kind, id);
        let version = format!(
            "1:{}{}{}",
            hash(format!("{title}:{owner}")),
            if kind == "page" { ":rich1" } else { "" },
            scope::INHERITED
        );
        assert!(index.current(&key, &version).unwrap());
    }
    for (kind, id) in [("page", "6"), ("attachment", "17")] {
        assert!(index.read_document(Some(&doc_key(&origin, kind, id)), None).unwrap().is_none());
    }
}
