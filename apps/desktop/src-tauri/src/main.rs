//! The InkTrace desktop app.
//!
//! A window on the InkTrace server (inktrace.org unless changed), and the agent
//! running in the background with this computer's Claude Code, Codex or Ollama:
//! the server's page asks for an agent token and hands it over (agent_connect),
//! the app keeps it, runs the bundled agent (binaries/inktrace-agent) with it and
//! restarts it when it stops. Closing the window keeps the agent running; the
//! tray menu opens the window, pauses the agent, starts the app at login and
//! quits. The app's own page (frontend/) shows only while connecting or when the
//! server cannot be reached.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    webview::DownloadEvent,
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

const DEFAULT_SERVER: &str = "https://inktrace.org";
const RELEASES_API: &str = "https://api.github.com/repos/XuweiyiChen/InkTrace/releases?per_page=30";
const LANGS: [&str; 17] = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "it", "pt-BR", "ru", "ar", "hi", "id", "vi", "th", "tr"];

#[derive(Serialize, Deserialize, Clone, Default)]
struct Settings {
    server: Option<String>,
    #[serde(default)]
    paused: bool,
    lang: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct SavedToken {
    server: String,
    token: String,
}

#[derive(Default)]
struct Agent {
    child: Option<CommandChild>,
    /// which start this is: events from an older one are ignored
    generation: u64,
    /// off | starting | connected | error | paused
    state: String,
    code: String,
    message: String,
    host: String,
    sources: Value,
    failures: u32,
}

struct TrayItems {
    status: MenuItem<Wry>,
    open: MenuItem<Wry>,
    server: MenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
    login: CheckMenuItem<Wry>,
    quit: MenuItem<Wry>,
    menu: Menu<Wry>,
    update: Option<MenuItem<Wry>>,
}

struct Shell {
    settings: Mutex<Settings>,
    agent: Mutex<Agent>,
    /// the server's address, shared with the window's navigation check
    server: Arc<Mutex<String>>,
    /// the servers whose pages may call the app (a capability each)
    allowed: Mutex<HashSet<String>>,
    strings: HashMap<String, HashMap<String, String>>,
    tray: Mutex<Option<TrayItems>>,
    /// a newer release: (version, page)
    update: Mutex<Option<(String, String)>>,
    quitting: Mutex<bool>,
}

impl Shell {
    fn lang(&self) -> String {
        if let Some(l) = self.settings.lock().unwrap().lang.clone() {
            return l;
        }
        system_lang()
    }
    /// a message in the interface language, by its Chinese source text (see frontend/tray.ts)
    fn tr(&self, key: &str) -> String {
        let lang = self.lang();
        self.strings
            .get(&lang)
            .and_then(|m| m.get(key))
            .or_else(|| self.strings.get("en").and_then(|m| m.get(key)))
            .cloned()
            .unwrap_or_else(|| key.to_string())
    }
}

/// the system's language, as one of the interface languages
fn system_lang() -> String {
    let loc = sys_locale::get_locale().unwrap_or_else(|| "en".into()).replace('_', "-");
    let lower = loc.to_lowercase();
    if lower.starts_with("zh") {
        return if lower.contains("tw") || lower.contains("hk") || lower.contains("hant") || lower.contains("mo") { "zh-TW" } else { "zh-CN" }.into();
    }
    if lower.starts_with("pt") {
        return "pt-BR".into();
    }
    let base = lower.split('-').next().unwrap_or("en");
    LANGS.iter().find(|l| l.to_lowercase() == base).map(|l| l.to_string()).unwrap_or_else(|| "en".into())
}

// ------------------------------------------------------------------ files

fn config_dir(app: &AppHandle) -> PathBuf {
    let d = app.path().app_config_dir().unwrap_or_else(|_| std::env::temp_dir().join("inktrace"));
    let _ = fs::create_dir_all(&d);
    d
}

fn load_settings(app: &AppHandle) -> Settings {
    fs::read(config_dir(app).join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_settings(app: &AppHandle, s: &Settings) {
    let _ = fs::write(config_dir(app).join("settings.json"), serde_json::to_vec_pretty(s).unwrap_or_default());
}

/// the agent token is kept in a file only this account can read, with the server it is for
fn token_path(app: &AppHandle) -> PathBuf {
    config_dir(app).join("agent-token.json")
}

fn read_token(app: &AppHandle, server: &str) -> Option<String> {
    let t: SavedToken = serde_json::from_slice(&fs::read(token_path(app)).ok()?).ok()?;
    (t.server == server).then_some(t.token)
}

fn write_token(app: &AppHandle, server: &str, token: &str) -> Result<(), String> {
    let p = token_path(app);
    fs::write(&p, serde_json::to_vec(&SavedToken { server: server.into(), token: token.into() }).unwrap()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn delete_token(app: &AppHandle) {
    let _ = fs::remove_file(token_path(app));
}

/// "https://host[:port]" from what a person typed
fn normalize_server(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let with_scheme = if raw.starts_with("http://") || raw.starts_with("https://") { raw.to_string() } else { format!("https://{raw}") };
    let u = Url::parse(&with_scheme).map_err(|_| "not an address".to_string())?;
    let host = u.host_str().ok_or("not an address")?;
    Ok(match u.port() {
        Some(p) => format!("{}://{}:{}", u.scheme(), host, p),
        None => format!("{}://{}", u.scheme(), host),
    })
}

fn origin(u: &Url) -> String {
    match u.port() {
        Some(p) => format!("{}://{}:{}", u.scheme(), u.host_str().unwrap_or(""), p),
        None => format!("{}://{}", u.scheme(), u.host_str().unwrap_or("")),
    }
}

fn current_server(app: &AppHandle) -> String {
    app.state::<Shell>().server.lock().unwrap().clone()
}

// ------------------------------------------------------------------ the agent

fn status_json(app: &AppHandle) -> Value {
    let st = app.state::<Shell>();
    let server = current_server(app);
    let a = st.agent.lock().unwrap();
    let update = st.update.lock().unwrap().clone();
    json!({
        "state": a.state,
        "code": a.code,
        "message": a.message,
        "host": a.host,
        "sources": a.sources,
        "paused": st.settings.lock().unwrap().paused,
        "has_token": read_token(app, &server).is_some(),
        // exits in a row without connecting: one is a restart, more mean it keeps stopping
        "failures": a.failures,
        "server": server,
        "version": app.package_info().version.to_string(),
        "update": update.map(|(v, page)| json!({ "version": v, "page": page })),
    })
}

fn stop_agent(app: &AppHandle) {
    let st = app.state::<Shell>();
    let mut a = st.agent.lock().unwrap();
    a.generation += 1;
    if let Some(child) = a.child.take() {
        let _ = child.kill();
    }
}

fn set_agent(app: &AppHandle, state: &str, code: &str, message: &str) {
    {
        let st = app.state::<Shell>();
        let mut a = st.agent.lock().unwrap();
        a.state = state.into();
        a.code = code.into();
        a.message = message.into();
    }
    refresh_tray(app);
}

fn start_agent(app: &AppHandle) {
    stop_agent(app);
    let st = app.state::<Shell>();
    let server = current_server(app);
    if st.settings.lock().unwrap().paused {
        return set_agent(app, "paused", "", "");
    }
    let Some(token) = read_token(app, &server) else {
        return set_agent(app, "off", "", "");
    };
    let cmd = match app.shell().sidecar("inktrace-agent") {
        Ok(c) => c.env("INKTRACE_SERVER", &server).env("INKTRACE_AGENT_TOKEN", &token).env("INKTRACE_DESKTOP", "1"),
        Err(e) => return set_agent(app, "error", "missing", &e.to_string()),
    };
    let (mut rx, child) = match cmd.spawn() {
        Ok(x) => x,
        Err(e) => return set_agent(app, "error", "spawn", &e.to_string()),
    };
    let generation = {
        let mut a = st.agent.lock().unwrap();
        a.child = Some(child);
        a.generation
    };
    set_agent(app, "starting", "", "");
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                CommandEvent::Stdout(bytes) => {
                    for line in String::from_utf8_lossy(&bytes).lines() {
                        on_agent_line(&h, generation, line.trim());
                    }
                }
                CommandEvent::Stderr(bytes) => eprintln!("[agent] {}", String::from_utf8_lossy(&bytes).trim_end()),
                CommandEvent::Terminated(p) => {
                    on_agent_exit(&h, generation, p.code);
                    break;
                }
                _ => {}
            }
        }
    });
}

fn on_agent_line(app: &AppHandle, generation: u64, line: &str) {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if v["event"] == "log" {
        eprintln!("[agent] {}", v["msg"].as_str().unwrap_or(""));
        return;
    }
    if v["event"] != "status" {
        return;
    }
    {
        let st = app.state::<Shell>();
        let mut a = st.agent.lock().unwrap();
        if a.generation != generation {
            return;
        }
        a.state = v["state"].as_str().unwrap_or("error").into();
        a.code = v["code"].as_str().unwrap_or("").into();
        a.message = v["message"].as_str().unwrap_or("").into();
        if a.state == "connected" {
            a.host = v["host"].as_str().unwrap_or("").into();
            a.sources = v["sources"].clone();
            a.failures = 0;
        }
    }
    refresh_tray(app);
}

fn on_agent_exit(app: &AppHandle, generation: u64, code: Option<i32>) {
    let st = app.state::<Shell>();
    if *st.quitting.lock().unwrap() {
        return;
    }
    let delay = {
        let mut a = st.agent.lock().unwrap();
        if a.generation != generation {
            return; // stopped on purpose, or replaced
        }
        a.child = None;
        match code {
            // the server no longer accepts the token: it has to be made again
            Some(3) => {
                drop(a);
                delete_token(app);
                return set_agent(app, "error", "token_refused", "");
            }
            Some(2) => {
                drop(a);
                return set_agent(app, "off", "", "");
            }
            _ => {
                a.failures += 1;
                a.state = "error".into();
                if a.code.is_empty() {
                    a.code = "stopped".into();
                }
                Duration::from_secs((5u64 << a.failures.min(5)).min(120))
            }
        }
    };
    refresh_tray(app);
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio_sleep(delay).await;
        let st = h.state::<Shell>();
        let same = st.agent.lock().unwrap().generation == generation;
        if same && !*st.quitting.lock().unwrap() {
            start_agent(&h);
        }
    });
}

