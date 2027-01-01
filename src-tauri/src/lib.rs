pub mod config;
pub mod history;
pub mod ink;
pub mod mcp;
pub mod sync;
pub mod vault;

use config::Config;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use vault::{Backlink, Graph, NoteMeta, SearchHit, TagCount, TreeNode, Vault};

pub struct AppState {
    vault: Arc<RwLock<Option<Vault>>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    sync: Arc<sync::SyncManager>,
}

impl Default for AppState {
    fn default() -> Self {
        AppState { vault: Default::default(), watcher: Default::default(), sync: sync::SyncManager::new() }
    }
}

#[derive(Serialize, Clone)]
pub struct VaultInfo {
    root: String,
    name: String,
    recent: Vec<String>,
}

type R<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn with_vault<T>(st: &State<AppState>, f: impl FnOnce(&Vault) -> anyhow::Result<T>) -> R<T> {
    let g = st.vault.read();
    let v = g.as_ref().ok_or("no vault open")?;
    f(v).map_err(err)
}

fn with_vault_mut<T>(st: &State<AppState>, f: impl FnOnce(&mut Vault) -> anyhow::Result<T>) -> R<T> {
    let mut g = st.vault.write();
    let v = g.as_mut().ok_or("no vault open")?;
    f(v).map_err(err)
}

fn info(root: &PathBuf) -> VaultInfo {
    VaultInfo {
        root: root.display().to_string(),
        name: root.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        recent: Config::load().recent.iter().map(|p| p.display().to_string()).collect(),
    }
}

/// Open a vault, (re)start the filesystem watcher, and remember it in config.
fn open_vault_inner(app: &AppHandle, st: &State<AppState>, root: PathBuf) -> R<VaultInfo> {
    config::seed_vault(&root).map_err(err)?;
    let v = Vault::open(root).map_err(err)?;
    let root = v.root.clone();
    *st.vault.write() = Some(v);
    let mut cfg = Config::load();
    cfg.set_vault(root.clone());

    // Watcher: batch events for 120ms, update the index, notify the UI.
    let (tx, rx) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
    let mut w = notify::recommended_watcher(tx).map_err(err)?;
    w.watch(&root, RecursiveMode::Recursive).map_err(err)?;
    *st.watcher.lock() = Some(w);
    let vault = st.vault.clone();
    let syncm = st.sync.clone();
    let app = app.clone();
    let watch_root = root.clone();
    std::thread::spawn(move || loop {
        let Ok(first) = rx.recv() else { break }; // channel closes when watcher is replaced
        let mut paths: HashSet<PathBuf> = HashSet::new();
        let mut push = |r: notify::Result<notify::Event>| {
            if let Ok(ev) = r {
                if !matches!(ev.kind, notify::EventKind::Access(_)) {
                    paths.extend(ev.paths);
                }
            }
        };
        push(first);
        while let Ok(r) = rx.recv_timeout(Duration::from_millis(120)) {
            push(r);
        }
        let mut changed = vec![];
        {
            let mut g = vault.write();
            match g.as_mut() {
                Some(v) if v.root == watch_root => {
                    for p in &paths {
                        if p.to_string_lossy().ends_with(".mymind-tmp") || sync::is_sync_temp(p) {
                            continue;
                        }
                        if let Some(rel) = v.refresh_path(p) {
                            changed.push(rel);
                        }
                    }
                }
                _ => break, // a different vault is open now
            }
        }
        if !changed.is_empty() {
            changed.sort();
            changed.dedup();
            let _ = app.emit("vault-changed", changed);
            syncm.trigger();
        }
    });
    st.sync.trigger();
    Ok(info(&root))
}

#[tauri::command]
fn get_vault(app: AppHandle, st: State<AppState>) -> R<VaultInfo> {
    if let Some(v) = st.vault.read().as_ref() {
        return Ok(info(&v.root));
    }
    let root = config::resolve_vault(None);
    open_vault_inner(&app, &st, root)
}

