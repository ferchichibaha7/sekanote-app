//! Built-in sync through the user's own Google Drive: credentials, background loop and status.

pub mod drive;
pub mod engine;

use anyhow::{anyhow, Result};
use drive::{Credentials, Drive};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Optional OAuth client baked in at build time, so users don't need their own Google Cloud setup.
const BUILTIN_CLIENT_ID: Option<&str> = option_env!("SEKANOTE_GOOGLE_CLIENT_ID");
const BUILTIN_CLIENT_SECRET: Option<&str> = option_env!("SEKANOTE_GOOGLE_CLIENT_SECRET");
const INTERVAL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Default)]
pub struct SyncStatus {
    /// "google" (Google Drive) or None when sync is off.
    pub provider: Option<String>,
    pub connected: bool,
    pub account: Option<String>,
    pub has_client: bool,
    pub state: String,
    pub last_sync: Option<i64>,
    pub last_error: Option<String>,
    pub remote_folder: Option<String>,
    pub conflicts: Vec<String>,
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted: usize,
    /// Files the remote refused (too large / storage full) in the last run.
    pub skipped: Vec<String>,
}

/// Credentials are written owner-only.
fn save_private(p: &Path, data: &[u8]) -> Result<()> {
    if let Some(d) = p.parent() {
        fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension("json.tmp");
    {
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;
        let mut o = fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        o.mode(0o600);
        use std::io::Write;
        let mut f = o.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    }
    fs::rename(&tmp, p)?;
    Ok(())
}

fn creds_path() -> PathBuf {
    crate::config::config_dir().join("google.json")
}

fn load_creds() -> Credentials {
    let mut c: Credentials =
        fs::read_to_string(creds_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if c.client_id.is_empty() {
        if let (Some(id), Some(secret)) = (BUILTIN_CLIENT_ID, BUILTIN_CLIENT_SECRET) {
            c.client_id = id.to_string();
            c.client_secret = secret.to_string();
        }
    }
    c
}

fn save_creds(c: &Credentials) -> Result<()> {
    save_private(&creds_path(), &serde_json::to_vec_pretty(c)?)
}

type Emit = Arc<dyn Fn(&SyncStatus, &[String]) + Send + Sync>;
type RootFn = Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>;

pub struct SyncManager {
    status: Mutex<SyncStatus>,
    creds: Mutex<Credentials>,
    drive: Mutex<Option<(PathBuf, Drive)>>,
    run_lock: Mutex<()>,
    wake: (Mutex<bool>, Condvar),
    emit: Mutex<Option<Emit>>,
    root: Mutex<Option<RootFn>>,
}

fn is_offline(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        c.downcast_ref::<reqwest::Error>().map(|r| r.is_connect() || r.is_timeout()).unwrap_or(false)
    })
}

impl SyncManager {
    pub fn new() -> Arc<Self> {
        let creds = load_creds();
        let on = creds.refresh_token.is_some();
        let st = SyncStatus { state: if on { "idle".into() } else { "off".into() }, ..Default::default() };
        Arc::new(SyncManager {
            status: Mutex::new(st),
            creds: Mutex::new(creds),
            drive: Mutex::new(None),
            run_lock: Mutex::new(()),
            wake: (Mutex::new(false), Condvar::new()),
            emit: Mutex::new(None),
            root: Mutex::new(None),
        })
    }

    /// Re-read saved credentials (after the platform data dir is known, e.g. on Android).
    pub fn reload_creds(&self) {
        let c = load_creds();
        *self.creds.lock() = c;
    }