async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

// ------------------------------------------------------------------ the server's pages may call these

fn allow_server(app: &AppHandle, server: &str) {
    let st = app.state::<Shell>();
    if !st.allowed.lock().unwrap().insert(server.to_string()) {
        return;
    }
    let id: String = server.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let cap = CapabilityBuilder::new(format!("server-{id}"))
        .remote(format!("{server}/*"))
        .window("main")
        .permission("allow-agent-status")
        .permission("allow-agent-connect")
        .permission("allow-agent-pause")
        .permission("allow-agent-disconnect")
        .permission("allow-set-lang")
        .permission("allow-open-external")
        .permission("allow-settings")
        .permission("allow-js-log");
    if let Err(e) = app.add_capability(cap) {
        eprintln!("cannot allow {server}: {e}");
    }
}

#[tauri::command]
fn settings(app: AppHandle) -> Value {
    let st = app.state::<Shell>();
    json!({ "server": current_server(&app), "lang": st.lang(), "version": app.package_info().version.to_string(), "default_server": DEFAULT_SERVER })
}

#[tauri::command]
fn set_server(app: AppHandle, server: String) -> Result<Value, String> {
    let st = app.state::<Shell>();
    let server = normalize_server(&server)?;
    {
        let mut s = st.settings.lock().unwrap();
        s.server = Some(server.clone());
        save_settings(&app, &s);
    }
    *st.server.lock().unwrap() = server.clone();
    allow_server(&app, &server);
    // a token is for one server
    start_agent(&app);
    Ok(settings(app))
}