#[tauri::command]
fn open_vault(app: AppHandle, st: State<AppState>, path: String) -> R<VaultInfo> {
    open_vault_inner(&app, &st, PathBuf::from(path))
}

// ---- vault manager (src/ui/vaults.ts)
#[tauri::command]
async fn list_vaults(st: State<'_, AppState>) -> R<Vec<config::VaultEntry>> {
    let current = st.vault.read().as_ref().map(|v| v.root.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let recent = Config::load().recent;
        recent.iter().map(|p| config::vault_entry(p, Some(p) == current.as_ref())).collect()
    })
    .await
    .map_err(err)
}

/// Create an empty vault and open it. With sync on, a vault of this name in Drive fills it.
#[tauri::command]
fn create_vault(app: AppHandle, st: State<AppState>, name: String) -> R<VaultInfo> {
    let name = config::valid_vault_name(&name)?;
    let root = config::vaults_dir().join(&name);
    let taken = Config::load().recent.iter().any(|p| p.is_dir() && p.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(&name)));
    if taken || root.exists() {
        return Err(format!("You already have a vault called “{name}”."));
    }
    std::fs::create_dir_all(&root).map_err(err)?;
    open_vault_inner(&app, &st, root)
}

/// Rename a vault's folder, and its Google Drive folder when it has one.
#[tauri::command]
async fn rename_vault(app: AppHandle, path: String, name: String) -> R<VaultInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let from = PathBuf::from(&path);
        let mut cfg = Config::load();
        if !cfg.recent.contains(&from) {
            return Err("That vault isn't in your list.".into());
        }
        let current = st.vault.read().as_ref().map(|v| v.root.clone());
        let is_current = current.as_ref() == Some(&from);
        let to = st.sync.while_paused(|| -> R<PathBuf> {
            let to = config::rename_vault_dir(&from, &name)?;
            for r in cfg.recent.iter_mut().filter(|r| **r == from) {
                *r = to.clone();
            }
            if cfg.vault.as_ref() == Some(&from) {
                cfg.vault = Some(to.clone());
            }
            cfg.save();
            if is_current {
                open_vault_inner(&app, &st, to.clone())?;
            }
            Ok(to)
        })?;
        // The vault stays linked by folder id, so a failure here only leaves the old name in Drive.
        let _ = st.sync.rename_drive_folder(&to, &name);
        let root = st.vault.read().as_ref().map(|v| v.root.clone()).unwrap_or(to);
        Ok(info(&root))
    })
    .await
    .map_err(err)?
}

/// Take a vault off the list. Its folder and notes are not touched.
#[tauri::command]
fn forget_vault(st: State<AppState>, path: String) -> R<()> {
    let p = PathBuf::from(path);
    if st.vault.read().as_ref().is_some_and(|v| v.root == p) {
        return Err("Open another vault first.".into());
    }
    let mut cfg = Config::load();
    cfg.recent.retain(|r| r != &p);
    cfg.save();
    Ok(())
}

