use super::*;
use axum::{
    extract::{OriginalUri, Query},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(windows)]
#[test]
fn retries_replacing_a_shard_when_a_reader_temporarily_blocks_rename() {
    use std::os::windows::fs::OpenOptionsExt;
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("sample.json");
    atomic(&path, b"one").unwrap();
    let held = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        drop(held);
    });
    let result = atomic(&path, b"two");
    release.join().unwrap();
    result.unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"two");
    assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
}

fn source(site: &str) -> Source {
    Source { url: site.into(), username: "fixture".into(), password: "fake-only".into() }
}

#[test]
fn restricts_credential_targets_and_keeps_site_context() {
    let mut s = source("http://10.0.0.1:8090/wiki///");
    confluence::normalize(&mut s).unwrap();
    assert_eq!(s.url, "http://10.0.0.1:8090/wiki");
    for u in [
        "http://example.org",
        "file:///tmp",
        "https://one:two@example.org",
        "https://example.org/#session",
        "https://example.org/?token=yes",
    ] {
        assert!(confluence::normalize(&mut source(u)).is_err());
    }
}

#[test]
fn markup_cleaning_removes_executable_markup_and_credentials() {
    let content=text::markup("<style>leak</style><script>secret</script><h1>病例 &amp; 业务</h1><p>授权码 &#x6D4B;&#35797;</p><p>密码: veryprivate</p><pre>Authorization: Bearer privatevalue</pre>");
    assert!(content.contains("病例 & 业务") && content.contains("测试"));
    assert!(!content.contains("leak") && !content.contains("secret") && !content.contains("private"));
    let raw = "表单规则与流程😊".repeat(450);
    let pieces = text::chunk(&raw);
    assert!(pieces.len() > 4);
    assert!(pieces.iter().all(|chunk| chunk.text.chars().count() <= 640));
    assert!(pieces.last().unwrap().text.ends_with('😊'));
    let v = text::vector(&text::terms("流程"));
    assert!(text::similarity(&v, &v) > 0.99);
    assert!(text::similarity(&v, &text::vector(&text::terms("天气"))) < 0.8);
}

#[test]
fn office_document_has_no_external_dependency() {
    use zip::write::SimpleFileOptions;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    writer.start_file("word/document.xml", SimpleFileOptions::default()).unwrap();
    writer.write_all("<w:p><w:t>审批</w:t><w:t>方案</w:t></w:p>".as_bytes()).unwrap();
    writer.start_file("word/embeddings/junk", SimpleFileOptions::default()).unwrap();
    writer.write_all(b"ignored").unwrap();
    let data = writer.finish().unwrap().into_inner();
    assert_eq!(text::extract("case.DOCX", &data).unwrap(), "审批方案");
    assert_eq!(text::extract("case.pdf", &data), None);
    assert_eq!(text::extract("case.docx", b"corrupt"), None);
}

fn shard(id: &str, body: &str, version: &str) -> index::Shard {
    index::Shard {
        schema: 1,
        source: hash("source"),
        content_id: id.into(),
        kind: "page".into(),
        title: "示例".into(),
        url: "https://example.org/pages".into(),
        version: version.into(),
        part: 0,
        parts: 1,
        partial: false,
        chunks: text::chunk(body),
        blocks: Vec::new(),
        picture: None,
    }
}

#[test]
fn reads_ordered_local_parts_without_repeating_overlap_or_silently_truncating() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    let raw = (0..15500).map(|i| format!("第{i}节，中文检索和内容校验。\n")).collect::<String>();
    let item = shard("7", &raw, "1");
    assert!(item.chunks.len() > 256);
    let id = index::doc_key(&item.source, &item.kind, "7");
    let legacy = item.url.clone();
    index.save(item).unwrap();
    let result = index.read_document(Some(&id), None).unwrap().unwrap();
    assert_eq!(result.text.len(), raw.trim().len());
    assert!(result.text == raw.trim());
    assert_eq!(index.read_document(None, Some(&legacy)).unwrap().unwrap().id, id);
    assert!(index.read_document(Some("unknown"), Some(&legacy)).unwrap().is_none());
    assert!(index.read_document(None, Some("https://example.org/other")).unwrap().is_none());
    index.save(shard("8", "other", "1")).unwrap();
    assert!(index.read_document(None, Some(&legacy)).unwrap().is_none());
    rusqlite::Connection::open(dir.path().join("knowledge-local.sqlite3"))
        .unwrap()
        .execute("DELETE FROM shards WHERE doc=?1 AND part=0", [&id])
        .unwrap();
    assert!(index.read_document(Some(&id), None).is_err());
}

