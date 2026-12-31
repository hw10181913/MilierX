//! Windows OCR runs locally on the learning thread. It never launches a viewer,
//! writes a temporary attachment, or sends its contents to another service.
use super::text;
use tokio_util::sync::CancellationToken;
use windows::{
    Data::Pdf::{PdfDocument, PdfPageRenderOptions},
    Graphics::Imaging::{BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat},
    Media::Ocr::OcrEngine,
    Storage::Streams::{DataWriter, InMemoryRandomAccessStream as Stream},
};
#[link(name = "runtimeobject")]
extern "system" {
    fn RoInitialize(kind: i32) -> i32;
    fn RoUninitialize();
}

struct Apartment;
impl Apartment {
    fn initialize() -> Option<Self> {
        // SAFETY: RO_INIT_MULTITHREADED. Both successful HRESULTs require
        // exactly one matching RoUninitialize on this same worker thread.
        let result = unsafe { RoInitialize(1) };
        if result < 0 {
            None
        } else {
            Some(Self)
        }
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: this private guard never survives a synchronous OCR call.
        unsafe {
            RoUninitialize();
        }
    }
}

pub(super) struct Batch {
    pub text: String,
    pub pages: u32,
    pub complete: bool,
}
// Keep one WinRT apartment alive for the entire bounded batch. In particular
// do not tear down an apartment immediately after probing a language pack.
pub(super) struct Engine {
    engine: OcrEngine,
    _apartment: Apartment,
    _thread: std::marker::PhantomData<std::rc::Rc<()>>,
}
impl Engine {
    pub fn new() -> Option<Self> {
        let apartment = Apartment::initialize()?;
        let engine = OcrEngine::TryCreateFromUserProfileLanguages().ok()?;
        Some(Self { engine, _apartment: apartment, _thread: std::marker::PhantomData })
    }
}

fn read_image(engine: &OcrEngine, stream: &Stream) -> Option<String> {
    stream.Seek(0).ok()?;
    let decoder = BitmapDecoder::CreateAsync(stream).ok()?.get().ok()?;
    let (w, h) = (decoder.PixelWidth().ok()?, decoder.PixelHeight().ok()?);
    let max = OcrEngine::MaxImageDimension().ok()?.min(4096);
    if w > max || h > max || w == 0 || h == 0 || u64::from(w) * u64::from(h) > 12_000_000 {
        return None;
    }
    let bitmap =
        decoder.GetSoftwareBitmapConvertedAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Ignore).ok()?.get().ok()?;
    let result = engine.RecognizeAsync(&bitmap).ok()?.get();
    let _ = bitmap.Close();
    let text = result.ok()?.Text().ok()?.to_string();
    // Windows returns spaces between consecutive CJK glyphs in some language packs.
    let mut joined = String::new();
    let mut previous = false;
    let mut gap = false;
    for c in text.chars() {
        if c.is_whitespace() {
            gap = true;
            continue;
        }
        let cjk = matches!(c, '\u{3400}'..='\u{9fff}');
        if gap && !(previous && cjk) {
            joined.push(' ');
        }
        gap = false;
        joined.push(c);
        previous = cjk;
    }
    Some(text::plain(&joined))
}

impl Engine {
    pub fn recognize(
        &self,
        data: &[u8],
        pdf: bool,
        offset: u32,
        budget: u32,
        token: &CancellationToken,
    ) -> Option<Batch> {
        let engine = &self.engine;
        let source = Stream::new().ok()?;
        let writer = DataWriter::new().ok()?;
        writer.WriteBytes(data).ok()?;
        let buf = writer.DetachBuffer().ok()?;
        source.WriteAsync(&buf).ok()?.get().ok()?;
        source.Seek(0).ok()?;
        if !pdf {
            return Some(Batch { text: read_image(engine, &source)?, pages: 1, complete: true });
        }
        let doc = PdfDocument::LoadFromStreamAsync(&source).ok()?.get().ok()?;
        let pages = doc.PageCount().ok()?;
        if pages > 480 || offset >= pages {
            return None;
        }
        let mut output = String::new();
        let mut done = 0;
        for n in offset..pages.min(offset + budget) {
            if token.is_cancelled() {
                break;
            }
            let page = doc.GetPage(n).ok()?;
            let size = page.Size().ok()?;
            if !(size.Width > 0. && size.Height > 0.) {
                return None;
            }
            let scale = (1800.0 / size.Width.max(size.Height)).min(2.5);
            let options = PdfPageRenderOptions::new().ok()?;
            options.SetDestinationWidth((size.Width * scale).max(1.) as u32).ok()?;
            options.SetDestinationHeight((size.Height * scale).max(1.) as u32).ok()?;
            let image = Stream::new().ok()?;
            page.RenderWithOptionsToStreamAsync(&image, &options).ok()?.get().ok()?;
            let _ = page.Close();
            let text = read_image(engine, &image)?;
            if !text.is_empty() {
                output.push_str(&format!("第 {} 页\n{text}\n", n + 1));
            }
            done += 1;
        }
        Some(Batch { text: output, pages: done, complete: offset + done == pages })
    }
}
