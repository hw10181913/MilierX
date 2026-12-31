//! Authentication and short-lived authorization belong to this device. Only
//! public descriptors cross IPC. Secrets use MilierX's encrypted device store.
use super::*;
use dbx_core::cloud_sync::{
    forget_webdav_password, resolve_webdav_password, save_webdav_password, NextcloudClient, WebDavConfig,
};
use reqwest::{Client, Url};
use std::time::Duration;

const CREDENTIALS: &str = "无法访问本机加密凭据，请检查系统密钥服务或重新登录。";
const PROFILE_ERROR: &str = "MilierX 个人空间配置无效，请检查身份服务。";
const SIGN_IN: &str = "登录已失效，请重新验证个人身份。";
const SERVICE: &str = "无法连接 MilierX 身份服务，请检查地址和网络。";

#[derive(Copy, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Local,
    Nextcloud,
    Milierx,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Profile {
    models: Vec<Value>,
    mcp: Vec<Value>,
    settings: Value,
}

impl Profile {
    fn ids(&self) -> impl Iterator<Item = &str> {
        self.models.iter().chain(&self.mcp).filter_map(|v| v["id"].as_str())
    }
    pub(super) fn allows(&self, id: &str) -> bool {
        self.ids().any(|k| k == id)
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Session {
    pub workspace: String,
    pub mode: Mode,
    pub display_name: String,
    pub account: Option<NextcloudAccount>,
    pub profile: Profile,
    issuer: String,
    subject: String,
    #[serde(default)]
    generation: String,
    #[serde(default)]
    use_binding: bool,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            workspace: LOCAL.into(),
            mode: Mode::Local,
            display_name: "本地空间".into(),
            account: None,
            profile: Profile { settings: serde_json::json!({}), ..Default::default() },
            issuer: String::new(),
            subject: String::new(),
            generation: String::new(),
            use_binding: false,
        }
    }
}

fn workspace_id(mode: Mode, issuer: &str, subject: &str, account: &NextcloudAccount) -> String {
    let namespace = if mode == Mode::Milierx { "milierx" } else { "nextcloud" };
    format!(
        "user-{}",
        digest(format!("{namespace}\n{issuer}\n{subject}\n{}\n{}", account.server_url, account.username).as_bytes())
    )
}

