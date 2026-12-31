use std::sync::Arc;

use dbx_core::{
    cloud_sync::{
        apply_sync_snapshot_with_selection, build_sync_snapshot_with_selection, forget_webdav_password,
        resolve_webdav_password, save_webdav_password, ApplySnapshotOptions, NextcloudAccount, NextcloudClient,
        NextcloudSnapshot, NextcloudSnapshotInfo, SyncExportOptions, WebDavConfig,
    },
    connection::AppState,
    storage::DesktopSettings,
};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

pub(super) fn credential_scope(account: &NextcloudAccount) -> Result<WebDavConfig, String> {
    let mut config = account.webdav_config(None)?;
    config.endpoint = format!("nextcloud:{}", config.endpoint);
    Ok(config)
}

async fn connected_client(state: &AppState, account: NextcloudAccount) -> Result<NextcloudClient, String> {
    let account = account.normalize()?;
    let mut scope = credential_scope(&account)?;
    resolve_webdav_password(&state.storage, &mut scope).await?;
    let password = scope.password.ok_or("当前设备没有保存应用密码。请重新绑定 Nextcloud。")?;
    NextcloudClient::new(account.webdav_config(Some(password))?)
}

#[tauri::command]
pub async fn milierx_nextcloud_bind(
    state: State<'_, Arc<AppState>>,
    account: NextcloudAccount,
    app_password: String,
) -> Result<NextcloudAccount, String> {
    let account = account.normalize()?;
    let app_password = app_password.trim();
    if app_password.is_empty() || app_password.len() > 2048 || app_password.chars().any(char::is_control) {
        return Err("请输入 Nextcloud 应用密码。".into());
    }
    NextcloudClient::new(account.webdav_config(Some(app_password.into()))?)?.test().await?;
    save_webdav_password(&state.storage, &credential_scope(&account)?, app_password).await?;
    Ok(account)
}

#[tauri::command]
pub async fn milierx_nextcloud_unbind(
    state: State<'_, Arc<AppState>>,
    account: NextcloudAccount,
) -> Result<(), String> {
    forget_webdav_password(&state.storage, &credential_scope(&account.normalize()?)?).await
}

#[tauri::command]
pub async fn milierx_nextcloud_upload(
    state: State<'_, Arc<AppState>>,
    account: NextcloudAccount,
    revision: Option<String>,
    editor_settings: Option<Value>,
    hosts: Option<Value>,
) -> Result<NextcloudSnapshotInfo, String> {
    let client = connected_client(&state, account).await?;
    let config = build_sync_snapshot_with_selection(
        &state.storage,
        env!("CARGO_PKG_VERSION"),
        editor_settings,
        SyncExportOptions::default(),
        None,
        Some(&state.plugins),
    )
    .await?;
    let snapshot = NextcloudSnapshot { config, hosts };
    let revision = client.upload(&snapshot, revision.as_deref()).await?;
    Ok(snapshot.info(revision))
}

#[tauri::command]
pub async fn milierx_nextcloud_preview(
    state: State<'_, Arc<AppState>>,
    account: NextcloudAccount,
) -> Result<Option<NextcloudSnapshotInfo>, String> {
    let client = connected_client(&state, account).await?;
    Ok(client.download(None).await?.map(|(snapshot, revision)| snapshot.info(revision)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextcloudRestoreResult {
    revision: String,
    editor_settings: Option<Value>,
    desktop_settings: DesktopSettings,
    hosts: Option<Value>,
}

#[tauri::command]
pub async fn milierx_nextcloud_restore(
    state: State<'_, Arc<AppState>>,
    account: NextcloudAccount,
    revision: String,
) -> Result<NextcloudRestoreResult, String> {
    let client = connected_client(&state, account).await?;
    let (snapshot, revision) = client.download(Some(&revision)).await?.ok_or("找不到 Nextcloud 同步快照。")?;
    apply_sync_snapshot_with_selection(
        &state.storage,
        &snapshot.config,
        ApplySnapshotOptions::default(),
        None,
        Some(&state.plugins),
    )
    .await?;
    Ok(NextcloudRestoreResult {
        revision,
        editor_settings: state.storage.load_editor_settings().await?,
        desktop_settings: state.storage.load_desktop_settings().await?,
        hosts: snapshot.hosts,
    })
}
