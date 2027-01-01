//! Storage-agnostic two-way sync between a vault folder and a remote file store.
//!
//! The remote is a flat set of files keyed by vault-relative path, each with an MD5 checksum
//! (Google Drive provides `md5Checksum`). We remember, per path, the checksum both sides agreed on
//! at the last sync ("base"). Comparing each side with the base tells us who changed what:
//!
//! | local      | remote     | action                                   |
//! |------------|------------|------------------------------------------|
//! | same       | same       | nothing                                  |
//! | changed    | same       | upload (or delete remote if deleted)     |
//! | same       | changed    | download (or trash local if deleted)     |
//! | changed    | changed    | 3-way merge text; else keep both (conflict copy) |
//!
//! Base text of notes is kept in `.mymind/drive/base/` so concurrent edits to different parts of
//! a note merge cleanly instead of producing conflict copies.
//!
//! Folders: the remote only stores files, so an empty folder travels as a zero-byte marker entry
//! `<folder>/.folder` (only for leaf folders with nothing syncable inside; parents are implied).
//! Markers are virtual on disk: "present" means the folder exists and is empty, "write" creates
//! the folder and "trash" removes it if it is still empty. Folders left empty because their files
//! were deleted/moved on another device are pruned, so folder deletes and renames propagate.

use anyhow::{Context, Result};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

pub const SYNC_EXTS: &[&str] = &["md", "png", "jpg", "jpeg", "gif", "svg", "webp", "pdf", "csv", "json", "txt"];
/// Name of the virtual entry that represents an empty folder on the remote.
pub const FOLDER_MARKER: &str = ".folder";
/// MD5 of zero bytes (every folder marker has it).
pub const EMPTY_MD5: &str = "d41d8cd98f00b204e9800998ecf8427e";

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteEntry {
    pub id: String,
    pub path: String,
    pub md5: String,
    pub modified: String,
}

