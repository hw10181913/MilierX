use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use super::update_cache::DownloadedUpdate;
use super::{
    update_cache::{self, CacheRecord},
    update_github::{self, GitHub},
    update_portable,
};
pub use dbx_core::update::UpdateChannel;
pub use dbx_core::update::UpdateInfo;
use semver::Version;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};

const UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "update-download-progress";
const DOWNLOAD_CANCELED_ERROR: &str = "Download canceled by user.";
const UPDATE_BUSY_ERROR: &str = "UPDATE_BUSY";
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PORTABLE_ARCHIVE_BYTES: usize = 512 * 1024 * 1024;
const MAX_PORTABLE_SIGNATURE_BYTES: usize = 64 * 1024;
const UPDATER_SUPPORTED: bool = cfg!(all(target_os = "windows", not(target_vendor = "win7")));

fn milierx_updater_builder(app: &AppHandle) -> UpdaterBuilder {
    let cleanup_app = app.clone();
    app.updater_builder().on_before_exit(move || crate::cleanup_before_updater_forced_exit(&cleanup_app))
}

fn with_update_channel(builder: UpdaterBuilder, channel: UpdateChannel) -> UpdaterBuilder {
    builder.version_comparator(move |current, update| {
        update.version > current && (channel == UpdateChannel::Beta || update.version.pre.is_empty())
    })
}

fn require_milierx_update_channel() -> Result<(), String> {
    UPDATER_SUPPORTED.then_some(()).ok_or_else(|| "此平台请从 MilierX 发布页手动升级。".into())
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdateDownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub attempt_id: String,
    pub version: String,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum UpdateDownloadState {
    Idle,
    Downloading { attempt_id: String, version: String, progress: Option<UpdateDownloadProgress> },
    Ready { update: DownloadedUpdate },
    Installing,
}

#[derive(Default)]
struct UpdateDownloadProgressGate {
    last_visible_percentage: Option<u128>,
}

impl UpdateDownloadProgressGate {
    fn should_emit(&mut self, downloaded: u64, total: Option<u64>) -> bool {
        let visible_percentage = match total {
            Some(total) if total > 0 => {
                let total = total as u128;
                ((downloaded as u128).saturating_mul(100).saturating_add(total / 2)) / total
            }
            _ => 0,
        };
        if self.last_visible_percentage == Some(visible_percentage) {
            return false;
        }
        self.last_visible_percentage = Some(visible_percentage);
        true
    }
}

enum PendingUpdate {
    Downloading(Arc<DownloadCancellation>),
    /// The package is being renamed into the cache. Cancel is recorded on the token, but the slot
    /// stays occupied so another download cannot start and cache cleanup cannot sweep staging.
    Committing(Arc<DownloadCancellation>),
    Installing,
    Ready(Box<CachedUpdate>),
}

/// Clears a commit slot that `finish_commit` did not finish, including when the commit panics.
struct CommitGuard<'a> {
    state: &'a PendingUpdateState,
    cancellation: &'a Arc<DownloadCancellation>,
}

impl Drop for CommitGuard<'_> {
    fn drop(&mut self) {
        let Ok(mut pending) = self.state.pending.lock() else { return };
        if matches!(
            pending.as_ref(),
            Some(PendingUpdate::Committing(current)) if Arc::ptr_eq(current, self.cancellation)
        ) {
            *pending = None;
        }
    }
}

struct CachedUpdate {
    record: CacheRecord,
    ready: ReadyUpdate,
}

enum ReadyUpdate {
    Installer { update: Box<Update>, bytes: Vec<u8> },
    Portable { archive: Vec<u8>, version: Version },
}

#[derive(Debug)]
struct DownloadCancellation {
    canceled: tokio::sync::watch::Sender<bool>,
    attempt_id: String,
    version: String,
    progress: Mutex<Option<UpdateDownloadProgress>>,
}

#[cfg(test)]
impl Default for DownloadCancellation {
    fn default() -> Self {
        Self::new(String::new(), String::new())
    }
}

impl DownloadCancellation {
    fn new(attempt_id: String, version: String) -> Self {
        let (canceled, _) = tokio::sync::watch::channel(false);
        Self { canceled, attempt_id, version, progress: Mutex::new(None) }
    }

    fn emit_progress(&self, app: &AppHandle, downloaded: u64, total: Option<u64>) {
        let progress = UpdateDownloadProgress {
            downloaded,
            total,
            attempt_id: self.attempt_id.clone(),
            version: self.version.clone(),
        };
        if let Ok(mut current) = self.progress.lock() {
            *current = Some(progress.clone());
        }
        let _ = app.emit(UPDATE_DOWNLOAD_PROGRESS_EVENT, progress);
    }

