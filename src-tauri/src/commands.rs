use std::path::PathBuf;
use std::sync::Mutex;

use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::deepseek::{self, complete};
use crate::error::CommandError;
use crate::harness::{self, HarnessOutcome};
use crate::keystore::{self, current_key};
use crate::project_store::{self, autosave_path};

pub struct Session {
    current_file: Mutex<Option<PathBuf>>,
    pending_file: Mutex<Option<PathBuf>>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            current_file: Mutex::new(None),
            pending_file: Mutex::new(None),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    has_api_key: bool,
    model: String,
}

fn key_status() -> KeyStatus {
    KeyStatus {
        has_api_key: current_key().is_some(),
        model: deepseek::MODEL.to_string(),
    }
}

#[tauri::command]
pub fn api_key_status() -> KeyStatus {
    key_status()
}

#[tauri::command]
pub fn save_api_key(key: String) -> Result<KeyStatus, CommandError> {
    keystore::save_key(&key)?;
    Ok(key_status())
}

#[tauri::command]
pub fn clear_api_key() -> Result<KeyStatus, CommandError> {
    keystore::clear_key()?;
    Ok(key_status())
}

#[tauri::command]
pub async fn generate(request: harness::GenerateBody) -> Result<HarnessOutcome, CommandError> {
    let Some(key) = current_key() else {
        return Err(CommandError::new("未配置 API", "missing_api_key"));
    };
    let input = harness::parse_body(request)?;
    harness::run_harness(&input, move |messages| {
        let messages = messages.to_vec();
        let key = key.clone();
        async move { complete(&key, &messages).await }
    })
    .await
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