pub trait Remote {
    /// Stable id of the remote folder. Sync state recorded against another folder is never used to
    /// decide deletions: the pass starts fresh and merges by content instead.
    fn identity(&mut self) -> Result<String> {
        Ok(String::new())
    }
    fn list(&mut self) -> Result<Vec<RemoteEntry>>;
    fn download(&mut self, id: &str) -> Result<Vec<u8>>;
    /// Create (`existing` = None) or overwrite a file.
    fn upload(&mut self, path: &str, data: &[u8], existing: Option<&str>) -> Result<RemoteEntry>;
    fn delete(&mut self, id: &str) -> Result<()>;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BaseEntry {
    pub md5: String,
    pub remote_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncState {
    /// The remote folder (`Remote::identity`) this state belongs to.
    #[serde(default)]
    pub remote: String,
    pub files: BTreeMap<String, BaseEntry>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Report {
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted: usize,
    pub merged: usize,
    pub conflicts: Vec<String>,
    /// Vault-relative paths written locally (for UI refresh).
    pub changed_local: Vec<String>,
    /// Files the remote refused for good (e.g. too large); retried on later passes.
    pub skipped: Vec<String>,
}

/// Returned by a [`Remote`] for a file it will never accept: that file is skipped, the pass goes on.
#[derive(Debug)]
pub struct SkipFile(pub String);
impl std::fmt::Display for SkipFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for SkipFile {}

pub fn md5_hex(data: &[u8]) -> String {
    let mut h = Md5::new();
    h.update(data);
    format!("{:x}", h.finalize())
}

/// Not `.mymind/sync`: MyMind 0.5 (the app before the rename) keeps its own cloud state there, and
/// both apps may be installed and open the same vault.
fn state_dir(root: &Path) -> PathBuf {
    root.join(".mymind").join("drive")
}

pub fn load_state(root: &Path) -> SyncState {
    fs::read_to_string(state_dir(root).join("state.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(root: &Path, st: &SyncState) -> Result<()> {
    let d = state_dir(root);
    fs::create_dir_all(&d)?;
    let tmp = d.join("state.json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(st)?)?;
    fs::rename(tmp, d.join("state.json"))?;
    Ok(())
}

pub fn reset_state(root: &Path) {
    let _ = fs::remove_dir_all(state_dir(root));
}

fn base_path(root: &Path, md5: &str) -> PathBuf {
    state_dir(root).join("base").join(md5)
}

fn save_base(root: &Path, path: &str, data: &[u8], md5: &str) {
    if is_text(path) {
        let p = base_path(root, md5);
        if !p.exists() {
            let _ = fs::create_dir_all(p.parent().unwrap());
            let _ = fs::write(p, data);
        }
    }
}

fn is_text(path: &str) -> bool {
    let l = path.to_lowercase();
    l.ends_with(".md") || l.ends_with(".txt") || l.ends_with(".csv") || l.ends_with(".json") || l.ends_with(".svg")
}

fn syncable(rel: &str) -> bool {
    if rel.split('/').any(|c| c.starts_with('.') || c == "node_modules") {
        return false;
    }
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    rel.contains('.') && SYNC_EXTS.contains(&ext.as_str())
}

fn hidden_component(c: &str) -> bool {
    c.starts_with('.') || c == "node_modules"
}

/// The folder a marker path stands for (`A/B/.folder` -> `A/B`).
pub fn marker_dir(rel: &str) -> Option<&str> {
    let dir = rel.strip_suffix(FOLDER_MARKER)?.strip_suffix('/')?;
    (!dir.is_empty() && dir.split('/').all(|c| !c.is_empty() && !hidden_component(c))).then_some(dir)
}

fn valid_remote_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\\')
        && rel.split('/').all(|c| !c.is_empty() && c != "." && c != "..")
        && (syncable(rel) || marker_dir(rel).is_some())
}

/// A folder is "leaf-empty" when it has no visible subfolder and no syncable file.
fn leaf_empty(dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(dir) else { return false };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if hidden_component(&name) {
            continue;
        }
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false) || e.path().is_dir();
        if is_dir || syncable(&name) {
            return false;
        }
    }
    true
}

fn marker_present(root: &Path, dir: &str) -> bool {
    let p = root.join(dir);
    p.is_dir() && leaf_empty(&p)
}

/// Remove a folder if nothing visible is left in it. Returns true when it is gone.
fn remove_empty_dir(root: &Path, dir: &str) -> Result<bool> {
    let p = root.join(dir);
    if !p.is_dir() {
        return Ok(true);
    }
    let entries: Vec<_> = fs::read_dir(&p)?.flatten().collect();
    if entries.is_empty() {
        fs::remove_dir(&p)?;
        return Ok(true);
    }
    // Only OS litter (.DS_Store and friends) left: send the folder to the trash.
    if entries.iter().all(|e| e.file_name().to_string_lossy().starts_with('.') && e.path().is_file()) {
        trash_local(root, dir)?;
        return Ok(true);
    }
    Ok(false)
}

pub fn scan_local(root: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut dirs: Vec<String> = vec![];
    let mut nonleaf: BTreeSet<String> = BTreeSet::new();
    let mark_parents = |rel: &str, nonleaf: &mut BTreeSet<String>| {
        let mut cur = rel;
        while let Some(i) = cur.rfind('/') {
            cur = &cur[..i];
            if !nonleaf.insert(cur.to_string()) {
                break;
            }
        }
    };
    for e in WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !hidden_component(&e.file_name().to_string_lossy()))
        .flatten()
    {
        if e.depth() == 0 {
            continue;
        }
        let Ok(rel) = e.path().strip_prefix(root) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/");
        if e.file_type().is_dir() {
            mark_parents(&rel, &mut nonleaf);
            dirs.push(rel);
            continue;
        }
        if !e.file_type().is_file() || !syncable(&rel) {
            continue;
        }
        if let Ok(data) = fs::read(e.path()) {
            mark_parents(&rel, &mut nonleaf);
            out.insert(rel, md5_hex(&data));
        }
    }
    for d in dirs {
        if !nonleaf.contains(&d) {
            out.insert(format!("{d}/{FOLDER_MARKER}"), EMPTY_MD5.to_string());
        }
    }
    out
}

fn write_local(root: &Path, rel: &str, data: &[u8]) -> Result<()> {
    if let Some(dir) = marker_dir(rel) {
        fs::create_dir_all(root.join(dir))?;
        return Ok(());
    }
    let p = root.join(rel);
    if let Some(d) = p.parent() {
        fs::create_dir_all(d)?;
    }
    let tmp = p.with_file_name(format!(".{}.mymind-sync", p.file_name().unwrap().to_string_lossy()));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, &p)?;
    Ok(())
}

fn trash_local(root: &Path, rel: &str) -> Result<()> {
    if let Some(dir) = marker_dir(rel) {
        remove_empty_dir(root, dir)?;
        return Ok(());
    }
    let src = root.join(rel);
    if !src.exists() {
        return Ok(());
    }
    let trash = root.join(".trash");
    fs::create_dir_all(&trash)?;
    let name = src.file_name().unwrap().to_string_lossy().to_string();
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    fs::rename(&src, trash.join(format!("{stamp} {name}")))?;
    Ok(())
}

/// Read a local file only if it still has the checksum we scanned (guards against edits mid-sync).
fn read_if_unchanged(root: &Path, rel: &str, md5: &str) -> Option<Vec<u8>> {
    if let Some(dir) = marker_dir(rel) {
        return marker_present(root, dir).then(Vec::new);
    }
    let d = fs::read(root.join(rel)).ok()?;
    (md5_hex(&d) == md5).then_some(d)
}

fn local_matches(root: &Path, rel: &str, expected: Option<&String>) -> bool {
    if let Some(dir) = marker_dir(rel) {
        return marker_present(root, dir) == expected.is_some();
    }
    match (fs::read(root.join(rel)).ok(), expected) {
        (None, None) => true,
        (Some(d), Some(m)) => &md5_hex(&d) == m,
        _ => false,
    }
}

pub fn conflict_name(rel: &str, device: &str) -> String {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H%M");
    let (stem, ext) = match rel.rfind('.') {
        Some(i) if !rel[i..].contains('/') => (&rel[..i], &rel[i..]),
        _ => (rel, ""),
    };
    format!("{stem} (conflict {device} {stamp}){ext}")
}

fn upload(remote: &mut dyn Remote, path: &str, data: &[u8], existing: Option<&str>) -> Result<RemoteEntry> {
    let mut e = remote.upload(path, data, existing)?;
    if marker_dir(path).is_some() {
        e.md5 = EMPTY_MD5.to_string();
    }
    Ok(e)
}

/// Run one full sync pass.
pub fn sync(root: &Path, remote: &mut dyn Remote, device: &str) -> Result<Report> {
    sync_as(root, remote, device, cfg!(windows))
}

/// `windows`: this disk refuses some names and sees `Note.md` and `note.md` as one file.
fn sync_as(root: &Path, remote: &mut dyn Remote, device: &str, windows: bool) -> Result<Report> {
    let mut st = load_state(root);
    let identity = remote.identity().context("finding the remote folder")?;
    if st.remote != identity {
        st = SyncState { remote: identity, ..Default::default() };
    }
    let mut rep = Report::default();
    let local = scan_local(root);

    // Remote listing; if two devices created the same path concurrently, keep the newest and
    // turn the others into conflict copies so nothing is lost.
    let mut remote_map: HashMap<String, RemoteEntry> = HashMap::new();
    let mut dups: Vec<RemoteEntry> = vec![];
    let mut listed = remote.list().context("listing remote files")?;
    listed.sort_by(|a, b| b.modified.cmp(&a.modified));
    for mut e in listed {
        if !valid_remote_path(&e.path) {
            continue;
        }
        if marker_dir(&e.path).is_some() {
            e.md5 = EMPTY_MD5.to_string(); // some stores report no checksum for empty files
        }
        if remote_map.contains_key(&e.path) {
            if marker_dir(&e.path).is_some() {
                remote.delete(&e.id)?; // the same empty folder made on two devices: one marker is enough
                continue;
            }
            dups.push(e);
        } else {
            remote_map.insert(e.path.clone(), e);
        }
    }
    if windows {
        // Leave files this disk can't hold in Drive. They were never here, so nothing may treat
        // them as deleted: not writing them, and saying so, is the only safe answer.
        let on_disk: HashMap<String, &String> = local.keys().map(|p| (p.to_lowercase(), p)).collect();
        let mut names: Vec<String> = remote_map.keys().cloned().collect();
        names.sort_by_key(|p| (!local.contains_key(p), p.clone()));
        let mut seen = BTreeSet::new();
        for p in names {
            let low = p.to_lowercase();
            let base = |p: &str| st.files.get(p).map(|b| b.md5.as_str());
            let writable = p.split('/').all(|c| c == FOLDER_MARKER || crate::vault::windows_name_ok(c));
            // A local file whose name differs only in capitals would be overwritten by `p`. That is
            // right only for a rename: made elsewhere and not edited here, or made here and not edited elsewhere.
            let clear = match on_disk.get(&low) {
                Some(q) if **q != p => {
                    let renamed_there = !remote_map.contains_key(*q) && base(q) == Some(local[*q].as_str());
                    let renamed_here = base(&p) == Some(remote_map[&p].md5.as_str());
                    renamed_there || renamed_here
                }
                _ => true,
            };
            if !writable || !clear || !seen.insert(low) {
                remote_map.remove(&p);
                st.files.remove(&p);
                rep.skipped.push(p);
            }
        }
    }
    let here: BTreeSet<String> =
        if windows { remote_map.keys().map(|p| p.to_lowercase()).collect() } else { BTreeSet::new() };
    for d in dups {
        let data = remote.download(&d.id)?;
        let name = conflict_name(&d.path, "other");
        write_local(root, &name, &data)?;
        remote.delete(&d.id)?;
        rep.conflicts.push(name.clone());
        rep.changed_local.push(name);
    }

    let paths: BTreeSet<String> =
        local.keys().chain(remote_map.keys()).chain(st.files.keys()).cloned().collect();
    // Local paths removed because they were deleted elsewhere (their folders may need pruning).
    let mut removed: Vec<String> = vec![];

    for path in paths {
        let base = st.files.get(&path).cloned();
        let l = local.get(&path);
        let r = remote_map.get(&path).cloned();
        let base_md5 = base.as_ref().map(|b| b.md5.clone());
        let lc = l.cloned() != base_md5;
        let rc = r.as_ref().map(|e| e.md5.clone()) != base_md5;

        let res: Result<()> = (|| {
            match (lc, rc) {
                (false, false) => {
                    if let (Some(b), Some(r)) = (st.files.get_mut(&path), r.as_ref()) {
                        b.remote_id = r.id.clone();
                    }
                }
                (true, false) => match l {
                    Some(lm) => {
                        let Some(data) = read_if_unchanged(root, &path, lm) else { return Ok(()) };
                        let e = upload(remote, &path, &data, r.as_ref().map(|r| r.id.as_str()))?;
                        save_base(root, &path, &data, &e.md5);
                        st.files.insert(path.clone(), BaseEntry { md5: e.md5, remote_id: e.id });
                        rep.uploaded += 1;
                    }
                    None => {
                        if let Some(r) = &r {
                            remote.delete(&r.id)?;
                            rep.deleted += 1;
                        }
                        st.files.remove(&path);
                    }
                },
                (false, true) => match &r {
                    Some(r) => {
                        let data = remote.download(&r.id)?;
                        if !local_matches(root, &path, l) {
                            return Ok(()); // edited while we were downloading; retry next pass
                        }
                        write_local(root, &path, &data)?;
                        save_base(root, &path, &data, &r.md5);
                        st.files.insert(path.clone(), BaseEntry { md5: r.md5.clone(), remote_id: r.id.clone() });
                        rep.downloaded += 1;
                        rep.changed_local.push(path.clone());
                    }
                    // Only its capitals changed elsewhere: this disk has one file for both names.
                    None if here.contains(&path.to_lowercase()) => {
                        st.files.remove(&path);
                    }
                    None => {
                        if l.is_some() && local_matches(root, &path, l) {
                            trash_local(root, &path)?;
                            rep.deleted += 1;
                            rep.changed_local.push(path.clone());
                            removed.push(path.clone());
                        }
                        st.files.remove(&path);
                    }
                },
                (true, true) => match (l, &r) {
                    (None, None) => {
                        st.files.remove(&path);
                    }
                    (Some(lm), Some(r)) if *lm == r.md5 => {
                        st.files.insert(path.clone(), BaseEntry { md5: r.md5.clone(), remote_id: r.id.clone() });
                    }
                    (None, Some(r)) => {
                        // Deleted here, edited elsewhere: the edit wins.
                        let data = remote.download(&r.id)?;
                        write_local(root, &path, &data)?;
                        save_base(root, &path, &data, &r.md5);
                        st.files.insert(path.clone(), BaseEntry { md5: r.md5.clone(), remote_id: r.id.clone() });
                        rep.downloaded += 1;
                        rep.changed_local.push(path.clone());
                    }
                    (Some(lm), None) => {
                        // Edited here, deleted elsewhere: the edit wins.
                        let Some(data) = read_if_unchanged(root, &path, lm) else { return Ok(()) };
                        let e = upload(remote, &path, &data, None)?;
                        save_base(root, &path, &data, &e.md5);
                        st.files.insert(path.clone(), BaseEntry { md5: e.md5, remote_id: e.id });
                        rep.uploaded += 1;
                    }
                    (Some(lm), Some(r)) => {
                        let Some(mine) = read_if_unchanged(root, &path, lm) else { return Ok(()) };
                        let theirs = remote.download(&r.id)?;
                        let base_text = base_md5.as_ref().and_then(|m| fs::read(base_path(root, m)).ok());
                        let merged = match (is_text(&path), base_text) {
                            (true, Some(b)) => match (
                                String::from_utf8(b),
                                String::from_utf8(mine.clone()),
                                String::from_utf8(theirs.clone()),
                            ) {
                                (Ok(b), Ok(m), Ok(t)) => diffy::merge(&b, &m, &t).ok(),
                                _ => None,
                            },
                            _ => None,
                        };
                        match merged {
                            Some(text) => {
                                let data = text.into_bytes();
                                write_local(root, &path, &data)?;
                                let e = remote.upload(&path, &data, Some(&r.id))?;
                                save_base(root, &path, &data, &e.md5);
                                st.files.insert(path.clone(), BaseEntry { md5: e.md5, remote_id: e.id });
                                rep.merged += 1;
                                rep.changed_local.push(path.clone());
                            }
                            None => {
                                // Keep both: theirs becomes a conflict copy, ours stays at the path.
                                let name = conflict_name(&path, "other device");
                                write_local(root, &name, &theirs)?;
                                let e = remote.upload(&path, &mine, Some(&r.id))?;
                                save_base(root, &path, &mine, &e.md5);
                                st.files.insert(path.clone(), BaseEntry { md5: e.md5, remote_id: e.id });
                                rep.conflicts.push(name.clone());
                                rep.changed_local.push(name);
                                rep.uploaded += 1;
                            }
                        }
                    }
                },
            }
            Ok(())
        })();
        if let Err(e) = res {
            if e.is::<SkipFile>() {
                rep.skipped.push(path);
                continue;
            }
            save_state(root, &st)?;
            return Err(e.context(format!("syncing {path}")));
        }
    }

    // Folders emptied because their contents were deleted or moved away on another device go too,
    // unless the remote says the folder itself should stay (it has a marker) or it was empty here.
    for path in &removed {
        let mut cur = marker_dir(path).unwrap_or(path.as_str());
        while let Some(i) = cur.rfind('/') {
            cur = &cur[..i];
            let marker = format!("{cur}/{FOLDER_MARKER}");
            if remote_map.contains_key(&marker) || local.contains_key(&marker) {
                break;
            }
            match remove_empty_dir(root, cur) {
                Ok(true) => rep.changed_local.push(cur.to_string()),
                _ => break,
            }
        }
    }

    // Conflict copies created this pass are new local files; upload them right away.
    for name in rep.conflicts.clone() {
        if let Ok(data) = fs::read(root.join(&name)) {
            match remote.upload(&name, &data, None) {
                Ok(e) => {
                    st.files.insert(name, BaseEntry { md5: e.md5, remote_id: e.id });
                }
                Err(e) if e.is::<SkipFile>() => rep.skipped.push(name),
                Err(e) => return Err(e),
            }
        }
    }

    // Report folders (not their virtual markers) as changed.
    for p in rep.changed_local.iter_mut() {
        if let Some(d) = marker_dir(p) {
            *p = d.to_string();
        }
    }

    save_state(root, &st)?;
    gc_bases(root, &st);
    let _ = device;
    Ok(rep)
}

fn gc_bases(root: &Path, st: &SyncState) {
    let keep: BTreeSet<&str> = st.files.values().map(|b| b.md5.as_str()).collect();
    if let Ok(rd) = fs::read_dir(state_dir(root).join("base")) {
        for e in rd.flatten() {
            if !keep.contains(e.file_name().to_string_lossy().as_ref()) {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}

/// In-memory remote used by tests (and handy for simulating multiple devices).
#[derive(Default, Clone)]
pub struct MemRemote {
    pub name: String,
    pub files: BTreeMap<String, (String, Vec<u8>, u64)>, // id -> (path, data, version)
    pub next: u64,
}

impl Remote for MemRemote {
    fn identity(&mut self) -> Result<String> {
        Ok(self.name.clone())
    }
    fn list(&mut self) -> Result<Vec<RemoteEntry>> {
        Ok(self
            .files
            .iter()
            .map(|(id, (p, d, v))| RemoteEntry { id: id.clone(), path: p.clone(), md5: md5_hex(d), modified: format!("{v:010}") })
            .collect())
    }
    fn download(&mut self, id: &str) -> Result<Vec<u8>> {
        Ok(self.files.get(id).context("no such file")?.1.clone())
    }
    fn upload(&mut self, path: &str, data: &[u8], existing: Option<&str>) -> Result<RemoteEntry> {
        self.next += 1;
        let id = existing.map(String::from).unwrap_or_else(|| format!("id{}", self.next));
        self.files.insert(id.clone(), (path.to_string(), data.to_vec(), self.next));
        Ok(RemoteEntry { id, path: path.into(), md5: md5_hex(data), modified: format!("{:010}", self.next) })
    }
    fn delete(&mut self, id: &str) -> Result<()> {
        self.files.remove(id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mymind-sync-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn w(root: &Path, p: &str, s: &str) {
        write_local(root, p, s.as_bytes()).unwrap();
    }
    fn r(root: &Path, p: &str) -> String {
        fs::read_to_string(root.join(p)).unwrap()
    }

    #[test]
    fn another_remote_never_deletes_local_notes() {
        let a = dir("switch");
        let mut old = MemRemote { name: "old".into(), ..Default::default() };
        w(&a, "Notes/One.md", "one");
        sync(&a, &mut old, "a").unwrap();
        // Same vault, different (empty) remote: everything is uploaded, nothing removed.
        let mut new = MemRemote { name: "new".into(), ..Default::default() };
        let rep = sync(&a, &mut new, "a").unwrap();
        assert_eq!((rep.uploaded, rep.deleted), (1, 0));
        assert_eq!(r(&a, "Notes/One.md"), "one");
        assert_eq!(load_state(&a).remote, "new");
        // State written before remotes were recorded is not trusted either.
        fs::write(state_dir(&a).join("state.json"), format!("{{\"files\":{{\"Notes/One.md\":{{\"md5\":\"{}\",\"remote_id\":\"x\"}}}}}}", md5_hex(b"one"))).unwrap();
        let mut empty = MemRemote { name: "empty".into(), ..Default::default() };
        assert_eq!(sync(&a, &mut empty, "a").unwrap().deleted, 0);
        assert_eq!(r(&a, "Notes/One.md"), "one");
    }

    fn names(c: &MemRemote) -> Vec<String> {
        let mut v: Vec<String> = c.files.values().map(|f| f.0.clone()).collect();
        v.sort();
        v
    }

    #[test]
    fn windows_leaves_impossible_names_in_the_cloud() {
        let (a, b) = (dir("win-a"), dir("win-b"));
        let mut cloud = MemRemote::default();
        for p in ["What?.md", "CON.md", "a:b.md", "Ends./x.md", "Idea.md", "idea.md", "Fine.md"] {
            w(&a, p, p);
        }
        sync_as(&a, &mut cloud, "a", false).unwrap();
        let all = names(&cloud);
        for _ in 0..3 {
            let rep = sync_as(&b, &mut cloud, "b", true).unwrap();
            assert_eq!(rep.skipped.len(), 5, "{:?}", rep.skipped);
            assert_eq!((rep.uploaded, rep.deleted), (0, 0));
        }
        assert_eq!(names(&cloud), all, "nothing was deleted from the cloud");
        assert!(b.join("Fine.md").exists() && b.join("Idea.md").exists() && !b.join("idea.md").exists());
    }

    #[test]
    fn windows_never_overwrites_a_note_that_differs_in_capitals() {
        let b = dir("win-case");
        let mut cloud = MemRemote::default();
        cloud.upload("note.md", b"cloud", None).unwrap();
        w(&b, "Note.md", "mine");
        let rep = sync_as(&b, &mut cloud, "b", true).unwrap();
        assert_eq!(rep.skipped, vec!["note.md"]);
        assert_eq!(r(&b, "Note.md"), "mine");
        assert_eq!(names(&cloud), vec!["Note.md", "note.md"]);
    }

    #[test]
    fn windows_follows_a_rename_of_capitals() {
        for (from, to) in [("note.md", "Note.md"), ("Note.md", "note.md")] {
            let b = dir("win-rename");
            let mut cloud = MemRemote::default();
            w(&b, from, "text");
            sync_as(&b, &mut cloud, "b", true).unwrap();
            cloud.files.values_mut().next().unwrap().0 = to.into();
            let rep = sync_as(&b, &mut cloud, "b", true).unwrap();
            assert!(rep.skipped.is_empty() && rep.deleted == 0, "nothing goes to the trash");
            assert_eq!(names(&cloud), vec![to]);
            assert_eq!(r(&b, to), "text");
        }
    }

    #[test]
    fn two_devices_roundtrip() {
        let (a, b) = (dir("a"), dir("b"));
        let mut cloud = MemRemote::default();
        w(&a, "Notes/One.md", "# One\nhello\n");
        w(&a, ".trash/x.md", "ignored");
        let rep = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(rep.uploaded, 1);
        assert_eq!(cloud.files.len(), 1);

        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(rep.downloaded, 1);
        assert_eq!(r(&b, "Notes/One.md"), "# One\nhello\n");

        // Edit on b, rename-free update reaches a.
        w(&b, "Notes/One.md", "# One\nhello from b\n");
        sync(&b, &mut cloud, "b").unwrap();
        let rep = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(rep.downloaded, 1);
        assert_eq!(r(&a, "Notes/One.md"), "# One\nhello from b\n");

        // Idempotent.
        let rep = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(rep.uploaded + rep.downloaded + rep.deleted, 0);

        // Delete on a propagates to b's trash.
        fs::remove_file(a.join("Notes/One.md")).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        // The now-empty folder is still a folder on a, so it is kept as a marker.
        assert_eq!(cloud.files.values().map(|f| f.0.as_str()).collect::<Vec<_>>(), vec!["Notes/.folder"]);
        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(rep.deleted, 1);
        assert!(!b.join("Notes/One.md").exists());
        assert!(b.join("Notes").is_dir());
        assert_eq!(fs::read_dir(b.join(".trash")).unwrap().count(), 1);
    }

    #[test]
    fn concurrent_edits_merge_or_conflict() {
        let (a, b) = (dir("ma"), dir("mb"));
        let mut cloud = MemRemote::default();
        w(&a, "N.md", "line1\nline2\nline3\nline4\nline5\n");
        sync(&a, &mut cloud, "a").unwrap();
        sync(&b, &mut cloud, "b").unwrap();

        // Non-overlapping edits merge.
        w(&a, "N.md", "line1 A\nline2\nline3\nline4\nline5\n");
        w(&b, "N.md", "line1\nline2\nline3\nline4\nline5 B\n");
        sync(&a, &mut cloud, "a").unwrap();
        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(rep.merged, 1);
        assert_eq!(r(&b, "N.md"), "line1 A\nline2\nline3\nline4\nline5 B\n");
        sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(r(&a, "N.md"), r(&b, "N.md"));

        // Overlapping edits keep both.
        w(&a, "N.md", "line1 AAA\nline2\nline3\nline4\nline5 B\n");
        w(&b, "N.md", "line1 BBB\nline2\nline3\nline4\nline5 B\n");
        sync(&a, &mut cloud, "a").unwrap();
        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(rep.conflicts.len(), 1);
        assert!(r(&b, "N.md").contains("BBB"));
        assert!(r(&b, &rep.conflicts[0]).contains("AAA"));
        sync(&a, &mut cloud, "a").unwrap();
        assert!(r(&a, "N.md").contains("BBB"));
        assert!(a.join(&rep.conflicts[0]).exists());
    }

    #[test]
    fn edit_beats_delete_and_new_on_both() {
        let (a, b) = (dir("da"), dir("db"));
        let mut cloud = MemRemote::default();
        w(&a, "K.md", "keep\n");
        sync(&a, &mut cloud, "a").unwrap();
        sync(&b, &mut cloud, "b").unwrap();
        fs::remove_file(a.join("K.md")).unwrap();
        w(&b, "K.md", "keep edited\n");
        sync(&b, &mut cloud, "b").unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(r(&a, "K.md"), "keep edited\n");

        // Same new path created on both devices with different content: both kept.
        w(&a, "New.md", "from a\n");
        w(&b, "New.md", "from b\n");
        sync(&a, &mut cloud, "a").unwrap();
        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(rep.conflicts.len(), 1);
        sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(r(&a, "New.md"), "from b\n");
        assert_eq!(r(&a, &rep.conflicts[0]), "from a\n");
    }

    #[test]
    fn empty_folders_sync_create_rename_delete() {
        let (a, b) = (dir("fa"), dir("fb"));
        let mut cloud = MemRemote::default();
        fs::create_dir_all(a.join("Projects/2027/Q1")).unwrap();
        fs::create_dir_all(a.join("Empty")).unwrap();
        fs::create_dir_all(a.join(".hidden/sub")).unwrap();
        w(&a, "Notes/One.md", "# One\n");
        let rep = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(rep.uploaded, 3, "one note + two leaf folder markers");
        let mut paths: Vec<_> = cloud.files.values().map(|f| f.0.clone()).collect();
        paths.sort();
        assert_eq!(paths, vec!["Empty/.folder", "Notes/One.md", "Projects/2027/Q1/.folder"]);

        // The other device gets the empty folders (and no marker files on disk).
        sync(&b, &mut cloud, "b").unwrap();
        assert!(b.join("Projects/2027/Q1").is_dir());
        assert!(b.join("Empty").is_dir());
        assert!(!b.join("Empty/.folder").exists());
        let idle = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(idle.uploaded + idle.downloaded + idle.deleted, 0);

        // A note added to an empty folder replaces its marker; the folder stays everywhere.
        w(&b, "Empty/Now.md", "x\n");
        sync(&b, &mut cloud, "b").unwrap();
        assert!(cloud.files.values().all(|f| f.0 != "Empty/.folder"));
        sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(r(&a, "Empty/Now.md"), "x\n");

        // Rename a folder with notes on a: b ends up with the new folder only.
        fs::rename(a.join("Empty"), a.join("Full")).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(r(&b, "Full/Now.md"), "x\n");
        assert!(!b.join("Empty").exists(), "emptied folder is pruned after a remote rename");

        // Rename an empty nested folder on b.
        fs::rename(b.join("Projects/2027/Q1"), b.join("Projects/2027/Q2")).unwrap();
        sync(&b, &mut cloud, "b").unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        assert!(a.join("Projects/2027/Q2").is_dir());
        assert!(!a.join("Projects/2027/Q1").exists());

        // Move the last note out of a folder: the folder survives as an empty folder on both sides.
        fs::create_dir_all(a.join("Inbox")).unwrap();
        fs::rename(a.join("Notes/One.md"), a.join("Inbox/One.md")).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        sync(&b, &mut cloud, "b").unwrap();
        assert!(b.join("Inbox/One.md").exists());
        assert!(b.join("Notes").is_dir(), "kept: it is still a folder on a");

        // Delete folders (one empty, one with a note) on a: gone on b too.
        fs::remove_dir_all(a.join("Projects")).unwrap();
        fs::remove_dir_all(a.join("Full")).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        sync(&b, &mut cloud, "b").unwrap();
        assert!(!b.join("Projects").exists());
        assert!(!b.join("Full").exists());
        assert!(b.join("Notes").is_dir() && b.join("Inbox/One.md").exists());
        let idle = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(idle.uploaded + idle.downloaded + idle.deleted, 0);
        let idle = sync(&b, &mut cloud, "b").unwrap();
        assert_eq!(idle.uploaded + idle.downloaded + idle.deleted, 0);
    }

    #[test]
    fn same_empty_folder_on_two_devices() {
        let (a, b) = (dir("sa"), dir("sb"));
        let mut cloud = MemRemote::default();
        fs::create_dir_all(a.join("Shared")).unwrap();
        fs::create_dir_all(b.join("Shared")).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        let rep = sync(&b, &mut cloud, "b").unwrap();
        assert!(rep.conflicts.is_empty());
        assert_eq!(cloud.files.len(), 1);
        // A store that reports no checksum for empty files still matches.
        for f in cloud.files.values_mut() {
            f.1.clear();
        }
        let idle = sync(&a, &mut cloud, "a").unwrap();
        assert_eq!(idle.uploaded + idle.downloaded + idle.deleted, 0);
    }

    #[test]
    fn rejects_bad_remote_paths() {
        let a = dir("bad");
        let mut cloud = MemRemote::default();
        cloud.upload("../escape.md", b"x", None).unwrap();
        cloud.upload("/abs.md", b"x", None).unwrap();
        cloud.upload("ok/fine.md", b"x", None).unwrap();
        sync(&a, &mut cloud, "a").unwrap();
        assert!(a.join("ok/fine.md").exists());
        assert!(!a.parent().unwrap().join("escape.md").exists());
    }
}
