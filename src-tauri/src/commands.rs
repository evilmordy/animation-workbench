use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::deepseek::{self, complete_until};
use crate::error::CommandError;
use crate::harness::{self};
use crate::keystore::KeyringStore;
use crate::mp4::Mp4Manager;
use crate::project_store::{self, autosave_path};
use crate::providers::{self, ModelsResult, ProbeInput, PublicCatalog, SaveInput, TestResult};
use crate::skills::{self, SkillCatalog, SkillsDir};

const PROJECT_FILE: &str = "project.json";
const EXPORT_FILE: &str = "film.html";
const EXPORT_MP4_FILE: &str = "film.mp4";
const EXPORT_SRT_FILE: &str = "subtitles.srt";
const MAX_ASSET_BYTES: u64 = 4_194_304;
const EMPTY_PROJECT: &str = r#"{"version":2,"durationMs":12000,"prompt":"","code":"","cues":[],"breakpoints":[],"clips":[],"skills":[]}"#;

pub struct Session {
    current_file: Mutex<Option<PathBuf>>,
    pending_file: Mutex<Option<PathBuf>>,
    workspace_dir: Mutex<Option<PathBuf>>,
    pending_workspace: Mutex<Option<PathBuf>>,
    providers: Mutex<()>,
    /// 桌面端生成取消标志。true 时 complete_until 提前返回「已取消」。
    generate_cancel: Arc<AtomicBool>,
    /// 原生模态文件/目录选择框互斥锁，避免并发弹窗在 Linux GTK3 下重入卡死。
    dialog_open: AtomicBool,
    mp4: Arc<Mutex<Mp4Manager>>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            current_file: Mutex::new(None),
            pending_file: Mutex::new(None),
            workspace_dir: Mutex::new(None),
            pending_workspace: Mutex::new(None),
            providers: Mutex::new(()),
            generate_cancel: Arc::new(AtomicBool::new(false)),
            dialog_open: AtomicBool::new(false),
            mp4: Arc::new(Mutex::new(Mp4Manager::default())),
        }
    }
}

struct DialogGuard<'a>(&'a AtomicBool);

impl Drop for DialogGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn acquire_dialog(session: &Session) -> Option<DialogGuard<'_>> {
    session
        .dialog_open
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .ok()
        .map(|_| DialogGuard(&session.dialog_open))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub path: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreWorkspace {
    pub content: String,
    pub path: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspace {
    pub path: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFile {
    pub path: String,
    pub kind: String,
    pub text: Option<String>,
    pub base64: Option<String>,
    pub mime: Option<String>,
    pub size_bytes: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub file_kind: Option<String>,
    pub size_bytes: Option<u64>,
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
pub fn list_providers(app: tauri::AppHandle, session: tauri::State<'_, Session>) -> Result<PublicCatalog, CommandError> {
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
    let mut input = input;
    if let Some(key) = providers::copied_secret(&KeyringStore, &env_key(), &input)? {
        input.api_key = key;
    }
    let planned = providers::prepare_save(&catalog, &input, &providers::new_id())?;
    // 先写钥匙再写配置；新建失败时回滚刚写入的钥匙。
    providers::write_secret(&KeyringStore, &planned)?;
    if let Err(error) = providers::store_catalog(&path, &planned.catalog) {
        providers::rollback_secret(&KeyringStore, &planned);
        return Err(error);
    }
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
pub fn select_model(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    provider_id: String,
    model: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = providers::select_model(&catalog, provider_id.trim(), model.trim())?;
    providers::store_catalog(&path, &next)?;
    publish(&next)
}

#[tauri::command]
pub fn toggle_favorite_model(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    provider_id: String,
    model: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = providers::toggle_favorite(&catalog, provider_id.trim(), model.trim())?;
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
    let id = id.trim();
    let next = providers::plan_delete(&catalog, id)?;
    // 先落盘删配置，再删钥匙。
    providers::store_catalog(&path, &next)?;
    let _ = providers::remove_provider_secrets(&KeyringStore, id);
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
            context_windows: std::collections::BTreeMap::new(),
            message: "需要密钥".to_string(),
        });
    }
    let result = deepseek::fetch_models(&prepared.normalized, &prepared.key).await;
    if result.ok && !input.id.trim().is_empty() {
        let _guard = lock(&session.providers);
        if let Ok((path, catalog)) = load_providers(&app) {
            let next = providers::cache_models(&catalog, input.id.trim(), &result.models);
            let _ = providers::store_catalog(&path, &next);
        }
    }
    Ok(result)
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
pub fn save_tts_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::tts::TtsSaveInput,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let mut input = input;
    if let Some(key) = crate::tts::copied_key(&KeyringStore, &input)? {
        input.api_key = key;
    }
    let planned = crate::tts::prepare_save(&catalog, &input, &crate::tts::new_tts_id())?;
    crate::tts::write_secret(&KeyringStore, &planned)?;
    if let Err(error) = providers::store_catalog(&path, &planned.catalog) {
        crate::tts::rollback_secret(&KeyringStore, &planned);
        return Err(error);
    }
    publish(&planned.catalog)
}

#[tauri::command]
pub fn activate_tts_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = crate::tts::activate(&catalog, &id)?;
    providers::store_catalog(&path, &next)?;
    publish(&next)
}

#[tauri::command]
pub fn delete_tts_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let id = id.trim();
    let next = crate::tts::plan_delete(&catalog, id)?;
    // 先落盘删配置，再删钥匙。
    providers::store_catalog(&path, &next)?;
    let _ = crate::tts::remove_secret(&KeyringStore, id);
    publish(&next)
}

#[tauri::command]
pub fn clear_tts_key(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (_path, catalog) = load_providers(&app)?;
    crate::tts::clear_key(&catalog, &KeyringStore, id.trim())?;
    publish(&catalog)
}

#[tauri::command]
pub async fn test_tts_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::tts::TtsTestInput,
) -> Result<crate::tts::TtsTestResult, CommandError> {
    let prepared = {
        let _guard = lock(&session.providers);
        let (_path, catalog) = load_providers(&app)?;
        match crate::tts::prepare_test(&catalog, &KeyringStore, &input) {
            Ok(prepared) => prepared,
            Err(error) => return Ok(crate::tts::fail_result(error.to_string(), 0)),
        }
    };
    Ok(crate::tts::synthesize(&prepared).await)
}

#[tauri::command]
pub async fn synthesize_tts(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::tts::TtsSynthesizeInput,
) -> Result<crate::tts::TtsSynthesizeResult, CommandError> {
    let prepared = {
        let _guard = lock(&session.providers);
        let (_path, catalog) = load_providers(&app)?;
        crate::tts::prepare_synthesize(&catalog, &KeyringStore, &input)?
    };
    let result = crate::tts::synthesize(&prepared).await;
    crate::tts::into_synthesize_result(result, &prepared.format)
}