#[tauri::command]
async fn drive_vaults(st: State<'_, AppState>) -> R<Vec<String>> {
    let m = st.sync.clone();
    tauri::async_runtime::spawn_blocking(move || m.drive_vaults()).await.map_err(err)?.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn list_tree(st: State<AppState>) -> R<TreeNode> {
    with_vault(&st, |v| Ok(v.tree()))
}

#[tauri::command]
fn get_index(st: State<AppState>) -> R<Vec<NoteMeta>> {
    with_vault(&st, |v| Ok(v.index()))
}

#[tauri::command]
fn read_note(st: State<AppState>, path: String) -> R<String> {
    with_vault(&st, |v| v.read(&path))
}

#[tauri::command]
fn write_note(st: State<AppState>, path: String, content: String) -> R<NoteMeta> {
    with_vault_mut(&st, |v| v.write(&path, &content))
}

#[tauri::command]
fn create_note(st: State<AppState>, dir: String, title: String, content: Option<String>) -> R<String> {
    with_vault_mut(&st, |v| v.create_note(&dir, &title, content.as_deref()))
}

#[tauri::command]
fn create_folder(st: State<AppState>, path: String) -> R<()> {
    with_vault(&st, |v| v.create_folder(&path))
}

#[tauri::command]
fn rename_path(st: State<AppState>, from: String, to: String) -> R<usize> {
    with_vault_mut(&st, |v| v.rename(&from, &to))
}

#[tauri::command]
fn delete_path(st: State<AppState>, path: String) -> R<()> {
    with_vault_mut(&st, |v| v.trash(&path))
}

#[tauri::command]
fn search(st: State<AppState>, query: String, limit: Option<usize>) -> R<Vec<SearchHit>> {
    with_vault(&st, |v| Ok(v.search(&query, limit.unwrap_or(50))))
}

#[tauri::command]
fn backlinks(st: State<AppState>, path: String) -> R<Vec<Backlink>> {
    with_vault(&st, |v| Ok(v.backlinks(&path)))
}

#[tauri::command]
fn graph(st: State<AppState>) -> R<Graph> {
    with_vault(&st, |v| Ok(v.graph()))
}

#[tauri::command]
fn tags(st: State<AppState>) -> R<Vec<TagCount>> {
    with_vault(&st, |v| Ok(v.tags()))
}

#[tauri::command]
fn resolve_link(st: State<AppState>, target: String, from: Option<String>) -> R<Option<String>> {
    with_vault(&st, |v| Ok(v.resolve(&target, from.as_deref())))
}

#[tauri::command]
fn abs_path(st: State<AppState>, path: String) -> R<String> {
    with_vault(&st, |v| Ok(v.abs(&path)?.display().to_string()))
}

#[tauri::command]
fn daily_note(st: State<AppState>) -> R<String> {
    with_vault_mut(&st, |v| {
        let now = chrono::Local::now();
        let rel = format!("Daily/{}.md", now.format("%Y-%m-%d"));
        if !v.abs(&rel)?.exists() {
            let body = format!(
                "---\ntitle: {date}\ntags: [daily]\ncreated: {date} {time}\n---\n\n# {pretty}\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n",
                date = now.format("%Y-%m-%d"),
                time = now.format("%H:%M"),
                pretty = now.format("%A, %B %-d %Y")
            );
            v.write(&rel, &body)?;
        }
        Ok(rel)
    })
}

#[tauri::command]
fn import_markdown(st: State<AppState>, text: String, dir: Option<String>) -> R<Vec<String>> {
    with_vault_mut(&st, |v| v.import_markdown(&text, dir.as_deref().unwrap_or("Inbox")))
}

#[tauri::command]
fn conventions() -> String {
    config::CONVENTIONS.to_string()
}

#[tauri::command]
fn open_external(app: AppHandle, st: State<AppState>, path: String) -> R<()> {
    let target = if path.starts_with("http://") || path.starts_with("https://") || path.starts_with("mailto:") {
        path
    } else {
        with_vault(&st, |v| Ok(v.abs(&path)?.display().to_string()))?
    };
    open_target(&app, &target)
}

#[cfg(target_os = "linux")]
fn open_target(_app: &AppHandle, target: &str) -> R<()> {
    std::process::Command::new("xdg-open").arg(target).spawn().map_err(err)?;
    Ok(())
}

#[cfg(all(desktop, not(target_os = "linux")))]
fn open_target(app: &AppHandle, target: &str) -> R<()> {
    use tauri_plugin_opener::OpenerExt;
    if target.contains("://") || target.starts_with("mailto:") {
        app.opener().open_url(target, None::<&str>).map_err(err)
    } else {
        app.opener().open_path(target, None::<&str>).map_err(err)
    }
}

#[cfg(mobile)]
fn open_target(app: &AppHandle, target: &str) -> R<()> {
    use tauri_plugin_opener::OpenerExt;
    if target.contains("://") || target.starts_with("mailto:") {
        app.opener().open_url(target, None::<&str>).map_err(err)
    } else {
        Err("Opening vault files in other apps isn't available on mobile yet".into())
    }
}

#[tauri::command]
fn sync_status(st: State<AppState>) -> sync::SyncStatus {
    st.sync.status()
}

#[tauri::command]
fn sync_set_client(st: State<AppState>, client_id: String, client_secret: String) -> R<()> {
    st.sync.set_client(&client_id, &client_secret).map_err(err)
}

#[tauri::command]
async fn sync_connect(app: AppHandle, st: State<'_, AppState>) -> R<sync::SyncStatus> {
    let m = st.sync.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        let open = |url: &str| app.opener().open_url(url, None::<&str>).map_err(|e| anyhow::anyhow!("cannot open browser: {e}"));
        m.connect(&open)
    })
    .await
    .map_err(err)?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn sync_disconnect(st: State<AppState>) -> R<sync::SyncStatus> {
    st.sync.disconnect().map_err(err)
}