    fn cancel(&self) {
        self.canceled.send_replace(true);
    }

    fn is_canceled(&self) -> bool {
        *self.canceled.borrow()
    }

    async fn canceled(&self) {
        let mut canceled = self.canceled.subscribe();
        if *canceled.borrow() {
            return;
        }
        while canceled.changed().await.is_ok() {
            if *canceled.borrow_and_update() {
                return;
            }
        }
    }
}

#[derive(Default)]
pub struct PendingUpdateState {
    pending: Mutex<Option<PendingUpdate>>,
    canceled_attempts: Mutex<Vec<String>>,
}

impl PendingUpdateState {
    fn begin_download(&self, attempt_id: String, version: String) -> Result<Arc<DownloadCancellation>, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        if pending.is_some() {
            return Err(UPDATE_BUSY_ERROR.into());
        }
        let mut canceled_attempts =
            self.canceled_attempts.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        if let Some(index) = canceled_attempts.iter().position(|canceled| canceled == &attempt_id) {
            canceled_attempts.remove(index);
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        let cancellation = Arc::new(DownloadCancellation::new(attempt_id, version));
        *pending = Some(PendingUpdate::Downloading(Arc::clone(&cancellation)));
        Ok(cancellation)
    }

    fn remember_canceled_attempt(&self, attempt_id: String) {
        let Ok(mut canceled_attempts) = self.canceled_attempts.lock() else { return };
        if canceled_attempts.iter().any(|canceled| canceled == &attempt_id) {
            return;
        }
        if canceled_attempts.len() >= 16 {
            canceled_attempts.remove(0);
        }
        canceled_attempts.push(attempt_id);
    }

    fn download_state(&self) -> Result<UpdateDownloadState, String> {
        let pending = self.pending.lock().map_err(|_| "Update state is unavailable.")?;
        Ok(match pending.as_ref() {
            None => UpdateDownloadState::Idle,
            Some(PendingUpdate::Downloading(attempt) | PendingUpdate::Committing(attempt)) => {
                UpdateDownloadState::Downloading {
                    attempt_id: attempt.attempt_id.clone(),
                    version: attempt.version.clone(),
                    progress: attempt.progress.lock().map_err(|_| "Update progress is unavailable.")?.clone(),
                }
            }
            Some(PendingUpdate::Ready(cached)) => UpdateDownloadState::Ready { update: cached.record.info.clone() },
            Some(PendingUpdate::Installing) => UpdateDownloadState::Installing,
        })
    }

    fn finish_download(
        &self,
        cancellation: &Arc<DownloadCancellation>,
        update: CachedUpdate,
        root: &std::path::Path,
    ) -> Result<(), String> {
        let guard = self.begin_commit(cancellation)?;
        let bytes = match &update.ready {
            ReadyUpdate::Installer { bytes, .. } => bytes,
            ReadyUpdate::Portable { archive, .. } => archive,
        };
        // `commit` retries while security software scans the package. That wait must not run
        // under the state lock: cancel and a later download both need the lock, and holding it
        // across the scan would publish a package the user had already canceled.
        let committed = update_cache::commit(root, &update.record, bytes);
        self.finish_commit(guard, update, root, committed)
    }