#[tauri::command]
pub fn save_search_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::search::SearchSaveInput,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let mut input = input;
    if let Some(key) = crate::search::copied_key(&KeyringStore, &input)? {
        input.api_key = key;
    }
    let planned = crate::search::prepare_save(&catalog, &input, &crate::search::new_search_id())?;
    crate::search::write_secret(&KeyringStore, &planned)?;
    if let Err(error) = providers::store_catalog(&path, &planned.catalog) {
        crate::search::rollback_secret(&KeyringStore, &planned);
        return Err(error);
    }
    publish(&planned.catalog)
}

#[tauri::command]
pub fn activate_search_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = crate::search::activate(&catalog, &id)?;
    providers::store_catalog(&path, &next)?;
    publish(&next)
}

#[tauri::command]
pub fn delete_search_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let id = id.trim();
    let next = crate::search::plan_delete(&catalog, id)?;
    providers::store_catalog(&path, &next)?;
    let _ = crate::search::remove_secret(&KeyringStore, id);
    publish(&next)
}

#[tauri::command]
pub fn clear_search_key(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    id: String,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (_path, catalog) = load_providers(&app)?;
    crate::search::clear_key(&catalog, &KeyringStore, id.trim())?;
    publish(&catalog)
}

#[tauri::command]
pub fn set_web_search_enabled(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    enabled: bool,
) -> Result<PublicCatalog, CommandError> {
    let _guard = lock(&session.providers);
    let (path, catalog) = load_providers(&app)?;
    let next = crate::search::set_enabled(&catalog, enabled);
    providers::store_catalog(&path, &next)?;
    publish(&next)
}

#[tauri::command]
pub async fn test_search_provider(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::search::SearchTestInput,
) -> Result<crate::search::SearchResult, CommandError> {
    let (_, catalog) = {
        let _guard = lock(&session.providers);
        load_providers(&app)?
    };
    let plan = crate::search::plan_test(&catalog, &KeyringStore, &input);
    Ok(crate::search::run_test(plan).await)
}

#[tauri::command]
pub async fn web_search(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::search::WebSearchInput,
) -> Result<crate::search::SearchResult, CommandError> {
    let (_, catalog) = {
        let _guard = lock(&session.providers);
        load_providers(&app)?
    };
    let plan = crate::search::plan_web_search(&catalog, &KeyringStore, &input);
    Ok(crate::search::run_web_search(plan).await)
}

#[tauri::command]
pub async fn fetch_url(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: crate::search::FetchUrlInput,
) -> Result<crate::search::FetchResult, CommandError> {
    let (_, catalog) = {
        let _guard = lock(&session.providers);
        load_providers(&app)?
    };
    Ok(crate::search::fetch_url(&catalog, &input).await)
}

#[tauri::command]
pub async fn generate(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    request: serde_json::Value,
) -> Result<serde_json::Value, CommandError> {
    session.generate_cancel.store(false, Ordering::SeqCst);
    let cancel = session.generate_cancel.clone();
    let phase = request
        .get("phase")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    if phase == "turn" {
        let (messages, tools, effort, web_tools) = deepseek::parse_turn_request(&request)?;
        let (key, chat_url, model, thinking) = active_chat_target(&app, &session)?;
        let result =
            deepseek::complete_turn_until(&chat_url, &model, &key, messages, tools, web_tools, thinking, effort, &cancel).await?;
        return serde_json::to_value(result).map_err(|_| CommandError::new("生成服务内部错误。", "internal"));
    }
    let body_value = if phase == "prepare" {
        request.get("request").cloned().unwrap_or(serde_json::Value::Null)
    } else {
        request.clone()
    };
    let body: harness::GenerateBody =
        serde_json::from_value(body_value).map_err(|_| CommandError::new("请求格式不对", "bad_request"))?;
    let input = harness::parse_body(body)?;
    let (key, chat_url, model, thinking) = active_chat_target(&app, &session)?;
    let builtin = skills::builtin_skills_dir(&app);
    let user = skills::user_skills_dir(&app)?;
    let loaded = skills::load_skill_texts(&builtin, Some(&user), input.skills())
        .map_err(|message| CommandError::new(message, "bad_request"))?;
    if phase == "prepare" {
        let system = skills::compose_system_prompt(crate::prompt::system_prompt(), &loaded)
            .map_err(|message| CommandError::new(message, "bad_request"))?;
        return Ok(serde_json::json!({
            "ok": true,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": crate::prompt::build_user_content(&input) },
            ],
        }));
    }
    let outcome = harness::run_harness(&input, &loaded, move |messages| {
        let messages = messages.to_vec();
        let key = key.clone();
        let chat_url = chat_url.clone();
        let model = model.clone();
        let cancel = cancel.clone();
        async move {
            // 取消时 drop 本 future，尽量中止 HTTP；掐不断时上游仍可能跑完，前端会丢弃结果。
            complete_until(&chat_url, &model, &key, thinking, &messages, &cancel).await
        }
    })
    .await?;
    serde_json::to_value(outcome).map_err(|_| CommandError::new("生成服务内部错误。", "internal"))
}

fn active_chat_target(
    app: &tauri::AppHandle,
    session: &tauri::State<'_, Session>,
) -> Result<(String, String, String, bool), CommandError> {
    let _guard = lock(&session.providers);
    let (_path, catalog) = load_providers(app)?;
    let provider = catalog
        .providers
        .iter()
        .find(|provider| provider.id == catalog.active_id)
        .ok_or_else(|| CommandError::new("未配置模型", "missing_api_key"))?;
    if provider.model.trim().is_empty() {
        return Err(CommandError::new("未配置模型", "missing_api_key"));
    }
    let normalized = providers::normalize_base_url(&provider.base_url)?;
    let key = providers::resolve_secret(&KeyringStore, &provider.id, &env_key())?.unwrap_or_default();
    if key.is_empty() && !normalized.local {
        return Err(CommandError::new("未配置 API", "missing_api_key"));
    }
    Ok((key, normalized.chat_url, provider.model.clone(), normalized.thinking))
}

#[tauri::command]
pub fn cancel_generate(session: tauri::State<'_, Session>) {
    // 与前端「取消」语义一致：立即作废进行中的生成协作点。
    // 底层 HTTP 可能仍会跑完；迟到结果由前端 requestToken 丢弃。
    session.generate_cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn list_skills(app: tauri::AppHandle) -> Result<SkillCatalog, CommandError> {
    let user = skills::user_skills_dir(&app)?;
    Ok(skills::list_skills(&skills::builtin_skills_dir(&app), Some(&user)))
}

#[tauri::command]
pub fn read_skill(app: tauri::AppHandle, slug: String) -> Result<skills::SkillDetail, CommandError> {
    let user = skills::user_skills_dir(&app)?;
    skills::read_skill_detail(&skills::builtin_skills_dir(&app), Some(&user), slug.trim())
}

#[tauri::command]
pub fn save_skill(
    app: tauri::AppHandle,
    slug: String,
    description: String,
    body: String,
    allow_update: Option<bool>,
) -> Result<skills::SkillDetail, CommandError> {
    let user = skills::user_skills_dir(&app)?;
    skills::save_user_skill(
        &user,
        &skills::builtin_skills_dir(&app),
        &slug,
        &description,
        &body,
        allow_update.unwrap_or(false),
    )
}

#[tauri::command]
pub fn delete_skill(app: tauri::AppHandle, slug: String) -> Result<(), CommandError> {
    let user = skills::user_skills_dir(&app)?;
    skills::delete_user_skill(&user, &skills::builtin_skills_dir(&app), &slug)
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
    project_store::validate_project_json(content)
        .map_err(|message| CommandError::new(message, "bad_project"))
}

fn workspace_name(dir: &Path) -> String {
    dir.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("工作区")
        .to_string()
}

fn remember_workspace(app: &tauri::AppHandle, dir: &Path) {
    if let Ok(root) = app_dir(app) {
        let _ = project_store::write_last_workspace(&root, dir);
    }
}

fn forget_workspace(app: &tauri::AppHandle) {
    if let Ok(root) = app_dir(app) {
        let _ = project_store::clear_last_workspace(&root);
    }
}

fn file_path(file: FilePath, message: &str) -> Result<PathBuf, CommandError> {
    file.into_path()
        .map_err(|_| CommandError::new(message, "io"))
}

fn with_parent(
    app: &tauri::AppHandle,
    mut builder: tauri_plugin_dialog::FileDialogBuilder<tauri::Wry>,
) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    if let Some(window) = app.get_webview_window("main") {
        builder = builder.set_parent(&window);
    }
    builder
}

