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
    mp4: Mutex<Mp4Manager>,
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
            mp4: Mutex::new(Mp4Manager::default()),
        }
    }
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
        let (messages, tools) = deepseek::parse_turn_request(&request)?;
        let (key, chat_url, model, _thinking) = active_chat_target(&app, &session)?;
        let result = deepseek::complete_turn_until(&chat_url, &model, &key, messages, tools, &cancel).await?;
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
        let system = skills::compose_system_prompt(crate::prompt::SYSTEM_PROMPT, &loaded)
            .map_err(|message| CommandError::new(message, "bad_request"))?;
        return Ok(serde_json::json!({
            "ok": true,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": crate::prompt::build_user_message(&input) },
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

/// Blocking dialog helpers must run off the GTK/WebView main thread.
/// Call them only from `async` Tauri commands (worker task), never sync ones.
fn pick_folder(app: &tauri::AppHandle, title: &str) -> Option<FilePath> {
    let builder = with_parent(app, app.dialog().file().set_title(title));
    builder.blocking_pick_folder()
}

fn pick_file(app: &tauri::AppHandle, title: &str) -> Option<FilePath> {
    let builder = with_parent(app, app.dialog().file().set_title(title));
    builder.blocking_pick_file()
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

fn pick_save_html(app: &tauri::AppHandle) -> Option<FilePath> {
    let builder = with_parent(
        app,
        app.dialog()
            .file()
            .add_filter("HTML", &["html"])
            .set_file_name(EXPORT_FILE)
            .set_title("导出成片"),
    );
    builder.blocking_save_file()
}

fn pick_save_mp4(app: &tauri::AppHandle) -> Option<FilePath> {
    let builder = with_parent(
        app,
        app.dialog()
            .file()
            .add_filter("MP4", &["mp4"])
            .set_file_name(EXPORT_MP4_FILE)
            .set_title("导出 MP4"),
    );
    builder.blocking_save_file()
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
    project_store::write_json_atomic(&path, content)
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
        "svg" => ("text", Some("image/svg+xml")),
        "json" => ("json", Some("application/json")),
        "html" | "htm" => ("text", Some("text/html")),
        "css" => ("text", Some("text/css")),
        "js" | "mjs" | "cjs" => ("text", Some("text/javascript")),
        "ts" => ("text", Some("text/typescript")),
        "md" | "txt" | "csv" => ("text", Some("text/plain")),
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

fn encode_base64(bytes: &[u8]) -> String {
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
    project_store::write_json_atomic(&path, &content)
        .map_err(|_| CommandError::new("无法保存", "io"))?;
    // 已打开工作区时同步写入目录内 project.json，启动恢复才能读到最新改动。
    if let Some(dir) = lock(&session.workspace_dir).clone() {
        project_store::write_json_atomic(&project_path_in(&dir), &content)
            .map_err(|_| CommandError::new("无法保存到工作区", "io"))?;
        remember_workspace(&app, &dir);
    }
    Ok(())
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

#[tauri::command]
pub async fn open_project(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
) -> Result<Option<String>, CommandError> {
    let Some(folder) = pick_folder(&app, "打开工作区") else {
        return Ok(None);
    };
    let dir = file_path(folder, "无法打开")?;
    if !dir.is_dir() {
        return Err(CommandError::new("所选路径不是文件夹", "bad_project"));
    }
    let path = project_path_in(&dir);
    let text = if path.is_file() {
        let text = project_store::read_text(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidData {
                CommandError::new("项目文件太大", "too_large")
            } else {
                CommandError::new("无法读取项目文件", "io")
            }
        })?;
        if text.len() > project_store::MAX_PROJECT_BYTES {
            return Err(CommandError::new("项目文件太大", "too_large"));
        }
        project_store::validate_project_json(&text).map_err(|message| {
            CommandError::new(format!("项目文件格式不对：{message}"), "bad_project")
        })?;
        text
    } else {
        // 空目录无 project.json：新建空项目
        EMPTY_PROJECT.to_string()
    };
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
    let path = project_path_in(&dir);
    let text = if path.is_file() {
        let text = match project_store::read_text(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                forget_workspace(&app);
                return Err(CommandError::new("上次工作区的项目文件太大，已清除记忆", "too_large"));
            }
            Err(_) => {
                forget_workspace(&app);
                return Err(CommandError::new("无法读取上次工作区的项目文件，已清除记忆", "io"));
            }
        };
        if let Err(message) = project_store::validate_project_json(&text) {
            forget_workspace(&app);
            return Err(CommandError::new(
                format!("上次工作区的项目文件格式不对（{message}），已清除记忆"),
                "bad_project",
            ));
        }
        text
    } else {
        EMPTY_PROJECT.to_string()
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
    let Some(folder) = pick_folder(app, "另存为工作区") else {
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
    let Some(file) = pick_save_html(&app) else {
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
pub async fn export_mp4_start(
    app: tauri::AppHandle,
    session: tauri::State<'_, Session>,
    fps: u32,
    width: u32,
    height: u32,
    total_frames: u32,
) -> Result<Option<Mp4SessionStart>, CommandError> {
    let out_path = if let Some(dir) = lock(&session.workspace_dir).clone() {
        dir.join(EXPORT_MP4_FILE)
    } else {
        let Some(file) = pick_save_mp4(&app) else {
            return Ok(None);
        };
        file_path(file, "无法导出 MP4")?
    };
    let id = lock(&session.mp4).start(out_path, fps, width, height, total_frames)?;
    Ok(Some(Mp4SessionStart { session_id: id }))
}

#[tauri::command]
pub async fn export_mp4_frames(
    session: tauri::State<'_, Session>,
    session_id: String,
    frames: Vec<String>,
) -> Result<u32, CommandError> {
    lock(&session.mp4).append_frames(&session_id, &frames)
}

#[tauri::command]
pub async fn export_mp4_finish(
    session: tauri::State<'_, Session>,
    session_id: String,
) -> Result<String, CommandError> {
    lock(&session.mp4).finish(&session_id)
}

#[tauri::command]
pub async fn export_mp4_cancel(
    session: tauri::State<'_, Session>,
    session_id: String,
) -> Result<(), CommandError> {
    lock(&session.mp4).cancel(&session_id);
    Ok(())
}

#[tauri::command]
pub fn read_workspace_file(
    session: tauri::State<'_, Session>,
    relative_path: String,
) -> Result<WorkspaceFile, CommandError> {
    let root = lock(&session.workspace_dir)
        .clone()
        .ok_or_else(|| CommandError::new("未打开工作区", "no_workspace"))?;
    let path = resolve_under_workspace(&root, &relative_path)?;
    let meta = std::fs::metadata(&path).map_err(|_| CommandError::new("无法读取", "io"))?;
    if !meta.is_file() || meta.len() > MAX_ASSET_BYTES {
        return Err(CommandError::new("无法读取", "too_large"));
    }
    let (kind, mime) = asset_kind(&path);
    let rel = relative_path.trim().replace('\\', "/");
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
        });
    }
    let text = std::fs::read_to_string(&path).map_err(|_| CommandError::new("无法读取", "io"))?;
    if text.len() > MAX_ASSET_BYTES as usize {
        return Err(CommandError::new("无法读取", "too_large"));
    }
    Ok(WorkspaceFile {
        path: rel,
        kind: kind.to_string(),
        text: Some(text),
        base64: None,
        mime: mime.map(str::to_string),
        size_bytes: Some(meta.len()),
        width: None,
        height: None,
    })
}

#[tauri::command]
pub fn list_workspace_files(
    session: tauri::State<'_, Session>,
    relative_dir: Option<String>,
) -> Result<Vec<WorkspaceEntry>, CommandError> {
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
    let Some(picked) = pick_file(&app, "导入到工作区") else {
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

fn decode_standard_base64(input: &str) -> Result<Vec<u8>, CommandError> {
    fn value(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 != 0 {
        return Err(CommandError::new("文件内容无法解码", "bad_request"));
    }
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    let mut index = 0;
    while index < cleaned.len() {
        let mut vals = [0u8; 4];
        let mut pads = 0usize;
        for slot in 0..4 {
            let byte = cleaned[index + slot];
            if byte == b'=' {
                vals[slot] = 0;
                pads += 1;
                continue;
            }
            if pads > 0 {
                return Err(CommandError::new("文件内容无法解码", "bad_request"));
            }
            let Some(decoded) = value(byte) else {
                return Err(CommandError::new("文件内容无法解码", "bad_request"));
            };
            vals[slot] = decoded;
        }
        if pads > 2 {
            return Err(CommandError::new("文件内容无法解码", "bad_request"));
        }
        out.push((vals[0] << 2) | (vals[1] >> 4));
        if pads < 2 {
            out.push((vals[1] << 4) | (vals[2] >> 2));
        }
        if pads < 1 {
            out.push((vals[2] << 6) | vals[3]);
        }
        index += 4;
    }
    Ok(out)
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
    let bytes = decode_standard_base64(base64.trim())?;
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