#[tauri::command]
fn set_lang(app: AppHandle, lang: String) {
    if !LANGS.contains(&lang.as_str()) {
        return;
    }
    let st = app.state::<Shell>();
    {
        let mut s = st.settings.lock().unwrap();
        if s.lang.as_deref() == Some(lang.as_str()) {
            return;
        }
        s.lang = Some(lang);
        save_settings(&app, &s);
    }
    refresh_tray(&app);
}

#[tauri::command]
fn agent_status(app: AppHandle) -> Value {
    status_json(&app)
}

#[tauri::command]
fn agent_connect(app: AppHandle, token: String) -> Result<Value, String> {
    if !token.starts_with("itk_") || token.len() > 200 || token.chars().any(char::is_whitespace) {
        return Err("not an agent token".into());
    }
    write_token(&app, &current_server(&app), &token)?;
    {
        let st = app.state::<Shell>();
        let mut s = st.settings.lock().unwrap();
        s.paused = false;
        save_settings(&app, &s);
    }
    start_agent(&app);
    Ok(status_json(&app))
}

#[tauri::command]
fn agent_pause(app: AppHandle, paused: bool) -> Value {
    {
        let st = app.state::<Shell>();
        let mut s = st.settings.lock().unwrap();
        s.paused = paused;
        save_settings(&app, &s);
    }
    start_agent(&app);
    status_json(&app)
}

