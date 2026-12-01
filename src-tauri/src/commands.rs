use std::path::PathBuf;
use std::sync::Mutex;

use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::deepseek::{self, complete};
use crate::error::CommandError;
use crate::harness::{self, HarnessOutcome};
use crate::keystore::KeyringStore;
use crate::project_store::{self, autosave_path};
use crate::providers::{self, ModelsResult, ProbeInput, PublicCatalog, SaveInput, TestResult};
use crate::skills::{self, SkillCatalog, SkillsDir};

pub struct Session {
    current_file: Mutex<Option<PathBuf>>,
    pending_file: Mutex<Option<PathBuf>>,
    providers: Mutex<()>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            current_file: Mutex::new(None),
            pending_file: Mutex::new(None),
            providers: Mutex::new(()),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn env_key() -> String {
    for name in ["DEEPSEEK_API_KEY", "AWB_VISION_API_KEY"] {
        if let Ok(value) = std::env::var(name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn provider_path(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    Ok(app_dir(app)?.join("providers.json"))
}

fn load_providers(app: &tauri::AppHandle) -> Result<(PathBuf, providers::Catalog), CommandError> {
    let path = provider_path(app)?;
    let catalog = providers::load_catalog(&path);
    Ok((path, catalog))
}

fn publish(catalog: &providers::Catalog) -> Result<PublicCatalog, CommandError> {
    providers::to_public(catalog, &KeyringStore, &env_key())
}

#[tauri::command]
pub fn list_providers(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (_path, catalog) = load_providers(&app)?;
    publish(&catalog)
}

#[tauri::command]
pub fn save_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: SaveInput,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let planned = providers::prepare_save(&catalog, &input, &providers::new_id())?;
    providers::commit_save(&path, &KeyringStore, &planned)?;
    publish(&planned.catalog)
}

#[tauri::command]
pub fn activate_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = providers::activate(&catalog, id.trim())?;
    providers::store_catalog(&path, &next)?;
    publish(&next)
}

#[tauri::command]
pub fn delete_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = providers::commit_delete(&path, &KeyringStore, &catalog, id.trim())?;
    publish(&next)
}

#[tauri::command]
pub fn clear_provider_key(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    providers::clear_provider_key(&catalog, &KeyringStore, id.trim())?;
    providers::store_catalog(&path, &catalog)?;
    publish(&catalog)
}

fn probe_ready(prepared: &providers::PreparedProbe) -> Option<String> {
    if prepared.model.is_empty() {
        return Some("需要模型".to_string());
    }
    if prepared.key.is_empty() && !prepared.normalized.local {
        return Some("需要密钥".to_string());
    }
    None
}

#[tauri::command]
pub async fn list_models(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: ProbeInput,
) -> Result<ModelsResult, CommandError> {
    let prepared = {
        let _guard = lock(&session.providers);
        let (_path, catalog) = load_providers(&app)?;
        providers::prepare_probe(&catalog, &KeyringStore, &env_key(), &input)?
    };
    if prepared.key.is_empty() && !prepared.normalized.local {
        return Ok(ModelsResult {
            ok: false,
            models: Vec::new(),
            message: "需要密钥".to_string(),
        });
    }
    Ok(deepseek::fetch_models(&prepared.normalized, &prepared.key).await)
}

#[tauri::command]
pub async fn test_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: ProbeInput,
) -> Result<TestResult, CommandError> {
    let prepared = {
        let _guard = lock(&session.providers);
        let (_path, catalog) = load_providers(&app)?;
        providers::prepare_probe(&catalog, &KeyringStore, &env_key(), &input)?
    };
    if let Some(message) = probe_ready(&prepared) {
        return Ok(TestResult { ok: false, message });
    }
    Ok(deepseek::test_connection(&prepared.normalized, &prepared.model, &prepared.key).await)
}

#[tauri::command]
pub async fn generate(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    request: harness::GenerateBody,
) -> Result<HarnessOutcome, CommandError> {
    let input = harness::parse_body(request)?;
    let (key, chat_url, model, thinking) = {
        let _guard = lock(&session.providers);
        let (_path, catalog) = load_providers(&app)?;
        let provider = catalog
            .providers
            .iter()
            .find(|provider| provider.id == catalog.active_id)
            .ok_or_else(|| CommandError::new("未配置模型", "missing_api_key"))?;
        if provider.model.trim().is_empty() {
            return Err(CommandError::new("未配置模型", "missing_api_key"));
        }
        let normalized = providers::normalize_base_url(&provider.base_url)?;
        let key =
            providers::resolve_secret(&KeyringStore, &provider.id, &env_key())?.unwrap_or_default();
        if key.is_empty() && !normalized.local {
            return Err(CommandError::new("未配置 API", "missing_api_key"));
        }
        (
            key,
            normalized.chat_url,
            provider.model.clone(),
            normalized.thinking,
        )
    };
    let builtin = skills::builtin_skills_dir(&app);
    let user = skills::user_skills_dir(&app)?;
    let loaded = skills::load_skill_texts(&builtin, Some(&user), input.skills())
        .map_err(|message| CommandError::new(message, "bad_request"))?;
    harness::run_harness(&input, &loaded, move |messages| {
        let messages = messages.to_vec();
        let key = key.clone();
        let chat_url = chat_url.clone();
        let model = model.clone();
        async move { complete(&chat_url, &model, &key, thinking, &messages).await }
    })
    .await
}

