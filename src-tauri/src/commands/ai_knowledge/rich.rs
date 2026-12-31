//! Inert reading blocks. No DOM, raw markup, link destinations or image URLs
//! are persisted. Image identifiers can only resolve against the local index.
use super::{index::doc_key, scope, text::plain};
use html5ever::tokenizer::{
    states::{Rawtext, ScriptData},
    BufferQueue, CharacterTokens, StartTag, Tag, TagToken, Token, TokenSink, TokenSinkResult, Tokenizer,
};
use percent_encoding::percent_decode_str;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Block {
    Heading {
        text: String,
        level: u8,
    },
    Paragraph {
        text: String,
    },
    Quote {
        text: String,
    },
    Code {
        text: String,
    },
    ListItem {
        text: String,
        ordered: bool,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
    Image {
        id: Option<String>,
        alt: String,
        // Derived from the visible attachment when reading. Never accept a
        // filename from page markup or a synced layout for offline matching.
        #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
    },
}

const MAX_BLOCKS: usize = 8192;
const MAX_TEXT: usize = 1024 * 1024;
const MAX_CELLS: usize = 32768;
const MAX_IMAGES: usize = 512;

pub(super) fn body(blocks: &[Block]) -> String {
    let mut out = String::new();
    for block in blocks {
        if matches!(block, Block::Image { .. }) {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        match block {
            Block::Table { rows } => {
                for (i, row) in rows.iter().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    out.push_str(&row.join("\t"));
                }
            }
            Block::Heading { text, .. }
            | Block::Paragraph { text }
            | Block::Quote { text }
            | Block::Code { text }
            | Block::ListItem { text, .. } => out.push_str(text),
            Block::Image { .. } => {}
        }
    }
    out
}

fn filename(name: &str) -> bool {
    !name.starts_with('.')
        && name.len() <= 768
        && name.trim() == name
        && !name.contains(['/', '\\', ':', '?', '#', '%', '<', '>', '"', '|', '*'])
        && !name.chars().any(char::is_control)
        && matches!(
            name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).as_deref(),
            Some("jpg" | "jpeg" | "png" | "gif" | "webp")
        )
        && plain(name) == name
}

fn safe_alt(alt: &str) -> bool {
    alt.len() <= 768
        && !alt.contains(['<', '>', '\\', '/'])
        && !alt.to_ascii_lowercase().contains("javascript:")
        && !alt.to_ascii_lowercase().contains("data:")
}

pub(super) fn valid(blocks: &[Block]) -> bool {
    if blocks.len() > MAX_BLOCKS {
        return false;
    }
    // Recheck all fields together. A value split off its "password:" label
    // by a block, image or table cell must not survive the sync validator.
    let mut all = String::new();
    let mut cells = 0;
    let mut images = 0;
    let mut clean = |s: &str| {
        if s.is_empty() {
            return true;
        }
        if all.len().saturating_add(s.len()) > MAX_TEXT || s.chars().any(|c| c.is_control() && c != '\n') {
            return false;
        }
        if !all.is_empty() {
            all.push('\n');
        }
        all.push_str(s);
        true
    };
    blocks.iter().all(|block| match block {
        Block::Heading { text, level } => (1..=6).contains(level) && !text.is_empty() && clean(text),
        Block::Paragraph { text } | Block::Quote { text } | Block::Code { text } | Block::ListItem { text, .. } => {
            !text.is_empty() && clean(text)
        }
        Block::Table { rows } => {
            !rows.is_empty()
                && rows.len() <= 4096
                && rows.iter().all(|row| {
                    cells += row.len();
                    cells <= MAX_CELLS && !row.is_empty() && row.len() <= 256 && row.iter().all(|s| clean(s))
                })
        }
        Block::Image { id, alt, filename: resolved } => {
            images += 1;
            resolved.is_none()
                && images <= MAX_IMAGES
                && safe_alt(alt)
                && clean(alt)
                && id.as_ref().is_none_or(|s| {
                    (s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
                        || s.strip_prefix("file:").is_some_and(filename)
                })
        }
    }) && plain(&all) == all
}

fn attr<'a>(tag: &'a Tag, name: &str) -> Option<&'a str> {
    tag.attrs.iter().find(|a| a.name.local.as_ref() == name).map(|a| a.value.trim())
}