/// 非阻塞原生弹窗辅助函数：通过回调 + oneshot 挂起 async 任务，
/// 不占用 Tokio worker 线程，并由 `acquire_dialog` 保证同一时间只开一个原生模态框。
async fn pick_folder(app: &tauri::AppHandle, session: &Session, title: &str) -> Option<FilePath> {
    let _guard = acquire_dialog(session)?;
    let builder = with_parent(app, app.dialog().file().set_title(title));
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

async fn pick_file(app: &tauri::AppHandle, session: &Session, title: &str) -> Option<FilePath> {
    let _guard = acquire_dialog(session)?;
    let builder = with_parent(app, app.dialog().file().set_title(title));
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_file(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

fn safe_import_name(name: &str) -> String {
    let trimmed = name.trim().replace('\\', "/");
    let base = trimmed.rsplit('/').next().unwrap_or("").trim();
    let mut out = String::new();
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ' | '(' | ')') {
            out.push(ch);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let out = out.trim().trim_matches('.').to_string();
    if out.is_empty() || out == "." || out == ".." {
        "imported.bin".to_string()
    } else {
        out
    }
}

fn unique_import_path(root: &Path, name: &str) -> PathBuf {
    let candidate = root.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("imported");
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    for index in 2..1000 {
        let next = root.join(format!("{stem}-{index}{ext}"));
        if !next.exists() {
            return next;
        }
    }
    root.join(format!("{stem}-copy{ext}"))
}

async fn pick_save_html(app: &tauri::AppHandle, session: &Session) -> Option<FilePath> {
    let _guard = acquire_dialog(session)?;
    let builder = with_parent(
        app,
        app.dialog()
            .file()
            .add_filter("HTML", &["html"])
            .set_file_name(EXPORT_FILE)
            .set_title("导出成片"),
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

async fn pick_save_mp4(app: &tauri::AppHandle, session: &Session) -> Option<FilePath> {
    let _guard = acquire_dialog(session)?;
    let builder = with_parent(
        app,
        app.dialog()
            .file()
            .add_filter("MP4", &["mp4"])
            .set_file_name(EXPORT_MP4_FILE)
            .set_title("导出 MP4"),
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

async fn pick_save_srt(app: &tauri::AppHandle, session: &Session) -> Option<FilePath> {
    let _guard = acquire_dialog(session)?;
    let builder = with_parent(
        app,
        app.dialog()
            .file()
            .add_filter("SRT", &["srt"])
            .set_file_name(EXPORT_SRT_FILE)
            .set_title("导出字幕"),
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

fn project_path_in(dir: &Path) -> PathBuf {
    dir.join(PROJECT_FILE)
}

fn set_workspace(session: &Session, dir: PathBuf) {
    let file = project_path_in(&dir);
    *lock(&session.workspace_dir) = Some(dir);
    *lock(&session.current_file) = Some(file);
}

fn clear_workspace(session: &Session) {
    *lock(&session.workspace_dir) = None;
    *lock(&session.current_file) = None;
    *lock(&session.pending_file) = None;
    *lock(&session.pending_workspace) = None;
}

fn write_project(session: &Session, dir: PathBuf, content: &str) -> Result<(), CommandError> {
    let path = project_path_in(&dir);
    project_store::write_project_json_atomic(&path, content)
        .map_err(|_| CommandError::new("无法保存", "io"))?;
    set_workspace(session, dir);
    Ok(())
}

fn resolve_under_workspace(root: &Path, relative: &str) -> Result<PathBuf, CommandError> {
    project_store::resolve_under_root(root, relative).map_err(|message| {
        let code = if message == "无法读取" { "io" } else { "bad_path" };
        CommandError::new(message, code)
    })
}

fn asset_kind(path: &Path) -> (&'static str, Option<&'static str>) {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => ("image", Some("image/png")),
        "jpg" | "jpeg" => ("image", Some("image/jpeg")),
        "gif" => ("image", Some("image/gif")),
        "webp" => ("image", Some("image/webp")),
        "pdf" => ("pdf", Some("application/pdf")),
        "docx" => (
            "docx",
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        ),
        "svg" => ("text", Some("image/svg+xml")),
        "json" => ("json", Some("application/json")),
        "html" | "htm" => ("text", Some("text/html")),
        "css" => ("text", Some("text/css")),
        "js" | "mjs" | "cjs" => ("text", Some("text/javascript")),
        "ts" | "tsx" | "jsx" => ("text", Some("text/typescript")),
        "md" | "markdown" | "txt" | "csv" | "py" | "rs" | "c" | "cpp" | "h" | "hpp" | "java"
        | "go" | "yaml" | "yml" | "toml" | "xml" | "sh" | "sql" => ("text", Some("text/plain")),
        _ => ("binary", None),
    }
}


fn read_u16_be(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn read_u16_le(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn read_u32_be(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *bytes.get(at)?,
        *bytes.get(at + 1)?,
        *bytes.get(at + 2)?,
        *bytes.get(at + 3)?,
    ]))
}

fn image_dimensions(bytes: &[u8], kind: &str, mime: Option<&str>) -> (Option<u32>, Option<u32>) {
    if kind != "image" && mime != Some("image/svg+xml") {
        return (None, None);
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if let (Some(width), Some(height)) = (read_u32_be(bytes, 16), read_u32_be(bytes, 20)) {
            if width > 0 && height > 0 {
                return (Some(width), Some(height));
            }
        }
        return (None, None);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        if let (Some(width), Some(height)) = (read_u16_le(bytes, 6), read_u16_le(bytes, 8)) {
            if width > 0 && height > 0 {
                return (Some(u32::from(width)), Some(u32::from(height)));
            }
        }
        return (None, None);
    }
    if bytes.starts_with(b"RIFF") && bytes.len() >= 30 && &bytes[8..12] == b"WEBP" {
        let tag = &bytes[12..16];
        if tag == b"VP8X" {
            if bytes.len() >= 30 {
                let width = 1 + u32::from(bytes[24]) + (u32::from(bytes[25]) << 8) + (u32::from(bytes[26]) << 16);
                let height = 1 + u32::from(bytes[27]) + (u32::from(bytes[28]) << 8) + (u32::from(bytes[29]) << 16);
                if width > 0 && height > 0 {
                    return (Some(width), Some(height));
                }
            }
        } else if tag == b"VP8 " && bytes.len() >= 30 {
            if let (Some(width), Some(height)) = (read_u16_le(bytes, 26), read_u16_le(bytes, 28)) {
                let width = u32::from(width & 0x3fff);
                let height = u32::from(height & 0x3fff);
                if width > 0 && height > 0 {
                    return (Some(width), Some(height));
                }
            }
        } else if tag == b"VP8L" && bytes.len() >= 25 {
            let b0 = bytes[21];
            let b1 = bytes[22];
            let b2 = bytes[23];
            let b3 = bytes[24];
            let width = 1 + (u32::from(b0) | ((u32::from(b1) & 0x3f) << 8));
            let height = 1 + (((u32::from(b1) & 0xc0) >> 6) | (u32::from(b2) << 2) | ((u32::from(b3) & 0x0f) << 10));
            if width > 0 && height > 0 {
                return (Some(width), Some(height));
            }
        }
        return (None, None);
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        let mut i = 2usize;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if marker == 0xd9 || marker == 0xda {
                break;
            }
            if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                i += 2;
                continue;
            }
            let Some(length) = read_u16_be(bytes, i + 2) else { break };
            let len = usize::from(length);
            if len < 2 || i + 2 + len > bytes.len() {
                break;
            }
            if matches!(marker, 0xc0 | 0xc1 | 0xc2 | 0xc3 | 0xc5 | 0xc6 | 0xc7 | 0xc9 | 0xca | 0xcb | 0xcd | 0xce | 0xcf)
                && len >= 7
            {
                if let (Some(height), Some(width)) = (read_u16_be(bytes, i + 5), read_u16_be(bytes, i + 7)) {
                    if width > 0 && height > 0 {
                        return (Some(u32::from(width)), Some(u32::from(height)));
                    }
                }
                break;
            }
            i += 2 + len;
        }
    }
    (None, None)
}

fn spawn_open(path: &Path) -> Result<(), CommandError> {
    use std::process::{Command, Stdio};
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", &path.display().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| CommandError::new("无法打开", "open"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| CommandError::new("无法打开", "open"))?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| CommandError::new("无法打开", "open"))?;
        Ok(())
    }
}

pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut index = 0;
    while index < bytes.len() {
        let remain = bytes.len() - index;
        let a = bytes[index];
        let b = if remain > 1 { bytes[index + 1] } else { 0 };
        let c = if remain > 2 { bytes[index + 2] } else { 0 };
        out.push(TABLE[(a >> 2) as usize] as char);
        out.push(TABLE[(((a & 0b11) << 4) | (b >> 4)) as usize] as char);
        if remain == 1 {
            out.push('=');
            out.push('=');
        } else {
            out.push(TABLE[(((b & 0b1111) << 2) | (c >> 6)) as usize] as char);
            if remain == 2 {
                out.push('=');
            } else {
                out.push(TABLE[(c & 0b111111) as usize] as char);
            }
        }
        index += 3;
    }
    out
}

#[tauri::command]
pub fn load_autosave(app: tauri::AppHandle) -> Result<Option<String>, CommandError> {
    let path = autosave_path(&app_dir(&app)?);
    project_store::read_optional(&path).map_err(|_| CommandError::new("无法读取", "io"))
}

#[tauri::command]
pub fn autosave_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<(), CommandError> {
    ensure_json(&content)?;
    let path = autosave_path(&app_dir(&app)?);
    project_store::write_project_json_atomic(&path, &content)
        .map_err(|_| CommandError::new("无法保存", "io"))?;
    // 已打开工作区时同步写入目录内 project.json，启动恢复才能读到最新改动。
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        project_store::write_project_json_atomic(&project_path_in(&dir), &content)
            .map_err(|_| CommandError::new("无法保存到工作区", "io"))?;
        remember_workspace(&app, &dir);
    }
    Ok(())
}

#[tauri::command]
pub fn sync_workspace_outputs(
    session: tauri::State<'_, Session>,
    html: Option<String>,
    srt: Option<String>,
) -> Result<Option<project_store::WorkspaceOutputSyncStatus>, CommandError> {
    let Some(dir) = lock(&session.workspace_dir).clone() else {
        return Ok(None);
    };
    if !dir.is_dir() {
        return Ok(None);
    }
    project_store::sync_workspace_outputs_in_dir(&dir, html.as_deref(), srt.as_deref())
        .map(Some)
        .map_err(|_| CommandError::new("无法同步工作区输出", "io"))
}


#[tauri::command]
pub fn load_chat_session(session: tauri::State<'_, Session>) -> Result<Option<String>, CommandError> {
    let dir = lock(&session.workspace_dir).clone();
    let Some(dir) = dir else {
        return Ok(None);
    };
    project_store::load_chat_session_in_dir(&dir)
        .map_err(|_| CommandError::new("无法读取对话记录", "io"))
}

#[tauri::command]
pub fn save_chat_session(
    session: tauri::State<'_, Session>,
    content: Option<String>,
) -> Result<bool, CommandError> {
    let dir = lock(&session.workspace_dir).clone();
    let Some(dir) = dir else {
        return Ok(false);
    };
    project_store::save_chat_session_in_dir(&dir, content.as_deref())
        .map_err(|_| CommandError::new("无法保存对话记录", "io"))
}

#[tauri::command]
pub fn clear_autosave(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<(), CommandError> {
    let path = autosave_path(&app_dir(&app)?);
    project_store::remove_file_if_exists(&path).map_err(|_| CommandError::new("无法保存", "io"))?;
    clear_workspace(&session);
    forget_workspace(&app);
    Ok(())
}

#[tauri::command]
pub fn workspace_info(session: tauri::State<'_, Session>) -> WorkspaceInfo {
    let path = lock(&session.workspace_dir).clone();
    WorkspaceInfo {
        path: path.as_ref().map(|path| path.display().to_string()),
        name: path.as_ref().map(|path| workspace_name(path)),
    }
}

fn read_workspace_project(dir: &Path, context: &str, suffix: &str) -> Result<String, CommandError> {
    let path = project_path_in(dir);
    if !path.is_file() {
        return Ok(EMPTY_PROJECT.to_string());
    }
    let text = project_store::read_text(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::InvalidData {
            CommandError::new(format!("{context}项目文件太大{suffix}"), "too_large")
        } else {
            CommandError::new(format!("无法读取{context}项目文件{suffix}"), "io")
        }
    })?;
    if text.len() > project_store::MAX_PROJECT_BYTES {
        return Err(CommandError::new(format!("{context}项目文件太大{suffix}"), "too_large"));
    }
    project_store::validate_project_json(&text).map_err(|message| {
        CommandError::new(format!("{context}项目文件格式不对（{message}）{suffix}"), "bad_project")
    })?;
    Ok(text)
}

#[tauri::command]
pub async fn open_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<Option<String>, CommandError> {
    let Some(folder) = pick_folder(&app, &session, "打开工作区").await else {
        return Ok(None);
    };
    let dir = file_path(folder, "无法打开")?;
    if !dir.is_dir() {
        return Err(CommandError::new("所选路径不是文件夹", "bad_project"));
    }
    let path = project_path_in(&dir);
    let text = read_workspace_project(&dir, "", "")?;
    *lock(&session.pending_workspace) = Some(dir);
    *lock(&session.pending_file) = Some(path);
    Ok(Some(text))
}

#[tauri::command]
pub fn restore_last_workspace(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<Option<RestoreWorkspace>, CommandError> {
    let root = app_dir(&app)?;
    let Some(dir) = project_store::read_last_workspace(&root)
        .map_err(|_| CommandError::new("无法读取上次工作区", "io"))?
    else {
        return Ok(None);
    };
    if !dir.is_dir() {
        forget_workspace(&app);
        return Err(CommandError::new(
            format!("上次工作区已失效，已清除记忆：{}", dir.display()),
            "missing_workspace",
        ));
    }
    let text = match read_workspace_project(&dir, "上次工作区的", "，已清除记忆") {
        Ok(text) => text,
        Err(err) => {
            forget_workspace(&app);
            return Err(err);
        }
    };
    set_workspace(&session, dir.clone());
    remember_workspace(&app, &dir);
    Ok(Some(RestoreWorkspace {
        content: text,
        path: dir.display().to_string(),
        name: workspace_name(&dir),
    }))
}

#[tauri::command]
pub fn list_recent_workspaces(app: tauri::AppHandle) -> Result<Vec<RecentWorkspace>, CommandError> {
    let root = app_dir(&app)?;
    let recent = project_store::read_recent_workspaces(&root)
        .map_err(|_| CommandError::new("无法读取最近工作区", "io"))?;
    let mut out = Vec::new();
    let mut stale = Vec::new();
    for dir in recent {
        if dir.is_dir() {
            out.push(RecentWorkspace {
                path: dir.display().to_string(),
                name: workspace_name(&dir),
            });
        } else {
            stale.push(dir);
        }
    }
    for dir in stale {
        let _ = project_store::remove_recent_workspace(&root, &dir);
    }
    Ok(out)
}

#[tauri::command]
pub fn open_recent_workspace(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    path: String,
) -> Result<RestoreWorkspace, CommandError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new("工作区路径为空", "bad_request"));
    }
    let dir = PathBuf::from(trimmed);
    let root = app_dir(&app)?;
    if !dir.is_dir() {
        let _ = project_store::remove_recent_workspace(&root, &dir);
        if project_store::read_last_workspace(&root)
            .ok()
            .flatten()
            .as_ref()
            == Some(&dir)
        {
            forget_workspace(&app);
        }
        return Err(CommandError::new(
            format!("工作区已失效，已从最近列表移除：{}", dir.display()),
            "missing_workspace",
        ));
    }
    let project = project_path_in(&dir);
    let text = if project.is_file() {
        let text = match project_store::read_text(&project) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                return Err(CommandError::new("项目文件太大", "too_large"));
            }
            Err(_) => return Err(CommandError::new("无法读取项目文件", "io")),
        };
        project_store::validate_project_json(&text).map_err(|message| {
            CommandError::new(format!("项目文件格式不对：{message}"), "bad_project")
        })?;
        text
    } else {
        EMPTY_PROJECT.to_string()
    };
    set_workspace(&session, dir.clone());
    remember_workspace(&app, &dir);
    Ok(RestoreWorkspace {
        content: text,
        path: dir.display().to_string(),
        name: workspace_name(&dir),
    })
}

