use std::time::Duration;

use reqwest::{header, Client, Response, StatusCode, Url};
use semver::Version;
use serde::{Deserialize, Serialize};

use super::update_portable;
use dbx_core::changelog::{ChangelogIndex, ChangelogReleaseSummary};
use dbx_core::update::UpdateChannel;

const REPOSITORY_API: &str = "https://api.github.com/repos/hw10181913/MilierX";
pub(super) const RELEASES_URL: &str = "https://github.com/hw10181913/MilierX/releases";
const MAX_RELEASE_LIST_BYTES: usize = 8 * 1024 * 1024;
const RELEASE_PAGE_SIZE: usize = 100;
const CHANGELOG_TIMEOUT: Duration = Duration::from_secs(8);
const BUNDLED_CHANGELOG: &str = include_str!("milierx-release-history.json");

#[cfg(target_os = "windows")]
fn credential() -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.milier.milierx.updater", "github-release-reader")
        .map_err(|_| "无法打开 Windows 凭据管理器。".into())
}

pub(super) fn saved_token() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    return match credential()?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("无法读取 Windows 凭据管理器中的 GitHub 更新令牌。".into()),
    };
    #[cfg(not(target_os = "windows"))]
    Ok(None)
}

pub(super) async fn save_token(token: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let token = token.trim();
        if token.is_empty()
            || token.len() > 512
            || !token.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return Err("请输入有效的 GitHub 访问令牌。".into());
        }
        GitHub::new(token.to_owned())?.releases().await?;
        credential()?.set_password(token).map_err(|_| "无法保存 GitHub 更新令牌。".into())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = token;
        Err("MilierX 在线升级目前适用于 Windows。".into())
    }
}