    fn begin_commit<'a>(&'a self, cancellation: &'a Arc<DownloadCancellation>) -> Result<CommitGuard<'a>, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        let is_current = matches!(
            pending.as_ref(),
            Some(PendingUpdate::Downloading(current))
                if Arc::ptr_eq(current, cancellation) && !cancellation.is_canceled()
        );
        if !is_current {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }
        *pending = Some(PendingUpdate::Committing(Arc::clone(cancellation)));
        drop(pending);
        Ok(CommitGuard { state: self, cancellation })
    }

    fn finish_commit(
        &self,
        guard: CommitGuard<'_>,
        update: CachedUpdate,
        root: &std::path::Path,
        committed: Result<(), String>,
    ) -> Result<(), String> {
        let canceled = {
            let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
            if !Self::is_our_commit(&pending, guard.cancellation) {
                drop(pending);
                return Err("Update state is unavailable.".into());
            }
            if guard.cancellation.is_canceled() {
                true
            } else if let Err(error) = committed {
                *pending = None;
                drop(pending);
                return Err(error);
            } else {
                *pending = Some(PendingUpdate::Ready(Box::new(update)));
                false
            }
        };
        if !canceled {
            return Ok(());
        }
        // Stay in `Committing` while the package is removed so a new download cannot observe
        // or replace the cache directory mid-delete.
        self.discard_canceled_cache(root);
        self.clear_our_commit(guard.cancellation);
        Err(DOWNLOAD_CANCELED_ERROR.to_string())
    }

    fn discard_canceled_cache(&self, root: &std::path::Path) {
        if let Err(error) = update_cache::discard(root) {
            eprintln!("[MilierX updater] failed to discard a canceled update cache: {error}");
        }
    }

    fn clear_our_commit(&self, cancellation: &Arc<DownloadCancellation>) {
        let Ok(mut pending) = self.pending.lock() else { return };
        if Self::is_our_commit(&pending, cancellation) {
            *pending = None;
        }
    }

    fn is_our_commit(pending: &Option<PendingUpdate>, cancellation: &Arc<DownloadCancellation>) -> bool {
        matches!(
            pending.as_ref(),
            Some(PendingUpdate::Committing(current)) if Arc::ptr_eq(current, cancellation)
        )
    }

    fn finish_failed_download(&self, cancellation: &Arc<DownloadCancellation>) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        let is_current = matches!(
            pending.as_ref(),
            Some(PendingUpdate::Downloading(current)) if Arc::ptr_eq(current, cancellation)
        );
        if is_current {
            *pending = None;
        }
        Ok(())
    }

    fn cancel_download(&self, attempt_id: &str) {
        let Ok(pending) = self.pending.lock() else { return };
        let Some(cancellation) = Self::cancel_target(pending.as_ref()) else {
            if pending.is_none() {
                self.remember_canceled_attempt(attempt_id.to_string());
            }
            return;
        };
        if cancellation.attempt_id != attempt_id {
            return;
        }
        // Keep the slot occupied until the download task has unwound. The task may
        // still be about to clear or replace the on-disk cache after cancellation.
        cancellation.cancel();
    }

    /// Keep the slot until the canceled task has either failed or finished committing.
    fn cancel_target(pending: Option<&PendingUpdate>) -> Option<Arc<DownloadCancellation>> {
        match pending {
            Some(PendingUpdate::Downloading(cancellation) | PendingUpdate::Committing(cancellation)) => {
                Some(Arc::clone(cancellation))
            }
            _ => None,
        }
    }

    fn take_ready(&self, cache_id: &str, expected_version: &str) -> Result<CachedUpdate, String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        match pending.take() {
            Some(PendingUpdate::Ready(update))
                if update.record.info.cache_id == cache_id && update.record.info.version == expected_version =>
            {
                *pending = Some(PendingUpdate::Installing);
                Ok(*update)
            }
            other => {
                *pending = other;
                Err("No downloaded update is ready to install.".to_string())
            }
        }
    }

    fn restore_ready(&self, update: CachedUpdate) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        *pending = Some(PendingUpdate::Ready(Box::new(update)));
        Ok(())
    }

    fn discard_ready(&self, cache_id: &str, root: &std::path::Path) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.")?;
        match pending.as_ref() {
            Some(PendingUpdate::Ready(cached)) if cached.record.info.cache_id == cache_id => {}
            _ => return Err("Cached update changed or is busy.".into()),
        }
        // Logical eviction must succeed even if disk cleanup fails. A later download
        // retries cleanup before any network work or cache commit.
        *pending = None;
        update_cache::discard(root)
    }

    fn finish_install(&self) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "Update state is unavailable.".to_string())?;
        *pending = None;
        Ok(())
    }
}

#[tauri::command]
pub fn update_github_access_configured() -> Result<bool, String> {
    Ok(UPDATER_SUPPORTED && update_github::saved_token()?.is_some())
}

#[tauri::command]
pub async fn save_update_github_token(window: tauri::WebviewWindow, token: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在主窗口配置 GitHub 更新授权。".into());
    }
    require_milierx_update_channel()?;
    update_github::save_token(token).await
}

#[tauri::command]
pub fn clear_update_github_token(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在主窗口配置 GitHub 更新授权。".into());
    }
    update_github::clear_token()
}

#[tauri::command]
pub async fn check_for_updates(channel: Option<UpdateChannel>) -> Result<UpdateInfo, String> {
    require_milierx_update_channel()?;
    let channel = channel.unwrap_or_default();
    let portable_mode = crate::data_dir::is_portable_mode();
    let current = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
    let offer = GitHub::configured()?.latest(channel, portable_mode, std::env::consts::ARCH).await?;
    let update_available = offer.as_ref().is_some_and(|offer| offer.version > current);
    let release_url =
        offer.as_ref().map(|offer| offer.release_url()).unwrap_or_else(|| update_github::RELEASES_URL.into());
    let (latest_version, release_tag, release_notes) = match offer {
        Some(offer) => (offer.version.to_string(), offer.tag, offer.notes),
        None => (current.to_string(), format!("v{current}"), String::new()),
    };
    Ok(UpdateInfo {
        current_version: current.to_string(),
        latest_version,
        update_available,
        portable_mode,
        manual_update_only: false,
        release_name: release_tag.clone(),
        release_url,
        release_notes,
        channel,
        release_tag,
        is_promoted: false,
        promoted_from: None,
    })
}