#[tauri::command]
pub fn accept_opened(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<(), CommandError> {
    let pending_dir = lock(&session.pending_workspace).take();
    let pending_file = lock(&session.pending_file).take();
    let Some(dir) = pending_dir else {
        return Err(CommandError::new("无法打开", "io"));
    };
    let _ = pending_file;
    set_workspace(&session, dir.clone());
    remember_workspace(&app, &dir);
    Ok(())
}

#[tauri::command]
pub fn discard_opened(session: tauri::State<'_, Session>) {
    *lock(&session.pending_file) = None;
    *lock(&session.pending_workspace) = None;
}

#[tauri::command]
pub async fn save_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<bool, CommandError> {
    ensure_json(&content)?;
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        write_project(&session, dir.clone(), &content)?;
        remember_workspace(&app, &dir);
        return Ok(true);
    }
    save_workspace_with_dialog(&app, &session, &content).await
}

#[tauri::command]
pub async fn save_project_as(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<bool, CommandError> {
    ensure_json(&content)?;
    save_workspace_with_dialog(&app, &session, &content).await
}

async fn save_workspace_with_dialog(
    app: &tauri::AppHandle,
    session: &Session,
    content: &str,
) -> Result<bool, CommandError> {
    let Some(folder) = pick_folder(app, session, "另存为工作区").await else {
        return Ok(false);
    };
    let dir = file_path(folder, "无法保存")?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|_| CommandError::new("无法保存", "io"))?;
    }
    if !dir.is_dir() {
        return Err(CommandError::new("无法保存", "io"));
    }
    write_project(session, dir.clone(), content)?;
    remember_workspace(app, &dir);
    Ok(true)
}