struct Reader<'a> {
    base: Option<Url>,
    page: &'a str,
    source: &'a str,
    limited: bool,
    doc: RefCell<Document>,
}

impl Reader<'_> {
    fn image(&self, tag: &Tag) -> Option<Block> {
        let base = self.base.as_ref()?;
        let src = attr(tag, "src").or_else(|| attr(tag, "data-image-src"))?;
        if src.len() > 8192
            || src.contains('\\')
            || src.chars().any(char::is_control)
            || self.page.is_empty()
            || !self.page.bytes().all(|b| b.is_ascii_digit())
            || attr(tag, "data-linked-resource-type").is_some_and(|s| s != "attachment")
            || attr(tag, "data-linked-resource-container-id").is_some_and(|s| s != self.page)
            || ["width", "height"]
                .iter()
                .any(|a| attr(tag, a).is_some_and(|v| v.trim_end_matches("px").parse::<u32>().is_ok_and(|n| n <= 2)))
        {
            return None;
        }
        // Reject dot segments before URL resolution normalizes them away.
        let original = percent_decode_str(src.split(['?', '#']).next()?).decode_utf8().ok()?;
        if original.split('/').any(|part| matches!(part, "." | "..")) {
            return None;
        }
        let url = base.join(src).ok()?;
        if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        let path = url.path().strip_prefix(base.path())?.strip_prefix("download/")?;
        let path = path.strip_prefix("attachments/").or_else(|| path.strip_prefix("thumbnails/"))?;
        let (page, encoded) = path.split_once('/')?;
        if page != self.page || encoded.len() > 2304 {
            return None;
        }
        let name = percent_decode_str(encoded).decode_utf8().ok()?;
        if !filename(&name) || (self.limited && scope::forbidden(&name)) {
            return None;
        }
        let hint = format!("{} {}", attr(tag, "class").unwrap_or_default(), name).to_ascii_lowercase();
        if [
            "emoticon", "emoji", "avatar", "tracking", "tracker", "pixel.", "spacer.", "1x1", "aui-icon", "icon-",
            "icon.",
        ]
        .iter()
        .any(|s| hint.contains(s))
        {
            return None;
        }
        let id = if let Some(id) = attr(tag, "data-linked-resource-id") {
            if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            doc_key(self.source, "attachment", id)
        } else {
            format!("file:{name}")
        };
        let mut alt =
            attr(tag, "alt").or_else(|| attr(tag, "title")).filter(|s| safe_alt(s)).map(plain).unwrap_or_default();
        if !safe_alt(&alt) || (self.limited && scope::forbidden(&alt)) {
            alt.clear();
        }
        Some(Block::Image { id: Some(id), alt, filename: None })
    }
}

#[derive(Default)]
struct Document {
    blocks: Vec<Block>,
    buf: String,
    stack: Vec<String>,
    hidden: Vec<String>,
    table: Option<Vec<Vec<String>>>,
    cell: bool,
    table_images: Vec<Block>,
    images: usize,
    cells: usize,
    overflow: bool,
}

impl Document {
    fn flush(&mut self) {
        if self.cell {
            self.buf.push('\n');
            return;
        }
        let text = plain(&self.buf);
        self.buf.clear();
        if text.is_empty() {
            return;
        }
        let block = match self.stack.last().map(String::as_str) {
            Some("pre" | "code") => Block::Code { text },
            Some("blockquote") => Block::Quote { text },
            Some("li") => Block::ListItem {
                text,
                ordered: self.stack.iter().rev().find(|s| matches!(s.as_str(), "ol" | "ul")).is_some_and(|s| s == "ol"),
            },
            Some(h @ ("h1" | "h2" | "h3" | "h4" | "h5" | "h6")) => {
                Block::Heading { text, level: h.as_bytes()[1] - b'0' }
            }
            _ => Block::Paragraph { text },
        };
        self.blocks.push(block);
    }

