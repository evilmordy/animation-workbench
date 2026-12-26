mod check;
mod clipboard;
mod commands;
mod deepseek;
mod error;
mod film;
mod harness;
mod keystore;
mod mp4;
mod patch;
mod project_store;
mod prompt;
mod providers;
mod reference_files;
mod search;
mod skills;
mod timeline;
mod tts_cache;
mod tts;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::Session::default())
        .invoke_handler(tauri::generate_handler![
            commands::list_providers,
            commands::save_provider,
            commands::activate_provider,
            commands::select_model,
            commands::toggle_favorite_model,
            commands::delete_provider,
            commands::clear_provider_key,
            commands::list_models,
            commands::test_provider,
            commands::save_tts_provider,
            commands::activate_tts_provider,
            commands::delete_tts_provider,
            commands::clear_tts_key,
            commands::test_tts_provider,
            commands::synthesize_tts,
            commands::save_tts_cache,
            commands::load_tts_cache,
            commands::save_search_provider,
            commands::activate_search_provider,
            commands::delete_search_provider,
            commands::clear_search_key,
            commands::set_web_search_enabled,
            commands::test_search_provider,
            commands::web_search,
            commands::fetch_url,
            commands::generate,
            commands::cancel_generate,
            commands::load_autosave,
            commands::autosave_project,
            commands::sync_workspace_outputs,
            commands::load_chat_session,
            commands::save_chat_session,
            commands::clear_autosave,
            commands::workspace_info,
            commands::restore_last_workspace,
            commands::list_recent_workspaces,
            commands::open_recent_workspace,
            commands::open_project,
            commands::accept_opened,
            commands::discard_opened,
            commands::save_project,
            commands::save_project_as,
            commands::export_film_html,
            commands::export_subtitles_srt,
            commands::write_clipboard,
            commands::export_mp4_start,
            commands::export_mp4_frames,
            commands::export_mp4_finish,
            commands::export_mp4_cancel,
            commands::read_workspace_file,
            commands::list_workspace_files,
            commands::open_workspace_file,
            commands::open_workspace_root,
            commands::open_output_dir,
            commands::import_workspace_file,
            commands::import_workspace_bytes,
            commands::list_skills,
            commands::read_skill,
            commands::save_skill,
            commands::delete_skill,
            commands::skills_dir,
            commands::latest_release,
            commands::open_release_page,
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
        let names: Vec<&str> = permissions.iter().map(|permission| permission.as_str().expect("name")).collect();
        assert!(names.contains(&"allow-list-providers"));
        assert!(names.contains(&"allow-save-provider"));
        assert!(names.contains(&"allow-activate-provider"));
        assert!(names.contains(&"allow-select-model"));
        assert!(names.contains(&"allow-toggle-favorite-model"));
        assert!(names.contains(&"allow-delete-provider"));
        assert!(names.contains(&"allow-clear-provider-key"));
        assert!(names.contains(&"allow-list-models"));
        assert!(names.contains(&"allow-test-provider"));
        assert!(names.contains(&"allow-list-skills"));
        assert!(names.contains(&"allow-read-skill"));
        assert!(names.contains(&"allow-save-skill"));
        assert!(names.contains(&"allow-delete-skill"));
        assert!(names.contains(&"allow-skills-dir"));
        assert!(names.contains(&"allow-workspace-info"));
        assert!(names.contains(&"allow-restore-last-workspace"));
        assert!(names.contains(&"allow-list-recent-workspaces"));
        assert!(names.contains(&"allow-open-recent-workspace"));
        assert!(names.contains(&"allow-cancel-generate"));
        assert!(names.contains(&"allow-export-film-html"));
        assert!(names.contains(&"allow-export-subtitles-srt"));
        assert!(names.contains(&"allow-write-clipboard"));
        assert!(names.contains(&"allow-export-mp4-start"));
        assert!(names.contains(&"allow-export-mp4-frames"));
        assert!(names.contains(&"allow-export-mp4-finish"));
        assert!(names.contains(&"allow-export-mp4-cancel"));
        assert!(names.contains(&"allow-synthesize-tts"));
        assert!(names.contains(&"allow-read-workspace-file"));
        assert!(names.contains(&"allow-list-workspace-files"));
        assert!(names.contains(&"allow-open-workspace-file"));
        assert!(names.contains(&"allow-open-workspace-root"));
        assert!(names.contains(&"allow-import-workspace-file"));
        assert!(names.contains(&"allow-import-workspace-bytes"));
    }
}