#[tauri::command]
pub async fn export_film_html(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<Option<String>, CommandError> {
    if content.len() > project_store::MAX_PROJECT_BYTES {
        return Err(CommandError::new("无法导出", "too_large"));
    }
    if !content.contains("<html") {
        return Err(CommandError::new("无法导出", "bad_export"));
    }
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        let path = dir.join(EXPORT_FILE);
        project_store::write_bytes_atomic(&path, content.as_bytes())
            .map_err(|_| CommandError::new("无法导出", "io"))?;
        return Ok(Some(path.display().to_string()));
    }
    let Some(file) = pick_save_html(&app, &session).await else {
        return Ok(None);
    };
    let path = file_path(file, "无法导出")?;
    project_store::write_bytes_atomic(&path, content.as_bytes())
        .map_err(|_| CommandError::new("无法导出", "io"))?;
    Ok(Some(path.display().to_string()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mp4SessionStart {
    pub session_id: String,
}

#[tauri::command]
pub async fn export_subtitles_srt(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    content: String,
) -> Result<Option<String>, CommandError> {
    if content.trim().is_empty() {
        return Err(CommandError::new("当前没有可导出的字幕。", "bad_request"));
    }
    if content.len() > project_store::MAX_PROJECT_BYTES {
        return Err(CommandError::new("导出字幕文件过大。", "too_large"));
    }
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        let path = dir.join(EXPORT_SRT_FILE);
        project_store::write_bytes_atomic(&path, content.as_bytes())
            .map_err(|_| CommandError::new("无法导出字幕", "io"))?;
        return Ok(Some(path.display().to_string()));
    }
    let Some(file) = pick_save_srt(&app, &session).await else {
        return Ok(None);
    };
    let path = file_path(file, "无法导出字幕")?;
    project_store::write_bytes_atomic(&path, content.as_bytes())
        .map_err(|_| CommandError::new("无法导出字幕", "io"))?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
pub fn write_clipboard(text: String) -> Result<(), CommandError> {
    crate::clipboard::write_text(&text)
}

#[tauri::command]
pub async fn export_mp4_start(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    fps: u32,
    width: u32,
    height: u32,
    total_frames: u32,
    segment_frames: Option<Vec<u32>>,
    format: Option<String>,
) -> Result<Option<Mp4SessionStart>, CommandError> {
    let parsed_format = crate::mp4::FrameFormat::parse(format.as_deref())?;
    let workspace_dir = lock(&session.workspace_dir).clone();
    let out_path = if let Some(dir) = workspace_dir {
        dir.join(EXPORT_MP4_FILE)
    } else {
        let Some(file) = pick_save_mp4(&app, &session).await else {
            return Ok(None);
        };
        file_path(file, "无法导出 MP4")?
    };
    let mp4 = Arc::clone(&session.mp4);
    let id = tauri::async_runtime::spawn_blocking(move || {
        lock(&mp4).start(
            out_path,
            fps,
            width,
            height,
            total_frames,
            segment_frames,
            parsed_format,
        )
    })
    .await
    .map_err(|_| CommandError::new("MP4 导出任务异常中止", "mp4_task_failed"))??;
    Ok(Some(Mp4SessionStart { session_id: id }))
}

#[tauri::command]
pub async fn export_mp4_frames(
    session: tauri::State<'_, Session>,
    session_id: String,
    segment_index: Option<usize>,
    frames: Vec<String>,
) -> Result<u32, CommandError> {
    let mp4 = Arc::clone(&session.mp4);
    tauri::async_runtime::spawn_blocking(move || {
        lock(&mp4).append_frames(&session_id, segment_index, &frames)
    })
    .await
    .map_err(|_| CommandError::new("MP4 帧写入任务异常中止", "mp4_task_failed"))?
}

#[tauri::command]
pub async fn export_mp4_finish(
    session: tauri::State<'_, Session>,
    session_id: String,
    audio_clips: Option<Vec<crate::mp4::AudioClipInput>>,
) -> Result<String, CommandError> {
    let mp4 = Arc::clone(&session.mp4);
    tauri::async_runtime::spawn_blocking(move || lock(&mp4).finish(&session_id, audio_clips))
        .await
        .map_err(|_| CommandError::new("MP4 封装任务异常中止", "mp4_task_failed"))?
}

#[tauri::command]
pub async fn export_mp4_cancel(
    session: tauri::State<'_, Session>,
    session_id: String,
) -> Result<(), CommandError> {
    let mp4 = Arc::clone(&session.mp4);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        lock(&mp4).cancel(&session_id);
    })
    .await;
    Ok(())
}

const MAX_WORKSPACE_TEXT_CHARS: usize = 24_000;
const MAX_WORKSPACE_RECURSIVE_DEPTH: usize = 4;

fn is_ignored_workspace_dir(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "target" | "dist")
}

