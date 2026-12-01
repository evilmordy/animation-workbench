fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "api_key_status",
            "save_api_key",
            "clear_api_key",
            "generate",
            "load_autosave",
            "autosave_project",
            "clear_autosave",
            "open_project",
            "accept_opened",
            "discard_opened",
            "save_project",
            "save_project_as",
        ]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
