fn main() {
    // the app's own commands, so capabilities can allow them by name (allow-agent-status, …)
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "settings",
        "set_server",
        "set_lang",
        "agent_status",
        "agent_connect",
        "agent_pause",
        "agent_disconnect",
        "open_external",
        "js_log",
    ])))
    .expect("failed to run tauri-build");
}