#[tauri::command]
pub async fn fetch_changelog(lang: Option<String>) -> Result<dbx_core::changelog::ChangelogData, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog(&lang).await
}

#[tauri::command]
pub async fn fetch_changelog_index(lang: Option<String>) -> Result<dbx_core::changelog::ChangelogIndex, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog_index(&lang).await
}

#[tauri::command]
pub async fn fetch_changelog_release(
    lang: Option<String>,
    tag: String,
) -> Result<dbx_core::changelog::ChangelogRelease, String> {
    let lang = lang.unwrap_or_else(|| "en".to_string());
    dbx_core::changelog::fetch_changelog_release(&lang, &tag).await
}

#[tauri::command]
pub async fn get_system_proxy_url() -> Option<String> {
    tauri::async_runtime::spawn_blocking(dbx_core::update::system_proxy_url).await.ok().flatten()
}

#[tauri::command]
pub fn cancel_update_download(state: tauri::State<'_, PendingUpdateState>, attempt_id: String) {
    state.cancel_download(&attempt_id);
}

#[tauri::command(async)]
pub fn get_update_download_state(state: tauri::State<'_, PendingUpdateState>) -> Result<UpdateDownloadState, String> {
    state.download_state()
}

fn package_kind(app: &AppHandle) -> Result<String, String> {
    if crate::data_dir::is_portable_mode() {
        return Ok("portable".into());
    }
    Ok(milierx_updater_builder(app).build().map_err(|e| e.to_string())?.package_kind().into())
}

fn validate_cache_target(record: &CacheRecord, portable_mode: bool, package_kind: &str) -> Result<(), String> {
    if record.package_kind != package_kind
        || record.os != std::env::consts::OS
        || record.arch != std::env::consts::ARCH
        || record.info.portable_mode != portable_mode
    {
        return Err("Cached update does not match this installation.".into());
    }
    Ok(())
}

fn restore_cached(app: &AppHandle) -> Result<Option<CachedUpdate>, String> {
    let root = update_cache::root(app)?;
    if !UPDATER_SUPPORTED {
        update_cache::discard(&root)?;
        return Ok(None);
    }
    let restored = (|| {
        let Some((record, bytes)) = update_cache::read(&root)? else { return Ok(None) };
        validate_cache_target(&record, crate::data_dir::is_portable_mode(), &package_kind(app)?)?;
        let version =
            update_portable::validate_requested_portable_version(&record.info.version, env!("CARGO_PKG_VERSION"))?;
        let ready = if record.info.portable_mode {
            update_portable::verify_portable_archive(
                &bytes,
                record.signature.as_deref().ok_or("Missing cached signature")?,
                &version,
                std::env::consts::ARCH,
            )?;
            ReadyUpdate::Portable { archive: bytes, version }
        } else {
            let update = with_update_channel(milierx_updater_builder(app), record.info.channel)
                .build()
                .map_err(|e| e.to_string())?
                .restore_update(record.manifest.clone().ok_or("Missing cached release metadata")?)
                .map_err(|e| e.to_string())?
                .ok_or("Cached update is no longer newer")?;
            if update.version != record.info.version {
                return Err("Cached release version mismatch".into());
            }
            verify_installer(&update, &version, &bytes)?;
            ReadyUpdate::Installer { update: Box::new(update), bytes }
        };
        Ok(Some(CachedUpdate { record, ready }))
    })();
    if restored.is_err() {
        update_cache::discard(&root)?;
    }
    restored
}

#[tauri::command(async)]
pub fn get_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
) -> Result<Option<DownloadedUpdate>, String> {
    if !UPDATER_SUPPORTED {
        return Ok(None);
    }

    let mut pending = state.pending.lock().map_err(|_| "Update state is unavailable.")?;
    match pending.as_ref() {
        Some(PendingUpdate::Ready(cached)) => return Ok(Some(cached.record.info.clone())),
        Some(_) => return Ok(None),
        None => {}
    }
    update_cache::cleanup_partial(&update_cache::root(&app)?)?;
    match restore_cached(&app) {
        Ok(Some(cached)) => {
            let info = cached.record.info.clone();
            *pending = Some(PendingUpdate::Ready(Box::new(cached)));
            Ok(Some(info))
        }
        Ok(None) => Ok(None),
        Err(error) => {
            eprintln!("[MilierX updater] discarded invalid cache: {error}");
            Ok(None)
        }
    }
}