impl Session {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.mode == Mode::Local {
            if self.workspace != LOCAL || self.account.is_some() || self.profile.ids().next().is_some() {
                return Err(INVALID.into());
            }
            return Ok(());
        }
        let a = self.account.clone().ok_or(INVALID)?.normalize()?;
        if self.workspace != workspace_id(self.mode, &self.issuer, &self.subject, &a) || !valid_id(&self.generation) {
            return Err(INVALID.into());
        }
        if self.mode == Mode::Milierx && (self.subject.is_empty() || self.issuer.is_empty()) {
            return Err(INVALID.into());
        }
        Ok(())
    }
    pub(super) fn still_current(&self, state: &AppState) -> Result<(), String> {
        let current = active(state)?;
        if current.generation != self.generation || current.workspace != self.workspace {
            return Err(SWITCHED.into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    mode: Mode,
    server_url: String,
    username: String,
    password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Nextcloud {
    server_url: String,
    username: String,
    app_password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    user_id: String,
    display_name: String,
    nextcloud: Nextcloud,
    #[serde(default)]
    models: Vec<Value>,
    #[serde(default)]
    mcp: Vec<Value>,
    #[serde(default)]
    settings: Value,
    token: Option<String>,
}

fn scope(workspace: &str, key: &str) -> WebDavConfig {
    WebDavConfig {
        endpoint: format!("milierx:ai-workspace:{workspace}:{key}"),
        username: None,
        password: None,
        remote_path: None,
        user_agent: None,
    }
}

pub(super) async fn get(state: &AppState, workspace: &str, key: &str) -> Result<Option<String>, String> {
    let mut config = scope(workspace, key);
    resolve_webdav_password(&state.storage, &mut config).await.map_err(|_| CREDENTIALS)?;
    Ok(config.password)
}

pub(super) async fn set(state: &AppState, workspace: &str, key: &str, value: &str) -> Result<(), String> {
    let config = scope(workspace, key);
    if value.is_empty() {
        forget_webdav_password(&state.storage, &config).await
    } else {
        save_webdav_password(&state.storage, &config, value).await
    }
    .map_err(|_| CREDENTIALS.into())
}

async fn stored_app_password(state: &AppState, account: &NextcloudAccount) -> Result<String, String> {
    let mut cfg = super::super::nextcloud_sync::credential_scope(account)?;
    resolve_webdav_password(&state.storage, &mut cfg).await.map_err(|_| CREDENTIALS)?;
    cfg.password.ok_or_else(|| "尚未绑定此 Nextcloud 账号，请输入应用密码。".into())
}

pub(super) fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent("MilierX")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(50))
        .build()
        .map_err(|_| SERVICE.into())
}

pub(super) async fn response_bytes(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut b = vec![];
    while let Some(chunk) = response.chunk().await.map_err(|_| "连接中断，稍后重试。")? {
        if chunk.len() > limit - b.len() {
            return Err(INVALID.into());
        }
        b.extend_from_slice(&chunk);
    }
    Ok(b)
}

async fn identity(request: reqwest::RequestBuilder) -> Result<Identity, String> {
    let response = request.send().await.map_err(|_| SERVICE)?;
    match response.status().as_u16() {
        200 => serde_json::from_slice(&response_bytes(response, 1024 * 1024).await?).map_err(|_| PROFILE_ERROR.into()),
        401 | 403 => Err(SIGN_IN.into()),
        _ => Err(SERVICE.into()),
    }
}

fn checked_secret(s: &str) -> Result<(), String> {
    if s.trim().is_empty() || s.len() > 16384 || s.chars().any(char::is_control) {
        return Err(PROFILE_ERROR.into());
    }
    Ok(())
}

struct Authorized {
    session: Session,
    keys: Vec<(String, String)>,
    password: Option<String>,
    token: Option<String>,
}

fn parse_identity(server: &str, auth: Identity) -> Result<Authorized, String> {
    if auth.user_id.trim().is_empty()
        || auth.user_id.len() > 256
        || auth.user_id.chars().any(char::is_control)
        || auth.display_name.len() > 512
        || auth.mcp.len() + auth.models.len() > 512
        || has_secret(&auth.settings)
        || !(auth.settings.is_null() || auth.settings.is_object())
    {
        return Err(PROFILE_ERROR.into());
    }
    let account =
        NextcloudAccount { server_url: auth.nextcloud.server_url, username: auth.nextcloud.username }.normalize()?;
    let workspace = workspace_id(Mode::Milierx, server, &auth.user_id, &account);
    let mut keys = vec![];
    let mut profile = Profile {
        settings: if auth.settings.is_null() { serde_json::json!({}) } else { auth.settings },
        ..Default::default()
    };
    let default_model = profile.settings["defaultModelId"].as_str().map(str::to_owned);
    for (kind, items) in [("model", auth.models), ("mcp", auth.mcp)] {
        let model = kind == "model";
        let mut seen = BTreeSet::new();
        for item in items {
            let server_id = item["id"].as_str().filter(|v| !v.is_empty() && v.len() <= 256).ok_or(PROFILE_ERROR)?;
            if !seen.insert(server_id.to_owned()) {
                return Err(PROFILE_ERROR.into());
            }
            let address = item[if model { "endpoint" } else { "url" }].as_str().ok_or(PROFILE_ERROR)?;
            let url = Url::parse(address).map_err(|_| PROFILE_ERROR)?;
            if !matches!(url.scheme(), "https" | "http")
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(PROFILE_ERROR.into());
            }
            let binding = serde_json::json!([
                workspace,
                kind,
                server_id,
                url.as_str(),
                item["provider"],
                item["apiStyle"],
                item["authMethod"],
                item["model"]
            ]);
            let id = format!("auth-{kind}-{}", digest(binding.to_string().as_bytes()));
            if profile.allows(&id) {
                return Err(PROFILE_ERROR.into());
            }
            let mut public = serde_json::json!({"id":id});
            for field in ["name", "provider", "endpoint", "model", "apiStyle", "authMethod", "url"] {
                if let Some(value) = item[field].as_str() {
                    public[field] = Value::String(value.to_owned());
                }
            }
            if model && default_model.as_deref() == Some(server_id) {
                profile.settings["defaultModelId"] = Value::String(id.clone());
            }
            // Each profile is authoritative. An omitted grant key revokes the
            // previous one even when its endpoint and service ID did not change.
            let key = item[if model { "apiKey" } else { "token" }].as_str().unwrap_or_default();
            if !key.is_empty() {
                checked_secret(key)?;
            }
            keys.push((id, key.to_owned()));
            if model {
                profile.models.push(public);
            } else {
                profile.mcp.push(public);
            }
        }
    }
    if let Some(token) = auth.token.as_deref() {
        checked_secret(token)?;
    }
    if let Some(password) = auth.nextcloud.app_password.as_deref() {
        checked_secret(password)?;
    }
    Ok(Authorized {
        session: Session {
            workspace,
            mode: Mode::Milierx,
            issuer: server.to_owned(),
            subject: auth.user_id,
            display_name: auth.display_name,
            account: Some(account),
            profile,
            generation: uuid::Uuid::new_v4().to_string(),
            use_binding: false,
        },
        password: auth.nextcloud.app_password,
        token: auth.token,
        keys,
    })
}