    /// Start the background loop. `root` returns the open vault folder; `emit` publishes status.
    pub fn start(self: &Arc<Self>, root: RootFn, emit: Emit) {
        *self.root.lock() = Some(root);
        *self.emit.lock() = Some(emit);
        let me = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            loop {
                if me.status().connected {
                    let _ = me.run();
                }
                let triggered = {
                    let (lock, cv) = &me.wake;
                    let mut woken = lock.lock();
                    if !*woken {
                        cv.wait_for(&mut woken, INTERVAL);
                    }
                    std::mem::replace(&mut *woken, false)
                };
                if triggered {
                    // Let bursts of edits (autosave, AI writing many notes) settle into one pass.
                    std::thread::sleep(Duration::from_secs(3));
                    *me.wake.0.lock() = false;
                }
            }
        });
    }

    /// Ask the background loop to sync soon (e.g. after local edits or window focus).
    pub fn trigger(&self) {
        let (lock, cv) = &self.wake;
        *lock.lock() = true;
        cv.notify_one();
    }

    fn publish(&self, changed: &[String]) {
        let st = self.status();
        if let Some(e) = self.emit.lock().clone() {
            e(&st, changed);
        }
    }

    pub fn status(&self) -> SyncStatus {
        let c = self.creds.lock();
        let mut s = self.status.lock().clone();
        s.has_client = !c.client_id.is_empty();
        if c.refresh_token.is_some() {
            s.provider = Some("google".into());
            s.connected = true;
            s.account = c.account.clone();
        } else {
            s.provider = None;
            s.connected = false;
            s.account = None;
        }
        if !s.connected {
            s.state = "off".into();
        }
        s
    }

    pub fn set_client(&self, id: &str, secret: &str) -> Result<()> {
        let (id, secret) = (id.trim(), secret.trim());
        if id.is_empty() || secret.is_empty() {
            return Err(anyhow!("client ID and secret are both required"));
        }
        let mut c = self.creds.lock();
        if c.client_id != id {
            c.refresh_token = None;
            c.account = None;
        }
        c.client_id = id.into();
        c.client_secret = secret.into();
        save_creds(&c)?;
        drop(c);
        *self.drive.lock() = None;
        self.publish(&[]);
        Ok(())
    }

    pub fn connect(&self, open_url: &dyn Fn(&str) -> Result<()>) -> Result<SyncStatus> {
        let c = self.creds.lock().clone();
        if c.client_id.is_empty() {
            return Err(anyhow!("set up a Google client first"));
        }
        let rt = drive::sign_in(&c.client_id, &c.client_secret, open_url)?;
        let mut nc = c.clone();
        nc.refresh_token = Some(rt);
        let mut d = Drive::new(nc.clone(), "check", None)?;
        nc.account = d.account_email().ok();
        save_creds(&nc)?;
        *self.creds.lock() = nc;
        *self.drive.lock() = None;
        if let Some(root) = self.root.lock().clone().and_then(|f| f()) {
            // A fresh sign-in starts from a clean slate (merges by content, nothing is deleted).
            engine::reset_state(&root);
        }
        {
            let mut s = self.status.lock();
            s.state = "idle".into();
            s.last_error = None;
        }
        self.publish(&[]);
        self.trigger();
        Ok(self.status())
    }

    /// Names of the vaults stored in the connected Google Drive.
    pub fn drive_vaults(&self) -> Result<Vec<String>> {
        let creds = self.creds.lock().clone();
        if creds.refresh_token.is_none() {
            return Ok(vec![]);
        }
        Drive::new(creds, "", None)?.vaults()
    }

    /// Run `f` while no sync pass is touching any vault folder.
    pub fn while_paused<T>(&self, f: impl FnOnce() -> T) -> T {
        let _guard = self.run_lock.lock();
        *self.drive.lock() = None;
        f()
    }

    /// Give the Drive folder of the vault at `root` a new name. Nothing to do when it never synced.
    pub fn rename_drive_folder(&self, root: &Path, name: &str) -> Result<()> {
        let creds = self.creds.lock().clone();
        match (creds.refresh_token.is_some(), linked_folder(root)) {
            (true, Some(id)) => Drive::new(creds, name, Some(id))?.rename_folder(name),
            _ => Ok(()),
        }
    }

    pub fn disconnect(&self) -> Result<SyncStatus> {
        let mut c = self.creds.lock();
        c.refresh_token = None;
        c.account = None;
        save_creds(&c)?;
        drop(c);
        *self.drive.lock() = None;
        if let Some(root) = self.root.lock().clone().and_then(|f| f()) {
            engine::reset_state(&root);
        }
        {
            let mut s = self.status.lock();
            *s = SyncStatus { state: "off".into(), ..Default::default() };
        }
        self.publish(&[]);
        Ok(self.status())
    }

    /// Run one sync pass now (no-op if one is already running).
    pub fn run(&self) -> Result<SyncStatus> {
        let Some(_guard) = self.run_lock.try_lock() else { return Ok(self.status()) };
        let creds = self.creds.lock().clone();
        if creds.refresh_token.is_none() {
            return Ok(self.status());
        }
        let Some(root) = self.root.lock().clone().and_then(|f| f()) else { return Ok(self.status()) };
        self.status.lock().state = "syncing".into();
        self.publish(&[]);
        let result = (|| -> Result<(engine::Report, String)> {
            let mut slot = self.drive.lock();
            if slot.as_ref().map(|(r, _)| r != &root).unwrap_or(true) {
                let name = root.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Vault".into());
                *slot = Some((root.clone(), Drive::new(creds.clone(), &name, linked_folder(&root))?));
            }
            let (_, d) = slot.as_mut().unwrap();
            let rep = engine::sync(&root, d, &device_name())?;
            let folder = root.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            Ok((rep, folder))
        })();

        let changed = match result {
            Ok((rep, folder)) => {
                let mut s = self.status.lock();
                s.state = "idle".into();
                s.last_sync = Some(chrono::Utc::now().timestamp_millis());
                s.last_error = None;
                s.remote_folder = Some(folder);
                s.uploaded = rep.uploaded;
                s.downloaded = rep.downloaded + rep.merged;
                s.deleted = rep.deleted;
                s.skipped = rep.skipped.clone();
                s.skipped.truncate(20);
                for c in rep.conflicts.iter().rev() {
                    s.conflicts.retain(|x| x != c);
                    s.conflicts.insert(0, c.clone());
                }
                s.conflicts.retain(|c| root.join(c).exists());
                s.conflicts.truncate(20);
                rep.changed_local
            }
            Err(e) => {
                let mut s = self.status.lock();
                s.state = if is_offline(&e) { "offline".into() } else { "error".into() };
                s.last_error = Some(format!("{e:#}"));
                if format!("{e:#}").contains("invalid_grant") {
                    // Token revoked or expired: require a new sign-in.
                    drop(s);
                    let mut c = self.creds.lock();
                    c.refresh_token = None;
                    let _ = save_creds(&c);
                    self.status.lock().last_error = Some("Google sign-in expired. Please sign in again.".into());
                }
                vec![]
            }
        };
        self.publish(&changed);
        Ok(self.status())
    }
}

/// The Drive folder id a vault last synced with.
pub fn linked_folder(root: &Path) -> Option<String> {
    Some(engine::load_state(root).remote).filter(|r| !r.is_empty())
}

fn device_name() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .or_else(|| fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "this device".into())
}

pub fn is_sync_temp(p: &Path) -> bool {
    p.to_string_lossy().ends_with(".mymind-sync")
}