#[tauri::command(async)]
pub fn discard_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    cache_id: String,
) -> Result<(), String> {
    state.discard_ready(&cache_id, &update_cache::root(&app)?)
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    channel: UpdateChannel,
    latest_version: String,
    attempt_id: String,
    release_tag: Option<String>,
) -> Result<DownloadedUpdate, String> {
    require_milierx_update_channel()?;

    let portable_mode = crate::data_dir::is_portable_mode();
    let version = update_portable::validate_requested_portable_version(&latest_version, env!("CARGO_PKG_VERSION"))?;
    let expected_tag = format!("v{version}");
    if release_tag.as_deref().is_some_and(|tag| tag != expected_tag) {
        return Err("Update release tag does not match its version.".into());
    }
    if attempt_id.is_empty() || attempt_id.len() > 128 {
        return Err("Invalid download attempt identifier.".into());
    }
    let cancellation = state.begin_download(attempt_id, latest_version.clone())?;
    let result = async {
        let cache_root = update_cache::root(&app)?;
        update_cache::discard(&cache_root)?;
        update_cache::ensure_writable(&cache_root)?;
        let github = GitHub::configured()?;
        let offer = wait_for_download_step(
            github.latest(channel, portable_mode, std::env::consts::ARCH),
            &cancellation, Duration::from_secs(30), "Update check timed out.".into(),
        ).await??.filter(|offer| offer.version == version && offer.tag == expected_tag)
            .ok_or("Update version changed; check for updates again.")?;
        let release_url = offer.release_url();
        let signature = download_asset(&github, offer.signature_id, MAX_PORTABLE_SIGNATURE_BYTES, None, &cancellation).await?;
        let signature = String::from_utf8(signature).map_err(|_| "Update signature is not valid UTF-8.")?;
        let bytes = download_asset(&github, offer.package_id, MAX_PORTABLE_ARCHIVE_BYTES, Some(&app), &cancellation).await?;
        let (ready, manifest, signature) = if portable_mode {
            update_portable::verify_portable_archive(&bytes, &signature, &version, std::env::consts::ARCH)?;
            (ReadyUpdate::Portable { archive: bytes, version: version.clone() }, None, Some(signature))
        } else {
            let manifest = serde_json::json!({
                "version": version.to_string(), "url": GitHub::asset_url(offer.package_id), "signature": signature.trim(),
            });
            let update = with_update_channel(milierx_updater_builder(&app), channel)
                .build().map_err(|e| e.to_string())?.restore_update(manifest.clone())
                .map_err(|e| e.to_string())?.ok_or("No newer installer update is available.")?;
            verify_installer(&update, &version, &bytes)?;
            (ReadyUpdate::Installer { update: Box::new(update), bytes }, Some(manifest), None)
        };
        let info = DownloadedUpdate {
            cache_id: uuid::Uuid::new_v4().to_string(),
            version: version.to_string(),
            portable_mode,
            release_url,
            release_notes: offer.notes,
            downloaded_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_millis() as u64,
            channel,
            release_tag: Some(offer.tag),
            is_promoted: false,
        };
        let bytes = match &ready {
            ReadyUpdate::Installer { bytes, .. } => bytes,
            ReadyUpdate::Portable { archive, .. } => archive,
        };
        let cached = CachedUpdate {
            record: CacheRecord {
                schema_version: 1,
                package_kind: package_kind(&app)?,
                package_length: bytes.len() as u64,
                package_sha256: update_cache::digest(bytes),
                info: info.clone(),
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                manifest,
                signature,
            },
            ready,
        };
        // A commit can wait a few seconds for an antivirus scan to release the freshly
        // written package. Run it on the blocking pool so that wait does not stall the
        // async runtime. The committing state, not the mutex, keeps this attempt exclusive.
        let commit_app = app.clone();
        let commit_root = update_cache::root(&app)?;
        let commit_cancellation = Arc::clone(&cancellation);
        tauri::async_runtime::spawn_blocking(move || {
            let pending = commit_app.state::<PendingUpdateState>();
            pending.finish_download(&commit_cancellation, cached, &commit_root)
        })
        .await
        .map_err(|error| format!("Failed to finish the MilierX update download: {error}"))??;
        Ok(info)
    }
    .await;
    if result.is_err() {
        state.finish_failed_download(&cancellation)?;
    }
    result
}

fn verify_installer(update: &Update, version: &Version, bytes: &[u8]) -> Result<(), String> {
    update.verify(bytes).map_err(|error| format!("MilierX installer signature verification failed: {error}"))?;
    let signature = update_portable::decode_tauri_text(update.signature.trim(), "signature")?;
    let signature = minisign_verify::Signature::decode(&signature).map_err(|error| error.to_string())?;
    let filename = update_github::installer_name(version, std::env::consts::ARCH)?;
    if !signature.trusted_comment().split('\t').any(|field| field.strip_prefix("file:") == Some(filename.as_str())) {
        return Err("Signed installer filename does not match the requested MilierX version.".into());
    }
    Ok(())
}

