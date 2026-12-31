use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use std::{
    io::{Cursor, Read},
    sync::LazyLock,
};
#[path = "xmind.rs"]
mod xmind;

// Only extract inert text. Do not run macros, scripts, embedded documents or external links.
static HIDDEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<!--.*?-->|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>").unwrap()
});
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<[!?/a-zA-Z][^>]*>").unwrap());
static ENTITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(#x[\da-fA-F]{1,8}|#\d{1,8}|amp|quot|apos|lt|gt|nbsp|ensp|emsp);").unwrap());
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\b(?:password|passwd|access_token|refresh_token|api[_-]?key|secret|authorization)\b|密码|私钥|口令)["']?\s*[:=：]\s*(?:bearer\s+|basic\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;，；]+)"#).unwrap()
});
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----").unwrap()
});

pub(super) fn plain(raw: &str) -> String {
    let text = PRIVATE.replace_all(raw, "[已隐藏密钥]");
    let text = SECRET.replace_all(&text, "$1 [已隐藏]");
    text.lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
pub(super) fn markup(raw: &str) -> String {
    let raw = HIDDEN.replace_all(raw, " ");
    let clean = TAG.replace_all(&raw, |cap: &regex::Captures<'_>| {
        let tag = cap[0].trim_matches(['<', '/', '>']).split_ascii_whitespace().next().unwrap_or("");
        match tag {
            "br" | "div" | "tr" | "p" | "li" | "pre" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "w:p" | "a:p"
            | "w:tr" | "row" | "si" | "text:p" => "\n",
            "td" | "th" | "w:tc" | "c" => " ",
            _ => "",
        }
    });
    let clean = ENTITY.replace_all(&clean, |cap: &regex::Captures<'_>| {
        let key = &cap[1];
        match key {
            "amp" => "&".into(),
            "quot" => "\"".into(),
            "apos" => "'".into(),
            "lt" => "<".into(),
            "gt" => ">".into(),
            k if k.starts_with('#') => k
                .strip_prefix("#x")
                .map_or_else(|| k[1..].parse::<u32>(), |hex| u32::from_str_radix(hex, 16))
                .ok()
                .and_then(char::from_u32)
                .filter(|v| !v.is_control())
                .unwrap_or(' ')
                .to_string(),
            _ => " ".into(),
        }
    });
    plain(&clean)
}

pub(super) const MAX_ATTACHMENT: usize = 8 * 1024 * 1024;
pub(super) fn supported(name: &str) -> bool {
    matches!(
        name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str(),
        "txt"
            | "md"
            | "markdown"
            | "csv"
            | "tsv"
            | "ini"
            | "json"
            | "sql"
            | "yaml"
            | "yml"
            | "xml"
            | "htm"
            | "html"
            | "docx"
            | "pptx"
            | "xlsx"
            | "odt"
            | "ods"
            | "odp"
            | "xmind"
    )
}

pub(super) fn extract(name: &str, data: &[u8]) -> Option<String> {
    if !supported(name) || data.len() > MAX_ATTACHMENT {
        return None;
    }
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    let text = match ext.as_str() {
        "xmind" => xmind::extract(data)?,
        "html" | "htm" => markup(std::str::from_utf8(data).ok()?),
        "docx" | "pptx" | "xlsx" | "odt" | "ods" | "odp" => {
            let mut archive = zip::ZipArchive::new(Cursor::new(data)).ok()?;
            if archive.len() > 4096 {
                return None;
            }
            let mut remaining = 16 * 1024 * 1024u64;
            let mut xml = String::new();
            for i in 0..archive.len() {
                let entry = archive.by_index(i).ok()?;
                let path = entry.name();
                if !(matches!(
                    path,
                    "word/document.xml"
                        | "word/footnotes.xml"
                        | "word/endnotes.xml"
                        | "xl/sharedStrings.xml"
                        | "content.xml"
                ) || (path.ends_with(".xml")
                    && (path.starts_with("ppt/slides/slide")
                        || path.starts_with("ppt/notesSlides/notesSlide")
                        || path.starts_with("xl/worksheets/sheet"))))
                {
                    continue;
                }
                if entry.size() > remaining {
                    return None;
                }
                let count = entry.take(remaining + 1).read_to_string(&mut xml).ok()?;
                remaining = remaining.checked_sub(count as u64)?;
                xml.push('\n');
            }
            markup(&xml)
        }
        _ => {
            let raw = std::str::from_utf8(data).ok()?;
            if raw.contains('\0') {
                return None;
            }
            plain(raw)
        }
    };
    (!text.is_empty()).then_some(text)
}

// A local, deterministic vector representation shared by persisted shards and offline queries.
// Overlapping Chinese bigrams keep names searchable without a remote embedding provider.
pub(super) fn terms(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut ascii = String::new();
    let mut prev = None;
    for ch in text.chars().chain([' ']) {
        if ch.is_ascii_alphanumeric() {
            if ascii.len() < 64 {
                ascii.push(ch.to_ascii_lowercase());
            }
            prev = None;
        } else {
            if !ascii.is_empty() {
                result.push(std::mem::take(&mut ascii));
            }
            if ch.is_alphanumeric() {
                if let Some(before) = prev {
                    result.push(format!("{before}{ch}"));
                }
                result.push(ch.to_string());
                prev = Some(ch);
            } else {
                prev = None;
            }
        }
    }
    result
}

pub(super) const DIMS: usize = 256;
pub(super) fn vector(terms: &[String]) -> Vec<u8> {
    let mut bins = [0f32; DIMS];
    for word in terms {
        // Signed feature hashing, with greater weight on compound terms.
        let h = word.bytes().fold(2166136261u32, |h, b| (h ^ u32::from(b)).wrapping_mul(16777619));
        let weight = if word.chars().count() > 1 { 2.0 } else { 1.0 };
        bins[h as usize % DIMS] += if h & 0x8000_0000 == 0 { weight } else { -weight };
    }
    let length = bins.iter().map(|x| x * x).sum::<f32>().sqrt().max(1.0);
    bins.iter().map(|x| (127. * x / length).round() as i8 as u8).collect()
}

pub(super) fn similarity(a: &[u8], b: &[u8]) -> f32 {
    let mut nums = (0i32, 0i32, 0i32);
    for (&i, &j) in a.iter().zip(b) {
        let (x, y) = (i as i8 as i32, j as i8 as i32);
        nums.0 += x * y;
        nums.1 += x * x;
        nums.2 += y * y;
    }
    nums.0 as f32 / (nums.1 as f32 * nums.2 as f32).sqrt().max(1.0)
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Chunk {
    pub text: String,
    pub vector: String,
}

pub(super) fn chunk(text: &str) -> Vec<Chunk> {
    let mut chunks = Vec::new();
    let mut source = text;
    while !source.is_empty() {
        let mut end = source.char_indices().nth(640).map_or(source.len(), |t| t.0);
        if end < source.len() {
            if let Some((p, c)) = source[..end].rmatch_indices(['\n', '。', '！', '？']).next() {
                if p > end * 2 / 3 {
                    end = p + c.len();
                }
            }
        }
        let body = source[..end].trim();
        if !body.is_empty() {
            chunks.push(Chunk { text: body.to_string(), vector: STANDARD.encode(vector(&terms(body))) });
        }
        if end == source.len() {
            break;
        }
        let next = source[..end].char_indices().rev().nth(47).map_or(end, |t| if t.0 > 0 { t.0 } else { end });
        source = &source[next.max(1)..];
    }
    chunks
}