#[tauri::command]
async fn sync_now(st: State<'_, AppState>) -> R<sync::SyncStatus> {
    let m = st.sync.clone();
    tauri::async_runtime::spawn_blocking(move || m.run()).await.map_err(err)?.map_err(|e| format!("{e:#}"))
}

/// Info the UI shows in "Connect AI" (command to register the MCP server).
// ---- version history + attachments (src/features/history.ts, src/features/attachments.ts)
#[tauri::command]
fn history_list(st: State<AppState>, path: String) -> R<Vec<history::Snapshot>> {
    with_vault(&st, |v| history::list(&v.root, &path))
}

#[tauri::command]
fn history_read(st: State<AppState>, path: String, id: String) -> R<String> {
    with_vault(&st, |v| history::read(&v.root, &path, &id))
}

#[tauri::command]
fn history_snapshot(st: State<AppState>, path: String, content: String, source: String) -> R<bool> {
    with_vault(&st, |v| history::snapshot(&v.root, &path, &content, &source))
}

#[tauri::command]
fn write_attachment(st: State<AppState>, dir: String, name: String, data: String) -> R<String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).map_err(err)?;
    with_vault(&st, |v| history::write_attachment(&v.root, &dir, &name, &bytes))
}

/// Path Claude should launch: the AppImage file itself (not its temporary mount), else this binary.
fn mcp_exe() -> Result<String, String> {
    if let Ok(a) = std::env::var("APPIMAGE") {
        if !a.is_empty() {
            return Ok(a);
        }
    }
    let exe = std::env::current_exe().map_err(err)?;
    Ok(exe.display().to_string())
}

#[tauri::command]
fn mcp_command(st: State<AppState>) -> R<String> {
    let exe = mcp_exe()?;
    let root = with_vault(&st, |v| Ok(v.root.display().to_string()))?;
    Ok(format!("{exe}\u{1f}{root}"))
}


