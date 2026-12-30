//! HTTP transport for explicit, one-off API workbench requests. No browser
//! cookies, history, automatic retries or redirects are shared between calls.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE},
    Client, Method, Url,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Manager, State, WebviewWindow};
use tokio_util::sync::CancellationToken;

const BODY_LIMIT: usize = 4 * 1024 * 1024;
const TIMEOUT: &str = "请求超时";
const CANCELLED: &str = "请求已取消";

#[derive(Deserialize, Serialize)]
pub struct Header {
    key: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequest {
    id: String,
    method: String,
    url: String,
    headers: Vec<Header>,
    body: Option<String>,
    timeout_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    status: u16,
    status_text: String,
    headers: Vec<Header>,
    body: String,
    binary: bool,
    size: usize,
    duration_ms: u64,
    truncated: bool,
}

type RequestKey = (String, String);

#[derive(Default)]
pub struct ApiWorkbench {
    pending: Mutex<HashMap<RequestKey, CancellationToken>>,
}

// Keep the key reserved until the future actually drops. A late completion
// must never unregister another window's request after a cancel or reload.
struct Pending<'a> {
    owner: &'a ApiWorkbench,
    key: RequestKey,
    token: CancellationToken,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.owner.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
    }
}

impl ApiWorkbench {
    fn reserve(&self, label: &str, id: &str) -> Result<Pending<'_>, String> {
        if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
            return Err("无效的请求标识".into());
        }
        let key = (label.to_owned(), id.to_owned());
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if pending.contains_key(&key) {
            return Err("该请求正在发送中".into());
        }
        if pending.len() >= 8 {
            return Err("正在发送的请求过多，请等待现有请求完成".into());
        }
        let token = CancellationToken::new();
        pending.insert(key.clone(), token.clone());
        Ok(Pending { owner: self, key, token })
    }

    fn cancel(&self, label: &str, id: String) {
        if let Some(token) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).get(&(label.to_owned(), id)) {
            token.cancel();
        }
    }

    pub fn cleanup_window(&self, label: &str) {
        for ((owner, _), token) in self.pending.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            if owner == label {
                token.cancel();
            }
        }
    }
}

fn check_window(window: &WebviewWindow) -> Result<(), String> {
    const DENIED: &str = "仅允许在 MilierX 工作台中调试接口";
    let url = window.url().map_err(|_| DENIED)?;
    let local = matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("http" | "https", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    );
    let dev = tauri::is_dev() && window.config().build.dev_url.as_ref().is_some_and(|u| u.origin() == url.origin());
    if (!local && !dev)
        || !crate::is_workspace_window_label(window.label())
        || window.get_webview_window(window.label()).is_none()
    {
        return Err(DENIED.into());
    }
    Ok(())
}

fn parse_url(raw: &str) -> Result<Url, String> {
    if raw.len() > 16 * 1024 || raw.chars().any(char::is_control) {
        return Err("地址过长或含有无效字符".into());
    }
    let url = Url::parse(raw).map_err(|_| "请输入完整的 HTTP 或 HTTPS 地址")?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
        return Err("只支持 HTTP 和 HTTPS 地址".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("请在认证选项中填写凭据，不要将其放在地址中".into());
    }
    Ok(url)
}

fn parse_headers(rows: Vec<Header>) -> Result<HeaderMap, String> {
    if rows.len() > 128 || rows.iter().map(|h| h.key.len() + h.value.len()).sum::<usize>() > 65536 {
        return Err("请求头最多 128 项，合计不超过 64 KiB".into());
    }
    let mut headers = HeaderMap::new();
    for row in rows {
        let key = HeaderName::from_bytes(row.key.as_bytes()).map_err(|_| "请求头名称无效")?;
        if matches!(
            key.as_str(),
            "host"
                | "content-length"
                | "transfer-encoding"
                | "connection"
                | "upgrade"
                | "te"
                | "trailer"
                | "keep-alive"
                | "proxy-authorization"
                | "proxy-connection"
        ) {
            return Err(format!("请求头 {key} 由客户端管理，请移除该项"));
        }
        let mut value = HeaderValue::from_str(&row.value).map_err(|_| "请求头值包含无效字符")?;
        value.set_sensitive(true);
        headers.append(key, value);
    }
    Ok(headers)
}

// Never forward reqwest's raw error: it can include secrets from query strings.
fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        TIMEOUT.into()
    } else if error.is_connect() {
        "无法连接服务器，请检查地址、网络和 HTTPS 证书".into()
    } else if error.is_body() || error.is_decode() {
        "读取响应失败，连接已中断或内容无法解码".into()
    } else {
        "请求失败，请检查地址、请求头及服务状态".into()
    }
}