pub(super) fn clear_token() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    return match credential()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("无法移除 GitHub 更新令牌。".into()),
    };
    #[cfg(not(target_os = "windows"))]
    Ok(())
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    name: Option<String>,
    published_at: Option<String>,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct PublishedRelease {
    #[serde(flatten)]
    summary: ChangelogReleaseSummary,
    markdown: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishedChangelog {
    updated_at: String,
    releases: Vec<PublishedRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<ChangelogSource>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum ChangelogSource {
    Bundled,
}

#[derive(Serialize)]
pub(crate) struct PublishedChangelogIndex {
    #[serde(flatten)]
    index: ChangelogIndex,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<ChangelogSource>,
}

impl PublishedChangelog {
    fn bundled() -> Result<Self, String> {
        let mut history: Self = serde_json::from_str(BUNDLED_CHANGELOG)
            .map_err(|_| "安装包内的 MilierX 发布记录无效。")?;
        history.source = Some(ChangelogSource::Bundled);
        Ok(history)
    }

    fn index(self) -> PublishedChangelogIndex {
        PublishedChangelogIndex {
            index: ChangelogIndex {
                updated_at: self.updated_at,
                releases: self.releases.into_iter().map(|release| release.summary).collect(),
            },
            source: self.source,
        }
    }

    fn release(self, tag: &str) -> Option<PublishedRelease> {
        self.releases.into_iter().find(|release| release.summary.tag == tag)
    }
}

pub(super) async fn changelog() -> Result<PublishedChangelog, String> {
    if let Ok(github) = GitHub::configured() {
        if let Ok(Ok(history)) = tokio::time::timeout(CHANGELOG_TIMEOUT, github.changelog()).await {
            return Ok(history);
        }
    }
    PublishedChangelog::bundled()
}

pub(super) async fn changelog_index() -> Result<PublishedChangelogIndex, String> {
    Ok(changelog().await?.index())
}

pub(super) async fn changelog_release(tag: &str) -> Result<PublishedRelease, String> {
    if tag.is_empty() || tag == "." || tag == ".." {
        return Err("发布标签无效。".into());
    }
    let live_result = match GitHub::configured() {
        Ok(github) => tokio::time::timeout(CHANGELOG_TIMEOUT, github.changelog_release(tag))
            .await
            .unwrap_or_else(|_| Err("GitHub 发布说明读取超时。".into())),
        Err(error) => Err(error),
    };
    live_result.or_else(|error| PublishedChangelog::bundled()?.release(tag).ok_or(error))
}

impl Release {
    fn summary(&self) -> ChangelogReleaseSummary {
        ChangelogReleaseSummary {
            tag: self.tag_name.clone(),
            name: self.name.clone().unwrap_or_else(|| self.tag_name.clone()),
            date: self.published_at.clone().unwrap_or_default(),
        }
    }

    fn changelog(self) -> PublishedRelease {
        PublishedRelease { summary: self.summary(), markdown: self.body }
    }
}

fn published_releases(mut releases: Vec<Release>) -> Vec<Release> {
    releases.retain(|release| !release.draft && release.published_at.is_some());
    // GitHub timestamps are UTC RFC 3339. The release list itself is not sorted by publication date.
    releases.sort_by(|left, right| right.published_at.cmp(&left.published_at));
    releases
}

#[derive(Deserialize)]
struct Asset {
    id: u64,
    name: String,
    state: String,
}

pub(super) struct Offer {
    pub version: Version,
    pub tag: String,
    pub notes: String,
    pub package_id: u64,
    pub signature_id: u64,
}

impl Offer {
    pub fn release_url(&self) -> String {
        format!("{RELEASES_URL}/tag/{}", self.tag)
    }
}

pub(super) fn installer_name(version: &Version, arch: &str) -> Result<String, String> {
    let arch = update_portable::portable_arch_label(arch)?;
    Ok(format!("MilierX_{version}_{arch}-setup.exe"))
}

fn select_offer(
    releases: Vec<Release>,
    channel: UpdateChannel,
    portable: bool,
    arch: &str,
) -> Result<Option<Offer>, String> {
    let mut best: Option<Offer> = None;
    for release in releases {
        if release.draft || (channel == UpdateChannel::Stable && release.prerelease) {
            continue;
        }
        let Some(version) = release.tag_name.strip_prefix('v').and_then(|tag| Version::parse(tag).ok()) else {
            continue;
        };
        if !version.build.is_empty()
            || release.tag_name != format!("v{version}")
            || (channel == UpdateChannel::Stable && !version.pre.is_empty())
            || best.as_ref().is_some_and(|offer| offer.version >= version)
        {
            continue;
        }
        let filename = if portable {
            update_portable::portable_asset_name(&version.to_string(), arch)?
        } else {
            installer_name(&version, arch)?
        };
        let uploaded = |name: &str| {
            release.assets.iter().find(|asset| asset.name == name && asset.state == "uploaded" && asset.id != 0)
        };
        let (Some(package), Some(signature)) = (uploaded(&filename), uploaded(&format!("{filename}.sig"))) else {
            continue;
        };
        best = Some(Offer {
            version,
            tag: release.tag_name,
            notes: release.body.unwrap_or_default(),
            package_id: package.id,
            signature_id: signature.id,
        });
    }
    Ok(best)
}

pub(super) struct GitHub {
    client: Client,
    authorization: header::HeaderValue,
}

impl GitHub {
    pub fn configured() -> Result<Self, String> {
        Self::new(saved_token()?.ok_or("请在更新中心配置 GitHub 授权后检查更新。")?)
    }

    fn new(token: String) -> Result<Self, String> {
        let mut authorization =
            header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "GitHub 更新令牌格式无效。")?;
        authorization.set_sensitive(true);
        let mut builder = Client::builder()
            .user_agent("MilierX-Updater")
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(15 * 60));
        if let Some(proxy) = dbx_core::update::system_proxy_url() {
            builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "系统代理设置无效。")?);
        }
        let client = builder.build().map_err(|_| "无法创建 GitHub 更新连接。")?;
        Ok(Self { client, authorization })
    }

    async fn request(&self, url: Url, accept: &'static str) -> Result<Response, String> {
        self.client
            .get(url)
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::ACCEPT, accept)
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .map_err(|_| "无法连接 GitHub 更新服务。".into())
    }

    async fn release_json<T: serde::de::DeserializeOwned>(&self, url: Url) -> Result<T, String> {
        let mut response = checked_response(self.request(url, "application/vnd.github+json").await?)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "GitHub 版本列表读取失败。")? {
            if bytes.len().saturating_add(chunk.len()) > MAX_RELEASE_LIST_BYTES {
                return Err("GitHub 版本列表超出大小限制。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| "GitHub 版本列表格式无效。".into())
    }

    async fn release_page(&self, page: usize, per_page: usize) -> Result<Vec<Release>, String> {
        let url = format!("{REPOSITORY_API}/releases?per_page={per_page}&page={page}");
        self.release_json(Url::parse(&url).map_err(|error| error.to_string())?).await
    }

    async fn releases(&self) -> Result<Vec<Release>, String> {
        self.release_page(1, 30).await
    }

    async fn release_history(&self) -> Result<Vec<Release>, String> {
        let mut releases = Vec::new();
        for page in 1.. {
            let batch = self.release_page(page, RELEASE_PAGE_SIZE).await?;
            let last_page = batch.len() < RELEASE_PAGE_SIZE;
            releases.extend(batch);
            if last_page {
                break;
            }
        }
        Ok(published_releases(releases))
    }

    async fn changelog(&self) -> Result<PublishedChangelog, String> {
        let releases = self.release_history().await?;
        Ok(PublishedChangelog {
            updated_at: releases.first().and_then(|release| release.published_at.clone()).unwrap_or_default(),
            releases: releases.into_iter().map(Release::changelog).collect(),
            source: None,
        })
    }

    async fn changelog_release(&self, tag: &str) -> Result<PublishedRelease, String> {
        let mut url = Url::parse(&format!("{REPOSITORY_API}/releases/tags/")).map_err(|error| error.to_string())?;
        url.path_segments_mut().map_err(|_| "发布地址无效。")?.pop_if_empty().push(tag);
        let release: Release = self.release_json(url).await?;
        if release.draft || release.published_at.is_none() || release.tag_name != tag {
            return Err("该版本尚未发布。".into());
        }
        Ok(release.changelog())
    }

    pub async fn latest(&self, channel: UpdateChannel, portable: bool, arch: &str) -> Result<Option<Offer>, String> {
        select_offer(self.releases().await?, channel, portable, arch)
    }

    pub fn asset_url(id: u64) -> String {
        format!("{REPOSITORY_API}/releases/assets/{id}")
    }

    pub async fn asset(&self, id: u64) -> Result<Response, String> {
        let url = Url::parse(&Self::asset_url(id)).map_err(|error| error.to_string())?;
        let response = self.request(url, "application/octet-stream").await?;
        if response.status() != StatusCode::FOUND && response.status() != StatusCode::TEMPORARY_REDIRECT {
            return checked_response(response);
        }
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| Url::parse(value).ok())
            .filter(allowed_asset_redirect)
            .ok_or("GitHub 返回了无效的更新下载地址。")?;
        // The signed CDN URL authorizes the download. The GitHub token stays on api.github.com.
        let download = self.client.get(location).send().await.map_err(|_| "无法连接 GitHub 附件下载服务。")?;
        checked_response(download)
    }
}

