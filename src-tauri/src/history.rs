//! Local version history: snapshots of notes in `<vault>/.mymind/history/<note path>/<id>.md`.
//!
//! Hidden folders are never indexed or synced, so history stays on this device. Each snapshot's
//! id is `<unix ms>-<source>` (source: "open", "edit", "ai", "restore"). Identical consecutive
//! snapshots are skipped and only the newest `KEEP` per note are kept.
use crate::vault::safe_join;
use anyhow::{bail, Result};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

pub const KEEP: usize = 60;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub id: String,
    pub ts: i64,
    pub source: String,
    pub size: u64,
}

fn dir_for(root: &Path, rel: &str) -> Result<PathBuf> {
    let rel = rel.trim().trim_start_matches('/');
    if rel.is_empty() || rel.split('/').any(|c| c.starts_with('.')) {
        bail!("no history for {rel}");
    }
    safe_join(&root.join(".mymind").join("history"), rel)
}

fn parse_id(id: &str) -> Option<(i64, String)> {
    let (ts, src) = id.split_once('-')?;
    let ts: i64 = ts.parse().ok()?;
    if src.is_empty() || !src.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some((ts, src.to_string()))
}

/// All snapshots of a note, newest first.
pub fn list(root: &Path, rel: &str) -> Result<Vec<Snapshot>> {
    let dir = dir_for(root, rel)?;
    let mut out = vec![];
    let Ok(rd) = fs::read_dir(&dir) else { return Ok(out) };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".md") else { continue };
        let Some((ts, source)) = parse_id(id) else { continue };
        let size = e.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(Snapshot { id: id.to_string(), ts, source, size });
    }
    out.sort_by(|a, b| b.ts.cmp(&a.ts).then(b.id.cmp(&a.id)));
    Ok(out)
}

pub fn read(root: &Path, rel: &str, id: &str) -> Result<String> {
    if parse_id(id).is_none() {
        bail!("bad snapshot id");
    }
    Ok(fs::read_to_string(dir_for(root, rel)?.join(format!("{id}.md")))?)
}

/// Store `content` as a snapshot unless it equals the newest one. Returns true when written.
pub fn snapshot(root: &Path, rel: &str, content: &str, source: &str) -> Result<bool> {
    let source: String = source.chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();
    let source = if source.is_empty() { "edit".to_string() } else { source };
    let dir = dir_for(root, rel)?;
    let existing = list(root, rel)?;
    if let Some(newest) = existing.first() {
        if fs::read_to_string(dir.join(format!("{}.md", newest.id))).ok().as_deref() == Some(content) {
            return Ok(false);
        }
    }
    if content.trim().is_empty() {
        return Ok(false);
    }
    fs::create_dir_all(&dir)?;
    let mut ts = chrono::Utc::now().timestamp_millis();
    if let Some(newest) = existing.first() {
        ts = ts.max(newest.ts + 1); // keep ids strictly increasing
    }
    fs::write(dir.join(format!("{ts}-{source}.md")), content)?;
    for old in existing.iter().skip(KEEP - 1) {
        let _ = fs::remove_file(dir.join(format!("{}.md", old.id)));
    }
    Ok(true)
}

/// Snapshot the current on-disk content of a note (if any) before it gets overwritten.
pub fn snapshot_existing(root: &Path, rel: &str, source: &str) {
    if let Ok(p) = safe_join(root, rel) {
        if let Ok(old) = fs::read_to_string(p) {
            let _ = snapshot(root, rel, &old, source);
        }
    }
}

/// Store an attachment (pasted / dropped file) under `dir`, never overwriting. Returns its vault path.
pub fn write_attachment(root: &Path, dir: &str, name: &str, data: &[u8]) -> Result<String> {
    let dir = dir.trim().trim_matches('/');
    if dir.split('/').any(|c| c.starts_with('.')) {
        bail!("attachments can't go into hidden folders");
    }
    let clean: String = name
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '-' } else { c })
        .collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    let clean = if clean.is_empty() { "attachment".to_string() } else { clean };
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean[..i].to_string(), clean[i..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    let join = |n: &str| if dir.is_empty() { n.to_string() } else { format!("{dir}/{n}") };
    let mut rel = join(&clean);
    let mut i = 1;
    while safe_join(root, &rel)?.exists() {
        rel = join(&format!("{stem} {i}{ext}"));
        i += 1;
    }
    let abs = safe_join(root, &rel)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(abs, data)?;
    Ok(rel)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mymind-hist-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn snapshots_dedupe_list_read_prune() {
        let root = tmp("a");
        assert!(list(&root, "A/Note.md").unwrap().is_empty());
        assert!(snapshot(&root, "A/Note.md", "one", "open").unwrap());
        assert!(!snapshot(&root, "A/Note.md", "one", "edit").unwrap(), "identical content is skipped");
        assert!(snapshot(&root, "A/Note.md", "two", "ai").unwrap());
        let l = list(&root, "A/Note.md").unwrap();
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].source, "ai");
        assert_eq!(read(&root, "A/Note.md", &l[0].id).unwrap(), "two");
        assert_eq!(read(&root, "A/Note.md", &l[1].id).unwrap(), "one");
        for i in 0..(KEEP + 5) {
            snapshot(&root, "A/Note.md", &format!("v{i}"), "edit").unwrap();
        }
        assert_eq!(list(&root, "A/Note.md").unwrap().len(), KEEP);
        assert!(read(&root, "A/Note.md", "../../x").is_err());
        assert!(list(&root, "../x.md").is_err());
        assert!(list(&root, ".mymind/x.md").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn attachments_are_unique_and_safe() {
        let root = tmp("b");
        assert_eq!(write_attachment(&root, "attachments", "shot.png", b"1").unwrap(), "attachments/shot.png");
        assert_eq!(write_attachment(&root, "attachments", "shot.png", b"2").unwrap(), "attachments/shot 1.png");
        assert_eq!(write_attachment(&root, "attachments", "a/b:c.pdf", b"3").unwrap(), "attachments/a-b-c.pdf");
        assert!(write_attachment(&root, "../out", "x.png", b"4").is_err());
        assert!(write_attachment(&root, ".mymind", "x.png", b"4").is_err());
        assert_eq!(fs::read(root.join("attachments/shot 1.png")).unwrap(), b"2");
        let _ = fs::remove_dir_all(&root);
    }
}