async fn persist(state: &AppState, auth: &Authorized, old: &Session) -> Result<(), String> {
    let session = &auth.session;
    let _guard = LOCAL_IO.lock().await;
    old.still_current(state)?;
    if old.workspace == session.workspace {
        for key in old.profile.ids().filter(|k| !session.profile.allows(k)) {
            set(state, &old.workspace, key, "").await?;
        }
    }
    if let Some(token) = &auth.token {
        set(state, &session.workspace, "session", token).await?;
    }
    if session.use_binding {
        set(state, &session.workspace, "dav", "").await?;
    } else if let Some(password) = &auth.password {
        set(state, &session.workspace, "dav", password).await?;
    }
    for (key, value) in &auth.keys {
        set(state, &session.workspace, key, value).await?;
    }
    directory(&base(state), session, &session.workspace)?;
    if old.workspace != session.workspace {
        forget_login(state, old).await?;
    }
    write_json(&base(state).join("active.json"), session)?;
    Ok(())
}

pub(super) async fn forget_login(state: &AppState, session: &Session) -> Result<(), String> {
    if session.mode != Mode::Local {
        if session.mode == Mode::Milierx {
            // A missing network must not trap users in an expired local session.
            if let (Ok(client), Ok(Some(token))) = (client(), get(state, &session.workspace, "session").await) {
                let req = client
                    .post(format!("{}/api/v1/ai/logout", session.issuer))
                    .timeout(Duration::from_secs(4))
                    .bearer_auth(token);
                tauri::async_runtime::spawn(async move {
                    let _ = req.send().await;
                });
            }
        }
        for key in session.profile.ids().chain(["session", "dav"]) {
            set(state, &session.workspace, key, "").await?;
        }
    }
    Ok(())
}

async fn verify_dav(account: &NextcloudAccount, password: &str) -> Result<WebDavConfig, String> {
    checked_secret(password)?;
    let cfg = account.webdav_config(Some(password.to_owned()))?;
    NextcloudClient::new(account.webdav_config(Some(password.to_owned()))?)?
        .test()
        .await
        .map_err(|_| "无法验证 Nextcloud 身份，请检查服务器、应用密码和网络。")?;
    Ok(cfg)
}