fn allowed_asset_redirect(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && matches!(
            url.host_str(),
            Some(
                "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
                    | "github-releases.githubusercontent.com"
            )
        )
}

fn checked_response(response: Response) -> Result<Response, String> {
    match response.status() {
        StatusCode::OK => Ok(response),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
            Err("GitHub 更新访问失败，请检查令牌有效期及 MilierX 仓库的 Contents 读取权限。".into())
        }
        status => Err(format!("GitHub 更新请求失败（HTTP {}）。", status.as_u16())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selects_the_newest_published_release_with_matching_package_and_signature() {
        let release = |version: &str, draft, prerelease, signature_state| {
            json!({
                "tag_name": format!("v{version}"), "draft": draft, "prerelease": prerelease, "body": null,
                "assets": [
                    { "id": 50, "name": format!("MilierX_{version}_x64-setup.exe"), "state": "uploaded" },
                    { "id": 51, "name": format!("MilierX_{version}_x64-setup.exe.sig"), "state": signature_state }
                ]
            })
        };
        let releases = json!([
            release("1.1.0", false, false, "uploaded"),
            release("1.4.0", true, false, "uploaded"),
            release("1.2.0", false, false, "uploaded"),
            release("1.5.0", false, false, "starter"),
            release("1.3.0-beta.1", false, true, "uploaded")
        ]);
        let select = |channel, portable| {
            select_offer(serde_json::from_value(releases.clone()).unwrap(), channel, portable, "x86_64").unwrap()
        };
        assert_eq!(select(UpdateChannel::Stable, false).unwrap().tag, "v1.2.0");
        assert_eq!(select(UpdateChannel::Beta, false).unwrap().tag, "v1.3.0-beta.1");
        assert!(select(UpdateChannel::Beta, true).is_none());
    }

    #[test]
    fn accepts_only_https_github_asset_hosts_without_userinfo() {
        assert!(allowed_asset_redirect(&Url::parse("https://release-assets.githubusercontent.com/example").unwrap()));
        for url in [
            "http://objects.githubusercontent.com/example",
            "https://objects.githubusercontent.com.evil.test/",
            "https://user@objects.githubusercontent.com/",
            "https://objects.githubusercontent.com:8080/",
            "https://api.github.com/",
        ] {
            assert!(!allowed_asset_redirect(&Url::parse(url).unwrap()));
        }
    }
}