fn response_body(mut bytes: Vec<u8>, mime: &str, truncated: bool) -> (String, bool) {
    if bytes.is_empty() {
        return (String::new(), false);
    }
    let binary = mime == "application/octet-stream"
        || mime == "application/pdf"
        || mime.starts_with("audio/")
        || mime.starts_with("video/")
        || (mime.starts_with("image/") && !mime.ends_with("+xml"))
        || bytes.contains(&0);
    if !binary {
        // A bounded preview can end midway through a UTF-8 code point.
        if truncated {
            if let Err(error) = std::str::from_utf8(&bytes) {
                if error.error_len().is_none() {
                    bytes.truncate(error.valid_up_to());
                }
            }
        }
        match String::from_utf8(bytes) {
            Ok(text) => return (text, false),
            Err(error) => bytes = error.into_bytes(),
        }
    }
    (STANDARD.encode(bytes), true)
}

async fn execute(request: ApiRequest) -> Result<ApiResponse, String> {
    let method = match request.method.as_str() {
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "OPTIONS" => Method::OPTIONS,
        _ => return Err("不支持的 HTTP 方法".into()),
    };
    let url = parse_url(&request.url)?;
    let headers = parse_headers(request.headers)?;
    if let Some(body) = &request.body {
        if body.len() > BODY_LIMIT {
            return Err("请求体不能超过 4 MiB".into());
        }
        if !body.is_empty() && matches!(method, Method::GET | Method::HEAD) {
            return Err("GET 和 HEAD 不支持请求体".into());
        }
    }
    if !(1..=120_000).contains(&request.timeout_ms) {
        return Err("超时须在 1 至 120000 毫秒之间".into());
    }

    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_millis(request.timeout_ms))
        .build()
        .map_err(|_| "无法初始化 HTTP 客户端")?;
    let mut builder = client.request(method, url).headers(headers);
    if let Some(body) = request.body {
        builder = builder.body(body);
    }
    let start = Instant::now();
    let mut response = builder.send().await.map_err(network_error)?;
    let status = response.status();
    let headers = response
        .headers()
        .iter()
        .map(|(key, value)| Header {
            key: key.to_string(),
            value: String::from_utf8_lossy(value.as_bytes()).into_owned(),
        })
        .collect();
    let mut bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        let remaining = BODY_LIMIT - bytes.len();
        bytes.extend_from_slice(&chunk[..remaining.min(chunk.len())]);
        if chunk.len() > remaining {
            truncated = true;
            break;
        }
    }
    let duration_ms = start.elapsed().as_millis() as u64;
    let mime = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let size = bytes.len();
    let (body, binary) = response_body(bytes, &mime, truncated);
    Ok(ApiResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or_default().into(),
        headers,
        body,
        binary,
        size,
        duration_ms,
        truncated,
    })
}

#[tauri::command]
pub async fn api_workbench_send(
    window: WebviewWindow,
    state: State<'_, ApiWorkbench>,
    request: ApiRequest,
) -> Result<ApiResponse, String> {
    check_window(&window)?;
    let pending = state.reserve(window.label(), &request.id)?;
    tokio::select! {
        biased;
        _ = pending.token.cancelled() => Err(CANCELLED.into()),
        response = execute(request) => response,
    }
}

#[tauri::command]
pub async fn api_workbench_cancel(
    window: WebviewWindow,
    state: State<'_, ApiWorkbench>,
    id: String,
) -> Result<(), String> {
    check_window(&window)?;
    state.cancel(window.label(), id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_stays_in_its_own_window() {
        let state = ApiWorkbench::default();
        let first = state.reserve("main", "one").unwrap();
        let second = state.reserve("dbx-tab-1", "one").unwrap();
        assert!(state.reserve("main", "one").is_err());
        state.cancel("main", "one".into());
        assert!(first.token.is_cancelled());
        assert!(!second.token.is_cancelled());
        state.cleanup_window("dbx-tab-1");
        assert!(second.token.is_cancelled());
        drop(first);
        assert!(state.reserve("main", "one").is_ok());
    }

    #[test]
    fn checks_address_and_transport_managed_headers() {
        assert!(parse_url("https://example.org/path?key=value").is_ok());
        assert!(parse_url("file:///example").is_err());
        assert!(parse_url("http://user@example.org").is_err());
        let header = |key: &str, value: &str| Header { key: key.into(), value: value.into() };
        assert!(parse_headers(vec![header("Content-Length", "4")]).is_err());
        assert!(parse_headers(vec![header("X-Test", "a\nb")]).is_err());
        assert_eq!(parse_headers(vec![header("X-Test", "a"), header("X-Test", "b")]).unwrap().len(), 2);
    }

    #[test]
    fn handles_utf8_and_binary_previews() {
        assert_eq!(response_body("图片".as_bytes()[..4].to_vec(), "text/plain", true), ("图".into(), false));
        assert_eq!(response_body(vec![0xff, 0xfe], "", false), ("//4=".into(), true));
        assert_eq!(response_body(b"abc".to_vec(), "image/png", false), ("YWJj".into(), true));
    }
}
