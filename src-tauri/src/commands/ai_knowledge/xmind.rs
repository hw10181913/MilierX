use super::{markup, plain, Cursor, LazyLock, Read, Regex, MAX_ATTACHMENT};
use serde_json::Value;

const MAX_DEPTH: usize = 40;

pub(super) fn extract(data: &[u8]) -> Option<String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(data)).ok()?;
    if archive.len() > 4096 {
        return None;
    }
    // Modern files sometimes include a legacy compatibility sheet as well.
    let modern = archive.index_for_name("content.json").is_some();
    let entry = archive.by_name(if modern { "content.json" } else { "content.xml" }).ok()?;
    if entry.size() > MAX_ATTACHMENT as u64 {
        return None;
    }
    let mut raw = String::new();
    entry.take(MAX_ATTACHMENT as u64 + 1).read_to_string(&mut raw).ok()?;
    if raw.len() > MAX_ATTACHMENT || raw.contains('\0') {
        return None;
    }
    let raw = raw.trim_start_matches('\u{feff}');
    let mut out = String::new();
    if modern {
        let sheets: Value = serde_json::from_str(raw).ok()?;
        for sheet in sheets.as_array()? {
            line(&mut out, 0, sheet["title"].as_str().unwrap_or_default())?;
            topic(&sheet["rootTopic"], 1, &mut out)?;
        }
    } else {
        legacy(raw, &mut out)?;
    }
    Some(plain(&out))
}

fn line(out: &mut String, depth: usize, value: &str) -> Option<()> {
    if !value.trim().is_empty() {
        out.push_str(&"›".repeat(depth));
        if depth > 0 {
            out.push(' ');
        }
        out.push_str(value.trim());
        out.push('\n');
    }
    (out.len() <= MAX_ATTACHMENT).then_some(())
}

fn topic(node: &Value, depth: usize, out: &mut String) -> Option<()> {
    if depth > MAX_DEPTH || !node.is_object() {
        return None;
    }
    line(out, depth, node["title"].as_str().unwrap_or_default())?;
    if let Some(labels) = node["labels"].as_array() {
        for label in labels.iter().filter_map(Value::as_str) {
            line(out, depth + 1, label)?;
        }
    }
    if let Some(notes) = node["notes"]["plain"]["content"].as_str() {
        line(out, depth + 1, notes)?;
    }
    for branch in ["attached", "detached", "summary", "callout"] {
        if let Some(children) = node["children"][branch].as_array() {
            for child in children {
                topic(child, depth + 1, out)?;
            }
        }
    }
    Some(())
}

// Read only title, plain note and label text in legacy XMind sheets.
// No DTDs, external entities, linked resources or embedded attachments.
fn legacy(mut raw: &str, out: &mut String) -> Option<()> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?s)\A(?:<!--.*?-->|<\?.*?\?>|<!\[CDATA\[.*?\]\]>|</?[\w:.-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+)"#,
        )
        .unwrap()
    });
    let mut stack = Vec::new();
    let mut depth = 0usize;
    let mut content = String::new();
    let mut capture = None;
    while !raw.is_empty() {
        let token = TOKEN.find(raw)?.as_str();
        raw = &raw[token.len()..];
        if token.starts_with("<!--") || token.starts_with("<?") {
            continue;
        }
        if let Some(value) = token.strip_prefix("<![CDATA[").and_then(|v| v.strip_suffix("]]>")) {
            if capture.is_some() {
                content.push_str(&value.replace('&', "&amp;").replace('<', "&lt;"));
            }
            continue;
        }
        if !token.starts_with('<') {
            if capture.is_some() {
                content.push_str(token);
            }
            continue;
        }
        let name = token.trim_matches(['<', '/', '>']).split_whitespace().next()?.rsplit(':').next()?;
        if token.starts_with("</") {
            if capture == Some(stack.len()) {
                line(out, depth + usize::from(name != "title"), &markup(&content))?;
                content.clear();
                capture = None;
            }
            if stack.pop()? != name {
                return None;
            }
            if name == "topic" {
                depth = depth.checked_sub(1)?;
            }
        } else if !token.ends_with("/>") {
            if stack.len() >= 160 {
                return None;
            }
            if name == "topic" {
                depth += 1;
                if depth > MAX_DEPTH {
                    return None;
                }
            }
            if capture.is_none()
                && matches!(
                    (stack.last().copied(), name),
                    (Some("sheet" | "topic"), "title") | (Some("notes"), "plain") | (Some("labels"), "label")
                )
            {
                capture = Some(stack.len() + 1);
            }
            stack.push(name);
        }
    }
    stack.is_empty().then_some(())
}

#[cfg(test)]
mod tests {
    use super::super::{extract, MAX_ATTACHMENT};
    use std::io::{Cursor, Write};
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn map(entries: &[(&str, &str)]) -> Option<String> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for (key, data) in entries {
            writer.start_file(*key, SimpleFileOptions::default()).unwrap();
            writer.write_all(data.as_bytes()).unwrap();
        }
        extract("示例.XMIND", &writer.finish().unwrap().into_inner())
    }

    #[test]
    fn modern_prefers_real_sheets_and_redacts_notes() {
        let json = r#"[{"title":"总图","rootTopic":{"title":"方案","labels":["验证"],
            "children":{"attached":[{"title":"步骤","notes":{"plain":{"content":"密码: fake-only"}}}],
                        "detached":[{"title":"分支"}]}}},
            {"title":"附图","rootTopic":{"title":"验收"}}]"#;
        let result = map(&[("content.json", json), ("content.xml", "<sheet><title>兼容</title></sheet>")]).unwrap();
        assert_eq!(result, "总图\n› 方案\n›› 验证\n›› 步骤\n››› 密码 [已隐藏]\n›› 分支\n附图\n› 验收");
    }

    #[test]
    fn legacy_decodes_entities_cdata_and_nested_topics() {
        let xml = r#"<?xml version="1.0"?><xmap-content><sheet><title>设置 &amp; 部署</title>
            <topic><title>流程</title><children><topics type="attached"><topic>
            <title><![CDATA[审核 < 3]]></title><notes><plain>api_key=private</plain></notes>
            </topic></topics></children></topic></sheet></xmap-content>"#;
        assert_eq!(map(&[("content.xml", xml)]).unwrap(), "设置 & 部署\n› 流程\n›› 审核 < 3\n››› api_key [已隐藏]");
    }

    #[test]
    fn rejects_corrupt_unsafe_and_oversized_archives() {
        assert_eq!(map(&[("content.json", "invalid")]), None);
        assert_eq!(map(&[("content.xml", "<!DOCTYPE x><sheet><title>ignored</title></sheet>")]), None);
        assert_eq!(map(&[("content.xml", "<sheet><title>ignored</title>")]), None);
        assert_eq!(map(&[("assets/content.xml", "<sheet><title>ignored</title></sheet>")]), None);
        let huge = format!("<sheet><title>{}</title></sheet>", "x".repeat(MAX_ATTACHMENT));
        assert_eq!(map(&[("content.xml", &huge)]), None);
    }
}