#[tauri::command]
fn agent_disconnect(app: AppHandle) -> Value {
    stop_agent(&app);
    delete_token(&app);
    set_agent(&app, "off", "", "");
    status_json(&app)
}

/// the pages' errors, kept in the app's log folder (webview.log): what went wrong inside the window
#[tauri::command]
fn js_log(app: AppHandle, level: String, msg: String, url: String) {
    use std::io::Write;
    let line = format!("{} [{}] {} ({})\n", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0), level, msg.chars().take(4000).collect::<String>(), url.chars().take(300).collect::<String>());
    eprint!("[page] {line}");
    let Ok(dir) = app.path().app_log_dir() else { return };
    let _ = fs::create_dir_all(&dir);
    let p = dir.join("webview.log");
    // keep it small: start over past 1 MB
    if fs::metadata(&p).map(|m| m.len() > 1 << 20).unwrap_or(false) {
        let _ = fs::remove_file(&p);
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&p) {
        let _ = f.write_all(line.as_bytes());
    }
}

/// what this app lets its pages do, read by the web app (apps/web/src/voice.ts)
#[cfg(target_os = "macos")]
const APP_FEATURES: &str = "window.__INKTRACE_APP__ = Object.freeze({ mic: true });";

/// sends the pages' uncaught errors and console errors to js_log
const ERROR_BRIDGE: &str = r#"(() => {
  const send = (level, msg) => {
    // harmless, and frequent in WebKit
    if (/ResizeObserver loop/.test(String(msg))) return;
    try { window.__TAURI__?.core?.invoke('js_log', { level, msg: String(msg), url: location.href }).catch(() => {}) } catch {}
  };
  addEventListener('error', (e) => send('error', (e.error && e.error.stack) || `${e.message} @ ${e.filename}:${e.lineno}`));
  addEventListener('unhandledrejection', (e) => send('error', 'unhandled rejection: ' + ((e.reason && (e.reason.stack || e.reason.message)) || e.reason)));
  for (const level of ['error', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { send(level, args.map((a) => (a && a.stack) || (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')); orig(...args) };
  }
})();"#;

#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let u = Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(u.scheme(), "http" | "https" | "mailto") {
        return Err("only web addresses".into());
    }
    app.opener().open_url(u.as_str(), None::<&str>).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ window and tray

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    } else {
        let _ = create_main(app, true);
    }
}

/// pages that open inside the app: its own, the server's, and GitHub's sign-in; anything else opens in the browser
fn opens_inside(url: &Url, server: &str) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" | "data" => return true,
        _ => {}
    }
    let host = url.host_str().unwrap_or("");
    host == "tauri.localhost" || origin(url) == server || host == "github.com" || host.ends_with(".github.com")
}

fn create_main(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let server = app.state::<Shell>().server.clone();
    let nav = app.clone();
    let popup = app.clone();
    let downloads = app.path().download_dir().ok();
    let reveal = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into())).initialization_script(ERROR_BRIDGE);
    // tells the page it may offer voice input: on macOS the app declares the microphone and
    // speech recognition (Info.plist, Entitlements.plist); without them macOS would stop the app
    #[cfg(target_os = "macos")]
    {
        builder = builder.initialization_script(APP_FEATURES);
    }
    // debug builds only, for testing the app against a test server: sign in a test account and open a page
    #[cfg(debug_assertions)]
    if let (Ok(origin), Ok(auth)) = (std::env::var("INKTRACE_TEST_ORIGIN"), std::env::var("INKTRACE_TEST_AUTH")) {
        let open = std::env::var("INKTRACE_TEST_OPEN").unwrap_or_default();
        builder = builder.initialization_script(format!(
            "if (location.origin === {o} && !sessionStorage.getItem('itk-test')) {{ sessionStorage.setItem('itk-test', '1'); localStorage.setItem('inktrace.auth', {a}); if ({p}) location.replace({p}); }} \
             if (location.origin === {o} && location.pathname.startsWith('/project/')) {{ let last = ''; const t0 = Date.now(); \
               const report = (why) => {{ const s = JSON.stringify({{ pdfPages: document.querySelectorAll('#pdf canvas').length, textSpans: document.querySelectorAll('#pdf .textLayer span').length, toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent), message: document.querySelector('.canvas-msg')?.textContent?.slice(0, 200) ?? null }}); if (s === last && why === 'change') return; last = s; window.__TAURI__?.core?.invoke('js_log', {{ level: 'test', url: location.href, msg: `${{Math.round((Date.now() - t0) / 1000)}}s ${{why}} ${{s}}` }}); }}; \
               addEventListener('DOMContentLoaded', () => new MutationObserver(() => report('change')).observe(document.body, {{ subtree: true, childList: true }})); \
               setTimeout(() => {{ document.getElementById('compile')?.click(); report('compile clicked'); }}, 20000); }}",
            o = serde_json::to_string(&origin).unwrap(),
            a = serde_json::to_string(&auth).unwrap(),
            p = serde_json::to_string(&open).unwrap()
        ));
    }
    builder
        .title("InkTrace")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 560.0)
        .visible(visible)
        .on_navigation(move |url| {
            if opens_inside(url, &server.lock().unwrap()) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                let _ = nav.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                let _ = popup.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            match event {
                // into Downloads, under a name not taken yet
                DownloadEvent::Requested { destination, .. } => {
                    if let Some(dir) = &downloads {
                        let name = destination.file_name().map(|n| n.to_owned()).unwrap_or_else(|| "download".into());
                        let mut p = dir.join(&name);
                        let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                        let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
                        let mut i = 1;
                        while p.exists() {
                            p = dir.join(format!("{stem} ({i}){ext}"));
                            i += 1;
                        }
                        *destination = p;
                    }
                }
                DownloadEvent::Finished { path: Some(p), success: true, .. } => {
                    let _ = reveal.opener().reveal_item_in_dir(p);
                }
                _ => {}
            }
            true
        })
        .build()?;
    Ok(())
}