    fn finish_cell(&mut self) {
        if self.cell {
            self.cell = false;
            if let Some(row) = self.table.as_mut().and_then(|t| t.last_mut()) {
                row.push(plain(&self.buf));
            }
            self.buf.clear();
        }
    }

    fn finish_table(&mut self) {
        self.finish_cell();
        if let Some(mut rows) = self.table.take() {
            rows.retain(|r| !r.is_empty());
            if !rows.is_empty() {
                self.blocks.push(Block::Table { rows });
            }
            self.blocks.append(&mut self.table_images);
        }
    }

    fn boundary(&mut self, name: &str, start: bool) {
        match name {
            "br" => self.buf.push('\n'),
            "table" => {
                self.finish_table();
                self.flush();
                if start {
                    self.table = Some(Vec::new());
                }
            }
            "tr" | "td" | "th" if self.table.is_some() => {
                self.finish_cell();
                self.flush();
                if start {
                    let rows = self.table.as_mut().unwrap();
                    if name == "tr" || rows.is_empty() {
                        rows.push(Vec::new());
                    }
                    if name != "tr" {
                        self.cells += 1;
                        self.cell = true;
                    }
                    self.overflow = rows.len() > 4096 || self.cells > MAX_CELLS;
                }
            }
            "p" | "div" | "section" | "article" | "hr" | "figure" | "figcaption" | "caption" | "dt" | "dd" => {
                self.flush()
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "li" | "ol" | "ul" | "pre" | "code" => {
                if name == "code" {
                    let context = self.stack.last().map(String::as_str);
                    if context == Some("pre")
                        || (start && !self.buf.trim().is_empty())
                        || (!start && context != Some("code"))
                    {
                        return;
                    }
                }
                self.flush();
                if start {
                    if name == "li" && self.stack.last().is_some_and(|s| s == "li") {
                        self.stack.pop();
                    }
                    self.stack.push(name.to_owned());
                } else if let Some(i) = self.stack.iter().rposition(|s| s == name) {
                    self.stack.truncate(i);
                }
            }
            _ => {}
        }
    }
}

impl TokenSink for Reader<'_> {
    type Handle = ();
    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        let mut d = self.doc.borrow_mut();
        if d.overflow
            || d.buf.len() > MAX_TEXT
            || d.blocks.len() > MAX_BLOCKS
            || d.stack.len() + d.hidden.len() > 128
            || d.images > MAX_IMAGES
        {
            d.overflow = true;
            return TokenSinkResult::Continue;
        }
        match token {
            CharacterTokens(text) if d.hidden.is_empty() => d.buf.push_str(&text),
            TagToken(tag) => {
                let name: &str = tag.name.as_ref();
                let start = tag.kind == StartTag;
                let hide = matches!(
                    name,
                    "script"
                        | "style"
                        | "iframe"
                        | "svg"
                        | "math"
                        | "object"
                        | "template"
                        | "head"
                        | "noscript"
                        | "textarea"
                        | "form"
                ) || attr(&tag, "hidden").is_some()
                    || attr(&tag, "aria-hidden") == Some("true")
                    || attr(&tag, "style").is_some_and(|s| {
                        let s = s.replace(' ', "").to_ascii_lowercase();
                        s.contains("display:none") || s.contains("visibility:hidden")
                    });
                if start && (hide || d.hidden.last().is_some_and(|s| s == name)) {
                    if (!tag.self_closing || matches!(name, "script" | "style" | "iframe"))
                        && !matches!(name, "img" | "meta" | "input" | "br" | "hr" | "link" | "source" | "embed")
                    {
                        d.hidden.push(name.to_owned());
                        match name {
                            "script" => return TokenSinkResult::RawData(ScriptData),
                            "style" | "iframe" => return TokenSinkResult::RawData(Rawtext),
                            _ => {}
                        }
                    }
                } else if !d.hidden.is_empty() {
                    if !start && d.hidden.last().is_some_and(|s| s == name) {
                        d.hidden.pop();
                    }
                } else if start && name == "img" {
                    if let Some(image) = self.image(&tag) {
                        d.images += 1;
                        if d.cell {
                            d.table_images.push(image);
                        } else {
                            d.flush();
                            d.blocks.push(image);
                        }
                    }
                } else {
                    d.boundary(name, start);
                }
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

pub(super) fn parse(html: &str, page_id: &str, base: &str, source: &str) -> Vec<Block> {
    if html.len() > 4 * 1024 * 1024 {
        return Vec::new();
    }
    let reader = Reader {
        base: Url::parse(&format!("{}/", base.trim_end_matches('/')))
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https")),
        page: page_id,
        source,
        limited: scope::limited(base),
        doc: RefCell::default(),
    };
    let input = BufferQueue::default();
    input.push_back(html.into());
    let tokenizer = Tokenizer::new(reader, Default::default());
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let mut d = tokenizer.sink.doc.into_inner();
    if d.overflow {
        return Vec::new();
    }
    d.finish_table();
    d.flush();
    if valid(&d.blocks) {
        d.blocks
    } else {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(html: &str) -> Vec<Block> {
        parse(html, "3", "https://wiki.example.org/wiki", "fixture")
    }

    #[test]
    fn renders_reading_order_entities_lists_code_and_cells() {
        let blocks = read(
            r#"<h2>验收 &amp; 入库</h2><p>核对<b>数量</b><br>确认签字</p>
            <blockquote><p>提示</p></blockquote><pre><code>count &lt; 2</code></pre>
            <ol><li><p>选择</p><ul><li>附件</li></ul></li><li>提交</li></ol>
            <table><thead><tr><th>状态</th><th>数量</th></tr></thead>
            <tbody><tr><td><p>已入库</p></td><td>3</td></tr></tbody></table>"#,
        );
        assert_eq!(
            blocks,
            vec![
                Block::Heading { text: "验收 & 入库".into(), level: 2 },
                Block::Paragraph { text: "核对数量\n确认签字".into() },
                Block::Quote { text: "提示".into() },
                Block::Code { text: "count < 2".into() },
                Block::ListItem { text: "选择".into(), ordered: true },
                Block::ListItem { text: "附件".into(), ordered: false },
                Block::ListItem { text: "提交".into(), ordered: true },
                Block::Table {
                    rows: vec![vec!["状态".into(), "数量".into()], vec!["已入库".into(), "3".into()]]
                },
            ]
        );
        assert_eq!(
            body(&blocks),
            "验收 & 入库\n核对数量\n确认签字\n提示\ncount < 2\n选择\n附件\n提交\n状态\t数量\n已入库\t3"
        );
        assert!(valid(&blocks));
        let json = serde_json::to_string(&blocks).unwrap();
        assert!(json.contains("\"kind\":\"listItem\""));
        assert_eq!(serde_json::from_str::<Vec<Block>>(&json).unwrap(), blocks);
    }

    #[test]
    fn keeps_only_attachment_keys_and_decoded_filenames() {
        let blocks = read(
            r#"<p>第一步<img src="/wiki/download/attachments/3/guide.png?token=fake"
            data-linked-resource-id="4" data-linked-resource-type="attachment" alt="图例">第二步</p>
            <img src="https://wiki.example.org/wiki/download/thumbnails/3/%E5%9B%BE%201.JPG?version=2"
            alt="https://wiki.example.org/wiki/download/attachments/3/guide.png">"#,
        );
        assert_eq!(
            blocks,
            vec![
                Block::Paragraph { text: "第一步".into() },
                Block::Image { filename: None, id: Some(doc_key("fixture", "attachment", "4")), alt: "图例".into() },
                Block::Paragraph { text: "第二步".into() },
                Block::Image { filename: None, id: Some("file:图 1.JPG".into()), alt: String::new() },
            ]
        );
        assert_eq!(body(&blocks), "第一步\n第二步");
        let json = serde_json::to_string(&blocks).unwrap();
        assert!(!json.contains("fake") && !json.contains("wiki.example.org"));
        assert!(valid(&blocks));
    }

    #[test]
    fn drops_external_cross_page_active_or_tracking_images() {
        for src in [
            "javascript:alert(1)",
            "data:image/png;base64,eA==",
            "//external.invalid/wiki/download/attachments/3/x.jpg",
            "https://user@wiki.example.org/wiki/download/attachments/3/x.jpg",
            "/download/attachments/3/x.png",
            "/wiki/download/attachments/4/x.png",
            "/wiki/download/attachments/4/../3/x.png",
            "/wiki/download/attachments/3/a%2Fb.png",
            "/wiki/download/attachments/3/a%5Cb.png",
            "/wiki/download/attachments/3/tracker.png",
            "/wiki/download/attachments/3/icon.png",
            "/wiki/download/attachments/3/a.bmp",
            "/wiki/download/attachments/3/a.svg",
            "/wiki/download/attachments/3/a.html",
        ] {
            assert!(read(&format!("<img src='{src}' data-linked-resource-id='4'>")).is_empty(), "{src}");
        }
        for extra in [
            "width='1'",
            "height='0'",
            "data-linked-resource-container-id='42'",
            "data-linked-resource-type='page'",
            "data-linked-resource-id='xx'",
        ] {
            assert!(read(&format!("<img src='/wiki/download/attachments/3/x.png' {extra}>")).is_empty());
        }
    }

    #[test]
    fn secrets_across_inline_tags_and_hidden_markup_are_not_retained() {
        let blocks = read(
            r#"<script>const s = '<p>fake</p>';</script><style>.fake{}</style>
            <svg><text>fake</text></svg><iframe>fake</iframe><p hidden>fake</p><span style="display: none">fake</span>
            <p>密码：<b>fake1</b></p><p>pass<strong>word</strong>: <code>fake2</code></p>
            <p>api_key&#61;<em>fake3</em></p><p>Authorization: <b>Bearer</b> fake4</p>
            <pre>-----BEGIN PRIVATE KEY-----<br>fake5<br>-----END PRIVATE KEY-----</pre>
            <img src="/wiki/download/attachments/3/x.png" alt="密码: fake6">"#,
        );
        assert!(valid(&blocks));
        assert!(body(&blocks).contains("密码 [已隐藏]"));
        assert!(body(&blocks).contains("[已隐藏密钥]"));
        assert!(!serde_json::to_string(&blocks).unwrap().contains("fake"));
        // Broken-up, already serialized fields must not circumvent redaction.
        assert!(!valid(&[Block::Paragraph { text: "密码：".into() }, Block::Paragraph { text: "fake7".into() }]));
        assert!(!valid(&[Block::Table { rows: vec![vec!["api_key:".into(), "fake8".into()]] }]));
    }

    #[test]
    fn validates_synced_blocks_and_caps_malformed_documents() {
        for id in ["../file", "file:web.svg", "file:../photo.png", "file:%2Fphoto.png", "file:x.bmp", "https://x", "a"]
        {
            assert!(!valid(&[Block::Image { filename: None, id: Some(id.into()), alt: String::new() }]));
        }
        assert!(serde_json::from_str::<Block>(r#"{"kind":"image","id":null,"alt":"","src":"unsafe"}"#).is_err());
        assert!(!valid(&[Block::Heading { text: "错误".into(), level: 7 }]));
        assert!(!valid(&[Block::Paragraph { text: "x".repeat(MAX_TEXT + 1) }]));
        assert!(read(&"<blockquote>".repeat(200)).is_empty());
        assert!(read(&"<p>one</p>".repeat(MAX_BLOCKS + 1)).is_empty());
    }
}
