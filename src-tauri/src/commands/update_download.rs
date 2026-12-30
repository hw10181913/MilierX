//! Windows application updates only. Release selection, sizes and digests come
//! from GitHub. Mirrors never supply metadata or decide which version to install.
use super::{
    update_cache,
    update_github::{Asset, GitHub, Offer, RELEASES_URL},
};
use futures::{stream, StreamExt};
use reqwest::{header, Response, StatusCode, Url};
use std::{
    future::Future,
    ops::Range,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tokio::time::timeout;

const MIRROR: &str = "https://gh-proxy.com/";
const MAX_PACKAGE: usize = 512 * 1024 * 1024;
const MAX_SIGNATURE: usize = 64 * 1024;
const PROBE: usize = 256 * 1024;
const BLOCK: usize = 4 * 1024 * 1024;
const PARALLEL: usize = 4;

#[cfg(test)]
#[path = "update_download/tests.rs"]
mod tests;

type Progress<'a> = dyn Fn(u64, Option<u64>, &'static str) + Sync + 'a;

fn public_url(offer: &Offer, asset: &Asset, mirror: bool) -> Url {
    // select_offer accepts only canonical semver tags and exact MilierX filenames.
    let prefix = if mirror { MIRROR } else { "" };
    Url::parse(&format!("{prefix}{RELEASES_URL}/download/{}/{}", offer.tag, asset.name))
        .expect("static HTTPS release URL and canonical file name")
}

fn has_digest(asset: &Asset) -> bool {
    asset
        .digest
        .as_deref()
        .and_then(|s| s.strip_prefix("sha256:"))
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn validate(asset: &Asset, bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() || asset.size.is_some_and(|size| size != bytes.len() as u64) {
        return Err("更新附件长度不符。".into());
    }
    if let Some(digest) = &asset.digest {
        if !digest.eq_ignore_ascii_case(&format!("sha256:{}", update_cache::digest(bytes))) {
            return Err("更新附件与 GitHub 发布的 SHA-256 不符。".into());
        }
    }
    Ok(())
}

async fn complete(
    response: Response,
    asset: &Asset,
    limit: usize,
    progress: impl Fn(usize, Option<u64>),
) -> Result<Vec<u8>, String> {
    let mut response = response;
    let total = response.content_length().or(asset.size);
    if response.status() != StatusCode::OK
        || total.is_some_and(|size| size > limit as u64)
        || matches!((total, asset.size), (Some(a), Some(b)) if a != b)
    {
        return Err("更新附件响应无效或超过大小限制。".into());
    }
    progress(0, total);
    let mut bytes = Vec::with_capacity(total.unwrap_or(0) as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| "更新下载中断，请重试。")? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err("更新附件超过大小限制。".into());
        }
        bytes.extend_from_slice(&chunk);
        progress(bytes.len(), total);
    }
    validate(asset, &bytes)?;
    Ok(bytes)
}

// A fast HTTP error or an HTML landing page must not win the race.
async fn first_success<T>(
    a: impl Future<Output = Result<T, String>>,
    b: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::pin!(a, b);
    tokio::select! {
        result = &mut a => match result { Ok(value) => Ok(value), Err(_) => b.await },
        result = &mut b => match result { Ok(value) => Ok(value), Err(_) => a.await },
    }
}

async fn signature(github: &GitHub, offer: &Offer, accelerate: bool) -> Result<String, String> {
    let asset = &offer.signature;
    let official = async { complete(github.asset(asset.id).await?, asset, MAX_SIGNATURE, |_, _| {}).await };
    let bytes = if accelerate && has_digest(asset) {
        first_success(official, async {
            // Give the small official signature a head start. A CDN outage
            // should not block a package already fetched on a working route.
            tokio::time::sleep(Duration::from_secs(2)).await;
            let url = public_url(offer, asset, true);
            complete(github.public_asset(&url, None).await?, asset, MAX_SIGNATURE, |_, _| {}).await
        })
        .await?
    } else {
        official.await?
    };
    String::from_utf8(bytes).map_err(|_| "更新签名格式无效。".into())
}

async fn read_range(
    mut response: Response,
    range: &Range<usize>,
    size: usize,
    on_chunk: impl Fn(usize),
) -> Result<Vec<u8>, String> {
    let expected = format!("bytes {}-{}/{}", range.start, range.end - 1, size);
    if response.status() != StatusCode::PARTIAL_CONTENT
        || response.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()) != Some(expected.as_str())
        || response.content_length().is_some_and(|length| length != range.len() as u64)
    {
        return Err("下载线路不支持指定分段。".into());
    }
    let mut bytes = Vec::with_capacity(range.len());
    while let Some(chunk) = response.chunk().await.map_err(|_| "分段下载中断。")? {
        if bytes.len() + chunk.len() > range.len() {
            return Err("分段数据超出范围。".into());
        }
        bytes.extend_from_slice(&chunk);
        on_chunk(chunk.len());
    }
    if bytes.len() != range.len() {
        return Err("分段数据不完整。".into());
    }
    Ok(bytes)
}

