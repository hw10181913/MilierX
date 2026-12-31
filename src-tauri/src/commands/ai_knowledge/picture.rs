//! Only raster bytes for a verified attachment can enter the reader.
//! Neither the UI nor a synced page can select a URL or local filesystem path.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};

pub(super) const LIMIT: usize = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Picture {
    pub parent: String,
    data: String,
}

pub(super) fn candidate(title: &str) -> bool {
    title
        .rsplit_once('.')
        .is_some_and(|(_, ext)| matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp"))
}

pub(super) fn matches_name(title: &str, bytes: &[u8]) -> bool {
    let (Some((_, extension)), Some(mime)) = (title.rsplit_once('.'), format_of(bytes)) else { return false };
    extension.eq_ignore_ascii_case(mime) || (mime == "jpeg" && extension.eq_ignore_ascii_case("jpg"))
}

impl Picture {
    pub fn new(parent: String, bytes: &[u8]) -> Option<Self> {
        format_of(bytes)?;
        Some(Self { parent, data: STANDARD.encode(bytes) })
    }
    pub fn bytes(&self) -> Option<Vec<u8>> {
        if self.data.len() > LIMIT.div_ceil(3) * 4 {
            return None;
        }
        STANDARD.decode(&self.data).ok()
    }
    pub fn valid(&self) -> bool {
        self.bytes().is_some_and(|bytes| format_of(&bytes).is_some())
    }
    pub fn data_uri(&self) -> Option<String> {
        let mime = format_of(&self.bytes()?)?;
        Some(format!("data:image/{mime};base64,{}", self.data))
    }
}

fn jpeg_size(data: &[u8]) -> Option<(u32, u32)> {
    let mut pos = 2;
    while data.get(pos) == Some(&0xff) {
        while data.get(pos) == Some(&0xff) {
            pos += 1;
        }
        let marker = *data.get(pos)?;
        pos += 1;
        let len = u16::from_be_bytes(data.get(pos..pos + 2)?.try_into().ok()?) as usize;
        if len < 2 || pos + len > data.len() || matches!(marker, 0xda | 0xd9) {
            return None;
        }
        if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) && len >= 8 {
            let height = u16::from_be_bytes(data[pos + 3..pos + 5].try_into().ok()?);
            let width = u16::from_be_bytes(data[pos + 5..pos + 7].try_into().ok()?);
            return Some((width.into(), height.into()));
        }
        pos += len;
    }
    None
}

// Inspect the actual file header, not a user-provided MIME type. Bound decoded
// canvas size before giving the WebView a data URI. SVG is never supported.
fn format_of(bytes: &[u8]) -> Option<&'static str> {
    if !(14..=LIMIT).contains(&bytes.len()) {
        return None;
    }
    let le16 = |i: usize| u32::from(u16::from_le_bytes([bytes[i], bytes[i + 1]]));
    let (mime, w, h) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") && bytes.len() >= 45 {
        ("png", u32::from_be_bytes(bytes[16..20].try_into().ok()?), u32::from_be_bytes(bytes[20..24].try_into().ok()?))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        let (w, h) = jpeg_size(bytes)?;
        ("jpeg", w, h)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        ("gif", le16(6), le16(8))
    } else if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" => {
                ("webp", 1 + le16(24) + (u32::from(bytes[26]) << 16), 1 + le16(27) + (u32::from(bytes[29]) << 16))
            }
            b"VP8L" if bytes[20] == 0x2f => {
                ("webp", 1 + (le16(21) & 0x3fff), 1 + ((le16(22) >> 6 | u32::from(bytes[24]) << 10) & 0x3fff))
            }
            b"VP8 " if &bytes[23..26] == b"\x9d\x01\x2a" => ("webp", le16(26) & 0x3fff, le16(28) & 0x3fff),
            _ => return None,
        }
    } else {
        return None;
    };
    ((1..=16384).contains(&w) && (1..=16384).contains(&h) && u64::from(w) * u64::from(h) <= 32_000_000).then_some(mime)
}