fn collect_workspace_files_recursive(
    root: &Path,
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    out: &mut Vec<WorkspaceEntry>,
    max_entries: usize,
    include_outputs: bool,
) {
    if depth > MAX_WORKSPACE_RECURSIVE_DEPTH || out.len() >= max_entries {
        return;
    }
    let Ok(reader) = std::fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<std::fs::DirEntry> = reader.filter_map(Result::ok).collect();
    items.sort_by(|a, b| {
        a.file_name()
            .to_string_lossy()
            .to_ascii_lowercase()
            .cmp(&b.file_name().to_string_lossy().to_ascii_lowercase())
    });
    for item in items {
        if out.len() >= max_entries {
            break;
        }
        let name = item.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let child_rel = if rel_prefix.is_empty() {
            name.to_string()
        } else {
            format!("{rel_prefix}/{name}")
        };
        if file_type.is_dir() {
            if is_ignored_workspace_dir(&name)
                || (depth == 0
                    && ((name == project_store::WORKSPACE_OUTPUT_DIR && !include_outputs)
                        || name == project_store::WORKSPACE_CHAT_DIR))
            {
                continue;
            }
            if depth < MAX_WORKSPACE_RECURSIVE_DEPTH {
                collect_workspace_files_recursive(
                    root,
                    &item.path(),
                    &child_rel,
                    depth + 1,
                    out,
                    max_entries,
                    include_outputs,
                );
            }
            continue;
        }
        if !file_type.is_file() || name == PROJECT_FILE {
            continue;
        }
        let (mut file_kind, _) = asset_kind(&item.path());
        // output/subtitles.srt 在侧栏里按文本展示（默认列表仍整体排除 output/）。
        if file_kind == "binary" && include_outputs && child_rel.starts_with("output/") && name.to_ascii_lowercase().ends_with(".srt") {
            file_kind = "text";
        }
        if file_kind == "binary" {
            continue;
        }
        let size_bytes = item.metadata().ok().map(|meta| meta.len());
        out.push(WorkspaceEntry {
            path: child_rel,
            name: name.to_string(),
            kind: "file".to_string(),
            file_kind: Some(file_kind.to_string()),
            size_bytes,
        });
    }
}

pub(crate) fn read_workspace_file_in(root: &Path, relative_path: &str) -> Result<WorkspaceFile, CommandError> {
    let path = resolve_under_workspace(root, relative_path)?;
    let meta = std::fs::metadata(&path).map_err(|_| CommandError::new("无法读取", "io"))?;
    let max_bytes = crate::reference_files::MAX_REFERENCE_FILE_BYTES as u64;
    if !meta.is_file() || meta.len() > max_bytes {
        return Err(CommandError::new("文件太大或无法读取", "too_large"));
    }
    let (kind, mime) = asset_kind(&path);
    let rel = relative_path.trim().replace('\\', "/");
    if kind == "pdf" || kind == "docx" {
        let bytes = std::fs::read(&path).map_err(|_| CommandError::new("无法读取", "io"))?;
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or(&rel);
        let parsed = crate::reference_files::parse_reference_file_bytes(name, &bytes)?;
        return Ok(WorkspaceFile {
            path: rel,
            kind: parsed.kind,
            text: Some(parsed.text),
            base64: None,
            mime: mime.map(str::to_string),
            size_bytes: Some(bytes.len() as u64),
            width: None,
            height: None,
            summary: Some(parsed.summary),
            truncated: Some(parsed.truncated),
        });
    }
    if kind == "image" || kind == "binary" {
        let bytes = std::fs::read(&path).map_err(|_| CommandError::new("无法读取", "io"))?;
        let (width, height) = image_dimensions(&bytes, kind, mime);
        return Ok(WorkspaceFile {
            path: rel,
            kind: kind.to_string(),
            text: None,
            base64: Some(encode_base64(&bytes)),
            mime: mime.map(str::to_string),
            size_bytes: Some(bytes.len() as u64),
            width,
            height,
            summary: width.zip(height).map(|(w, h)| format!("{w}×{h}")),
            truncated: None,
        });
    }
    let raw = std::fs::read_to_string(&path).map_err(|_| CommandError::new("无法读取文本内容", "io"))?;
    let total_chars = raw.chars().count();
    let (text, truncated) = if total_chars > MAX_WORKSPACE_TEXT_CHARS {
        let head: String = raw.chars().take(MAX_WORKSPACE_TEXT_CHARS).collect();
        (
            format!("{}\n…（正文过长，已截断至前 {MAX_WORKSPACE_TEXT_CHARS} 字）", head.trim_end()),
            true,
        )
    } else {
        (raw, false)
    };
    let summary = format!("{} 字{}", total_chars, if truncated { "（已截断）" } else { "" });
    Ok(WorkspaceFile {
        path: rel,
        kind: kind.to_string(),
        text: Some(text),
        base64: None,
        mime: mime.map(str::to_string),
        size_bytes: Some(meta.len()),
        width: None,
        height: None,
        summary: Some(summary),
        truncated: Some(truncated),
    })
}