async fn download_asset(
    github: &GitHub,
    asset: u64,
    max_bytes: usize,
    progress_app: Option<&AppHandle>,
    cancellation: &DownloadCancellation,
) -> Result<Vec<u8>, String> {
    let mut response = wait_for_download_step(
        github.asset(asset),
        cancellation,
        DOWNLOAD_STALL_TIMEOUT,
        "Timed out connecting to GitHub to download the update.".into(),
    )
    .await??;
    let total = response.content_length();
    if total.is_some_and(|total| total > max_bytes as u64) {
        return Err(format!("Update asset exceeds the {max_bytes} byte limit."));
    }

    if let Some(app) = progress_app {
        cancellation.emit_progress(app, 0, total);
    }
    let mut progress_gate = UpdateDownloadProgressGate::default();
    progress_gate.should_emit(0, total);
    let mut bytes = Vec::with_capacity(total.unwrap_or(0).min(max_bytes as u64) as usize);

    loop {
        if cancellation.is_canceled() {
            return Err(DOWNLOAD_CANCELED_ERROR.to_string());
        }

        let chunk_fut = response.chunk();
        let chunk_res = wait_for_download_step(
            chunk_fut,
            cancellation,
            DOWNLOAD_STALL_TIMEOUT,
            "Download stalled: no data received for 15 seconds.".into(),
        )
        .await?;

        let chunk = match chunk_res {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => return Err("GitHub update download was interrupted.".into()),
        };

        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("Update asset exceeds the {max_bytes} byte limit."));
        }
        bytes.extend_from_slice(&chunk);
        if progress_gate.should_emit(bytes.len() as u64, total) {
            if let Some(app) = progress_app {
                cancellation.emit_progress(app, bytes.len() as u64, total);
            }
        }
    }
    Ok(bytes)
}

async fn wait_for_download_step<T>(
    step: impl Future<Output = T>,
    cancellation: &DownloadCancellation,
    stall_timeout: Duration,
    timeout_error: String,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = cancellation.canceled() => Err(DOWNLOAD_CANCELED_ERROR.to_string()),
        result = tokio::time::timeout(stall_timeout, step) => result.map_err(|_| timeout_error),
    }
}

#[tauri::command(async)]
pub fn install_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, PendingUpdateState>,
    cache_id: String,
    expected_version: String,
) -> Result<(), String> {
    require_milierx_update_channel()?;

    let cached = state.take_ready(&cache_id, &expected_version)?;
    // Read and reverify disk bytes immediately before installation; never trust memory alone.
    let refreshed = match restore_cached(&app) {
        Ok(Some(ready)) if ready.record.info.cache_id == cache_id && ready.record.info.version == expected_version => {
            ready
        }
        other => {
            state.finish_install()?;
            return Err(match other {
                Err(e) => e,
                _ => "Cached update is missing or changed.".into(),
            });
        }
    };
    let ready = &refreshed.ready;
    let portable = matches!(ready, ReadyUpdate::Portable { .. });
    let install_result = match ready {
        ReadyUpdate::Installer { update, bytes } => {
            update.install(bytes).map_err(|error| format!("Failed to install update: {error}"))
        }
        ReadyUpdate::Portable { archive, version } => {
            update_portable::ensure_portable_version_is_newer(version, env!("CARGO_PKG_VERSION"))
                .and_then(|_| update_portable::launch_portable_update_helper(archive, version))
        }
    };
    if let Err(error) = install_result {
        state.restore_ready(cached)?;
        return Err(error);
    }
    if portable {
        // The helper can still fail or roll back after this process exits. Keep
        // the verified package until the upgraded application validates its version.
        schedule_portable_update_exit(app);
    } else {
        state.finish_install()?;
        let _ = update_cache::discard(&update_cache::root(&app)?);
    }
    Ok(())
}

