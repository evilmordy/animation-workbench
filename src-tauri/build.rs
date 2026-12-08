fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "list_providers",
            "save_provider",
            "activate_provider",
            "delete_provider",
            "clear_provider_key",
            "list_models",
            "test_provider",
            "generate",
            "cancel_generate",
            "load_autosave",
            "autosave_project",
            "clear_autosave",
            "workspace_info",
            "restore_last_workspace",
            "open_project",
            "accept_opened",
            "discard_opened",
            "save_project",
            "save_project_as",
            "export_film_html",
            "read_workspace_file",
            "list_workspace_files",
            "open_workspace_file",
            "open_workspace_root",
            "import_workspace_file",
            "list_skills",
            "skills_dir",
        ]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
