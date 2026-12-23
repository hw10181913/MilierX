use super::{header, Client, Method, StatusCode, SyncSnapshot, Url, WebDavClient, WebDavConfig};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const SNAPSHOT_PATH: &str = "MilierX/sync/snapshot.json";
const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;
const CONFLICT: &str = "Nextcloud 上的快照已变化。请先预览并恢复最新快照，再上传本机配置。";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextcloudAccount {
    pub server_url: String,
    pub username: String,
}

impl NextcloudAccount {
    pub fn normalize(self) -> Result<Self, String> {
        let mut server = Url::parse(self.server_url.trim()).map_err(|_| "请输入完整的 Nextcloud 服务器地址。")?;
        let loopback = server.host_str().is_some_and(|host| {
            host == "localhost"
                || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
        });
        if !(server.scheme() == "https" || server.scheme() == "http" && loopback)
            || !server.username().is_empty()
            || server.password().is_some()
            || server.query().is_some()
            || server.fragment().is_some()
        {
            return Err("请填写 Nextcloud 的 HTTPS 服务器根地址。".into());
        }
        if server.path().contains("/remote.php") || server.path().contains("/index.php") {
            return Err("请输入 Nextcloud 站点根地址，保留部署子目录即可。".into());
        }
        let username = self.username.trim();
        if username.is_empty()
            || username.len() > 255
            || username == "."
            || username == ".."
            || username.chars().any(|ch| ch.is_control() || matches!(ch, ':' | '/' | '\\' | '%'))
        {
            return Err("请输入有效的 Nextcloud 用户 ID。".into());
        }
        server.path_segments_mut().map_err(|_| "无效的 Nextcloud 服务器地址。")?.pop_if_empty();
        Ok(Self { server_url: server.as_str().trim_end_matches('/').into(), username: username.into() })
    }