pub(super) async fn login(state: &AppState, request: Login) -> Result<(), String> {
    let old = active(state)?;
    let server = NextcloudAccount { server_url: request.server_url, username: request.username }.normalize()?;
    let password = request.password.unwrap_or_default();
    let auth = match request.mode {
        Mode::Milierx => {
            if password.is_empty() {
                return Err("请输入 MilierX 密码。".into());
            }
            let request = client()?
                .post(format!("{}/api/v1/ai/login", server.server_url))
                .json(&serde_json::json!({"username":server.username,"password":password}));
            let auth = parse_identity(&server.server_url, identity(request).await?)?;
            if auth.token.is_none() {
                return Err(PROFILE_ERROR.into());
            }
            auth
        }
        Mode::Nextcloud => {
            let workspace = workspace_id(Mode::Nextcloud, "", "", &server);
            let use_binding = password.is_empty();
            let password = if use_binding { stored_app_password(state, &server).await? } else { password };
            Authorized {
                session: Session {
                    workspace,
                    mode: Mode::Nextcloud,
                    display_name: server.username.clone(),
                    account: Some(server),
                    generation: uuid::Uuid::new_v4().to_string(),
                    use_binding,
                    ..Session::default()
                },
                keys: vec![],
                password: Some(password),
                token: None,
            }
        }
        Mode::Local => return Err(INVALID.into()),
    };
    verify_dav(auth.session.account.as_ref().ok_or(PROFILE_ERROR)?, auth.password.as_deref().ok_or(PROFILE_ERROR)?)
        .await?;
    persist(state, &auth, &old).await
}

