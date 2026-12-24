//! Saved SSH credentials are scoped to an application data directory and host profile.
use serde::{Deserialize, Serialize};
#[cfg(target_os = "windows")]
use sha2::{Digest, Sha256};

use crate::data_dir::DataDirResolution;

#[cfg(target_os = "windows")]
static CREDENTIAL_MUTATION: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialScope {
    pub(super) profile_id: String,
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) username: String,
    pub(super) auth_method: String,
    #[serde(default)]
    pub(super) key_path: String,
}

impl CredentialScope {
    fn allows_password(&self) -> bool {
        matches!(self.auth_method.as_str(), "password" | "key+password")
    }

    fn allows_passphrase(&self) -> bool {
        matches!(self.auth_method.as_str(), "key" | "key+password")
    }

    #[cfg(target_os = "windows")]
    fn entry(&self, namespace: &str) -> Result<keyring::Entry, String> {
        if self.profile_id.trim().is_empty() || self.profile_id.len() > 4096
            || self.host.trim().is_empty() || self.username.trim().is_empty() || self.port == 0
            || !(self.allows_password() || self.allows_passphrase())
        {
            return Err("无效的 SSH 凭据配置。".into());
        }
        let identity = (
            namespace,
            &self.profile_id,
            self.host.trim().to_ascii_lowercase(),
            self.port,
            self.username.trim(),
            &self.auth_method,
            if self.allows_passphrase() { self.key_path.trim() } else { "" },
        );
        let key = format!("{:x}", Sha256::digest(serde_json::to_vec(&identity).map_err(|_| "无法识别 SSH 凭据配置。")?));
        keyring::Entry::new("com.milier.milierx.ssh", &key)
            .map_err(|_| "无法打开 Windows 凭据管理器。".into())
    }
}

#[derive(Deserialize, Serialize, Default)]
pub struct SavedCredentials {
    pub(super) password: String,
    pub(super) passphrase: String,
}

#[derive(Serialize, Default)]
pub struct CredentialStatus {
    password: bool,
    passphrase: bool,
}

impl From<&SavedCredentials> for CredentialStatus {
    fn from(value: &SavedCredentials) -> Self {
        Self { password: !value.password.is_empty(), passphrase: !value.passphrase.is_empty() }
    }
}

#[cfg(target_os = "windows")]
fn read(entry: &keyring::Entry) -> Result<SavedCredentials, String> {
    match entry.get_secret() {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "已保存的 SSH 凭据无法读取，请重新保存。".into()),
        Err(keyring::Error::NoEntry) => Ok(SavedCredentials::default()),
        Err(_) => Err("无法读取 Windows 凭据管理器中的 SSH 凭据。".into()),
    }
}

#[cfg(target_os = "windows")]
fn write(entry: &keyring::Entry, saved: &SavedCredentials) -> Result<(), String> {
    let bytes = serde_json::to_vec(saved).map_err(|_| "无法保存 SSH 凭据。")?;
    entry.set_secret(&bytes).map_err(|error| match error {
        keyring::Error::TooLong(_, _) => "密码和私钥口令超出 Windows 凭据管理器的大小限制。",
        _ => "无法保存 SSH 凭据到 Windows 凭据管理器。",
    }.into())
}

pub(super) async fn load(namespace: String, scope: CredentialScope) -> Result<SavedCredentials, String> {
    #[cfg(target_os = "windows")]
    return tauri::async_runtime::spawn_blocking(move || read(&scope.entry(&namespace)?))
        .await.map_err(|_| "读取 SSH 凭据的任务已结束。".to_string())?;
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (namespace, scope);
        Err("此平台暂不支持保存 SSH 凭据。".into())
    }
}

#[tauri::command]
pub async fn milierx_host_credentials_status(
    data: tauri::State<'_, DataDirResolution>,
    scope: CredentialScope,
) -> Result<CredentialStatus, String> {
    if !(scope.allows_password() || scope.allows_passphrase()) || !cfg!(target_os = "windows") {
        return Ok(CredentialStatus::default());
    }
    let saved = load(data.single_instance_secret(), scope).await?;
    Ok(CredentialStatus::from(&saved))
}

#[tauri::command]
pub async fn milierx_host_credentials_save(
    data: tauri::State<'_, DataDirResolution>,
    scope: CredentialScope,
    credentials: SavedCredentials,
) -> Result<CredentialStatus, String> {
    #[cfg(target_os = "windows")]
    {
        let namespace = data.single_instance_secret();
        tauri::async_runtime::spawn_blocking(move || {
            let _mutation = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据管理器暂不可用。")?;
            let entry = scope.entry(&namespace)?;
            // Update just the supplied fields. Leaving one blank retains its value.
            let mut saved = read(&entry)?;
            if scope.allows_password() && !credentials.password.is_empty() {
                saved.password = credentials.password;
            }
            if scope.allows_passphrase() && !credentials.passphrase.is_empty() {
                saved.passphrase = credentials.passphrase;
            }
            if saved.password.is_empty() && saved.passphrase.is_empty() {
                return Err("请输入要保存的密码或私钥口令。".into());
            }
            write(&entry, &saved)?;
            Ok(CredentialStatus::from(&saved))
        }).await.map_err(|_| "保存 SSH 凭据的任务已结束。".to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (data, scope, credentials);
        Err("此平台暂不支持保存 SSH 凭据。".into())
    }
}

#[tauri::command]
pub async fn milierx_host_credentials_import_password(
    window: tauri::WebviewWindow,
    data: tauri::State<'_, DataDirResolution>,
    scope: CredentialScope,
    password: String,
) -> Result<bool, String> {
    if window.label() != "main" || !scope.allows_password() || password.is_empty() {
        return Err("无法为此连接导入 SSH 密码。".into());
    }
    #[cfg(target_os = "windows")]
    {
        let namespace = data.single_instance_secret();
        tauri::async_runtime::spawn_blocking(move || {
            let _mutation = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据管理器暂不可用。")?;
            let entry = scope.entry(&namespace)?;
            let mut saved = read(&entry)?;
            if !saved.password.is_empty() {
                return Ok(false);
            }
            saved.password = password;
            write(&entry, &saved)?;
            Ok(true)
        }).await.map_err(|_| "导入 SSH 密码的任务已结束。".to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (data, scope, password);
        Err("此平台暂不支持保存 SSH 凭据。".into())
    }
}

#[tauri::command]
pub async fn milierx_host_credentials_reveal_password(
    window: tauri::WebviewWindow,
    data: tauri::State<'_, DataDirResolution>,
    scope: CredentialScope,
) -> Result<String, String> {
    if window.label() != "main" || !scope.allows_password() {
        return Err("无法查看此连接的 SSH 密码。".into());
    }
    let saved = load(data.single_instance_secret(), scope).await?;
    if saved.password.is_empty() {
        return Err("此连接没有保存 SSH 密码。".into());
    }
    Ok(saved.password)
}

#[tauri::command]
pub async fn milierx_host_credentials_forget(
    data: tauri::State<'_, DataDirResolution>,
    scope: CredentialScope,
) -> Result<(), String> {
    if !(scope.allows_password() || scope.allows_passphrase()) || !cfg!(target_os = "windows") {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        let namespace = data.single_instance_secret();
        tauri::async_runtime::spawn_blocking(move || {
            let _mutation = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据管理器暂不可用。")?;
            match scope.entry(&namespace)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err("无法删除 Windows 凭据管理器中的 SSH 凭据。".into()),
            }
        }).await.map_err(|_| "删除 SSH 凭据的任务已结束。".to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (data, scope);
        Ok(())
    }
}