/// One-click "Connect Claude": add sekanote to Claude Desktop's config (merged, old file backed up)
/// and to Claude Code if its CLI is installed. Returns one line per app.
#[tauri::command]
fn mcp_install(st: State<AppState>) -> R<Vec<String>> {
    let exe = mcp_exe()?;
    let root = with_vault(&st, |v| Ok(v.root.display().to_string()))?;
    let mut out = Vec::new();
    let entry = serde_json::json!({ "command": exe, "args": ["mcp", "--vault", root] });
    let cfg_dir = dirs::config_dir().ok_or("no config folder")?.join("Claude");
    let path = cfg_dir.join("claude_desktop_config.json");
    let res: Result<(), String> = (|| {
        std::fs::create_dir_all(&cfg_dir).map_err(err)?;
        let mut cfg: serde_json::Value = match std::fs::read_to_string(&path) {
            Ok(t) if !t.trim().is_empty() => {
                let _ = std::fs::write(path.with_extension("json.bak"), &t);
                serde_json::from_str(&t).map_err(|e| format!("its config file isn't valid JSON ({e})"))?
            }
            _ => serde_json::json!({}),
        };
        if !cfg.is_object() {
            cfg = serde_json::json!({});
        }
        let servers = cfg.as_object_mut().unwrap().entry("mcpServers").or_insert_with(|| serde_json::json!({}));
        if !servers.is_object() {
            *servers = serde_json::json!({});
        }
        servers.as_object_mut().unwrap().insert("sekanote".into(), entry.clone());
        std::fs::write(&path, serde_json::to_string_pretty(&cfg).map_err(err)?).map_err(err)?;
        Ok(())
    })();
    out.push(match res {
        Ok(()) => "Claude desktop app: connected. Quit Claude from the tray and open it again.".into(),
        Err(e) => format!("Claude desktop app: couldn't connect: {e}"),
    });
    // Claude Code: only if the `claude` CLI is on PATH (also check the usual install spot).
    let home = dirs::home_dir().unwrap_or_default();
    let cands = [std::path::PathBuf::from("claude"), home.join(".local/bin/claude"), home.join(".claude/local/claude")];
    let mut done = false;
    for c in cands.iter() {
        let probe = std::process::Command::new(c).arg("--version").output();
        if probe.map(|o| o.status.success()).unwrap_or(false) {
            let _ = std::process::Command::new(c).args(["mcp", "remove", "--scope", "user", "sekanote"]).output();
            let r = std::process::Command::new(c)
                .args(["mcp", "add", "--scope", "user", "sekanote", "--", &exe, "mcp", "--vault", &root])
                .output();
            out.push(match r {
                Ok(o) if o.status.success() => "Claude Code: connected. Start a new session to use it.".into(),
                Ok(o) => format!("Claude Code: couldn't connect: {}", String::from_utf8_lossy(&o.stderr).trim()),
                Err(e) => format!("Claude Code: couldn't connect: {e}"),
            });
            done = true;
            break;
        }
    }
    if !done {
        out.push("Claude Code: not installed, skipped.".into());
    }
    Ok(out)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    config::import_from_mymind();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .on_window_event(|w, ev| {
            if let tauri::WindowEvent::Focused(true) = ev {
                w.state::<AppState>().sync.trigger();
            }
        })
        .setup(|app| {
            // Mobile has no home/config dir: keep config, credentials and the default vault in app data.
            if let Ok(dir) = app.path().app_data_dir() {
                if cfg!(mobile) || dirs::home_dir().is_none() {
                    let _ = std::fs::create_dir_all(&dir);
                    config::set_data_dir(dir);
                }
            }
            let st = app.state::<AppState>();
            st.sync.reload_creds();
            let vault = st.vault.clone();
            let handle = app.handle().clone();
            st.sync.start(
                Arc::new(move || vault.read().as_ref().map(|v| v.root.clone())),
                Arc::new(move |status, _changed| {
                    let _ = handle.emit("sync-status", status.clone());
                }),
            );
            // Make sure the window has focus on startup.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_vault,
            open_vault,
            list_tree,
            get_index,
            read_note,
            write_note,
            create_note,
            create_folder,
            rename_path,
            delete_path,
            search,
            backlinks,
            graph,
            tags,
            resolve_link,
            abs_path,
            daily_note,
            conventions,
            import_markdown,
            open_external,
            mcp_command,
            mcp_install,
            sync_status,
            sync_set_client,
            sync_connect,
            sync_disconnect,
            sync_now,
            list_vaults,
            create_vault,
            rename_vault,
            forget_vault,
            drive_vaults,
            history_list,
            history_read,
            history_snapshot,
            write_attachment
        ])
        .run(tauri::generate_context!())
        .expect("error while running sekanote");
}