#[test]
fn ranks_readable_pages_first_and_finds_related_material_for_empty_entries() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    let mut heading = shard("1", "报销流程", "1");
    heading.title = "报销流程".into();
    index.save(heading).unwrap();
    let mut guide = shard("2", "报销流程第一步，填写表格并核对信息。", "1");
    guide.title = "报销流程使用说明".into();
    index.save(guide).unwrap();
    let mut info = shard("3", "报销流程.pdf\napplication/pdf", "1");
    info.kind = "attachment".into();
    info.title = "报销流程.pdf".into();
    info.partial = true;
    index.save(info).unwrap();
    let rows = index.search("报销流程", 5).unwrap();
    assert_eq!(rows.len(), 3);
    assert!(!rows[0].partial && !rows[0].title_only);
    for entry in &rows[1..] {
        let doc = index.read_document(Some(&entry.id), None).unwrap().unwrap();
        assert!(doc.partial || doc.title_only);
        assert_eq!(doc.related.len(), 1);
        assert_eq!(doc.related[0].id, rows[0].id);
    }
}

#[test]
fn supports_offline_search_replacement_and_remote_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    index.save(shard("1", "大数据接口的流程", "1")).unwrap();
    index.save(shard("2", "外部系统", "1")).unwrap();
    assert_eq!(index.stats().unwrap(), (2, 2, 0));
    assert_eq!(index.search("接口", 10).unwrap().len(), 1);
    assert!(index.search("' OR *", 6).is_ok());
    index.save(shard("1", "另外一篇", "2")).unwrap();
    assert!(index.search("接口", 10).unwrap().is_empty());
    assert_eq!(index.search("篇", 1).unwrap().len(), 1);
    let keep = index::doc_key(&hash("source"), "page", "2");
    index.prune(&hash("source"), &HashSet::from([keep.clone()])).unwrap();
    assert!(index.current(&keep, "1").unwrap());
    assert_eq!(index.stats().unwrap(), (1, 1, 0));
    let path = fs::read_dir(dir.path().join("knowledge")).unwrap().next().unwrap().unwrap().path();
    let key = path.file_stem().unwrap().to_str().unwrap();
    let mut data: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(validate_knowledge(key, &data));
    assert!(!validate_knowledge("../wrong", &data));
    data["url"] = json!("javascript:alert()");
    assert!(!validate_knowledge(key, &data));
    fs::remove_file(path).unwrap();
    index.refresh().unwrap();
    assert_eq!(index.stats().unwrap(), (0, 0, 0));
}

#[test]
fn scopes_each_origin_and_only_prunes_the_refreshed_source() {
    let dir = tempfile::tempdir().unwrap();
    let first = hash("https://example.org\none");
    let second = hash("https://example.org\ntwo");
    let mut index = Index::open(dir.path()).unwrap();
    let mut a = shard("1", "共享术语，属于甲", "1");
    a.source = first.clone();
    index.save(a).unwrap();
    assert_eq!(index.search("共享", 5).unwrap().len(), 1);
    let mut b = shard("1", "共享术语，属于乙", "1");
    b.source = second.clone();
    index.save(b).unwrap();
    assert!(index.search("共享", 5).unwrap().is_empty());
    Status { url: "https://example.org".into(), username: "one".into(), bound: true, ..Status::default() }
        .persist(dir.path())
        .unwrap();
    let index = Index::open(dir.path()).unwrap();
    assert_eq!(index.stats().unwrap().0, 1);
    let hits = index.search("共享", 5).unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].text.contains("甲"));
    let other = index::doc_key(&second, "page", "1");
    assert!(index.read_document(Some(&other), None).unwrap().is_none());
    assert_eq!(index.read_document(None, Some(&hits[0].url)).unwrap().unwrap().text, hits[0].text);
    index.prune(&first, &HashSet::new()).unwrap();
    assert_eq!(index.stats().unwrap().0, 0);
    assert!(index.current(&index::doc_key(&second, "page", "1"), "1").unwrap());
}

#[cfg(windows)]
#[test]
fn resumes_ocr_at_the_next_page_and_forgets_checkpoints_after_an_edit() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    for (id, title) in [("1", "面板.PNG"), ("2", "参考资料.pdf"), ("3", "素材.bin")] {
        let mut item = shard(id, title, "1");
        item.kind = "attachment".into();
        item.title = title.into();
        item.partial = true;
        index.save(item).unwrap();
    }
    assert_eq!(index.ocr_stats().unwrap(), (2, 0));
    let files = index.pending_ocr().unwrap();
    assert_eq!(files.len(), 2);
    let mut pdf = index.read_ocr(&files[0]).unwrap();
    assert_eq!(pdf.shard.content_id, "2");
    pdf.offset = 96;
    pdf.text = "已经识别的正文".into();
    index.checkpoint(&pdf, false).unwrap();
    let photo = index.read_ocr(&files[1]).unwrap();
    index.checkpoint(&photo, true).unwrap();
    drop(index);
    let mut index = Index::open(dir.path()).unwrap();
    assert_eq!(index.ocr_stats().unwrap(), (1, 1));
    let pdf = index.read_ocr(&files[0]).unwrap();
    assert_eq!((pdf.offset, pdf.text.as_str()), (96, "已经识别的正文"));
    let mut update = pdf.shard;
    update.version = "2".into();
    index.save(update).unwrap();
    let fresh = index.read_ocr(&files[0]).unwrap();
    assert_eq!(fresh.offset, 0);
    assert!(fresh.text.is_empty());
}

