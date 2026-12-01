use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use url::Url;

use crate::error::CommandError;
use crate::project_store;

pub const PRESET_ID: &str = "deepseek";
pub const PRESET_NAME: &str = "DeepSeek";
pub const PRESET_MODEL: &str = "deepseek-flash";
pub const PRESET_BASE: &str = "https://api.deepseek.com";
pub const LEGACY_ACCOUNT: &str = "deepseek-api-key";
const MAX_PROVIDERS: usize = 16;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

pub trait SecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, ()>;
    fn put(&self, account: &str, secret: &str) -> Result<(), ()>;
    fn remove(&self, account: &str) -> Result<(), ()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizedBase {
    pub base_url: String,
    pub chat_url: String,
    pub models_url: String,
    pub local: bool,
    pub thinking: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Catalog {
    pub active_id: String,
    pub providers: Vec<Provider>,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
}

pub struct PlannedSave {
    pub catalog: Catalog,
    pub write_key: Option<(String, String)>,
}

pub struct PreparedProbe {
    pub key: String,
    pub normalized: NormalizedBase,
    pub model: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub has_key: bool,
    pub local: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicCatalog {
    pub active_id: String,
    pub providers: Vec<PublicProvider>,
}

#[derive(Clone, Debug)]
pub enum NetStatus {
    Code(u16),
    Network,
    Timeout,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub message: String,
}

pub fn account_for(id: &str) -> String {
    format!("provider:{id}")
}

pub fn accounts_for(id: &str) -> Vec<String> {
    let mut accounts = vec![account_for(id)];
    if id == PRESET_ID {
        accounts.push(LEGACY_ACCOUNT.to_string());
    }
    accounts
}

pub fn new_id() -> String {
    let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("p{nanos:x}{n:x}")
}

fn char_len(value: &str) -> usize {
    value.chars().count()
}

fn has_control(value: &str) -> bool {
    value.chars().any(|char| char.is_control())
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    char_len(id) <= 40
        && id.chars().all(|char| {
            char.is_ascii_lowercase() || char.is_ascii_digit() || char == '_' || char == '-'
        })
}

fn host_is_local(host: &str) -> bool {
    let host = host
        .trim_matches(|char: char| char == '[' || char == ']')
        .to_ascii_lowercase();
    host == "localhost" || host == "127.0.0.1" || host == "::1"
}

fn wants_thinking(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "api.deepseek.com" || host.ends_with(".deepseek.com")
}

fn format_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn clean_path(pathname: &str) -> String {
    let mut path = pathname.to_string();
    while path.contains("//") {
        path = path.replace("//", "/");
    }
    while path.len() > 1 && path.ends_with('/') {
        path.pop();
    }
    if path == "/" {
        path.clear();
    }
    let lower = path.to_ascii_lowercase();
    if lower.ends_with("/chat/completions") {
        path.truncate(path.len() - "/chat/completions".len());
    } else if lower.ends_with("/models") {
        path.truncate(path.len() - "/models".len());
    }
    while path.ends_with('/') {
        path.pop();
    }
    let mut segments: Vec<String> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(str::to_string)
        .collect();
    while segments.len() >= 2
        && segments[segments.len() - 1].eq_ignore_ascii_case("v1")
        && segments[segments.len() - 2].eq_ignore_ascii_case("v1")
    {
        segments.pop();
    }
    if segments
        .last()
        .is_some_and(|segment| segment.eq_ignore_ascii_case("v1"))
    {
        if let Some(last) = segments.last_mut() {
            *last = "v1".to_string();
        }
    } else {
        segments.push("v1".to_string());
    }
    format!("/{}", segments.join("/"))
}

pub fn normalize_base_url(input: &str) -> Result<NormalizedBase, CommandError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("需要 Base URL", "bad_request"));
    }
    if trimmed.len() > 300 || has_control(trimmed) {
        return Err(CommandError::new("地址格式不对", "bad_url"));
    }
    let url = Url::parse(trimmed).map_err(|_| CommandError::new("地址格式不对", "bad_url"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(CommandError::new("只接受 http 或 https", "bad_url"));
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(CommandError::new("地址格式不对", "bad_url"));
    }
    let Some(host) = url.host_str() else {
        return Err(CommandError::new("地址格式不对", "bad_url"));
    };
    let origin = match url.port() {
        Some(port) => format!("{}://{}:{port}", url.scheme(), format_host(host)),
        None => format!("{}://{}", url.scheme(), format_host(host)),
    };
    let path = clean_path(url.path());
    let base_url = format!("{origin}{path}");
    Ok(NormalizedBase {
        chat_url: format!("{base_url}/chat/completions"),
        models_url: format!("{base_url}/models"),
        local: host_is_local(host),
        thinking: wants_thinking(host),
        base_url,
    })
}