fn status_label(app: &AppHandle) -> String {
    let st = app.state::<Shell>();
    let (state, code, failures) = {
        let a = st.agent.lock().unwrap();
        (a.state.clone(), a.code.clone(), a.failures)
    };
    st.tr(match (state.as_str(), code.as_str()) {
        ("connected", _) => "agent：在线",
        ("paused", _) => "agent：已暂停",
        ("starting", _) => "agent：正在启动",
        ("error", "token_refused") => "agent：需要重新连接",
        // it stops as it starts (not the network): say so, so nobody looks at the connection first
        ("error", "stopped") if failures >= 2 => "agent：一启动就退出，正在重试",
        ("error", "stopped") => "agent：正在重新启动",
        ("error", "missing" | "spawn") => "agent：启动不了",
        ("error", _) => "agent：连不上服务器",
        _ => "agent：没有连接",
    })
}

fn refresh_tray(app: &AppHandle) {
    let st = app.state::<Shell>();
    let label = status_label(app);
    let paused = st.settings.lock().unwrap().paused;
    let login = app.autolaunch().is_enabled().unwrap_or(false);
    let update = st.update.lock().unwrap().clone();
    let mut tray = st.tray.lock().unwrap();
    let Some(t) = tray.as_mut() else { return };
    let _ = t.status.set_text(&label);
    let _ = t.open.set_text(st.tr("打开 InkTrace"));
    let _ = t.server.set_text(st.tr("更换服务器…"));
    let _ = t.pause.set_text(st.tr("暂停 agent"));
    let _ = t.pause.set_checked(paused);
    let _ = t.login.set_text(st.tr("开机时启动"));
    let _ = t.login.set_checked(login);
    let _ = t.quit.set_text(st.tr("退出 InkTrace"));
    if let Some((v, _)) = update {
        let text = st.tr("有新版本 {0}，点此下载").replace("{0}", &v);
        match &t.update {
            Some(item) => {
                let _ = item.set_text(&text);
            }
            None => {
                if let Ok(item) = MenuItem::with_id(app, "update", &text, true, None::<&str>) {
                    let _ = t.menu.insert(&item, 0);
                    t.update = Some(item);
                }
            }
        }
    }
    if let Some(icon) = app.tray_by_id("main") {
        let _ = icon.set_tooltip(Some(format!("InkTrace · {label}")));
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let st = app.state::<Shell>();
    let open = MenuItem::with_id(app, "open", st.tr("打开 InkTrace"), true, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", st.tr("agent：没有连接"), false, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", st.tr("暂停 agent"), true, st.settings.lock().unwrap().paused, None::<&str>)?;
    let login = CheckMenuItem::with_id(app, "login", st.tr("开机时启动"), true, app.autolaunch().is_enabled().unwrap_or(false), None::<&str>)?;
    let server = MenuItem::with_id(app, "server", st.tr("更换服务器…"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", st.tr("退出 InkTrace"), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &PredefinedMenuItem::separator(app)?, &status, &pause, &login, &server, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main").tooltip("InkTrace").menu(&menu).show_menu_on_left_click(true).on_menu_event(|app, ev| match ev.id().as_ref() {
        "open" => show_main(app),
        // the app's own page, with the address field (for a server of one's own)
        "server" => {
            show_main(app);
            if let Some(w) = app.get_webview_window("main") {
                let page = if cfg!(windows) { "http://tauri.localhost/index.html?change=1" } else { "tauri://localhost/index.html?change=1" };
                if let Ok(u) = Url::parse(page) {
                    let _ = w.navigate(u);
                }
            }
        }
        "pause" => {
            let paused = !app.state::<Shell>().settings.lock().unwrap().paused;
            agent_pause(app.clone(), paused);
        }
        "login" => {
            let al = app.autolaunch();
            let _ = if al.is_enabled().unwrap_or(false) { al.disable() } else { al.enable() };
            refresh_tray(app);
        }
        "update" => {
            if let Some((_, page)) = app.state::<Shell>().update.lock().unwrap().clone() {
                let _ = app.opener().open_url(page, None::<&str>);
            }
        }
        "quit" => quit_app(app),
        _ => {}
    });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    *st.tray.lock().unwrap() = Some(TrayItems { status, open, server, pause, login, quit, menu, update: None });
    Ok(())
}

fn quit_app(app: &AppHandle) {
    *app.state::<Shell>().quitting.lock().unwrap() = true;
    stop_agent(app);
    app.exit(0);
}

// ------------------------------------------------------------------ updates: a notice when GitHub has a newer release

fn newer(a: &str, b: &str) -> bool {
    let parse = |s: &str| s.split(['.', '-']).take(3).map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    parse(a) > parse(b)
}

fn watch_releases(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(20));
        loop {
            let mine = app.package_info().version.to_string();
            let found = ureq::get(RELEASES_API)
                .set("User-Agent", "InkTrace-desktop")
                .set("Accept", "application/vnd.github+json")
                .timeout(Duration::from_secs(20))
                .call()
                .ok()
                .and_then(|r| r.into_json::<Vec<Value>>().ok())
                .and_then(|list| {
                    list.into_iter()
                        .filter(|r| !r["draft"].as_bool().unwrap_or(true) && !r["prerelease"].as_bool().unwrap_or(true))
                        .filter_map(|r| Some((r["tag_name"].as_str()?.strip_prefix("desktop-v")?.to_string(), r["html_url"].as_str()?.to_string())))
                        .max_by(|a, b| if newer(&a.0, &b.0) { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less })
                });
            if let Some((v, page)) = found {
                if newer(&v, &mine) {
                    *app.state::<Shell>().update.lock().unwrap() = Some((v, page));
                    refresh_tray(&app);
                }
            }
            std::thread::sleep(Duration::from_secs(12 * 3600));
        }
    });
}