#[tauri::command]
pub fn read_workspace_file(
    session: tauri::State<'_, Session>,
    relative_path: String,
) -> Result<WorkspaceFile, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    read_workspace_file_in(&root, &relative_path)
}

#[tauri::command]
pub fn list_workspace_files(
    session: tauri::State<'_, Session>,
    relative_dir: Option<String>,
    recursive: Option<bool>,
    include_outputs: Option<bool>,
) -> Result<Vec<WorkspaceEntry>, CommandError> {
    // 侧栏文件树可以展示 output/ 产物；@ 引用与 Agent 列表保持默认排除，防止把导出物喂回模型。
    let include_outputs = include_outputs == Some(true);
    const MAX_ENTRIES: usize = 200;
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    let rel = relative_dir.unwrap_or_default().trim().replace('\\', "/");
    let dir = if rel.is_empty() {
        root.clone()
    } else {
        resolve_under_workspace(&root, &rel)?
    };
    let meta = std::fs::metadata(&dir).map_err(|_| CommandError::new("无法读取", "io"))?;
    if !meta.is_dir() {
        return Err(CommandError::new("无法读取", "bad_path"));
    }
    if recursive == Some(true) {
        let mut entries = Vec::new();
        collect_workspace_files_recursive(&root, &dir, &rel, 0, &mut entries, MAX_ENTRIES, include_outputs);
        return Ok(entries);
    }
    let mut entries = Vec::new();
    let reader = std::fs::read_dir(&dir).map_err(|_| CommandError::new("无法读取", "io"))?;
    for item in reader {
        if entries.len() >= MAX_ENTRIES {
            break;
        }
        let Ok(item) = item else {
            continue;
        };
        let name = item.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        let child_rel = if rel.is_empty() {
            name.to_string()
        } else {
            format!("{rel}/{name}")
        };
        if file_type.is_dir() {
            if rel.is_empty()
                && ((name == project_store::WORKSPACE_OUTPUT_DIR && !include_outputs)
                    || name == project_store::WORKSPACE_CHAT_DIR)
            {
                continue;
            }
            entries.push(WorkspaceEntry {
                path: child_rel,
                name: name.to_string(),
                kind: "dir".to_string(),
                file_kind: None,
                size_bytes: None,
            });
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let (file_kind, _) = asset_kind(&item.path());
        let size_bytes = item.metadata().ok().map(|meta| meta.len());
        entries.push(WorkspaceEntry {
            path: child_rel,
            name: name.to_string(),
            kind: "file".to_string(),
            file_kind: Some(file_kind.to_string()),
            size_bytes,
        });
    }
    entries.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("dir", "file") => std::cmp::Ordering::Less,
        ("file", "dir") => std::cmp::Ordering::Greater,
        _ => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
    });
    Ok(entries)
}

#[tauri::command]
pub fn open_workspace_file(
    session: tauri::State<'_, Session>,
    relative_path: String,
) -> Result<String, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    let path = resolve_under_workspace(&root, &relative_path)?;
    let meta = std::fs::metadata(&path).map_err(|_| CommandError::new("无法打开", "io"))?;
    if !meta.is_file() {
        return Err(CommandError::new("无法打开", "bad_path"));
    }
    // 只允许打开 HTML 成片，避免对工作区内任意后缀走系统 opener。
    if !project_store::is_openable_workspace_file(&path) {
        return Err(CommandError::new("只能打开 HTML 成片", "bad_path"));
    }
    spawn_open(&path)?;
    Ok(path.display().to_string())
}

#[tauri::command]
pub fn open_workspace_root(session: tauri::State<'_, Session>) -> Result<String, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    if !root.is_dir() {
        return Err(CommandError::new("工作区已失效", "missing_workspace"));
    }
    spawn_open(&root)?;
    Ok(root.display().to_string())
}

#[tauri::command]
pub fn open_output_dir(session: tauri::State<'_, Session>) -> Result<String, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    if !root.is_dir() {
        return Err(CommandError::new("工作区已失效", "missing_workspace"));
    }
    let output_dir = root.join(project_store::WORKSPACE_OUTPUT_DIR);
    let target = if output_dir.is_dir() { output_dir } else { root };
    spawn_open(&target)?;
    Ok(target.display().to_string())
}

#[tauri::command]
pub async fn import_workspace_file(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<Option<WorkspaceEntry>, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    if !root.is_dir() {
        return Err(CommandError::new("工作区已失效", "missing_workspace"));
    }
    let Some(picked) = pick_file(&app, &session, "导入到工作区").await else {
        return Ok(None);
    };
    let source = file_path(picked, "无法导入")?;
    let meta = std::fs::metadata(&source).map_err(|_| CommandError::new("无法导入", "io"))?;
    if !meta.is_file() {
        return Err(CommandError::new("只能导入文件", "bad_path"));
    }
    if meta.len() > MAX_ASSET_BYTES {
        return Err(CommandError::new("文件太大（上限 4MB）", "too_large"));
    }
    let raw_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("imported.bin");
    let name = safe_import_name(raw_name);
    if name == PROJECT_FILE || name == EXPORT_FILE {
        return Err(CommandError::new("不能覆盖项目或成片文件", "bad_path"));
    }
    let dest = unique_import_path(&root, &name);
    std::fs::copy(&source, &dest).map_err(|_| CommandError::new("无法导入", "io"))?;
    let dest_meta = std::fs::metadata(&dest).map_err(|_| CommandError::new("无法导入", "io"))?;
    let (kind, _) = asset_kind(&dest);
    let file_name = dest
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(&name)
        .to_string();
    Ok(Some(WorkspaceEntry {
        path: file_name.clone(),
        name: file_name,
        kind: "file".to_string(),
        file_kind: Some(kind.to_string()),
        size_bytes: Some(dest_meta.len()),
    }))
}