pub fn preset_base_url() -> String {
    normalize_base_url(PRESET_BASE)
        .expect("preset base")
        .base_url
}

pub fn default_catalog() -> Catalog {
    let base = normalize_base_url(PRESET_BASE).expect("preset base");
    Catalog {
        active_id: PRESET_ID.to_string(),
        providers: vec![Provider {
            id: PRESET_ID.to_string(),
            name: PRESET_NAME.to_string(),
            base_url: base.base_url,
            model: PRESET_MODEL.to_string(),
        }],
    }
}

fn nonempty_owned(value: Option<String>) -> Option<String> {
    value.and_then(|text| {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

pub fn resolve_secret(
    store: &dyn SecretStore,
    id: &str,
    env_key: &str,
) -> Result<Option<String>, CommandError> {
    let unavailable = || CommandError::new("钥匙串不可用", "keyring");
    if let Some(value) = nonempty_owned(store.get(&account_for(id)).map_err(|_| unavailable())?) {
        return Ok(Some(value));
    }
    if id == PRESET_ID {
        if let Some(value) = nonempty_owned(store.get(LEGACY_ACCOUNT).map_err(|_| unavailable())?) {
            return Ok(Some(value));
        }
        return Ok(nonempty_owned(Some(env_key.to_string())));
    }
    Ok(None)
}

pub fn to_public(
    catalog: &Catalog,
    store: &dyn SecretStore,
    env_key: &str,
) -> Result<PublicCatalog, CommandError> {
    let mut providers = Vec::new();
    for provider in &catalog.providers {
        let normalized = normalize_base_url(&provider.base_url)?;
        providers.push(PublicProvider {
            id: provider.id.clone(),
            name: provider.name.clone(),
            base_url: provider.base_url.clone(),
            model: provider.model.clone(),
            has_key: resolve_secret(store, &provider.id, env_key)?.is_some(),
            local: normalized.local,
        });
    }
    Ok(PublicCatalog {
        active_id: catalog.active_id.clone(),
        providers,
    })
}

fn host_label(base_url: &str) -> String {
    Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(format_host))
        .unwrap_or_else(|| "模型".to_string())
}

fn contains_secret(value: &str, secret: &str) -> bool {
    !secret.is_empty() && secret.chars().count() >= 8 && value.contains(secret)
}

pub fn prepare_save(
    catalog: &Catalog,
    input: &SaveInput,
    new_id: &str,
) -> Result<PlannedSave, CommandError> {
    let base = normalize_base_url(&input.base_url)?;
    let api_key = input.api_key.trim();
    let mut name = input.name.trim().to_string();
    if char_len(&name) > 40 {
        return Err(CommandError::new("名称太长", "bad_request"));
    }
    if name.is_empty() {
        name = host_label(&base.base_url).chars().take(40).collect();
    }
    let model = input.model.trim();
    if char_len(model) > 128 {
        return Err(CommandError::new("模型名太长", "bad_request"));
    }
    if has_control(&name) || has_control(model) {
        return Err(CommandError::new("格式不对", "bad_request"));
    }
    if contains_secret(&name, api_key)
        || contains_secret(model, api_key)
        || contains_secret(&base.base_url, api_key)
    {
        return Err(CommandError::new("不能把密钥写进配置", "bad_request"));
    }
    let requested = input.id.trim();
    let exists = catalog
        .providers
        .iter()
        .any(|provider| provider.id == requested);
    if !requested.is_empty() && !exists {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let id = if requested.is_empty() {
        if catalog.providers.len() >= MAX_PROVIDERS {
            return Err(CommandError::new("配置太多了", "bad_request"));
        }
        if !valid_id(new_id)
            || catalog
                .providers
                .iter()
                .any(|provider| provider.id == new_id)
        {
            return Err(CommandError::new("无法保存", "bad_request"));
        }
        new_id.to_string()
    } else {
        requested.to_string()
    };
    let next = Provider {
        id: id.clone(),
        name,
        base_url: base.base_url,
        model: model.to_string(),
    };
    let mut providers = Vec::new();
    let mut replaced = false;
    for provider in &catalog.providers {
        if provider.id == id {
            providers.push(next.clone());
            replaced = true;
        } else {
            providers.push(provider.clone());
        }
    }
    if !replaced {
        providers.push(next);
    }
    let write_key = if api_key.is_empty() {
        None
    } else {
        Some((account_for(&id), api_key.to_string()))
    };
    Ok(PlannedSave {
        catalog: Catalog {
            active_id: id,
            providers,
        },
        write_key,
    })
}

pub fn write_secret(store: &dyn SecretStore, planned: &PlannedSave) -> Result<(), CommandError> {
    if let Some((account, secret)) = &planned.write_key {
        store
            .put(account, secret)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

fn restore_secret(store: &dyn SecretStore, account: &str, previous: &Option<String>) {
    match previous {
        Some(secret) => {
            let _ = store.put(account, secret);
        }
        None => {
            let _ = store.remove(account);
        }
    }
}

pub fn commit_save(
    path: &Path,
    store: &dyn SecretStore,
    planned: &PlannedSave,
) -> Result<(), CommandError> {
    let previous = if let Some((account, _)) = &planned.write_key {
        let secret = store
            .get(account)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
        Some((account.clone(), secret))
    } else {
        None
    };
    write_secret(store, planned)?;
    if let Err(error) = store_catalog(path, &planned.catalog) {
        if let Some((account, secret)) = &previous {
            restore_secret(store, account, secret);
        }
        return Err(error);
    }
    Ok(())
}

fn without_provider(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    if !catalog.providers.iter().any(|provider| provider.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let providers: Vec<Provider> = catalog
        .providers
        .iter()
        .filter(|provider| provider.id != id)
        .cloned()
        .collect();
    let active_id = if catalog.active_id == id {
        providers
            .first()
            .map(|provider| provider.id.clone())
            .unwrap_or_default()
    } else {
        catalog.active_id.clone()
    };
    Ok(Catalog {
        active_id,
        providers,
    })
}

fn snapshot_secrets(
    store: &dyn SecretStore,
    accounts: &[String],
) -> Result<Vec<(String, Option<String>)>, CommandError> {
    let mut saved = Vec::new();
    for account in accounts {
        let secret = store
            .get(account)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
        saved.push((account.clone(), secret));
    }
    Ok(saved)
}

fn remove_secrets(store: &dyn SecretStore, accounts: &[String]) -> Result<(), CommandError> {
    for account in accounts {
        store
            .remove(account)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

pub fn commit_delete(
    path: &Path,
    store: &dyn SecretStore,
    catalog: &Catalog,
    id: &str,
) -> Result<Catalog, CommandError> {
    let next = without_provider(catalog, id)?;
    let accounts = accounts_for(id);
    store_catalog(path, &next)?;
    let saved = match snapshot_secrets(store, &accounts) {
        Ok(saved) => saved,
        Err(error) => {
            let _ = store_catalog(path, catalog);
            return Err(error);
        }
    };
    if let Err(error) = remove_secrets(store, &accounts) {
        for (account, secret) in &saved {
            restore_secret(store, account, secret);
        }
        let _ = store_catalog(path, catalog);
        return Err(error);
    }
    Ok(next)
}

pub fn activate(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    if !catalog.providers.iter().any(|provider| provider.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    Ok(Catalog {
        active_id: id.to_string(),
        providers: catalog.providers.clone(),
    })
}

pub fn clear_provider_key(
    catalog: &Catalog,
    store: &dyn SecretStore,
    id: &str,
) -> Result<(), CommandError> {
    if !catalog.providers.iter().any(|provider| provider.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    for account in accounts_for(id) {
        store
            .remove(&account)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

pub fn prepare_probe(
    catalog: &Catalog,
    store: &dyn SecretStore,
    env_key: &str,
    input: &ProbeInput,
) -> Result<PreparedProbe, CommandError> {
    let normalized = normalize_base_url(&input.base_url)?;
    let typed = input.api_key.trim();
    let key = if !typed.is_empty() {
        typed.to_string()
    } else if !input.id.trim().is_empty() {
        let id = input.id.trim();
        if !catalog.providers.iter().any(|provider| provider.id == id) {
            return Err(CommandError::new("没有这个配置", "not_found"));
        }
        resolve_secret(store, id, env_key)?.unwrap_or_default()
    } else if normalized.base_url == preset_base_url() {
        resolve_secret(store, PRESET_ID, env_key)?.unwrap_or_default()
    } else {
        String::new()
    };
    Ok(PreparedProbe {
        key,
        normalized,
        model: input.model.trim().to_string(),
    })
}

fn accept_model_id(id: &str, key: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && char_len(trimmed) <= 128
        && !has_control(trimmed)
        && (key.is_empty() || !trimmed.contains(key))
}

pub fn parse_model_ids(body: &str, key: &str) -> Result<Vec<String>, ()> {
    let payload: serde_json::Value = serde_json::from_str(body).map_err(|_| ())?;
    let Some(data) = payload.get("data").and_then(serde_json::Value::as_array) else {
        return Err(());
    };
    let mut ids = Vec::new();
    for item in data {
        let id = if let Some(text) = item.as_str() {
            text
        } else {
            item.get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
        };
        let trimmed = id.trim();
        if accept_model_id(trimmed, key) {
            ids.push(trimmed.to_string());
        }
    }
    ids.sort();
    ids.dedup();
    ids.truncate(200);
    Ok(ids)
}

pub fn interpret_models(status: NetStatus, body: &str, key: &str) -> ModelsResult {
    let fail = |message: &str| ModelsResult {
        ok: false,
        models: Vec::new(),
        message: message.to_string(),
    };
    match status {
        NetStatus::Timeout => fail("请求超时"),
        NetStatus::Network => fail("无法连接"),
        NetStatus::Code(code @ (401 | 403)) => fail(&format!("密钥无效 ({code})")),
        NetStatus::Code(404) => fail("不支持模型列表"),
        NetStatus::Code(code) if !(200..300).contains(&code) => fail(&format!("获取失败 ({code})")),
        NetStatus::Code(_) => match parse_model_ids(body, key) {
            Ok(models) => ModelsResult {
                ok: true,
                models,
                message: String::new(),
            },
            Err(()) => fail("无法解析模型列表"),
        },
    }
}

pub fn interpret_test(status: NetStatus) -> TestResult {
    match status {
        NetStatus::Timeout => TestResult {
            ok: false,
            message: "请求超时".to_string(),
        },
        NetStatus::Network => TestResult {
            ok: false,
            message: "无法连接".to_string(),
        },
        NetStatus::Code(code @ (401 | 403)) => TestResult {
            ok: false,
            message: format!("密钥无效 ({code})"),
        },
        NetStatus::Code(404) => TestResult {
            ok: false,
            message: "模型不存在 (404)".to_string(),
        },
        NetStatus::Code(code) if (200..300).contains(&code) => TestResult {
            ok: true,
            message: "连接正常".to_string(),
        },
        NetStatus::Code(code) => TestResult {
            ok: false,
            message: format!("连接失败 ({code})"),
        },
    }
}

fn is_sensitive(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "apikey"
            | "api_key"
            | "apisecret"
            | "secret"
            | "token"
            | "password"
            | "authorization"
            | "bearer"
            | "key"
    )
}

fn strip_sensitive(value: &mut serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => {
            let names: Vec<String> = map.keys().cloned().collect();
            let mut changed = false;
            for name in names {
                if is_sensitive(&name) {
                    map.remove(&name);
                    changed = true;
                    continue;
                }
                if let Some(child) = map.get_mut(&name) {
                    changed |= strip_sensitive(child);
                }
            }
            changed
        }
        serde_json::Value::Array(items) => items
            .iter_mut()
            .fold(false, |changed, item| changed | strip_sensitive(item)),
        _ => false,
    }
}

pub fn parse_catalog(text: &str) -> Result<(Catalog, bool), ()> {
    let mut value: serde_json::Value = serde_json::from_str(text).map_err(|_| ())?;
    let stripped = strip_sensitive(&mut value);
    let active_id = value
        .get("activeId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let Some(items) = value.get("providers").and_then(serde_json::Value::as_array) else {
        return Err(());
    };
    if items.is_empty() {
        return Ok((
            Catalog {
                active_id: String::new(),
                providers: Vec::new(),
            },
            stripped,
        ));
    }
    let mut providers = Vec::new();
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let id = record
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        let name = record
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        let base = record
            .get("baseUrl")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let model = record
            .get("model")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim();
        if !valid_id(id) || name.is_empty() || char_len(name) > 40 || char_len(model) > 128 {
            continue;
        }
        if has_control(name) || has_control(model) {
            continue;
        }
        let Ok(normalized) = normalize_base_url(base) else {
            continue;
        };
        providers.push(Provider {
            id: id.to_string(),
            name: name.to_string(),
            base_url: normalized.base_url,
            model: model.to_string(),
        });
        if providers.len() >= MAX_PROVIDERS {
            break;
        }
    }
    if providers.is_empty() {
        return Err(());
    }
    let active_id = if providers.iter().any(|provider| provider.id == active_id) {
        active_id
    } else {
        providers[0].id.clone()
    };
    Ok((
        Catalog {
            active_id,
            providers,
        },
        stripped,
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredCatalog<'a> {
    version: u32,
    active_id: &'a str,
    providers: &'a [Provider],
}

pub fn catalog_json(catalog: &Catalog) -> Result<String, CommandError> {
    serde_json::to_string(&StoredCatalog {
        version: 1,
        active_id: &catalog.active_id,
        providers: &catalog.providers,
    })
    .map_err(|_| CommandError::new("无法保存", "io"))
}

pub fn store_catalog(path: &Path, catalog: &Catalog) -> Result<(), CommandError> {
    let body = catalog_json(catalog)?;
    project_store::write_json_atomic(path, &body).map_err(|_| CommandError::new("无法保存", "io"))
}

pub fn load_catalog(path: &Path) -> Catalog {
    let Some(text) = project_store::read_optional(path).ok().flatten() else {
        return default_catalog();
    };
    match parse_catalog(&text) {
        Ok((catalog, true)) => {
            let _ = store_catalog(path, &catalog);
            catalog
        }
        Ok((catalog, false)) => catalog,
        Err(()) => default_catalog(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    struct MemoryStore {
        map: Mutex<BTreeMap<String, String>>,
        fail_remove: Mutex<bool>,
        fail_put: Mutex<bool>,
        remove_budget: Mutex<Option<u32>>,
    }

    impl MemoryStore {
        fn new() -> Self {
            Self {
                map: Mutex::new(BTreeMap::new()),
                fail_remove: Mutex::new(false),
                fail_put: Mutex::new(false),
                remove_budget: Mutex::new(None),
            }
        }

        fn insert(&self, account: &str, secret: &str) {
            self.map
                .lock()
                .expect("lock")
                .insert(account.to_string(), secret.to_string());
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, account: &str) -> Result<Option<String>, ()> {
            Ok(self.map.lock().expect("lock").get(account).cloned())
        }

        fn put(&self, account: &str, secret: &str) -> Result<(), ()> {
            if *self.fail_put.lock().expect("lock") {
                return Err(());
            }
            self.insert(account, secret);
            Ok(())
        }

        fn remove(&self, account: &str) -> Result<(), ()> {
            if *self.fail_remove.lock().expect("lock") {
                return Err(());
            }
            let mut budget = self.remove_budget.lock().expect("lock");
            if let Some(left) = *budget {
                if left == 0 {
                    return Err(());
                }
                *budget = Some(left - 1);
            }
            drop(budget);
            self.map.lock().expect("lock").remove(account);
            Ok(())
        }
    }

    const SECRET: &str = "sk-provider-secret-value";
    const LEGACY: &str = "sk-legacy-keyring-value";
    const ENV_KEY: &str = "sk-env-fallback-value";

    fn assert_hidden(value: &impl serde::Serialize, secret: &str) {
        let json = serde_json::to_string(value).expect("json");
        assert!(!json.contains(secret), "{json}");
    }

    #[test]
    fn normalizes_common_base_urls() {
        let expected = "https://api.deepseek.com/v1";
        let cases = [
            ("https://api.deepseek.com", expected, false),
            ("https://api.deepseek.com/", expected, false),
            ("https://api.deepseek.com/v1", expected, false),
            ("https://api.deepseek.com/v1/", expected, false),
            ("https://api.deepseek.com/v1/v1", expected, false),
            ("https://api.deepseek.com//v1/", expected, false),
            (
                "https://api.deepseek.com/v1/chat/completions",
                expected,
                false,
            ),
            ("https://api.deepseek.com/chat/completions", expected, false),
            ("https://api.deepseek.com/v1/models", expected, false),
            ("HTTPS://API.DEEPSEEK.COM/V1", expected, false),
        ];
        for (input, base, local) in cases {
            let normalized = normalize_base_url(input).expect(input);
            assert_eq!(normalized.base_url, base, "{input}");
            assert_eq!(normalized.chat_url, format!("{base}/chat/completions"));
            assert_eq!(normalized.models_url, format!("{base}/models"));
            assert!(!normalized.chat_url.contains("/v1/v1"));
            assert!(!normalized
                .chat_url
                .split("://")
                .nth(1)
                .unwrap_or("")
                .contains("//"));
            assert_eq!(normalized.local, local);
        }
        let openrouter = normalize_base_url("https://openrouter.ai/api/v1/").expect("openrouter");
        assert_eq!(openrouter.base_url, "https://openrouter.ai/api/v1");
        assert!(!openrouter.thinking);
        assert!(
            normalize_base_url("https://api.deepseek.com")
                .expect("think")
                .thinking
        );
        let local = normalize_base_url("http://localhost:11434/v1").expect("local");
        assert!(local.local);
        assert_eq!(local.chat_url, "http://localhost:11434/v1/chat/completions");
        let loopback = normalize_base_url("http://127.0.0.1:11434").expect("loopback");
        assert!(loopback.local);
        assert_eq!(loopback.base_url, "http://127.0.0.1:11434/v1");
        let ipv6 = normalize_base_url("http://[::1]:11434/v1/").expect("ipv6");
        assert!(ipv6.local);
        assert_eq!(ipv6.base_url, "http://[::1]:11434/v1");
    }

    #[test]
    fn rejects_non_http_urls_without_echoing_secrets() {
        for input in [
            "ftp://example.com/v1",
            "file:///tmp/x",
            "javascript:alert(1)",
            "http://",
            "not a url",
            "",
        ] {
            let error = normalize_base_url(input).expect_err(input);
            let json = serde_json::to_string(&error).expect("json");
            assert!(!json.contains("sk-"));
        }
        let error = normalize_base_url(&format!("https://user:{SECRET}@example.com/v1"))
            .expect_err("credential");
        let json = serde_json::to_string(&error).expect("json");
        assert!(!json.contains(SECRET));
        assert_eq!(error.to_string(), "地址格式不对");
    }

    #[test]
    fn legacy_and_env_keys_stay_out_of_the_public_catalog() {
        let store = MemoryStore::new();
        store.insert(LEGACY_ACCOUNT, &format!("  {LEGACY}  "));
        let resolved = resolve_secret(&store, PRESET_ID, ENV_KEY).expect("resolve");
        assert_eq!(resolved.as_deref(), Some(LEGACY));
        let view = to_public(&default_catalog(), &store, "").expect("view");
        assert!(view.providers[0].has_key);
        assert_hidden(&view, LEGACY);

        let empty = MemoryStore::new();
        let from_env = resolve_secret(&empty, PRESET_ID, &format!("  {ENV_KEY}  ")).expect("env");
        assert_eq!(from_env.as_deref(), Some(ENV_KEY));
        let env_view = to_public(&default_catalog(), &empty, ENV_KEY).expect("env view");
        assert!(env_view.providers[0].has_key);
        assert_hidden(&env_view, ENV_KEY);
        assert_eq!(
            resolve_secret(&empty, "pabc", ENV_KEY).expect("other"),
            None
        );

        store.insert(&account_for(PRESET_ID), SECRET);
        assert_eq!(
            resolve_secret(&store, PRESET_ID, ENV_KEY)
                .expect("own")
                .as_deref(),
            Some(SECRET)
        );
    }

    #[test]
    fn save_keeps_blank_key_and_overwrites_a_new_one() {
        let catalog = default_catalog();
        let created = prepare_save(
            &catalog,
            &SaveInput {
                id: String::new(),
                name: "  硅基流动  ".to_string(),
                base_url: "https://api.siliconflow.cn/v1/".to_string(),
                model: "Qwen/Qwen2.5".to_string(),
                api_key: SECRET.to_string(),
            },
            "p1111111111111111",
        )
        .expect("save");
        assert_eq!(created.catalog.active_id, "p1111111111111111");
        assert_eq!(
            created
                .write_key
                .as_ref()
                .map(|(account, _)| account.as_str()),
            Some("provider:p1111111111111111")
        );
        assert!(catalog_json(&created.catalog)
            .expect("json")
            .contains("硅基流动"));
        assert!(!catalog_json(&created.catalog)
            .expect("json")
            .contains(SECRET));
        let store = MemoryStore::new();
        write_secret(&store, &created).expect("write");
        let kept = prepare_save(
            &created.catalog,
            &SaveInput {
                id: "p1111111111111111".to_string(),
                name: "硅基流动".to_string(),
                base_url: "https://api.siliconflow.cn/v1".to_string(),
                model: "new-model".to_string(),
                api_key: "   ".to_string(),
            },
            "",
        )
        .expect("keep");
        assert!(kept.write_key.is_none());
        assert_eq!(
            store
                .get("provider:p1111111111111111")
                .expect("get")
                .as_deref(),
            Some(SECRET)
        );
        let replaced = prepare_save(
            &kept.catalog,
            &SaveInput {
                id: "p1111111111111111".to_string(),
                name: "硅基流动".to_string(),
                base_url: "https://api.siliconflow.cn/v1".to_string(),
                model: "new-model".to_string(),
                api_key: "sk-replaced-secret-value".to_string(),
            },
            "",
        )
        .expect("replace");
        write_secret(&store, &replaced).expect("overwrite");
        assert_eq!(
            store
                .get("provider:p1111111111111111")
                .expect("get")
                .as_deref(),
            Some("sk-replaced-secret-value")
        );
        let view = to_public(&replaced.catalog, &store, "").expect("view");
        assert_hidden(&view, "sk-replaced-secret-value");

        let local = prepare_save(
            &default_catalog(),
            &SaveInput {
                id: String::new(),
                name: "Ollama".to_string(),
                base_url: "http://localhost:11434/v1".to_string(),
                model: "llama3.2".to_string(),
                api_key: String::new(),
            },
            "plocal000000000001",
        )
        .expect("local");
        assert!(local.write_key.is_none());
        assert!(to_public(&local.catalog, &MemoryStore::new(), "")
            .expect("local view")
            .providers
            .iter()
            .any(|provider| provider.local));
    }

    fn scratch_dir() -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("awb-providers-{nanos}"));
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    #[test]
    fn delete_removes_the_keyring_entries_and_failure_keeps_them() {
        let dir = scratch_dir();
        let path = dir.join("providers.json");
        let store = MemoryStore::new();
        store.insert(&account_for("p1111111111111111"), SECRET);
        let catalog = prepare_save(
            &default_catalog(),
            &SaveInput {
                id: String::new(),
                name: "Relay".to_string(),
                base_url: "https://relay.example/v1".to_string(),
                model: "m".to_string(),
                api_key: String::new(),
            },
            "p1111111111111111",
        )
        .expect("catalog")
        .catalog;
        store_catalog(&path, &catalog).expect("seed");
        let removed = commit_delete(&path, &store, &catalog, "p1111111111111111").expect("delete");
        assert!(store
            .get(&account_for("p1111111111111111"))
            .expect("get")
            .is_none());
        assert!(!removed
            .providers
            .iter()
            .any(|provider| provider.id == "p1111111111111111"));
        let missing = dir.join("missing.json");
        store_catalog(&missing, &removed).expect("seed missing");
        commit_delete(&missing, &store, &removed, PRESET_ID).expect("missing secret is fine");

        let preset_path = dir.join("preset.json");
        let preset = MemoryStore::new();
        preset.insert(&account_for(PRESET_ID), SECRET);
        preset.insert(LEGACY_ACCOUNT, LEGACY);
        store_catalog(&preset_path, &default_catalog()).expect("preset file");
        let deleted =
            commit_delete(&preset_path, &preset, &default_catalog(), PRESET_ID).expect("preset");
        assert!(preset.get(&account_for(PRESET_ID)).expect("own").is_none());
        assert!(preset.get(LEGACY_ACCOUNT).expect("legacy").is_none());
        assert!(deleted.providers.is_empty());

        let failing_path = dir.join("fail.json");
        let failing = MemoryStore::new();
        failing.insert(&account_for(PRESET_ID), SECRET);
        *failing.fail_remove.lock().expect("lock") = true;
        let original = catalog_json(&default_catalog()).expect("json");
        store_catalog(&failing_path, &default_catalog()).expect("fail file");
        let error = commit_delete(&failing_path, &failing, &default_catalog(), PRESET_ID)
            .expect_err("fail");
        assert_eq!(error.to_string(), "钥匙串不可用");
        assert!(!serde_json::to_string(&error)
            .expect("json")
            .contains(SECRET));
        assert_eq!(
            failing
                .get(&account_for(PRESET_ID))
                .expect("kept")
                .as_deref(),
            Some(SECRET)
        );
        assert_eq!(
            std::fs::read_to_string(&failing_path).expect("rolled back"),
            original
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_and_delete_roll_back_a_half_written_provider() {
        let dir = scratch_dir();
        let path = dir.join("providers.json");
        let original = default_catalog();
        store_catalog(&path, &original).expect("seed");
        let original_text = std::fs::read_to_string(&path).expect("read");
        let blocked = MemoryStore::new();
        *blocked.fail_put.lock().expect("lock") = true;
        let planned = prepare_save(
            &original,
            &SaveInput {
                id: String::new(),
                name: "Relay".to_string(),
                base_url: "https://relay.example/v1".to_string(),
                model: "m".to_string(),
                api_key: SECRET.to_string(),
            },
            "p1111111111111111",
        )
        .expect("plan");
        let error = commit_save(&path, &blocked, &planned).expect_err("key");
        assert_eq!(error.to_string(), "钥匙串不可用");
        assert_eq!(
            std::fs::read_to_string(&path).expect("untouched"),
            original_text
        );
        assert!(blocked
            .get("provider:p1111111111111111")
            .expect("get")
            .is_none());

        let store = MemoryStore::new();
        store.insert("provider:p1111111111111111", "old-secret-value");
        let blocker = dir.join("not-a-directory");
        std::fs::write(&blocker, "x").expect("blocker");
        let bad_path = blocker.join("providers.json");
        let replaced = prepare_save(
            &planned.catalog,
            &SaveInput {
                id: "p1111111111111111".to_string(),
                name: "Relay".to_string(),
                base_url: "https://relay.example/v1".to_string(),
                model: "m".to_string(),
                api_key: SECRET.to_string(),
            },
            "",
        )
        .expect("replace");
        let error = commit_save(&bad_path, &store, &replaced).expect_err("disk");
        assert_eq!(error.to_string(), "无法保存");
        assert_eq!(
            store
                .get("provider:p1111111111111111")
                .expect("restored")
                .as_deref(),
            Some("old-secret-value")
        );

        let fresh = MemoryStore::new();
        let created = prepare_save(
            &original,
            &SaveInput {
                id: String::new(),
                name: "Relay".to_string(),
                base_url: "https://relay.example/v1".to_string(),
                model: "m".to_string(),
                api_key: SECRET.to_string(),
            },
            "p2222222222222222",
        )
        .expect("create");
        let error = commit_save(&bad_path, &fresh, &created).expect_err("new key");
        assert_eq!(error.to_string(), "无法保存");
        assert!(fresh
            .get("provider:p2222222222222222")
            .expect("removed")
            .is_none());

        let kept = MemoryStore::new();
        kept.insert(&account_for(PRESET_ID), SECRET);
        let error = commit_delete(&bad_path, &kept, &original, PRESET_ID).expect_err("delete disk");
        assert_eq!(error.to_string(), "无法保存");
        assert_eq!(
            kept.get(&account_for(PRESET_ID))
                .expect("still there")
                .as_deref(),
            Some(SECRET)
        );

        let partial = MemoryStore::new();
        partial.insert(&account_for(PRESET_ID), SECRET);
        partial.insert(LEGACY_ACCOUNT, LEGACY);
        *partial.remove_budget.lock().expect("lock") = Some(1);
        store_catalog(&path, &original).expect("rewrite");
        let error = commit_delete(&path, &partial, &original, PRESET_ID).expect_err("partial");
        assert_eq!(error.to_string(), "钥匙串不可用");
        assert_eq!(
            partial
                .get(&account_for(PRESET_ID))
                .expect("own")
                .as_deref(),
            Some(SECRET)
        );
        assert_eq!(
            partial.get(LEGACY_ACCOUNT).expect("legacy").as_deref(),
            Some(LEGACY)
        );
        assert_eq!(
            std::fs::read_to_string(&path).expect("catalog restored"),
            original_text
        );
        let clearing = MemoryStore::new();
        clearing.insert(&account_for(PRESET_ID), SECRET);
        clearing.insert(LEGACY_ACCOUNT, LEGACY);
        clear_provider_key(&default_catalog(), &clearing, PRESET_ID).expect("clear");
        assert!(clearing
            .get(&account_for(PRESET_ID))
            .expect("cleared")
            .is_none());
        assert!(clearing
            .get(LEGACY_ACCOUNT)
            .expect("legacy cleared")
            .is_none());
        assert_eq!(default_catalog().providers.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn models_and_connection_results_do_not_leak_the_key() {
        let body = serde_json::json!({
            "data": [{ "id": "b" }, { "id": "a" }, { "id": "a" }, { "id": "" }, { "id": "  b  " }, "c", { "id": SECRET }]
        });
        let parsed = interpret_models(NetStatus::Code(200), &body.to_string(), SECRET);
        assert!(parsed.ok);
        assert_eq!(parsed.models, vec!["a", "b", "c"]);
        assert_hidden(&parsed, SECRET);
        for (status, message) in [
            (NetStatus::Code(401), "密钥无效 (401)"),
            (NetStatus::Code(403), "密钥无效 (403)"),
            (NetStatus::Code(404), "不支持模型列表"),
            (NetStatus::Network, "无法连接"),
            (NetStatus::Timeout, "请求超时"),
        ] {
            let result = interpret_models(status, &format!("nope {SECRET}"), SECRET);
            assert!(!result.ok);
            assert_eq!(result.message, message);
            assert_hidden(&result, SECRET);
        }
        let bad = interpret_models(
            NetStatus::Code(200),
            &format!("{{\"data\":{SECRET}}}"),
            SECRET,
        );
        assert_eq!(bad.message, "无法解析模型列表");
        assert_hidden(&bad, SECRET);
        assert_eq!(interpret_test(NetStatus::Code(200)).message, "连接正常");
        assert_eq!(
            interpret_test(NetStatus::Code(401)).message,
            "密钥无效 (401)"
        );
        assert_eq!(
            interpret_test(NetStatus::Code(404)).message,
            "模型不存在 (404)"
        );
        assert_eq!(interpret_test(NetStatus::Network).message, "无法连接");
        assert!(!interpret_test(NetStatus::Code(500))
            .message
            .contains(SECRET));
    }

    #[test]
    fn catalog_file_strips_a_plaintext_key() {
        let raw = r#"{"activeId":"deepseek","providers":[{"id":"deepseek","name":"DeepSeek","baseUrl":"https://api.deepseek.com","model":"deepseek-flash","apiKey":"sk-file-secret"}]}"#;
        let (catalog, stripped) = parse_catalog(raw).expect("parse");
        assert!(stripped);
        assert_eq!(catalog.providers[0].base_url, "https://api.deepseek.com/v1");
        let written = catalog_json(&catalog).expect("json");
        assert!(!written.contains("sk-file-secret"));
        assert!(!written.contains("apiKey"));
    }
}