pub(super) async fn refresh(state: &AppState, session: &Session) -> Result<WebDavConfig, String> {
    session.still_current(state)?;
    let user = &session.workspace;
    let account = session.account.as_ref().ok_or(PROFILE_ERROR)?;
    let mut password = if session.use_binding {
        stored_app_password(state, account).await?
    } else {
        get(state, user, "dav").await?.ok_or(SIGN_IN)?
    };
    if session.mode == Mode::Milierx {
        let token = get(state, user, "session").await?.ok_or(SIGN_IN)?;
        let req = client()?.get(format!("{}/api/v1/ai/profile", session.issuer)).bearer_auth(token);
        let identity = match identity(req).await {
            Err(e) if e == SIGN_IN => {
                let _guard = LOCAL_IO.lock().await;
                session.still_current(state)?;
                let mut restricted = session.clone();
                restricted.profile = Profile::default();
                write_json(&base(state).join("active.json"), &restricted)?;
                forget_login(state, session).await?;
                return Err(e);
            }
            response => response?,
        };
        let mut auth = parse_identity(&session.issuer, identity)?;
        if auth.session.workspace != *user {
            return Err("云端用户或存储绑定已变更，请重新登录。".into());
        }
        auth.session.generation.clone_from(&session.generation);
        if let Some(new) = &auth.password {
            password.clone_from(new);
        }
        persist(state, &auth, session).await?;
    }
    verify_dav(account, &password).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn identity_login_refresh_and_expiry_are_bound_to_one_workspace() {
        use axum::{
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::{get as route_get, post},
            Json, Router,
        };
        use std::sync::atomic::{AtomicBool, Ordering};
        let expired = Arc::new(AtomicBool::new(false));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let profile = json!({"userId":"sample","displayName":"Demo","nextcloud":{"serverUrl":address,"username":"sample","appPassword":"dav-demo"},
            "models":[{"id":"one","name":"Model","endpoint":"https://model.invalid/","provider":"custom","model":"one","apiKey":"model-demo"}],
            "settings":{"defaultModelId":"one"},"token":"session-demo"});
        let mut renewed = profile.clone();
        renewed.as_object_mut().unwrap().remove("token");
        renewed["nextcloud"].as_object_mut().unwrap().remove("appPassword");
        renewed["models"][0].as_object_mut().unwrap().remove("apiKey");
        renewed["displayName"] = json!("Updated");
        let deny = expired.clone();
        let router = Router::new()
            .route(
                "/api/v1/ai/login",
                post(move |Json(req): Json<Value>| async move {
                    if req == json!({"username":"sample","password":"login-demo"}) {
                        Json(profile).into_response()
                    } else {
                        StatusCode::UNAUTHORIZED.into_response()
                    }
                }),
            )
            .route(
                "/api/v1/ai/profile",
                route_get(move |headers: HeaderMap| async move {
                    if headers.get("authorization").is_some_and(|s| s == "Bearer session-demo")
                        && !deny.load(Ordering::SeqCst)
                    {
                        Json(renewed).into_response()
                    } else {
                        StatusCode::UNAUTHORIZED.into_response()
                    }
                }),
            )
            .fallback(|method: reqwest::Method| async move {
                if method.as_str() == "PROPFIND" {
                    StatusCode::MULTI_STATUS
                } else {
                    StatusCode::NOT_FOUND
                }
            });
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("test.db")).await.unwrap();
        let state = AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            dir.path().join("plugins"),
            dir.path().join("agents"),
            "test",
        );
        let request = |password: &str| Login {
            mode: Mode::Milierx,
            username: "sample".into(),
            server_url: address.clone(),
            password: Some(password.into()),
        };
        assert!(login(&state, request("wrong")).await.is_err());
        assert_eq!(status(&state).unwrap().workspace, LOCAL);
        login(&state, request("login-demo")).await.unwrap();
        let current = active(&state).unwrap();
        let user = &current.workspace;
        let key = current.profile.ids().next().unwrap();
        assert_eq!(current.profile.settings["defaultModelId"], key);
        assert!(workspace_dir(&state, LOCAL).is_err());
        assert_eq!(get(&state, user, key).await.unwrap().as_deref(), Some("model-demo"));
        assert_eq!(refresh(&state, &current).await.unwrap().password.as_deref(), Some("dav-demo"));
        assert!(get(&state, user, key).await.unwrap().is_none());
        assert_eq!(status(&state).unwrap().display_name, "Updated");
        expired.store(true, Ordering::SeqCst);
        assert!(refresh(&state, &current).await.is_err());
        assert!(status(&state).unwrap().profile.ids().next().is_none());
        assert!(get(&state, user, key).await.unwrap().is_none());
        assert!(get(&state, user, "dav").await.unwrap().is_none());
        assert!(get(&state, user, "session").await.unwrap().is_none());
    }
    fn auth(subject: &str, endpoint: &str) -> Identity {
        serde_json::from_value(json!({
            "userId":subject,"displayName":"Fixture","token":"test-session",
            "nextcloud":{"serverUrl":"https://cloud.invalid/","username":"shared-test","appPassword":"test-dav"},
            "models":[{"id":"model","endpoint":endpoint,"provider":"openai","model":"small","apiKey":"test-model"}],
            "mcp":[{"id":"s","url":"https://tools.invalid","name":"Demo","token":"test-mcp"}]
        }))
        .unwrap()
    }

    #[test]
    fn users_and_endpoints_have_distinct_scopes_even_with_shared_dav() {
        let parse = |subject, server| parse_identity("https://issuer.invalid", auth(subject, server)).unwrap();
        let a = parse("a", "https://example.invalid");
        let b = parse("b", "https://example.invalid");
        let c = parse("a", "https://changed.invalid");
        let other = parse_identity("https://issuer2.invalid", auth("a", "https://example.invalid")).unwrap();
        assert_ne!(a.session.workspace, b.session.workspace);
        assert_ne!(a.session.workspace, other.session.workspace);
        assert_eq!(a.session.workspace, c.session.workspace);
        assert_ne!(a.keys[0].0, b.keys[0].0);
        assert_ne!(a.keys[0].0, c.keys[0].0);
        assert_eq!(a.keys[1].0, c.keys[1].0);
        assert_eq!(a.keys[0].1, "test-model");
        assert_eq!(a.keys[1].1, "test-mcp");
        assert!(a.session.validate().is_ok());
        let saved = serde_json::to_string(&a.session).unwrap();
        for value in ["test-model", "test-dav", "test-mcp", "test-session"] {
            assert!(!saved.contains(value));
        }
        let mut bad = a.session;
        bad.subject = "b".into();
        assert!(bad.validate().is_err());
    }

    #[test]
    fn rejects_insecure_identity_sites_and_credentials_in_profile() {
        for address in ["http://cloud.invalid", "https://q:p@host.test", "https://cloud.invalid/?token=secret"] {
            let site = NextcloudAccount { server_url: address.to_owned(), username: "name".into() };
            assert!(site.normalize().is_err());
        }
        for address in ["https://a:b@example.invalid", "https://example.invalid?token=bad"] {
            assert!(parse_identity("https://issuer.invalid", auth("a", address)).is_err());
        }
        let mut v = auth("a", "https://example.invalid");
        v.settings = json!({"models":[{"apiKey":"not public"}]});
        assert!(parse_identity("https://issuer.invalid", v).is_err());
    }
}