#[cfg(windows)]
#[tokio::test]
async fn vanished_attachment_and_oversized_pdf_do_not_block_the_queue() {
    let app = Router::new()
        .route("/rest/api/user/current", get(|| async { Json(json!({"username":"fixture"})) }))
        .route("/rest/api/content/1", get(|| async { StatusCode::NOT_FOUND }))
        .route(
            "/rest/api/content/2",
            get(|| async {
                Json(json!({"type":"attachment","version":{"number":1},"extensions":{"fileSize":30000000}}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = source(&format!("http://{}", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut index = Index::open(root).unwrap();
    let origin = hash(format!("{}\nfixture", api.url));
    for id in ["1", "2"] {
        let mut item = shard(id, "metadata", "1:placeholder");
        item.kind = "attachment".into();
        item.source = origin.clone();
        item.title = "test.pdf".into();
        item.partial = true;
        index.save(item).unwrap();
    }
    let previous = Status {
        url: api.url.clone(),
        username: api.username.clone(),
        last_success: Some(123),
        bound: true,
        ..Status::default()
    };
    previous.persist(root).unwrap();
    let mut job = Job::new(previous);
    job.ocr = true;
    job.run(root, &api, || Ok(())).await.unwrap();
    assert_eq!((job.snapshot().ocr_pending, job.snapshot().ocr_skipped, job.snapshot().skipped), (0, 2, 2));
    assert_eq!(job.snapshot().last_success, Some(123));
    server.abort();
}

#[cfg(windows)]
#[tokio::test]
async fn concurrent_image_fetches_are_bounded_and_resume_at_the_batch_limit() {
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let max = peak.clone();
    let app =
        Router::new().route("/rest/api/user/current", get(|| async { Json(json!({"username":"fixture"})) })).route(
            "/rest/api/content/{id}",
            get(move || {
                let running = active.clone();
                let max = max.clone();
                async move {
                    max.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                    running.fetch_sub(1, Ordering::SeqCst);
                    StatusCode::NOT_FOUND
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = source(&format!("http://{}", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let origin = hash(format!("{}\nfixture", api.url));
    let previous = Status { url: api.url.clone(), username: api.username.clone(), bound: true, ..Status::default() };
    previous.persist(root).unwrap();
    let mut index = Index::open(root).unwrap();
    for id in 1..=99 {
        let mut item = shard(&id.to_string(), "metadata", "1:placeholder");
        item.kind = "attachment".into();
        item.source = origin.clone();
        item.title = "item.png".into();
        item.partial = true;
        index.save(item).unwrap();
    }
    for (expected, remaining) in [(96, 3), (3, 0)] {
        let mut job = Job::new(Status::read(root).unwrap());
        job.ocr = true;
        job.run(root, &api, || Ok(())).await.unwrap();
        let state = job.snapshot();
        assert_eq!((state.scanned, state.ocr_pending), (expected, remaining));
    }
    assert!((2..=4).contains(&peak.load(Ordering::SeqCst)));
    server.abort();
}

fn fixture_row(id: u32, kind: &str, title: &str, v: usize) -> Value {
    json!({"id":id.to_string(),"type":kind,"title":title,"name":title,
      "version":{"number":v},"body":{"view":{"value":"<h2>页面正文</h2>"}},"space":{"name":"发布"},
      "container":{"title":"会议流程"},"_links":{"webui":format!("/pages/{id}"),"download":"/download/attachments/8/sample.txt"}})
}

#[tokio::test]
async fn signed_in_import_pagination_resume_and_attachment_rules() {
    let requested = Arc::new(AtomicUsize::new(0));
    let step = Arc::new(AtomicUsize::new(0));
    let calls = requested.clone();
    let state = step.clone();
    let handler = move |OriginalUri(uri): OriginalUri,
                        Query(params): Query<HashMap<String, String>>,
                        headers: HeaderMap| {
        let calls = calls.clone();
        let step = state.load(Ordering::Relaxed);
        async move {
            assert!(headers.get("authorization").is_some());
            if uri.path().ends_with("/api/content/1") {
                assert_eq!(step, 1);
                return Json(fixture_row(1, "page", "说明", 2)).into_response();
            }
            if uri.path().starts_with("/download/") {
                calls.fetch_add(1, Ordering::Relaxed);
                return "附件独有内容".into_response();
            }
            if uri.path().ends_with("user/current") {
                if step == 3 {
                    return Json(json!({"type":"anonymous"})).into_response();
                }
                return Json(json!({"username":"fixture","type":"known"})).into_response();
            }
            let kind = params.get("cql").and_then(|s| s.strip_prefix("type=")).unwrap_or("space");
            let n = match kind {
                "attachment" => 2,
                "page" => 2,
                _ => 1,
            };
            if uri.path().ends_with("/api/search") {
                return Json(json!({"totalSize":n})).into_response();
            }
            let start = params["start"].parse::<usize>().unwrap();
            if step == 2 && kind == "page" {
                return StatusCode::FORBIDDEN.into_response();
            }
            let name = match (kind, start) {
                ("attachment", 0) => "readme.txt",
                ("attachment", _) => "image.png",
                _ => "说明",
            };
            let mut row =
                fixture_row((start + 1) as u32, kind, name, if kind == "page" && start == 0 { 1 + step } else { 1 });
            if !params["expand"].contains("body.view") {
                row["body"] = Value::Null;
            }
            if kind == "space" {
                row["description"] = json!({"plain":{"value":"目录"}});
            }
            Json(json!({"results":[row],"start":start,"size":1,"limit":1,"_links":{"next":if start+1<n{"https://ignored.invalid"}else{""}}})).into_response()
        }
    };
    let app = Router::new().route("/{*path}", get(handler));
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = source(&format!("http://{}", server.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        axum::serve(server, app).await.unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let first = Job::new(Default::default());
    first.run(root, &api, || Ok(())).await.unwrap();
    let s = first.snapshot();
    assert_eq!((s.scanned, s.updated, s.documents, s.metadata_only), (7, 7, 7, 1));
    assert!(!String::from_utf8(fs::read(root.join("knowledge-local.json")).unwrap()).unwrap().contains("fake-only"));
    assert_eq!(requested.load(Ordering::Relaxed), 1);
    assert!(Index::open(root).unwrap().search("独有", 3).unwrap()[0].text.contains("附件独有内容"));
    step.store(1, Ordering::Relaxed);
    let next = Job::new(s.clone());
    next.run(root, &api, || Ok(())).await.unwrap();
    assert_eq!((next.snapshot().updated, next.snapshot().skipped), (1, 6));
    assert_eq!(requested.load(Ordering::Relaxed), 1);
    step.store(2, Ordering::Relaxed);
    let retry = Job::new(next.snapshot());
    assert!(retry.run(root, &api, || Ok(())).await.is_err());
    assert_eq!(retry.snapshot().last_success, next.snapshot().last_success);
    assert_eq!(Index::open(root).unwrap().stats().unwrap().0, 7);
    step.store(3, Ordering::Relaxed);
    let denied = Job::new(Default::default());
    assert!(denied.run(root, &api, || Ok(())).await.is_err());
    assert!(!denied.snapshot().bound);
    let stopped = Job::new(Default::default());
    stopped.token.cancel();
    assert_eq!(stopped.run(root, &api, || Ok(())).await, Err(STOPPED.into()));
    server.abort();
}

fn scoped(id: &str, title: &str, body: &str) -> index::Shard {
    let mut item = shard(id, body, "1");
    item.url = format!("http://10.0.0.1:8090/pages/viewpage.action?pageId={id}");
    item.title = title.into();
    item
}

#[test]
fn private_confluence_origins_default_to_product_docs_and_prioritize_report_indicators() {
    assert!(scope::limited("https://192.168.0.1:8090/wiki"));
    assert!(scope::limited("http://172.16.0.1:8090/"));
    assert!(!scope::limited("http://127.0.0.1:8090/"));
    assert!(!scope::limited("https://example.org:8090/"));
    assert!(!scope::limited("https://192.0.2.1:8090/"));
    assert!(scope::limited("http://10.0.0.1:8090/wiki/space"));
    assert!(!scope::limited("http://10.0.0.1:8080/wiki/space"));
    assert!(!scope::limited("https://wiki.invalid/p/10.0.0.1:8090/"));
    for title in ["FAQ", "产品简介", "用户手册", "功能介绍", "使用指南", "操作步骤", "常见问题", "Q&A"]
    {
        assert!(scope::category(title), "{title}");
    }
    for title in [
        "产品介绍-周 报",
        "FAQ 工作日\u{200b}报",
        "会议纪要·用户手册",
        "操作指南 月_报",
        "项目管理",
        "Weekly Report FAQ",
        "常见问题年报",
        "考勤系统操作手册",
        "部署说明",
        "产品说明.sql",
        "FAQ.msi",
    ] {
        assert!(!scope::category(title), "{title}");
    }
    for body in ["日\n报", "每日工作", "工作报告", "今日工作", "下周计划", "Monthly Report", "会议纪要"]
    {
        assert!(!scope::visible("page", "FAQ", "1", body, 0));
    }
    assert!(!scope::visible("comment", "FAQ", "1", "文本", 0));
    assert!(!scope::visible("blogpost", "产品介绍", "1", "文本", 0));
    assert!(!scope::visible("attachment", "FAQ.png", "1", "FAQ.png\n研发日报\nimage/png", 0));
    assert!(scope::visible("attachment", "图.png", "1", "图.png\n用户手册\nimage/png", 0));
    assert!(!scope::visible("page", "条目", "1", "未分类", 0));
    assert!(scope::visible("page", "条目", scope::INHERITED, "菜单设置", 0));
    assert!(!scope::visible("page", "周报", scope::INHERITED, "菜单设置", 0));
}

#[test]
fn upgrades_offline_library_without_touching_shards_and_filters_every_reader() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut index = Index::open(root).unwrap();
    let mut entries = Vec::new();
    for (id, title, text, allowed) in [
        ("1", "设备 FAQ", "MXMATCH 操作说明", true),
        ("2", "设备产品介绍", "MXMATCH 功能列表", true),
        ("3", "产品组工作日报", "MXMATCH 内容甲", false),
        ("4", "设备 FAQ", "MXMATCH 本周工作", false),
        ("5", "公司内部通知", "MXMATCH 内容乙", false),
    ] {
        let item = scoped(id, title, text);
        entries.push((index::doc_key(&item.source, &item.kind, id), item.url.clone(), allowed));
        assert_eq!(knowledge_visible(&serde_json::to_value(&item).unwrap()), allowed);
        index.save(item).unwrap();
    }
    let mut pdf = scoped("6", "附件.pdf", "附件.pdf\n开发日报\napplication/pdf");
    pdf.kind = "attachment".into();
    pdf.partial = true;
    index.save(pdf).unwrap();
    drop(index);
    // Simulate a pre-filter index that has already ingested the raw files.
    let conn = rusqlite::Connection::open(root.join("knowledge-local.sqlite3")).unwrap();
    conn.execute_batch("DROP VIEW readable_shards_v1; DROP TABLE product_policy_v1;").unwrap();
    drop(conn);
    let mut index = Index::open(root).unwrap();
    index.refresh().unwrap();
    assert_eq!(index.stats().unwrap(), (2, 2, 0));
    assert_eq!(index.ocr_stats().unwrap(), (0, 0));
    #[cfg(windows)]
    assert!(index.pending_ocr().unwrap().is_empty());
    assert!(index.product_only().unwrap());
    assert_eq!(index.search("MXMATCH", 20).unwrap().len(), 2);
    for query in ["日报", "周报", "产品介绍 月报", "会议纪要"] {
        assert!(index.search(query, 20).unwrap().is_empty());
    }
    for (id, url, allowed) in &entries {
        for (doc, old) in [(Some(id.as_str()), None), (None, Some(url.as_str()))] {
            assert_eq!(index.visible(doc, old).unwrap(), *allowed);
            assert_eq!(index.read_document(doc, old).unwrap().is_some(), *allowed);
        }
    }
    assert!(!index.visible(Some(&entries[2].0), Some(&entries[0].1)).unwrap());
    let listed = entries.iter().map(|r| r.0.clone()).collect();
    let seen = HashSet::from([entries[0].0.clone()]);
    index.prune_scoped(&hash("source"), &seen, &listed).unwrap();
    assert_eq!(fs::read_dir(root.join("knowledge")).unwrap().count(), 6);
    let mut reopened = Index::open(root).unwrap();
    reopened.refresh().unwrap();
    assert_eq!(reopened.stats().unwrap().0, 1);
    assert!(!reopened.visible(Some(&entries[1].0), None).unwrap());
    reopened.save(scoped("2", "产品介绍", "恢复上架")).unwrap();
    assert_eq!(reopened.stats().unwrap().0, 2);
}

#[test]
fn suppresses_a_whole_multipart_document_when_one_piece_is_denied_or_missing() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    let mut item = scoped("8", "图解.docx", "图解.docx\n使用手册\nMXMATCH");
    item.kind = "attachment".into();
    let id = index::doc_key(&item.source, &item.kind, "8");
    item.chunks.extend(text::chunk(&"章节操作示范".repeat(28000)));
    assert!(item.chunks.len() > 256);
    index.save(item).unwrap();
    assert!(index.visible(Some(&id), None).unwrap());
    let mut revision = scoped("8", "图解.docx", "图解.docx\n使用手册\nMXMATCH");
    revision.kind = "attachment".into();
    revision.chunks.extend(text::chunk(&"章节操作示范".repeat(28000)));
    revision.chunks.extend(text::chunk("每日工作"));
    index.save(revision).unwrap();
    assert!(!index.visible(Some(&id), None).unwrap());
    assert!(index.search("MXMATCH", 10).unwrap().is_empty());
    assert_eq!(index.stats().unwrap(), (0, 0, 0));
    let conn = rusqlite::Connection::open(dir.path().join("knowledge-local.sqlite3")).unwrap();
    conn.execute("DELETE FROM shards WHERE doc=?1 AND part>0", [&id]).unwrap();
    assert!(!index.visible(Some(&id), None).unwrap());
}

#[test]
fn ordinary_sites_remain_searchable_but_do_not_unlock_old_product_references() {
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    index.save(scoped("1", "工作日报", "不应显示")).unwrap();
    let mut ordinary = shard("8", "其他知识源的工作日报", "1");
    ordinary.source = hash("other");
    ordinary.title = "工作日报".into();
    index.save(ordinary).unwrap();
    let mut status = Status { last_source: Some(hash("other")), ..Status::default() };
    status.persist(dir.path()).unwrap();
    let index = Index::open(dir.path()).unwrap();
    status.counts(&index).unwrap();
    assert!(!status.product_only);
    assert!(status.check_references);
    assert_eq!(index.search("日报", 3).unwrap().len(), 1);
    assert!(!index.visible(Some(&index::doc_key(&hash("source"), "page", "1")), None).unwrap());
}

// A 4 × 4 RGB PNG, generated for these fixtures.
const SAMPLE_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNoYP8PRwzEcQByIhhh2VvquQAAAABJRU5ErkJggg==";

#[test]
fn validates_legacy_preview_ids_and_header_before_linking_images() {
    let mut attachment = shard("23", "guide 2.png\nFAQ\nimage/png 321 B\n本机文字识别\nimage/png 42 B", "v1");
    attachment.kind = "attachment".into();
    attachment.title = "guide 2.png".into();
    let link = |value: &str| format!("https://example.org/wiki?pageId=9&preview={value}");
    attachment.url = link("%2F9%2F23%2Fguide%202.png");
    assert_eq!(attachment.preview_parent(), Some(index::doc_key(&attachment.source, "page", "9")));
    assert_eq!(attachment.image_size(), Some(321));
    attachment.chunks = text::chunk("guide 2.png\nFAQ\nimage/png\n本机文字识别\nimage/png 42 B");
    assert_eq!(attachment.image_size(), None);
    for bad in [
        "/9/22/guide+2.png",
        "/9/23/other.png",
        "/../23/guide+2.png",
        "/9/23/guide+2.png&preview=/9/23/guide+2.png",
        "/9/23/guide+2.png/extra",
    ] {
        attachment.url = link(bad);
        assert_eq!(attachment.preview_parent(), None);
    }
}

#[tokio::test]
async fn restores_legacy_ocr_without_crossing_same_title_pages_or_workspace_changes() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use rich::Block;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut index = Index::open(root).unwrap();
    let source = hash("source");
    let id = index::doc_key(&source, "attachment", "23");
    let first = index::doc_key(&source, "page", "9");
    let second = index::doc_key(&source, "page", "10");
    for page in ["9", "10"] {
        let mut item = shard(page, "旧版操作说明", "1");
        item.title = "设备 FAQ".into();
        index.save(item).unwrap();
    }
    let png = STANDARD.decode(SAMPLE_PNG).unwrap();
    let body = format!("guide.png\n设备 FAQ\nimage/png {} B\n本机文字识别\n原识别内容", png.len());
    let mut attachment = shard("23", &body, "1");
    attachment.url = "https://example.org/wiki?pageId=9&preview=/9/23/guide.png".into();
    attachment.kind = "attachment".into();
    attachment.title = "guide.png".into();
    index.save(attachment).unwrap();
    drop(index);
    // Simulate the disposable SQL cache created before previews were indexed.
    rusqlite::Connection::open(root.join("knowledge-local.sqlite3"))
        .unwrap()
        .execute_batch("DROP TABLE preview_links_v1")
        .unwrap();
    let mut index = Index::open(root).unwrap();
    let page = index.read_document(Some(&first), None).unwrap().unwrap();
    assert_eq!(page.text, "旧版操作说明");
    let presented = serde_json::to_value(&page).unwrap();
    assert_eq!(presented["blocks"][1]["filename"], "guide.png");
    assert!(matches!(&page.blocks[..],[Block::Paragraph{..},Block::Image{id:Some(key),..}] if key==&id));
    assert!(index.read_document(Some(&second), None).unwrap().unwrap().blocks.is_empty());
    let old = index.read_document(Some(&id), None).unwrap().unwrap();
    assert!(matches!(&old.blocks[0],Block::Image{id:Some(key),..} if key==&id));
    assert_eq!(old.text, "原识别内容");
    let file = || Some(("Guide.PNG".to_owned(), SAMPLE_PNG.to_owned()));
    let active = std::cell::Cell::new(true);
    assert!(recover_picture(root, &mut index, &id, file(), || if active.replace(false) {
        Ok(())
    } else {
        Err("workspace changed".into())
    })
    .await
    .is_err());
    assert!(index.image(&id).unwrap().is_none());
    for (name, data) in [
        ("wrong.png", SAMPLE_PNG.into()),
        ("guide.png", STANDARD.encode(&png[..png.len() - 1])),
        ("guide.png", STANDARD.encode(vec![b'x'; png.len()])),
        ("guide.png", format!("data:image/png;base64,{SAMPLE_PNG}")),
    ] {
        let rejected = recover_picture(root, &mut index, &id, Some((name.into(), data)), || Ok(())).await;
        assert!(rejected.is_err());
        assert!(index.image(&id).unwrap().is_none());
    }
    let other = Status { last_source: Some(hash("other")), ..Status::default() };
    other.persist(root).unwrap();
    let mut switched = Index::open(root).unwrap();
    assert!(recover_picture(root, &mut switched, &id, file(), || Ok(())).await.is_err());
    Status::default().persist(root).unwrap();
    let data = recover_picture(root, &mut index, &id, file(), || Ok(())).await.unwrap();
    assert_eq!(data, format!("data:image/png;base64,{SAMPLE_PNG}"));
    drop(index);
    let mut reopened = Index::open(root).unwrap();
    assert_eq!(reopened.image(&id).unwrap().unwrap(), data);
    assert_eq!(recover_picture(root, &mut reopened, &id, None, || Ok(())).await.unwrap(), data);
    assert_eq!(reopened.read_document(Some(&id), None).unwrap().unwrap().text, old.text);
    reopened.save(scoped("9", "工作周报", "工作周报")).unwrap();
    assert!(reopened.image(&id).unwrap().is_none());
    assert!(recover_picture(root, &mut reopened, &id, file(), || Ok(())).await.is_err());
}

#[test]
fn validates_images_without_trusting_extensions_or_markup() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let data = STANDARD.decode(SAMPLE_PNG).unwrap();
    let parent = hash("page");
    let picture = picture::Picture::new(parent.clone(), &data).unwrap();
    assert_eq!(picture.data_uri().unwrap(), format!("data:image/png;base64,{SAMPLE_PNG}"));
    let mut oversized = data.clone();
    oversized[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
    for bytes in [b"<svg onload='alert(1)'></svg>".as_slice(), &oversized, &data[..16], b"%PDF-1.4 data"] {
        assert!(picture::Picture::new(parent.clone(), bytes).is_none());
    }
    let mut item = scoped("92", "FAQ.png", "FAQ.png\n产品介绍\nimage/png");
    item.kind = "attachment".into();
    item.picture = Some(picture);
    let key = hash(format!("{}:0", index::doc_key(&item.source, &item.kind, "92")));
    let mut value = serde_json::to_value(&item).unwrap();
    assert!(validate_knowledge(&key, &value));
    value["picture"]["data"] = json!(STANDARD.encode("<svg></svg>"));
    assert!(!validate_knowledge(&key, &value));
    value["picture"]["data"] = json!(SAMPLE_PNG);
    value["picture"]["parent"] = json!("../other-user");
    assert!(!validate_knowledge(&key, &value));
}

#[test]
fn page_images_follow_the_visible_parent_and_attachment_not_just_the_filename() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use rich::Block;
    let dir = tempfile::tempdir().unwrap();
    let mut index = Index::open(dir.path()).unwrap();
    let source = hash("source");
    let page = index::doc_key(&source, "page", "1");
    let file = index::doc_key(&source, "attachment", "11");
    let other = index::doc_key(&source, "attachment", "12");
    let parent = index::doc_key(&source, "page", "2");
    let mut page_info = scoped("1", "设备 FAQ", "第一步\n第二步");
    page_info.version = "1:rich1".into();
    page_info.blocks = vec![
        Block::Paragraph { text: "第一步".into() },
        Block::Image { id: Some("file:guide.png".into()), alt: "使用说明".into(), filename: None },
        Block::Paragraph { text: "第二步".into() },
        Block::Image { id: Some(other.clone()), alt: "不同页面".into(), filename: None },
    ];
    index.save(page_info).unwrap();
    index.save(scoped("2", "用户手册", "其他页面")).unwrap();
    for (id, owner) in [("11", &page), ("12", &parent)] {
        let mut img = scoped(id, "guide.png", "guide.png\n产品介绍\nimage/png");
        img.kind = "attachment".into();
        img.partial = true;
        img.picture = picture::Picture::new(owner.to_string(), &STANDARD.decode(SAMPLE_PNG).unwrap());
        index.save(img).unwrap();
    }
    let layout = index.read_document(Some(&page), None).unwrap().unwrap();
    assert_eq!(layout.text, "第一步\n第二步");
    let presented = serde_json::to_value(&layout).unwrap();
    assert_eq!(presented["blocks"][1]["filename"], "guide.png");
    assert_eq!(presented["blocks"][1]["alt"], "使用说明");
    assert!(presented["blocks"][3].get("filename").is_none());
    assert!(
        serde_json::from_value::<Block>(json!({"kind":"image","alt":"图示","id":file,"filename":"other.png"})).is_err()
    );
    assert_eq!(
        layout.blocks[1],
        Block::Image { id: Some(file.clone()), alt: "使用说明".into(), filename: Some("guide.png".into()) }
    );
    assert_eq!(layout.blocks[3], Block::Image { id: None, alt: String::new(), filename: None });
    let image = index.read_document(Some(&file), None).unwrap().unwrap();
    assert!(!image.partial && !image.title_only);
    assert_eq!(
        image.blocks,
        vec![Block::Image { id: Some(file.clone()), alt: String::new(), filename: Some("guide.png".into()) }]
    );
    assert_eq!(index.image(&file).unwrap().unwrap(), format!("data:image/png;base64,{SAMPLE_PNG}"));
    assert!(index.image(&page).unwrap().is_none());
    assert!(index.image("../other").unwrap().is_none());
    index.save(scoped("1", "产品 FAQ 工作日报", "内部记录")).unwrap();
    assert!(index.image(&file).unwrap().is_none());
    assert!(index.image(&other).unwrap().is_some());
    let mut hidden = scoped("12", "guide.png", "guide.png\n产品介绍\n本周工作");
    hidden.kind = "attachment".into();
    hidden.picture = picture::Picture::new(parent, &STANDARD.decode(SAMPLE_PNG).unwrap());
    index.save(hidden).unwrap();
    assert!(index.image(&other).unwrap().is_none());
}

#[tokio::test]
async fn upgrades_text_only_pages_and_cached_ocr_once_then_reads_after_shutdown() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let bytes = STANDARD.decode(SAMPLE_PNG).unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let calls = requests.clone();
    let handler = move |OriginalUri(uri): OriginalUri, Query(args): Query<HashMap<String, String>>| {
        let bytes = bytes.clone();
        let calls = calls.clone();
        async move {
            let path = uri.path();
            match path {
                "/rest/api/user/current" => Json(json!({"username":"fixture"})).into_response(),
                "/rest/api/search" => {
                    let n = match args["cql"].as_str() {
                        "type=page" | "type=attachment" => 1,
                        _ => 0,
                    };
                    Json(json!({"totalSize":n})).into_response()
                }
                "/rest/api/content/search" | "/rest/api/space" => {
                    let rows = match args.get("cql").map(String::as_str) {
                        Some("type=page") => {
                            vec![json!({"id":"7","type":"page","title":"设备 FAQ","version":{"number":1}})]
                        }
                        Some("type=attachment") => vec![
                            json!({"id":"8","type":"attachment","title":"guide.png","version":{"number":1},"container":{"id":"7","type":"page","title":"设备 FAQ"},"_links":{"download":"/download/attachments/7/guide.png?version=1"}}),
                        ],
                        _ => vec![],
                    };
                    Json(json!({"start":0,"size":rows.len(),"results":rows})).into_response()
                }
                "/rest/api/content/7" => {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"id":"7","version":{"number":1},"body":{"view":{"value":"<h2>显示设置</h2><img src='/download/attachments/7/guide.png'><p>保存后退出</p>"}}})).into_response()
                }
                "/download/attachments/7/guide.png" => {
                    calls.fetch_add(1, Ordering::SeqCst);
                    bytes.into_response()
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = source(&format!("http://{}", listener.local_addr().unwrap()));
    let handle =
        tokio::spawn(
            async move { axum::serve(listener, Router::new().route("/{*path}", get(handler))).await.unwrap() },
        );
    let root = tempfile::tempdir().unwrap();
    let src = hash(format!("{}\nfixture", api.url));
    let mut status = Status {
        bound: true,
        username: "fixture".into(),
        url: api.url.clone(),
        last_success: Some(123),
        ..Default::default()
    };
    status.persist(root.path()).unwrap();
    let mut index = Index::open(root.path()).unwrap();
    let page = index::doc_key(&src, "page", "7");
    let image = index::doc_key(&src, "attachment", "8");
    for (id, title, kind, owner, body) in [
        ("7", "设备 FAQ", "page", "", "显示设置\n保存后退出"),
        ("8", "guide.png", "attachment", "设备 FAQ", "guide.png\n设备 FAQ\nimage/png\n本机文字识别\n旧版识别结果"),
    ] {
        let mut item = shard(id, body, &format!("1:{}", hash(format!("{title}:{owner}"))));
        item.source = src.clone();
        item.url = format!("{}/pages/{id}", api.url);
        item.kind = kind.into();
        item.title = title.into();
        index.save(item).unwrap();
    }
    assert!(index.image(&image).unwrap().is_none());
    let legacy = index.read_document(Some(&page), None).unwrap().unwrap();
    assert!(matches!(legacy.blocks.last(), Some(rich::Block::Image { id: None, .. })));
    drop(index);
    for expected in [2, 0] {
        let job = Job::new(status);
        job.run(root.path(), &api, || Ok(())).await.unwrap();
        status = job.snapshot();
        assert_eq!(status.updated, expected);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }
    handle.abort();
    // A second device only receives the authoritative JSON, never this SQL cache.
    let other = tempfile::tempdir().unwrap();
    let mut restored = Index::open(other.path()).unwrap();
    for f in fs::read_dir(root.path().join("knowledge")).unwrap() {
        let f = f.unwrap();
        fs::copy(f.path(), other.path().join("knowledge").join(f.file_name())).unwrap();
    }
    restored.refresh().unwrap();
    let doc = restored.read_document(Some(&page), None).unwrap().unwrap();
    assert_eq!(doc.text, "显示设置\n保存后退出");
    assert!(matches!(&doc.blocks[1],rich::Block::Image{id:Some(id),..} if id==&image));
    assert_eq!(restored.image(&image).unwrap().unwrap(), format!("data:image/png;base64,{SAMPLE_PNG}"));
    assert_eq!(restored.read_document(Some(&image), None).unwrap().unwrap().text, "旧版识别结果");
}