#[tauri::command]
pub fn list_skills(app: tauri::AppHandle) -> Result<SkillCatalog, CommandError> {
    let user = skills::user_skills_dir(&app)?;
    Ok(skills::list_skills(
        &skills::builtin_skills_dir(&app),
        Some(&user),
    ))
}

#[tauri::command]
pub fn skills_dir(app: tauri::AppHandle) -> Result<SkillsDir, CommandError> {
    skills::ensure_user_skills_dir(&app)
}

fn app_dir(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_data_dir()
        .map_err(|_| CommandError::new("无法保存", "io"))
}

fn ensure_json(content: &str) -> Result<(), CommandError> {
    if content.len() > project_store::MAX_PROJECT_BYTES {
        return Err(CommandError::new("无法保存", "too_large"));
    }
    project_store::parse_project_json(content)
        .map_err(|_| CommandError::new("无法保存", "bad_project"))
}

fn file_path(file: FilePath, message: &str) -> Result<PathBuf, CommandError> {
    file.into_path()
        .map_err(|_| CommandError::new(message, "io"))
}

fn pick_open(app: &tauri::AppHandle) -> Option<FilePath> {
    let window = app.get_webview_window("main");
    let mut builder = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_title("打开");
    if let Some(window) = window.as_ref() {
        builder = builder.set_parent(window);
    }
    builder.blocking_pick_file()
}

fn pick_save(app: &tauri::AppHandle) -> Option<FilePath> {
    let window = app.get_webview_window("main");
    let mut builder = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_file_name("project.json")
        .set_title("另存为");
    if let Some(window) = window.as_ref() {
        builder = builder.set_parent(window);
    }
    builder.blocking_save_file()
}

#[tauri::command]
pub fn load_autosave(app: tauri::AppHandle) -> Result<Option<String>, CommandError> {
    let path = autosave_path(&app_dir(&app)?);
    project_store::read_optional(&path).map_err(|_| CommandError::new("无法读取", "io"))
}

#[tauri::command]
pub fn autosave_project(app: tauri::AppHandle, content: String) -> Result<(), CommandError> {
    ensure_json(&content)?;
    let path = autosave_path(&app_dir(&app)?);
    project_store::write_json_atomic(&path, &content)
        .map_err(|_| CommandError::new("无法保存", "io"))
}

#[tauri::command]
pub fn clear_autosave(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<(), CommandError> {
    let path = autosave_path(&app_dir(&app)?);
    project_store::remove_file_if_exists(&path).map_err(|_| CommandError::new("无法保存", "io"))?;
    *lock(&session.current_file) = None;
    *lock(&session.pending_file) = None;
    Ok(())
}

#[tauri::command]
pub fn open_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<Option<String>, CommandError> {
    let Some(file) = pick_open(&app) else {
        return Ok(None);
    };
    let path = file_path(file, "无法打开")?;
    let text = project_store::read_text(&path).map_err(|_| CommandError::new("无法打开", "io"))?;
    if text.len() > project_store::MAX_PROJECT_BYTES
        || project_store::parse_project_json(&text).is_err()
    {
        return Err(CommandError::new("无法打开", "bad_project"));
    }
    *lock(&session.pending_file) = Some(path);
    Ok(Some(text))
}

#[tauri::command]
pub fn accept_opened(session: tauri::State<'_, Session>) -> Result<(), CommandError> {
    let pending = lock(&session.pending_file).take();
    let Some(path) = pending else {
        return Err(CommandError::new("无法打开", "io"));
    };
    *lock(&session.current_file) = Some(path);
    Ok(())
}

#[tauri::command]
pub fn discard_opened(session: tauri::State<'_, Session>) {
    *lock(&session.pending_file) = None;
}

fn write_chosen(session: &Session, path: PathBuf, content: &str) -> Result<(), CommandError> {
    project_store::write_json_atomic(&path, content)
        .map_err(|_| CommandError::new("无法保存", "io"))?;
    *lock(&session.current_file) = Some(path);
    Ok(())
}

#[tauri::command]
pub fn save_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<bool, CommandError> {
    ensure_json(&content)?;
    if let Some(path) = lock(&session.current_file).clone() {
        write_chosen(&session, path, &content)?;
        return Ok(true);
    }
    save_with_dialog(&app, &session, &content)
}

#[tauri::command]
pub fn save_project_as(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<bool, CommandError> {
    ensure_json(&content)?;
    save_with_dialog(&app, &session, &content)
}

fn save_with_dialog(
    app: &tauri::AppHandle,
    session: &Session,
    content: &str,
) -> Result<bool, CommandError> {
    let Some(file) = pick_save(app) else {
        return Ok(false);
    };
    write_chosen(session, file_path(file, "无法保存")?, content)?;
    Ok(true)
}
