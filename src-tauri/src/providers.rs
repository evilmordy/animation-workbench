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
pub struct ModelRef {
    pub provider_id: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub models: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Catalog {
    pub active_id: String,
    pub providers: Vec<Provider>,
    pub favorites: Vec<ModelRef>,
    pub recent_models: Vec<ModelRef>,
    /// TTS 配置与 providers 存在同一个 providers.json 里。
    pub tts_providers: Vec<crate::tts::TtsProvider>,
    pub active_tts_id: String,
    /// 联网搜索：开关、搜索源与当前搜索源（空 = 免 Key 默认搜索），同样存在 providers.json。
    pub web_search_enabled: bool,
    pub search_providers: Vec<crate::search::SearchProvider>,
    pub active_search_id: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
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
    /// 新建时复制另一条配置的密钥（用于「复制」）。
    #[serde(default)]
    pub copy_key_from: String,
    /// 保存后是否设为当前；缺省保持旧行为（保存即切换）。
    #[serde(default)]
    pub activate: Option<bool>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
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
    /// 新建服务商（写盘失败时可删掉刚写入的钥匙）
    pub created: bool,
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
    pub models: Vec<String>,
    pub has_key: bool,
    pub local: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicCatalog {
    pub active_id: String,
    pub providers: Vec<PublicProvider>,
    pub favorites: Vec<ModelRef>,
    pub recent_models: Vec<ModelRef>,
    pub tts_providers: Vec<crate::tts::PublicTtsProvider>,
    pub active_tts_id: String,
    pub search_providers: Vec<crate::search::PublicSearchProvider>,
    pub active_search_id: String,
    pub web_search_enabled: bool,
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
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub context_windows: std::collections::BTreeMap<String, u32>,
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

pub(crate) fn char_len(value: &str) -> usize {
    value.chars().count()
}

pub(crate) fn has_control(value: &str) -> bool {
    value.chars().any(|char| char.is_control())
}

pub(crate) fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    char_len(id) <= 40
        && id.chars()
            .all(|char| char.is_ascii_lowercase() || char.is_ascii_digit() || char == '_' || char == '-')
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
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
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

/// 出厂预设：都是 OpenAI 兼容接口，不带密钥。首次启动不激活任何一项，由用户在设置里选。
/// 环境变量只兜底 DeepSeek（见 resolve_secret）。与前端 FACTORY_PRESETS 对齐。
const FACTORY_PRESETS: [(&str, &str, &str, &str); 4] = [
    (PRESET_ID, PRESET_NAME, PRESET_BASE, PRESET_MODEL),
    ("openai", "OpenAI", "https://api.openai.com/v1", "gpt-4o"),
    ("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "openrouter/auto"),
    ("siliconflow", "硅基流动", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3"),
];

fn normalize_models(models: &[String], current: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        let clean = raw.trim();
        if clean.is_empty() || char_len(clean) > 128 || has_control(clean) {
            return;
        }
        if !out.iter().any(|item| item == clean) {
            out.push(clean.to_string());
        }
    };
    if !current.trim().is_empty() {
        push(current);
    }
    for m in models {
        push(m);
    }
    out.truncate(200);
    out
}

fn clean_refs(refs: &[ModelRef], providers: &[Provider], cap: usize) -> Vec<ModelRef> {
    let mut out: Vec<ModelRef> = Vec::new();
    for r in refs {
        if !providers.iter().any(|p| p.id == r.provider_id) {
            continue;
        }
        let model = r.model.trim();
        if model.is_empty() || char_len(model) > 128 || has_control(model) {
            continue;
        }
        if !out.iter().any(|x| x.provider_id == r.provider_id && x.model == model) {
            out.push(ModelRef {
                provider_id: r.provider_id.clone(),
                model: model.to_string(),
            });
        }
        if out.len() >= cap {
            break;
        }
    }
    out
}

fn push_recent(recent: &[ModelRef], provider_id: &str, model: &str) -> Vec<ModelRef> {
    let clean = model.trim();
    if clean.is_empty() {
        return recent.to_vec();
    }
    let mut next = vec![ModelRef {
        provider_id: provider_id.to_string(),
        model: clean.to_string(),
    }];
    for item in recent {
        if !(item.provider_id == provider_id && item.model == clean) {
            next.push(item.clone());
        }
        if next.len() >= 12 {
            break;
        }
    }
    next
}

pub fn default_catalog() -> Catalog {
    Catalog {
        active_id: String::new(),
        providers: FACTORY_PRESETS
            .iter()
            .map(|(id, name, base, model)| Provider {
                id: id.to_string(),
                name: name.to_string(),
                base_url: normalize_base_url(base).expect("preset base").base_url,
                model: model.to_string(),
                models: if model.is_empty() { vec![] } else { vec![model.to_string()] },
            })
            .collect(),
        favorites: Vec::new(),
        recent_models: Vec::new(),
        tts_providers: Vec::new(),
        active_tts_id: String::new(),
        web_search_enabled: true,
        search_providers: Vec::new(),
        active_search_id: String::new(),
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

pub fn resolve_secret(store: &dyn SecretStore, id: &str, env_key: &str) -> Result<Option<String>, CommandError> {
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

pub fn to_public(catalog: &Catalog, store: &dyn SecretStore, env_key: &str) -> Result<PublicCatalog, CommandError> {
    let mut providers = Vec::new();
    for provider in &catalog.providers {
        let normalized = normalize_base_url(&provider.base_url)?;
        providers.push(PublicProvider {
            id: provider.id.clone(),
            name: provider.name.clone(),
            base_url: provider.base_url.clone(),
            model: provider.model.clone(),
            models: normalize_models(&provider.models, &provider.model),
            has_key: resolve_secret(store, &provider.id, env_key)?.is_some(),
            local: normalized.local,
        });
    }
    Ok(PublicCatalog {
        active_id: catalog.active_id.clone(),
        providers,
        favorites: clean_refs(&catalog.favorites, &catalog.providers, 50),
        recent_models: clean_refs(&catalog.recent_models, &catalog.providers, 12),
        tts_providers: crate::tts::to_public(catalog, store)?,
        active_tts_id: catalog.active_tts_id.clone(),
        search_providers: crate::search::to_public(catalog, store)?,
        active_search_id: catalog.active_search_id.clone(),
        web_search_enabled: catalog.web_search_enabled,
    })
}

fn host_label(base_url: &str) -> String {
    Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(format_host))
        .unwrap_or_else(|| "模型".to_string())
}

pub(crate) fn contains_secret(value: &str, secret: &str) -> bool {
    !secret.is_empty() && secret.chars().count() >= 8 && value.contains(secret)
}

pub fn prepare_save(catalog: &Catalog, input: &SaveInput, new_id: &str) -> Result<PlannedSave, CommandError> {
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
    if contains_secret(&name, api_key) || contains_secret(model, api_key) || contains_secret(&base.base_url, api_key) {
        return Err(CommandError::new("不能把密钥写进配置", "bad_request"));
    }
    let requested = input.id.trim();
    let exists = catalog.providers.iter().any(|provider| provider.id == requested);
    if !requested.is_empty() && !exists {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let id = if requested.is_empty() {
        if catalog.providers.len() >= MAX_PROVIDERS {
            return Err(CommandError::new("配置太多了", "bad_request"));
        }
        if !valid_id(new_id) || catalog.providers.iter().any(|provider| provider.id == new_id) {
            return Err(CommandError::new("无法保存", "bad_request"));
        }
        new_id.to_string()
    } else {
        requested.to_string()
    };
    let existing_models: Vec<String> = catalog
        .providers
        .iter()
        .find(|p| p.id == id)
        .map(|p| p.models.clone())
        .unwrap_or_default();
    let next = Provider {
        id: id.clone(),
        name,
        base_url: base.base_url,
        model: model.to_string(),
        models: normalize_models(&existing_models, model),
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
    let recent_models = push_recent(&catalog.recent_models, &id, model);
    // 管理面板保存修改时传 activate=false，只改这一条，不切换当前使用。
    let active_id = if input.activate.unwrap_or(true) {
        id.clone()
    } else {
        catalog.active_id.clone()
    };
    Ok(PlannedSave {
        catalog: Catalog {
            active_id,
            providers,
            favorites: catalog.favorites.clone(),
            recent_models,
            ..catalog.clone()
        },
        write_key,
        created: requested.is_empty(),
    })
}

/// 新建时若没填密钥但给了 copyKeyFrom，返回来源配置已保存的密钥。
pub fn copied_secret(store: &dyn SecretStore, env_key: &str, input: &SaveInput) -> Result<Option<String>, CommandError> {
    let from = input.copy_key_from.trim();
    if !input.id.trim().is_empty() || !input.api_key.trim().is_empty() || from.is_empty() {
        return Ok(None);
    }
    resolve_secret(store, from, env_key)
}

pub fn write_secret(store: &dyn SecretStore, planned: &PlannedSave) -> Result<(), CommandError> {
    if let Some((account, secret)) = &planned.write_key {
        store
            .put(account, secret)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

pub fn rollback_secret(store: &dyn SecretStore, planned: &PlannedSave) {
    if !planned.created {
        return;
    }
    if let Some((account, _)) = &planned.write_key {
        let _ = store.remove(account);
    }
}

pub fn activate(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    let Some(found) = catalog.providers.iter().find(|provider| provider.id == id) else {
        return Err(CommandError::new("没有这个配置", "not_found"));
    };
    Ok(Catalog {
        active_id: id.to_string(),
        providers: catalog.providers.clone(),
        favorites: catalog.favorites.clone(),
        recent_models: push_recent(&catalog.recent_models, id, &found.model),
        ..catalog.clone()
    })
}

pub fn select_model(catalog: &Catalog, provider_id: &str, raw_model: &str) -> Result<Catalog, CommandError> {
    let id = provider_id.trim();
    let model = raw_model.trim();
    if model.is_empty() {
        return Err(CommandError::new("需要模型名", "bad_request"));
    }
    if char_len(model) > 128 || has_control(model) {
        return Err(CommandError::new("模型名格式不对", "bad_request"));
    }
    if !catalog.providers.iter().any(|provider| provider.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let providers: Vec<Provider> = catalog
        .providers
        .iter()
        .map(|provider| {
            if provider.id == id {
                let mut next = provider.clone();
                next.model = model.to_string();
                next.models = normalize_models(&provider.models, model);
                next
            } else {
                provider.clone()
            }
        })
        .collect();
    Ok(Catalog {
        active_id: id.to_string(),
        providers,
        favorites: catalog.favorites.clone(),
        recent_models: push_recent(&catalog.recent_models, id, model),
        ..catalog.clone()
    })
}

pub fn cache_models(catalog: &Catalog, provider_id: &str, models: &[String]) -> Catalog {
    let id = provider_id.trim();
    let providers: Vec<Provider> = catalog
        .providers
        .iter()
        .map(|provider| {
            if provider.id == id {
                let mut merged = provider.models.clone();
                merged.extend(models.iter().cloned());
                let mut next = provider.clone();
                next.models = normalize_models(&merged, &provider.model);
                next
            } else {
                provider.clone()
            }
        })
        .collect();
    Catalog {
        active_id: catalog.active_id.clone(),
        providers,
        favorites: catalog.favorites.clone(),
        recent_models: catalog.recent_models.clone(),
        ..catalog.clone()
    }
}

pub fn toggle_favorite(catalog: &Catalog, provider_id: &str, raw_model: &str) -> Result<Catalog, CommandError> {
    let id = provider_id.trim();
    let model = raw_model.trim();
    if model.is_empty() || char_len(model) > 128 || has_control(model) {
        return Err(CommandError::new("模型名格式不对", "bad_request"));
    }
    if !catalog.providers.iter().any(|provider| provider.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let exists = catalog.favorites.iter().any(|item| item.provider_id == id && item.model == model);
    let mut favorites = if exists {
        catalog
            .favorites
            .iter()
            .filter(|item| !(item.provider_id == id && item.model == model))
            .cloned()
            .collect()
    } else {
        let mut next = vec![ModelRef {
            provider_id: id.to_string(),
            model: model.to_string(),
        }];
        next.extend(catalog.favorites.iter().cloned());
        next
    };
    favorites.truncate(50);
    Ok(Catalog {
        active_id: catalog.active_id.clone(),
        providers: catalog.providers.clone(),
        favorites,
        recent_models: catalog.recent_models.clone(),
        ..catalog.clone()
    })
}

pub fn plan_delete(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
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
        providers.first().map(|provider| provider.id.clone()).unwrap_or_default()
    } else {
        catalog.active_id.clone()
    };
    let favorites = catalog.favorites.iter().filter(|item| item.provider_id != id).cloned().collect();
    let recent_models = catalog.recent_models.iter().filter(|item| item.provider_id != id).cloned().collect();
    Ok(Catalog {
        active_id,
        providers,
        favorites,
        recent_models,
        ..catalog.clone()
    })
}

/// 配置落盘后再调用；失败时由调用方决定是否忽略。
pub fn remove_provider_secrets(store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
    for account in accounts_for(id) {
        store
            .remove(&account)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

#[cfg(test)]
pub fn delete_provider(catalog: &Catalog, store: &dyn SecretStore, id: &str) -> Result<Catalog, CommandError> {
    // 单元测试：钥匙串失败则整笔失败、配置不变。
    let next = plan_delete(catalog, id)?;
    remove_provider_secrets(store, id)?;
    Ok(next)
}

pub fn clear_provider_key(catalog: &Catalog, store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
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

fn extract_context_window(item: &serde_json::Value) -> Option<u32> {
    const KEYS: &[&str] = &[
        "context_length",
        "max_context_length",
        "context_window",
        "input_token_limit",
        "max_input_tokens",
    ];
    let read_num = |obj: &serde_json::Value| -> Option<u32> {
        for key in KEYS {
            if let Some(n) = obj.get(*key).and_then(serde_json::Value::as_u64) {
                if (1024..=10_000_000).contains(&n) {
                    return Some(n as u32);
                }
            }
        }
        None
    };
    read_num(item)
        .or_else(|| item.get("top_provider").and_then(read_num))
        .or_else(|| item.get("limits").and_then(read_num))
}

pub fn parse_models_with_context(
    body: &str,
    key: &str,
) -> Result<(Vec<String>, std::collections::BTreeMap<String, u32>), ()> {
    let payload: serde_json::Value = serde_json::from_str(body).map_err(|_| ())?;
    let Some(data) = payload.get("data").and_then(serde_json::Value::as_array) else {
        return Err(());
    };
    let mut ids = Vec::new();
    let mut context_windows = std::collections::BTreeMap::new();
    for item in data {
        let id = if let Some(text) = item.as_str() {
            text
        } else {
            item.get("id").and_then(serde_json::Value::as_str).unwrap_or("")
        };
        let trimmed = id.trim();
        if accept_model_id(trimmed, key) {
            ids.push(trimmed.to_string());
            if let Some(ctx) = extract_context_window(item) {
                context_windows.insert(trimmed.to_string(), ctx);
            }
        }
    }
    ids.sort();
    ids.dedup();
    ids.truncate(200);
    Ok((ids, context_windows))
}

pub fn parse_model_ids(body: &str, key: &str) -> Result<Vec<String>, ()> {
    parse_models_with_context(body, key).map(|(ids, _)| ids)
}

pub fn interpret_models(status: NetStatus, body: &str, key: &str) -> ModelsResult {
    let fail = |message: &str| ModelsResult {
        ok: false,
        models: Vec::new(),
        context_windows: std::collections::BTreeMap::new(),
        message: message.to_string(),
    };
    match status {
        NetStatus::Timeout => fail("请求超时"),
        NetStatus::Network => fail("无法连接"),
        NetStatus::Code(code @ (401 | 403)) => fail(&format!("密钥无效 ({code})")),
        NetStatus::Code(404) => fail("不支持模型列表"),
        NetStatus::Code(code) if !(200..300).contains(&code) => fail(&format!("获取失败 ({code})")),
        NetStatus::Code(_) => match parse_models_with_context(body, key) {
            Ok((models, context_windows)) => ModelsResult {
                ok: true,
                models,
                context_windows,
                message: String::new(),
            },
            Err(()) => fail("无法解析模型列表"),
        },
    }
}

pub fn interpret_test(status: NetStatus) -> TestResult {
    match status {
        NetStatus::Timeout => TestResult { ok: false, message: "请求超时".to_string() },
        NetStatus::Network => TestResult { ok: false, message: "无法连接".to_string() },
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
        "apikey" | "api_key" | "apisecret" | "secret" | "token" | "password" | "authorization" | "bearer" | "key"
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
        serde_json::Value::Array(items) => items.iter_mut().fold(false, |changed, item| changed | strip_sensitive(item)),
        _ => false,
    }
}

pub fn parse_catalog(text: &str) -> Result<(Catalog, bool), ()> {
    let mut value: serde_json::Value = serde_json::from_str(text).map_err(|_| ())?;
    let stripped = strip_sensitive(&mut value);
    let (tts_providers, active_tts_id) = crate::tts::parse_tts(&value);
    let (web_search_enabled, search_providers, active_search_id) = crate::search::parse_search(&value);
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
                favorites: Vec::new(),
                recent_models: Vec::new(),
                tts_providers,
                active_tts_id,
                web_search_enabled,
                search_providers,
                active_search_id,
            },
            stripped,
        ));
    }
    let mut providers = Vec::new();
    for item in items {
        let Some(record) = item.as_object() else { continue };
        let id = record.get("id").and_then(serde_json::Value::as_str).unwrap_or("").trim();
        let name = record.get("name").and_then(serde_json::Value::as_str).unwrap_or("").trim();
        let base = record.get("baseUrl").and_then(serde_json::Value::as_str).unwrap_or("");
        let model = record.get("model").and_then(serde_json::Value::as_str).unwrap_or("").trim();
        if !valid_id(id) || name.is_empty() || char_len(name) > 40 || char_len(model) > 128 {
            continue;
        }
        if has_control(name) || has_control(model) {
            continue;
        }
        let Ok(normalized) = normalize_base_url(base) else { continue };
        let raw_models: Vec<String> = record
            .get("models")
            .and_then(serde_json::Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        providers.push(Provider {
            id: id.to_string(),
            name: name.to_string(),
            base_url: normalized.base_url,
            model: model.to_string(),
            models: normalize_models(&raw_models, model),
        });
        if providers.len() >= MAX_PROVIDERS {
            break;
        }
    }
    if providers.is_empty() {
        return Err(());
    }
    // 空 activeId 表示「未选择」，不要回落到第一项（出厂第一项是 DeepSeek）。
    let active_id = if active_id.is_empty() || providers.iter().any(|provider| provider.id == active_id) {
        active_id
    } else {
        providers[0].id.clone()
    };
    let parse_refs = |key: &str, cap: usize| -> Vec<ModelRef> {
        let raw: Vec<ModelRef> = value
            .get(key)
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let pid = item.get("providerId").and_then(serde_json::Value::as_str)?;
                        let m = item.get("model").and_then(serde_json::Value::as_str)?;
                        Some(ModelRef {
                            provider_id: pid.to_string(),
                            model: m.to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        clean_refs(&raw, &providers, cap)
    };
    let favorites = parse_refs("favorites", 50);
    let recent_models = parse_refs("recentModels", 12);
    Ok((
        Catalog {
            active_id,
            providers,
            favorites,
            recent_models,
            tts_providers,
            active_tts_id,
            web_search_enabled,
            search_providers,
            active_search_id,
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
    favorites: &'a [ModelRef],
    recent_models: &'a [ModelRef],
    tts_providers: &'a [crate::tts::TtsProvider],
    active_tts_id: &'a str,
    web_search_enabled: bool,
    search_providers: &'a [crate::search::SearchProvider],
    active_search_id: &'a str,
}

pub fn catalog_json(catalog: &Catalog) -> Result<String, CommandError> {
    serde_json::to_string(&StoredCatalog {
        version: 1,
        active_id: &catalog.active_id,
        providers: &catalog.providers,
        favorites: &catalog.favorites,
        recent_models: &catalog.recent_models,
        tts_providers: &catalog.tts_providers,
        active_tts_id: &catalog.active_tts_id,
        web_search_enabled: catalog.web_search_enabled,
        search_providers: &catalog.search_providers,
        active_search_id: &catalog.active_search_id,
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
    }

    impl MemoryStore {
        fn new() -> Self {
            Self {
                map: Mutex::new(BTreeMap::new()),
                fail_remove: Mutex::new(false),
            }
        }

        fn insert(&self, account: &str, secret: &str) {
            self.map.lock().expect("lock").insert(account.to_string(), secret.to_string());
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, account: &str) -> Result<Option<String>, ()> {
            Ok(self.map.lock().expect("lock").get(account).cloned())
        }

        fn put(&self, account: &str, secret: &str) -> Result<(), ()> {
            self.insert(account, secret);
            Ok(())
        }

        fn remove(&self, account: &str) -> Result<(), ()> {
            if *self.fail_remove.lock().expect("lock") {
                return Err(());
            }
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
            ("https://api.deepseek.com/v1/chat/completions", expected, false),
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
            assert!(!normalized.chat_url.split("://").nth(1).unwrap_or("").contains("//"));
            assert_eq!(normalized.local, local);
        }
        let openrouter = normalize_base_url("https://openrouter.ai/api/v1/").expect("openrouter");
        assert_eq!(openrouter.base_url, "https://openrouter.ai/api/v1");
        assert!(!openrouter.thinking);
        assert!(normalize_base_url("https://api.deepseek.com").expect("think").thinking);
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
        for input in ["ftp://example.com/v1", "file:///tmp/x", "javascript:alert(1)", "http://", "not a url", ""] {
            let error = normalize_base_url(input).expect_err(input);
            let json = serde_json::to_string(&error).expect("json");
            assert!(!json.contains("sk-"));
        }
        let error = normalize_base_url(&format!("https://user:{SECRET}@example.com/v1")).expect_err("credential");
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
        assert_eq!(resolve_secret(&empty, "pabc", ENV_KEY).expect("other"), None);

        store.insert(&account_for(PRESET_ID), SECRET);
        assert_eq!(resolve_secret(&store, PRESET_ID, ENV_KEY).expect("own").as_deref(), Some(SECRET));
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
            ..Default::default()
            },
            "p1111111111111111",
        )
        .expect("save");
        assert_eq!(created.catalog.active_id, "p1111111111111111");
        assert_eq!(created.write_key.as_ref().map(|(account, _)| account.as_str()), Some("provider:p1111111111111111"));
        assert!(catalog_json(&created.catalog).expect("json").contains("硅基流动"));
        assert!(!catalog_json(&created.catalog).expect("json").contains(SECRET));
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
            ..Default::default()
            },
            "",
        )
        .expect("keep");
        assert!(kept.write_key.is_none());
        assert_eq!(store.get("provider:p1111111111111111").expect("get").as_deref(), Some(SECRET));
        let replaced = prepare_save(
            &kept.catalog,
            &SaveInput {
                id: "p1111111111111111".to_string(),
                name: "硅基流动".to_string(),
                base_url: "https://api.siliconflow.cn/v1".to_string(),
                model: "new-model".to_string(),
                api_key: "sk-replaced-secret-value".to_string(),
            ..Default::default()
            },
            "",
        )
        .expect("replace");
        write_secret(&store, &replaced).expect("overwrite");
        assert_eq!(
            store.get("provider:p1111111111111111").expect("get").as_deref(),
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
            ..Default::default()
            },
            "plocal000000000001",
        )
        .expect("local");
        assert!(local.write_key.is_none());
        assert!(to_public(&local.catalog, &MemoryStore::new(), "").expect("local view").providers.iter().any(|provider| provider.local));
    }

    #[test]
    fn delete_removes_the_keyring_entries_and_failure_keeps_them() {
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
            ..Default::default()
            },
            "p1111111111111111",
        )
        .expect("catalog")
        .catalog;
        let removed = delete_provider(&catalog, &store, "p1111111111111111").expect("delete");
        assert!(store.get(&account_for("p1111111111111111")).expect("get").is_none());
        assert!(!removed.providers.iter().any(|provider| provider.id == "p1111111111111111"));
        delete_provider(&removed, &store, PRESET_ID).expect("missing secret is fine");

        let preset = MemoryStore::new();
        preset.insert(&account_for(PRESET_ID), SECRET);
        preset.insert(LEGACY_ACCOUNT, LEGACY);
        let deleted = delete_provider(&default_catalog(), &preset, PRESET_ID).expect("preset");
        assert!(preset.get(&account_for(PRESET_ID)).expect("own").is_none());
        assert!(preset.get(LEGACY_ACCOUNT).expect("legacy").is_none());
        assert!(!deleted.providers.iter().any(|provider| provider.id == PRESET_ID));
        assert_eq!(deleted.providers.len(), default_catalog().providers.len() - 1);
        assert_eq!(deleted.active_id, "");

        let failing = MemoryStore::new();
        failing.insert(&account_for(PRESET_ID), SECRET);
        *failing.fail_remove.lock().expect("lock") = true;
        let error = delete_provider(&default_catalog(), &failing, PRESET_ID).expect_err("fail");
        assert_eq!(error.to_string(), "钥匙串不可用");
        assert!(!serde_json::to_string(&error).expect("json").contains(SECRET));
        assert_eq!(failing.get(&account_for(PRESET_ID)).expect("kept").as_deref(), Some(SECRET));

        let clearing = MemoryStore::new();
        clearing.insert(&account_for(PRESET_ID), SECRET);
        clearing.insert(LEGACY_ACCOUNT, LEGACY);
        clear_provider_key(&default_catalog(), &clearing, PRESET_ID).expect("clear");
        assert!(clearing.get(&account_for(PRESET_ID)).expect("cleared").is_none());
        assert!(clearing.get(LEGACY_ACCOUNT).expect("legacy cleared").is_none());
        let factory = default_catalog();
        assert_eq!(factory.active_id, "");
        let ids: Vec<&str> = factory.providers.iter().map(|provider| provider.id.as_str()).collect();
        assert_eq!(ids, ["deepseek", "openai", "openrouter", "siliconflow"]);
        let bases: Vec<&str> = factory.providers.iter().map(|provider| provider.base_url.as_str()).collect();
        assert_eq!(
            bases,
            [
                "https://api.deepseek.com/v1",
                "https://api.openai.com/v1",
                "https://openrouter.ai/api/v1",
                "https://api.siliconflow.cn/v1",
            ]
        );
        let view = to_public(&factory, &MemoryStore::new(), "").expect("factory view");
        assert!(view.providers.iter().all(|provider| !provider.has_key));
        let env_view = to_public(&factory, &MemoryStore::new(), ENV_KEY).expect("factory env view");
        for provider in &env_view.providers {
            assert_eq!(provider.has_key, provider.id == PRESET_ID, "env only backs up deepseek");
        }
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
        let bad = interpret_models(NetStatus::Code(200), &format!("{{\"data\":{SECRET}}}"), SECRET);
        assert_eq!(bad.message, "无法解析模型列表");
        assert_hidden(&bad, SECRET);
        assert_eq!(interpret_test(NetStatus::Code(200)).message, "连接正常");
        assert_eq!(interpret_test(NetStatus::Code(401)).message, "密钥无效 (401)");
        assert_eq!(interpret_test(NetStatus::Code(404)).message, "模型不存在 (404)");
        assert_eq!(interpret_test(NetStatus::Network).message, "无法连接");
        assert!(!interpret_test(NetStatus::Code(500)).message.contains(SECRET));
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

    #[test]
    fn select_model_and_favorites_persist_without_leaking_secrets() {
        let store = MemoryStore::new();
        store.put(&account_for("openai"), "sk-top-secret-key-999").unwrap();
        let catalog = default_catalog();
        let cached = cache_models(&catalog, "openai", &["gpt-4o".to_string(), "gpt-4.1".to_string()]);
        let selected = select_model(&cached, "openai", "gpt-4.1").unwrap();
        assert_eq!(selected.active_id, "openai");
        assert_eq!(selected.providers.iter().find(|p| p.id == "openai").unwrap().model, "gpt-4.1");
        assert_eq!(selected.recent_models[0], ModelRef { provider_id: "openai".to_string(), model: "gpt-4.1".to_string() });

        let fav = toggle_favorite(&selected, "openai", "gpt-4.1").unwrap();
        assert_eq!(fav.favorites.len(), 1);
        let json = catalog_json(&fav).unwrap();
        assert!(!json.contains("sk-top-secret-key-999"));
        let (reloaded, _) = parse_catalog(&json).unwrap();
        assert_eq!(reloaded.active_id, "openai");
        assert_eq!(reloaded.favorites.len(), 1);
        assert_eq!(reloaded.recent_models.len(), 1);
        let pub_view = to_public(&reloaded, &store, "").unwrap();
        let serialized = serde_json::to_string(&pub_view).unwrap();
        assert!(!serialized.contains("sk-top-secret-key-999"));
    }

    #[test]
    fn store_and_load_catalog_round_trip_on_disk() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("awb-providers-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("providers.json");

        let mut catalog = default_catalog();
        catalog.providers.push(Provider {
            id: "mock-llm".to_string(),
            name: "Mock LLM".to_string(),
            base_url: "http://127.0.0.1:9999/v1".to_string(),
            model: "mock-chat".to_string(),
            models: vec!["mock-chat".to_string()],
        });
        catalog.active_id = "mock-llm".to_string();
        catalog.tts_providers.push(crate::tts::TtsProvider {
            id: "mock-tts".to_string(),
            name: "Mock TTS".to_string(),
            base_url: "http://127.0.0.1:9999/v1".to_string(),
            model: "mock-tts".to_string(),
            voice: "alloy".to_string(),
            speed: 1.0,
            response_format: "wav".to_string(),
        });
        catalog.active_tts_id = "mock-tts".to_string();

        store_catalog(&path, &catalog).expect("store_catalog must persist providers.json");
        assert!(path.is_file(), "providers.json should exist on disk");

        let reloaded = load_catalog(&path);
        assert_eq!(reloaded.active_id, "mock-llm");
        assert!(reloaded.providers.iter().any(|p| p.id == "mock-llm" && p.name == "Mock LLM"));
        assert_eq!(reloaded.active_tts_id, "mock-tts");
        assert!(reloaded.tts_providers.iter().any(|p| p.id == "mock-tts" && p.name == "Mock TTS"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
