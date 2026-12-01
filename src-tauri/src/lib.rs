mod check;
mod commands;
mod deepseek;
mod error;
mod film;
mod harness;
mod keystore;
mod patch;
mod project_store;
mod prompt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::Session::default())
        .invoke_handler(tauri::generate_handler![
            commands::api_key_status,
            commands::save_api_key,
            commands::clear_api_key,
            commands::generate,
            commands::load_autosave,
            commands::autosave_project,
            commands::clear_autosave,
            commands::open_project,
            commands::accept_opened,
            commands::discard_opened,
            commands::save_project,
            commands::save_project_as,
        ])
        .run(tauri::generate_context!())
        .expect("animation-workbench failed to start");
}

#[cfg(test)]
mod tests {
    #[test]
    fn capability_does_not_grant_shell_or_filesystem() {
        let text = include_str!("../capabilities/default.json");
        let value: serde_json::Value = serde_json::from_str(text).expect("capability json");
        let permissions = value["permissions"].as_array().expect("permissions");
        assert!(!permissions.is_empty());
        for permission in permissions {
            let name = permission.as_str().expect("permission name");
            assert!(!name.contains("shell"), "{name}");
            assert!(!name.contains("fs"), "{name}");
            assert!(!name.starts_with("dialog"), "{name}");
            assert!(!name.contains("core:"), "{name}");
        }
    }
}