#[tauri::command]
pub fn import_workspace_bytes(
    session: tauri::State<'_, Session>,
    name: String,
    base64: String,
) -> Result<WorkspaceEntry, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    if !root.is_dir() {
        return Err(CommandError::new("工作区已失效", "missing_workspace"));
    }
    let bytes = crate::mp4::decode_base64(base64.trim())?;
    if bytes.len() as u64 > MAX_ASSET_BYTES {
        return Err(CommandError::new("文件太大（上限 4MB）", "too_large"));
    }
    let safe = safe_import_name(&name);
    if safe == PROJECT_FILE || safe == EXPORT_FILE {
        return Err(CommandError::new("不能覆盖项目或成片文件", "bad_path"));
    }
    let dest = unique_import_path(&root, &safe);
    std::fs::write(&dest, &bytes).map_err(|_| CommandError::new("无法导入", "io"))?;
    let dest_meta = std::fs::metadata(&dest).map_err(|_| CommandError::new("无法导入", "io"))?;
    let (kind, _) = asset_kind(&dest);
    let file_name = dest
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(&safe)
        .to_string();
    Ok(WorkspaceEntry {
        path: file_name.clone(),
        name: file_name,
        kind: "file".to_string(),
        file_kind: Some(kind.to_string()),
        size_bytes: Some(dest_meta.len()),
    })
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsCacheSaveInput {
    pub hash: String,
    pub format: String,
    #[serde(default)]
    pub mime_type: String,
    pub duration_ms: u64,
    pub audio_base64: String,
}

#[derive(Debug, serde::Deserialize)]
pub struct TtsCacheLoadInput {
    pub hashes: Vec<String>,
}

/// 配音缓存目录：打开了工作区就放在工作区里（跟着项目走），否则放在应用数据目录。
fn tts_cache_base(app: &tauri::AppHandle, session: &Session) -> Result<PathBuf, CommandError> {
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        if dir.is_dir() {
            return Ok(dir);
        }
    }
    app_dir(app)
}

#[tauri::command]
pub fn save_tts_cache(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: TtsCacheSaveInput,
) -> Result<(), CommandError> {
    let base = tts_cache_base(&app, &session)?;
    let bytes = crate::mp4::decode_base64(input.audio_base64.trim())
        .map_err(|_| CommandError::new("配音缓存写入失败", "bad_audio"))?;
    crate::tts_cache::save_clip(
        &base,
        &input.hash,
        &input.format,
        &input.mime_type,
        input.duration_ms,
        &bytes,
    )
    .map_err(|code| CommandError::new("配音缓存写入失败", code))
}

#[tauri::command]
pub fn load_tts_cache(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    input: TtsCacheLoadInput,
) -> Result<crate::tts_cache::TtsCacheLoadResponse, CommandError> {
    let base = tts_cache_base(&app, &session)?;
    Ok(crate::tts_cache::load_response(&base, &input.hashes))
}

#[cfg(test)]
mod workspace_agent_tests {
    use super::*;

    #[test]
    fn recursive_listing_ignores_noise_and_reads_text() {
        let base = std::env::temp_dir().join(format!(
            "awb_ws_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(base.join("docs")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(base.join(".git")).unwrap();
        std::fs::create_dir_all(base.join("output")).unwrap();
        std::fs::create_dir_all(base.join(".htmlcise")).unwrap();
        std::fs::write(base.join("project.json"), "{}").unwrap();
        std::fs::write(base.join("node_modules/pkg/a.txt"), "skip").unwrap();
        std::fs::write(base.join(".git/HEAD"), "skip").unwrap();
        std::fs::write(base.join("output/animation.html"), "<html>skip</html>").unwrap();
        std::fs::write(base.join(".htmlcise/chat.json"), "{\"turns\":[]}").unwrap();
        std::fs::write(base.join("output/subtitles.srt"), "1\n00:00:00,000 --> 00:00:01,000\nskip\n").unwrap();
        std::fs::write(base.join("docs/notes.md"), "# Hello\nΔv = 3.12 km/s").unwrap();

        let mut out = Vec::new();
        collect_workspace_files_recursive(&base, &base, "", 0, &mut out, 200, false);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].path, "docs/notes.md");
        assert_eq!(out[0].file_kind.as_deref(), Some("text"));

        // 侧栏（include_outputs = true）能看到 output/ 下的 animation.html 与 subtitles.srt；.htmlcise/ 仍隐藏。
        let mut with_outputs = Vec::new();
        collect_workspace_files_recursive(&base, &base, "", 0, &mut with_outputs, 200, true);
        let paths: Vec<&str> = with_outputs.iter().map(|entry| entry.path.as_str()).collect();
        assert!(paths.contains(&"output/animation.html"), "sidebar lists output html: {paths:?}");
        assert!(paths.contains(&"output/subtitles.srt"), "sidebar lists output srt: {paths:?}");
        assert!(!paths.iter().any(|p| p.starts_with(".htmlcise")), "chat dir stays hidden: {paths:?}");

        let file = read_workspace_file_in(&base, "docs/notes.md").unwrap();
        assert_eq!(file.kind, "text");
        assert!(file.text.unwrap().contains("3.12 km/s"));

        // Path traversal must be rejected
        assert!(read_workspace_file_in(&base, "../etc/passwd").is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}


const RELEASES_PAGE: &str = "https://github.com/evilmordy/animation-workbench/releases";

/// 查询 GitHub 最新 Release（桌面端页面受 CSP 限制不能直连外网）。失败时返回 Null，前端静默忽略。
#[tauri::command]
pub async fn latest_release() -> serde_json::Value {
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent(concat!("Htmlcise/", env!("CARGO_PKG_VERSION")))
        .build()
    else {
        return serde_json::Value::Null;
    };
    let response = client
        .get("https://api.github.com/repos/evilmordy/animation-workbench/releases/latest")
        .header("accept", "application/vnd.github+json")
        .send()
        .await;
    let Ok(response) = response else {
        return serde_json::Value::Null;
    };
    if !response.status().is_success() {
        return serde_json::Value::Null;
    }
    let payload = response.json::<serde_json::Value>().await.unwrap_or(serde_json::Value::Null);
    serde_json::json!({
        "tag_name": payload.get("tag_name").cloned().unwrap_or(serde_json::Value::Null),
        "html_url": payload.get("html_url").cloned().unwrap_or(serde_json::Value::Null),
        "draft": payload.get("draft").cloned().unwrap_or(serde_json::Value::Null),
    })
}

/// 用系统浏览器打开本仓库的 Release 页面；只接受本仓库 releases 路径下的 https 链接。
#[tauri::command]
pub fn open_release_page(url: String) -> Result<(), CommandError> {
    let rest = url.strip_prefix(RELEASES_PAGE).unwrap_or("\u{0}");
    let safe = (rest.is_empty() || rest.starts_with('/'))
        && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '-' | '_'));
    if !safe {
        return Err(CommandError::new("链接不允许打开", "bad_request"));
    }
    spawn_open(Path::new(&url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialog_guard_blocks_reentrant_dialogs_and_releases_on_drop() {
        let session = Session::default();
        let first = acquire_dialog(&session);
        assert!(first.is_some(), "first dialog acquisition must succeed");
        assert!(
            acquire_dialog(&session).is_none(),
            "concurrent dialog acquisition must be rejected while first is active"
        );
        drop(first);
        assert!(
            acquire_dialog(&session).is_some(),
            "dialog acquisition must succeed again after previous guard drops"
        );
    }
}