// ------------------------------------------------------------------

fn main() {
    let hidden = std::env::args().any(|a| a == "--hidden");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![settings, set_server, set_lang, agent_status, agent_connect, agent_pause, agent_disconnect, open_external, js_log])
        .setup(move |app| {
            let h = app.handle().clone();
            let settings = load_settings(&h);
            let server = settings.server.clone().and_then(|s| normalize_server(&s).ok()).unwrap_or_else(|| DEFAULT_SERVER.to_string());
            // the tray's words: the same file as the app's page
            let strings = app
                .asset_resolver()
                .get("strings.json".into())
                .and_then(|a| serde_json::from_slice::<HashMap<String, HashMap<String, String>>>(&a.bytes).ok())
                .unwrap_or_default();
            app.manage(Shell {
                settings: Mutex::new(settings),
                agent: Mutex::new(Agent { state: "off".into(), sources: json!([]), ..Default::default() }),
                server: Arc::new(Mutex::new(server.clone())),
                allowed: Mutex::new(HashSet::new()),
                strings,
                tray: Mutex::new(None),
                update: Mutex::new(None),
                quitting: Mutex::new(false),
            });
            #[cfg(target_os = "macos")]
            {
                let menu = Menu::default(&h)?;
                app.set_menu(menu)?;
            }
            allow_server(&h, &server);
            build_tray(&h)?;
            create_main(&h, !hidden)?;
            start_agent(&h);
            watch_releases(h.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // closing the window keeps the app (and its agent) running in the tray
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !*window.app_handle().state::<Shell>().quitting.lock().unwrap() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the InkTrace app")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            RunEvent::ExitRequested { .. } => {
                *app.state::<Shell>().quitting.lock().unwrap() = true;
                stop_agent(app);
            }
            _ => {}
        });
}