async fn part(
    github: &GitHub,
    url: &Url,
    range: Range<usize>,
    size: usize,
    on_chunk: impl Fn(usize),
) -> Result<(Url, Vec<u8>), String> {
    let header = format!("bytes={}-{}", range.start, range.end - 1);
    let deadline = if range.start == 0 { 12 } else { 45 };
    timeout(Duration::from_secs(deadline), async {
        let response = github.public_asset(url, Some(&header)).await?;
        let endpoint = response.url().clone();
        let bytes = read_range(response, &range, size, on_chunk).await?;
        Ok((endpoint, bytes))
    })
    .await
    .map_err(|_| "分段下载超时。")?
}

async fn segmented(
    github: &GitHub,
    direct: &Url,
    mirror: &Url,
    size: usize,
    progress: &Progress<'_>,
) -> Result<Vec<u8>, String> {
    let total = Some(size as u64);
    progress(0, total, "probing");
    let (mut endpoint, prefix) =
        first_success(part(github, direct, 0..PROBE, size, |_| {}), part(github, mirror, 0..PROBE, size, |_| {}))
            .await?;
    let via_mirror = endpoint == *mirror;
    let mut bytes = vec![0; size];
    bytes[..PROBE].copy_from_slice(&prefix);
    let mut missing: Vec<_> = (PROBE..size).step_by(BLOCK).map(|start| start..(start + BLOCK).min(size)).collect();
    // Drop in-flight requests on an error, retaining every completed range.
    // No detached worker survives cancellation of the parent download.
    for route in [if via_mirror { "mirror" } else { "direct" }, "mixed"] {
        let completed = size - missing.iter().map(Range::len).sum::<usize>();
        progress(completed as u64, total, route);
        let received = AtomicUsize::new(completed);
        let on_chunk = |length| {
            let n = received.fetch_add(length, Ordering::Relaxed) + length;
            progress(n as u64, total, route);
        };
        {
            let work = missing.clone().into_iter().map(|range| {
                let future = part(github, &endpoint, range.clone(), size, on_chunk);
                async move { (range, future.await) }
            });
            let mut requests = stream::iter(work).buffer_unordered(PARALLEL);
            while let Some((range, result)) = requests.next().await {
                let Ok((_, data)) = result else { break };
                bytes[range.clone()].copy_from_slice(&data);
                missing.retain(|pending| pending.start != range.start);
            }
        }
        if missing.is_empty() {
            return Ok(bytes);
        }
        endpoint = if via_mirror { direct } else { mirror }.clone();
    }
    Err("更新分段下载未完成。".into())
}

async fn package(github: &GitHub, offer: &Offer, accelerate: bool, progress: &Progress<'_>) -> Result<Vec<u8>, String> {
    let asset = &offer.package;
    if let Some(size) = asset.size.filter(|size| *size > BLOCK as u64 && accelerate && has_digest(asset)) {
        let direct = public_url(offer, asset, false);
        let mirror = public_url(offer, asset, true);
        if let Ok(bytes) = segmented(github, &direct, &mirror, size as usize, progress).await {
            if validate(asset, &bytes).is_ok() {
                return Ok(bytes);
            }
        }
    }
    // Older releases without digests, servers ignoring Range, and corrupt
    // mirror responses all use a fresh, official-only stream.
    progress(0, asset.size, "direct");
    complete(github.asset(asset.id).await?, asset, MAX_PACKAGE, |n, total| {
        progress(n as u64, total, "direct");
    })
    .await
}

pub(super) async fn download(
    github: &GitHub,
    offer: &Offer,
    accelerate: bool,
    progress: impl Fn(u64, Option<u64>, &'static str) + Sync,
) -> Result<(Vec<u8>, String), String> {
    if offer.package.size.is_some_and(|s| s == 0 || s > MAX_PACKAGE as u64)
        || offer.signature.size.is_some_and(|s| s == 0 || s > MAX_SIGNATURE as u64)
    {
        return Err("更新附件大小无效。".into());
    }
    tokio::try_join!(package(github, offer, accelerate, &progress), signature(github, offer, accelerate))
}