    pub fn webdav_config(&self, password: Option<String>) -> Result<WebDavConfig, String> {
        let mut endpoint = Url::parse(&self.server_url).map_err(|_| "无效的 Nextcloud 服务器地址。")?;
        endpoint.path_segments_mut().map_err(|_| "无效的 Nextcloud 服务器地址。")?.pop_if_empty().extend([
            "remote.php",
            "dav",
            "files",
            &self.username,
            "",
        ]);
        Ok(WebDavConfig {
            endpoint: endpoint.into(),
            username: Some(self.username.clone()),
            password,
            remote_path: Some(SNAPSHOT_PATH.into()),
            user_agent: Some("MilierX".into()),
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextcloudSnapshot {
    pub config: SyncSnapshot,
    pub hosts: Option<serde_json::Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextcloudSnapshotInfo {
    pub revision: String,
    pub exported_at: String,
    pub connections: usize,
    pub has_hosts: bool,
}

impl NextcloudSnapshot {
    pub fn info(&self, revision: String) -> NextcloudSnapshotInfo {
        NextcloudSnapshotInfo {
            revision,
            exported_at: self.config.exported_at.clone(),
            connections: self.config.connections.len(),
            has_hosts: self.hosts.is_some(),
        }
    }
}

pub struct NextcloudClient(WebDavClient);

impl NextcloudClient {
    pub fn new(config: WebDavConfig) -> Result<Self, String> {
        let builder = Client::builder()
            .user_agent("MilierX")
            .timeout(Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::none());
        let builder =
            if super::webdav_endpoint_uses_direct_connection(&config.endpoint) { builder.no_proxy() } else { builder };
        let http = builder.build().map_err(network_error)?;
        Ok(Self(WebDavClient { http, config }))
    }

    pub async fn test(&self) -> Result<(), String> {
        let method = Method::from_bytes(b"PROPFIND").expect("valid WebDAV method");
        let response = self.0.request(method, "")?.header("Depth", "0").send().await.map_err(network_error)?;
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(response_error(response.status()));
        }
        Ok(())
    }

    pub async fn upload(&self, snapshot: &NextcloudSnapshot, revision: Option<&str>) -> Result<String, String> {
        let bytes = serde_json::to_vec(snapshot).map_err(|_| "无法生成 MilierX 同步快照。")?;
        if bytes.len() > MAX_SNAPSHOT_BYTES {
            return Err("Nextcloud 同步快照超过 32 MiB。".into());
        }
        if let Some(revision) = revision {
            validate_revision(revision)?;
        }
        self.0.ensure_parent_collections(SNAPSHOT_PATH).await?;
        let request = self.0.request(Method::PUT, SNAPSHOT_PATH)?.header(header::CONTENT_TYPE, "application/json");
        let request = match revision {
            Some(revision) => request.header(header::IF_MATCH, revision),
            None => request.header(header::IF_NONE_MATCH, "*"),
        };
        let response = request.body(bytes.clone()).send().await.map_err(network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response.status()));
        }
        if let Ok(revision) = read_revision(response.headers()) {
            return Ok(revision);
        }
        // Some servers omit ETag on PUT. Only accept the GET version if it
        // still corresponds to the exact bytes written by this device.
        let (uploaded, revision) = self.download_bytes(None).await?.ok_or(CONFLICT)?;
        if uploaded == bytes {
            Ok(revision)
        } else {
            Err(CONFLICT.into())
        }
    }

    pub async fn download(&self, revision: Option<&str>) -> Result<Option<(NextcloudSnapshot, String)>, String> {
        let Some((bytes, current)) = self.download_bytes(revision).await? else { return Ok(None) };
        let snapshot = serde_json::from_slice(&bytes).map_err(|_| "无法读取 MilierX 同步快照。")?;
        Ok(Some((snapshot, current)))
    }

    async fn download_bytes(&self, revision: Option<&str>) -> Result<Option<(Vec<u8>, String)>, String> {
        let request = self.0.request(Method::GET, SNAPSHOT_PATH)?;
        let request = if let Some(revision) = revision {
            validate_revision(revision)?;
            request.header(header::IF_MATCH, revision)
        } else {
            request
        };
        let mut response = request.send().await.map_err(network_error)?;
        if response.status() == StatusCode::NOT_FOUND && revision.is_none() {
            return Ok(None);
        }
        if response.status() != StatusCode::OK {
            return Err(response_error(response.status()));
        }
        let current = read_revision(response.headers())?;
        if revision.is_some_and(|expected| expected != current) {
            return Err(CONFLICT.into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            if chunk.len() > MAX_SNAPSHOT_BYTES - bytes.len() {
                return Err("Nextcloud 同步快照超过 32 MiB。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(Some((bytes, current)))
    }
}

fn validate_revision(revision: &str) -> Result<(), String> {
    // A strong entity tag is required for an atomic If-Match write.
    if revision.len() > 512
        || !revision
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .is_some_and(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic() && byte != b'"'))
    {
        return Err("Nextcloud 未返回可用的快照版本，无法安全同步。".into());
    }
    Ok(())
}

fn read_revision(headers: &header::HeaderMap) -> Result<String, String> {
    let revision = headers.get(header::ETAG).and_then(|value| value.to_str().ok()).unwrap_or_default();
    validate_revision(revision)?;
    Ok(revision.into())
}

fn response_error(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "Nextcloud 拒绝访问。请检查用户 ID 和应用密码。".into(),
        StatusCode::PRECONDITION_FAILED => CONFLICT.into(),
        StatusCode::NOT_FOUND => "Nextcloud 找不到快照或账号目录。".into(),
        _ if status.is_redirection() => "Nextcloud 返回重定向。请填写最终的 HTTPS 站点根地址。".into(),
        _ => format!("Nextcloud 请求失败（HTTP {}）。", status.as_u16()),
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "连接 Nextcloud 超时。".into()
    } else {
        "无法连接 Nextcloud。请检查服务器地址、网络和证书。".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nextcloud_account_preserves_subfolder_and_encodes_user_id() {
        let account =
            NextcloudAccount { server_url: "https://cloud.example/drive/".into(), username: "alice+team".into() }
                .normalize()
                .unwrap();
        assert_eq!(account.server_url, "https://cloud.example/drive");
        assert_eq!(
            account.webdav_config(None).unwrap().endpoint,
            "https://cloud.example/drive/remote.php/dav/files/alice+team/"
        );
        for invalid in [
            "http://cloud.example",
            "https://cloud.example/remote.php/dav",
            "https://cloud.example/?secret=x",
            "https://user:pw@cloud.example",
        ] {
            assert!(NextcloudAccount { server_url: invalid.into(), username: "alice".into() }.normalize().is_err());
        }
    }

    #[test]
    fn nextcloud_guard_requires_a_single_strong_etag() {
        for invalid in ["", "*", "W/\"old\"", "\"old\", \"new\"", "\"new\r\n\""] {
            assert!(validate_revision(invalid).is_err(), "{invalid:?}");
        }
        assert!(validate_revision("\"nextcloud123\"").is_ok());
    }
}