fn schedule_portable_update_exit(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Some(state) = app.try_state::<crate::CloseBehaviorState>() {
            state.allow_next_exit();
        }
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::{
        wait_for_download_step, DownloadCancellation, PendingUpdateState, UpdateChannel, UpdateDownloadProgressGate,
        DOWNLOAD_CANCELED_ERROR,
    };
    use std::{future::pending, sync::Arc, time::Duration};

    fn cached_fixture() -> super::CachedUpdate {
        super::CachedUpdate {
            record: super::CacheRecord {
                schema_version: 1,
                package_kind: "portable".into(),
                package_length: 0,
                package_sha256: super::update_cache::digest(&[]),
                info: super::DownloadedUpdate {
                    cache_id: "cached-id".into(),
                    version: "99.0.0".into(),
                    portable_mode: true,
                    release_url: String::new(),
                    release_notes: String::new(),
                    downloaded_at: 0,
                    channel: UpdateChannel::Stable,
                    release_tag: None,
                    is_promoted: true,
                },
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                manifest: None,
                signature: None,
            },
            ready: super::ReadyUpdate::Portable { archive: vec![], version: semver::Version::new(99, 0, 0) },
        }
    }

    #[test]
    fn offline_restore_respects_release_channel() {
        use tauri_plugin_updater::UpdaterExt;
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({ "pubkey": "" }));
        let app =
            tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
        let current = &app.package_info().version;
        let manifest = serde_json::json!({
            "version": format!("{}.{}.{}-beta.20261029.1", current.major, current.minor, current.patch + 1),
            "platforms": {
                "test-target": { "url": "https://example.com/dbx.tar.gz", "signature": "test-signature" }
            }
        });
        let restore = |channel| {
            super::with_update_channel(app.updater_builder(), channel)
                .target("test-target")
                .endpoints(vec!["https://example.com/latest.json".parse().unwrap()])
                .unwrap()
                .build()
                .unwrap()
                .restore_update(manifest.clone())
                .unwrap()
        };
        assert!(restore(UpdateChannel::Beta).is_some());
        assert!(restore(UpdateChannel::Stable).is_none());
    }

    #[test]
    fn stale_cache_identity_and_double_install_are_rejected() {
        let state = PendingUpdateState::default();
        state.restore_ready(cached_fixture()).unwrap();
        assert!(state.take_ready("wrong-id", "99.0.0").is_err());
        assert!(state.take_ready("cached-id", "98.0.0").is_err());
        let ready = state.take_ready("cached-id", "99.0.0").unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        state.restore_ready(ready).unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_ok());
    }

    #[test]
    fn canceled_attempt_cannot_commit_or_publish_cache() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        state.cancel_download("test-attempt");
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        assert!(state.finish_download(&attempt, cached_fixture(), &root).is_err());
        assert!(!root.exists());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());
        state.finish_failed_download(&attempt).unwrap();
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cancellation_before_download_registration_is_consumed_by_that_attempt() {
        let state = PendingUpdateState::default();
        state.cancel_download("not-yet-registered");

        assert_eq!(
            state.begin_download("not-yet-registered".into(), "99.0.0".into()).unwrap_err(),
            super::DOWNLOAD_CANCELED_ERROR
        );
        assert!(matches!(state.download_state().unwrap(), super::UpdateDownloadState::Idle));
        assert!(state.begin_download("later-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cancel_during_commit_discards_the_package_without_freeing_the_slot_early() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        state.cancel_download("test-attempt");
        assert!(attempt.is_canceled());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let error = state.finish_commit(guard, cached_fixture(), &root, Ok(())).unwrap_err();
        assert_eq!(error, DOWNLOAD_CANCELED_ERROR);
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn successful_commit_publishes_the_downloaded_package() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        state.finish_commit(guard, cached_fixture(), &root, Ok(())).unwrap();
        assert!(state.take_ready("cached-id", "99.0.0").is_ok());
    }

    #[test]
    fn failed_commit_releases_the_slot_without_publishing() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        let guard = state.begin_commit(&attempt).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let error = state.finish_commit(guard, cached_fixture(), &root, Err("disk full".into())).unwrap_err();
        assert_eq!(error, "disk full");
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn dropping_an_unfinished_commit_releases_the_slot() {
        let state = PendingUpdateState::default();
        let attempt = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        drop(state.begin_commit(&attempt).unwrap());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
    }

    #[test]
    fn cleanup_failure_does_not_leave_ready_state_or_block_new_attempts() {
        let state = PendingUpdateState::default();
        state.restore_ready(cached_fixture()).unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        // A file in place of the cache root makes deletion fail on every platform.
        std::fs::write(&root, b"not a directory").unwrap();
        assert!(state.discard_ready("cached-id", &root).is_err());
        assert!(state.take_ready("cached-id", "99.0.0").is_err());
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_ok());
        std::fs::remove_file(root).unwrap();
    }

    #[test]
    fn cache_target_requires_architecture_os_and_installation_type() {
        let record = cached_fixture().record;
        assert!(super::validate_cache_target(&record, true, "portable").is_ok());
        assert!(super::validate_cache_target(&record, false, "portable").is_err());
        assert!(super::validate_cache_target(&record, true, "nsis").is_err());
        let mut wrong_arch = record.clone();
        wrong_arch.arch = "different-architecture".into();
        assert!(super::validate_cache_target(&wrong_arch, true, "portable").is_err());
        let mut wrong_os = record;
        wrong_os.os = "different-os".into();
        assert!(super::validate_cache_target(&wrong_os, true, "portable").is_err());
    }

    #[test]
    fn all_windows_7_builds_require_manual_updates() {
        assert_eq!(super::UPDATER_SUPPORTED, cfg!(all(target_os = "windows", not(target_vendor = "win7"))));
    }

    #[test]
    fn emits_progress_only_when_the_visible_percentage_changes() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(0, Some(1_000)));
        assert!(!gate.should_emit(4, Some(1_000)));
        assert!(gate.should_emit(5, Some(1_000)));
        assert!(!gate.should_emit(14, Some(1_000)));
        assert!(gate.should_emit(15, Some(1_000)));
        assert!(gate.should_emit(1_000, Some(1_000)));
    }

    #[test]
    fn keeps_unknown_length_progress_visually_stable_until_completion() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(0, None));
        assert!(!gate.should_emit(512, None));
        assert!(!gate.should_emit(1_024, Some(0)));
        assert!(gate.should_emit(1_024, Some(1_024)));
    }

    #[test]
    fn handles_large_progress_values_without_overflow() {
        let mut gate = UpdateDownloadProgressGate::default();

        assert!(gate.should_emit(u64::MAX / 2, Some(u64::MAX)));
        assert!(gate.should_emit(u64::MAX, Some(u64::MAX)));
    }

    #[test]
    fn limits_chunk_events_to_visible_percentage_updates() {
        let total = 19_527_892_u64;
        let mut downloaded = 0_u64;
        let mut emitted = 0;
        let mut gate = UpdateDownloadProgressGate::default();

        while downloaded < total {
            downloaded = downloaded.saturating_add(16_384).min(total);
            emitted += usize::from(gate.should_emit(downloaded, Some(total)));
        }

        assert_eq!(emitted, 101);
    }

    #[test]
    fn retry_uses_an_independent_cancellation_token() {
        let state = PendingUpdateState::default();
        let first = state.begin_download("first".into(), "99.0.0".into()).unwrap();

        state.cancel_download("first");
        assert!(state.begin_download("second".into(), "99.0.0".into()).is_err());
        state.finish_failed_download(&first).unwrap();
        let second = state.begin_download("second".into(), "99.0.0".into()).unwrap();
        state.cancel_download("first");

        assert!(first.is_canceled());
        assert!(!second.is_canceled());
    }

    #[test]
    fn shared_state_reports_latest_progress_until_the_package_is_ready() {
        let state = PendingUpdateState::default();
        assert!(matches!(state.download_state().unwrap(), super::UpdateDownloadState::Idle));
        let attempt = state.begin_download("original".into(), "99.0.0".into()).unwrap();
        let progress = super::UpdateDownloadProgress {
            downloaded: 70,
            total: Some(100),
            attempt_id: attempt.attempt_id.clone(),
            version: attempt.version.clone(),
        };
        *attempt.progress.lock().unwrap() = Some(progress);
        let commit = state.begin_commit(&attempt).unwrap();
        assert!(matches!(
            state.download_state().unwrap(),
            super::UpdateDownloadState::Downloading { attempt_id, version, progress: Some(progress) }
                if attempt_id == "original" && version == "99.0.0" && progress.downloaded == 70
        ));
        assert_eq!(state.begin_download("other".into(), "99.0.0".into()).unwrap_err(), super::UPDATE_BUSY_ERROR);
        state.finish_commit(commit, cached_fixture(), std::path::Path::new(""), Ok(())).unwrap();
        assert!(
            matches!(state.download_state().unwrap(), super::UpdateDownloadState::Ready { update } if update.version == "99.0.0")
        );
    }

    #[test]
    fn stale_attempt_cannot_clear_an_active_retry() {
        let state = PendingUpdateState::default();
        let first = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();
        state.cancel_download("test-attempt");
        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());

        state.finish_failed_download(&first).unwrap();
        let second = state.begin_download("test-attempt".into(), "99.0.0".into()).unwrap();

        state.finish_failed_download(&first).unwrap();

        assert!(state.begin_download("test-attempt".into(), "99.0.0".into()).is_err());
        assert!(!second.is_canceled());
    }

    #[tokio::test]
    async fn cancel_wakes_portable_network_read_without_waiting_for_timeout() {
        let cancellation = Arc::new(DownloadCancellation::default());
        let task_cancellation = Arc::clone(&cancellation);
        let task = tokio::spawn(async move {
            wait_for_download_step(
                pending::<()>(),
                &task_cancellation,
                Duration::from_secs(30),
                "network timeout".to_string(),
            )
            .await
        });

        tokio::task::yield_now().await;
        cancellation.cancel();

        let result = tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        assert_eq!(result.unwrap_err(), DOWNLOAD_CANCELED_ERROR);
    }
}
