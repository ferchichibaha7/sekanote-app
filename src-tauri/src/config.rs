//! Persistent app config (~/.config/sekanote/config.json) and first-run vault seeding.

use serde::{Deserialize, Serialize};
use std::fs;
use once_cell::sync::OnceCell;
use std::path::PathBuf;

/// On mobile there is no home/config dir: the app sets its private data dir at startup.
static DATA_DIR: OnceCell<PathBuf> = OnceCell::new();

pub fn set_data_dir(p: PathBuf) {
    let _ = DATA_DIR.set(p);
}

/// Directory holding sekanote's own config files (config.json, google.json).
pub fn config_dir() -> PathBuf {
    if let Some(d) = DATA_DIR.get() {
        return d.clone();
    }
    dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("sekanote")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Config {
    pub vault: Option<PathBuf>,
    #[serde(default)]
    pub recent: Vec<PathBuf>,
}

fn config_path() -> PathBuf {
    config_dir().join("config.json")
}

impl Config {
    pub fn load() -> Self {
        fs::read_to_string(config_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn save(&self) {
        let p = config_path();
        if let Some(d) = p.parent() {
            let _ = fs::create_dir_all(d);
        }
        let _ = fs::write(p, serde_json::to_string_pretty(self).unwrap_or_default());
    }

    pub fn set_vault(&mut self, p: PathBuf) {
        self.recent.retain(|r| r != &p);
        self.recent.insert(0, p.clone());
        self.recent.truncate(50);
        self.vault = Some(p);
        self.save();
    }
}

/// First run on a computer that has MyMind (this app's old name): copy its settings and the web
/// view's saved preferences. Copies only, so MyMind itself keeps working unchanged.
#[cfg(desktop)]
pub fn import_from_mymind() {
    let (Some(cfg), Some(data)) = (dirs::config_dir(), dirs::data_dir()) else { return };
    import_settings(&cfg, &data);
}

#[cfg_attr(mobile, allow(dead_code))]
fn import_settings(cfg: &std::path::Path, data: &std::path::Path) {
    let (old, new) = (cfg.join("mymind"), cfg.join("sekanote"));
    if new.exists() || !old.is_dir() {
        return;
    }
    if fs::create_dir_all(&new).is_err() {
        return;
    }
    for f in ["config.json", "google.json"] {
        let _ = fs::copy(old.join(f), new.join(f)); // keeps the owner-only mode of google.json
    }
    let (from, to) = (data.join("app.mymind.notes"), data.join("app.sekadev.sekanote"));
    if from.is_dir() && !to.exists() {
        for e in walkdir::WalkDir::new(&from).into_iter().flatten() {
            let Ok(rel) = e.path().strip_prefix(&from) else { continue };
            if e.file_type().is_dir() {
                let _ = fs::create_dir_all(to.join(rel));
            } else if e.file_type().is_file() {
                let _ = fs::copy(e.path(), to.join(rel));
            }
        }
    }
}

pub fn default_vault() -> PathBuf {
    if let Some(old) = dirs::home_dir().map(|h| h.join("MyMind")).filter(|p| p.is_dir()) {
        return old;
    }
    vaults_dir().join("Notes")
}

/// Where vaults created in the app live.
pub fn vaults_dir() -> PathBuf {
    if let Some(d) = DATA_DIR.get() {
        if cfg!(mobile) || dirs::home_dir().is_none() {
            return d.join("vaults");
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join("sekanote")
}

/// A vault name that is safe as a folder name on every platform, or an explanation.
pub fn valid_vault_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() {
        return Err("Give the vault a name.".into());
    }
    if n.starts_with('.') || n.ends_with('.') || n.chars().any(|c| c.is_control() || "\\/:*?\"<>|".contains(c)) {
        return Err("A vault name can't start or end with a dot or contain \\ / : * ? \" < > |".into());
    }
    if n.len() > 100 {
        return Err("That name is too long.".into());
    }
    Ok(n.to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultEntry {
    pub path: String,
    pub name: String,
    pub current: bool,
    /// False when the folder was moved or deleted outside the app.
    pub exists: bool,
    pub notes: usize,
    /// Newest note change, ms since epoch.
    pub modified: Option<i64>,
    /// Has synced with Google Drive.
    pub synced: bool,
}

pub fn vault_entry(p: &std::path::Path, current: bool) -> VaultEntry {
    let (mut notes, mut modified) = (0, None);
    let walk = walkdir::WalkDir::new(p).into_iter().filter_entry(|e| {
        let n = e.file_name().to_string_lossy();
        e.depth() == 0 || !(n.starts_with('.') || n == "node_modules")
    });
    for e in walk.flatten().filter(|e| e.file_type().is_file()) {
        if e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("md")) {
            notes += 1;
            let t = e.metadata().ok().and_then(|m| m.modified().ok());
            let ms = t.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
            modified = modified.max(ms);
        }
    }
    VaultEntry {
        path: p.display().to_string(),
        name: p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        current,
        exists: p.is_dir(),
        notes,
        modified,
        synced: crate::sync::linked_folder(p).is_some(),
    }
}

/// Rename a vault's folder in place. Never overwrites anything.
pub fn rename_vault_dir(from: &std::path::Path, name: &str) -> Result<PathBuf, String> {
    let name = valid_vault_name(name)?;
    let to = from.parent().ok_or("This folder can't be renamed.")?.join(&name);
    if to == from {
        return Ok(to);
    }
    // On case-insensitive disks "notes" -> "Notes" points at the same folder, which is fine.
    let same = to.canonicalize().ok().zip(from.canonicalize().ok()).is_some_and(|(a, b)| a == b);
    if to.exists() && !same {
        return Err(format!("A folder called “{name}” already exists there."));
    }
    fs::rename(from, &to).map_err(|e| format!("Could not rename the folder: {e}"))?;
    Ok(to)
}

pub const CONVENTIONS: &str = include_str!("../seed/CONVENTIONS.md");

const SEED: &[(&str, &str)] = &[
    ("Welcome.md", include_str!("../seed/Welcome.md")),
    ("AI Vault Guide.md", include_str!("../seed/CONVENTIONS.md")),
    ("Showcase/Diagrams and Charts.md", include_str!("../seed/Showcase/Diagrams and Charts.md")),
    ("Showcase/Project Plan.md", include_str!("../seed/Showcase/Project Plan.md")),
];

/// Create the vault folder with starter notes if it doesn't exist yet.
pub fn seed_vault(root: &PathBuf) -> std::io::Result<()> {
    if root.exists() {
        return Ok(());
    }
    for (rel, content) in SEED {
        let p = root.join(rel);
        if let Some(d) = p.parent() {
            fs::create_dir_all(d)?;
        }
        fs::write(p, content)?;
    }
    fs::create_dir_all(root.join("Inbox"))?;
    fs::create_dir_all(root.join("Daily"))?;
    Ok(())
}

/// Vault resolution order: --vault flag, MYMIND_VAULT env, config, default.
pub fn resolve_vault(cli: Option<PathBuf>) -> PathBuf {
    cli.or_else(|| std::env::var_os("SEKANOTE_VAULT").map(PathBuf::from))
        .or_else(|| Config::load().vault)
        .unwrap_or_else(default_vault)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_names() {
        assert_eq!(valid_vault_name("  School 2027 ").unwrap(), "School 2027");
        for bad in ["", "  ", "..", ".hidden", "a/b", "a\\b", "what?", "dot."] {
            assert!(valid_vault_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn rename_keeps_notes_and_never_overwrites() {
        let d = std::env::temp_dir().join(format!("sekanote-rename-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("A/.mymind")).unwrap();
        fs::create_dir_all(d.join("B")).unwrap();
        fs::write(d.join("A/n.md"), "x").unwrap();
        fs::write(d.join("A/.mymind/h.md"), "hidden").unwrap();
        assert!(rename_vault_dir(&d.join("A"), "B").is_err());
        let c = rename_vault_dir(&d.join("A"), "C").unwrap();
        assert_eq!(fs::read_to_string(c.join("n.md")).unwrap(), "x");
        let e = vault_entry(&c, true);
        assert_eq!((e.notes, e.exists, e.synced, e.name.as_str()), (1, true, false, "C"));
        assert!(!vault_entry(&d.join("A"), false).exists);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn imports_old_settings_once_and_leaves_them_alone() {
        let d = std::env::temp_dir().join(format!("sekanote-import-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let (cfg, data) = (d.join("cfg"), d.join("data"));
        fs::create_dir_all(cfg.join("mymind")).unwrap();
        fs::create_dir_all(data.join("app.mymind.notes/localstorage")).unwrap();
        fs::write(cfg.join("mymind/config.json"), "{}").unwrap();
        fs::write(cfg.join("mymind/cloud.json"), "secret").unwrap();
        fs::write(data.join("app.mymind.notes/localstorage/a"), "prefs").unwrap();
        import_settings(&cfg, &data);
        assert!(cfg.join("sekanote/config.json").exists());
        assert!(!cfg.join("sekanote/cloud.json").exists());
        assert_eq!(fs::read_to_string(data.join("app.sekadev.sekanote/localstorage/a")).unwrap(), "prefs");
        assert!(cfg.join("mymind/cloud.json").exists());
        fs::write(cfg.join("mymind/config.json"), "changed").unwrap();
        import_settings(&cfg, &data);
        assert_eq!(fs::read_to_string(cfg.join("sekanote/config.json")).unwrap(), "{}");
        fs::remove_dir_all(&d).unwrap();
    }
}
