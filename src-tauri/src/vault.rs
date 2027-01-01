//! Vault model: scanning, parsing, indexing, searching and linking markdown notes.

use anyhow::{anyhow, bail, Context, Result};
use once_cell::sync::{Lazy, OnceCell};
use regex::Regex;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

pub const NOTE_EXT: &str = "md";
const ATTACHMENT_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "svg", "webp", "pdf", "csv", "json"];

static FENCE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?ms)^(```|~~~).*?^(```|~~~)[ \t]*$").unwrap());
static INLINE_CODE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"`[^`\n]*`").unwrap());
static TAG_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:^|[\s(\[,])#([\p{L}_][\p{L}\p{N}_\-/]*)").unwrap());
static WIKILINK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"!?\[\[([^\]\|#\^]+)(?:[#\^][^\]\|]*)?(?:\|[^\]]*)?\]\]").unwrap());
static MDLINK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\]\(([^)\s]+\.md)(?:#[^)]*)?\)").unwrap());
static PHRASE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#""([^"]+)""#).unwrap());
static HEADING_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^#\s+(.+?)\s*#*\s*$").unwrap());

#[derive(Debug, Clone, Serialize)]
pub struct NoteMeta {
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    pub mtime: i64,
    pub ctime: i64,
    pub size: u64,
    pub words: usize,
    pub frontmatter: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct Note {
    pub meta: NoteMeta,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub kind: String,
    pub children: Vec<TreeNode>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub score: f64,
    pub snippet: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Backlink {
    pub path: String,
    pub title: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphNode {
    pub id: String,
    pub title: String,
    pub tags: Vec<String>,
    pub folder: String,
    pub degree: usize,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TagCount {
    pub tag: String,
    pub count: usize,
}

pub struct Vault {
    pub root: PathBuf,
    pub notes: BTreeMap<String, Note>,
    /// Link-resolution tables, built on first use and dropped whenever `notes` changes.
    link_ix: OnceCell<LinkIndex>,
}

/// Precomputed lookups for `resolve`: graph/backlinks resolve every link of every note, and
/// scanning (and lowercasing) all paths per link made those O(links x notes).
struct LinkIndex {
    /// (lowercased path, path) in path order, for "dir/name" suffix matches.
    lower: Vec<(String, String)>,
    exact: HashMap<String, String>,
    by_stem: HashMap<String, String>,
    by_title: HashMap<String, String>,
}

impl LinkIndex {
    fn build(notes: &BTreeMap<String, Note>) -> Self {
        let mut lower = Vec::with_capacity(notes.len());
        let mut exact = HashMap::with_capacity(notes.len());
        let mut by_stem: HashMap<String, String> = HashMap::with_capacity(notes.len());
        let mut by_title = HashMap::with_capacity(notes.len());
        for (k, n) in notes {
            let kl = k.to_lowercase();
            exact.entry(kl.clone()).or_insert_with(|| k.clone());
            if let Some(stem) = Path::new(&kl).file_stem().map(|s| s.to_string_lossy().to_string()) {
                match by_stem.get(&stem) {
                    // Prefer the shortest path (closest to root), like Obsidian; ties keep path order.
                    Some(b) if b.len() <= k.len() => {}
                    _ => {
                        by_stem.insert(stem, k.clone());
                    }
                }
            }
            by_title.entry(n.meta.title.to_lowercase()).or_insert_with(|| k.clone());
            lower.push((kl, k.clone()));
        }
        LinkIndex { lower, exact, by_stem, by_title }
    }
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

fn to_rel(root: &Path, p: &Path) -> Option<String> {
    let rel = p.strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn is_note(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case(NOTE_EXT)).unwrap_or(false)
}

fn ts(t: std::io::Result<std::time::SystemTime>) -> i64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Split `---\nyaml\n---\nbody` into (frontmatter json, body offset).
pub fn split_frontmatter(content: &str) -> (serde_json::Value, usize) {
    let c = content.strip_prefix('\u{feff}').unwrap_or(content);
    let bom = content.len() - c.len();
    if !(c.starts_with("---\n") || c.starts_with("---\r\n")) {
        return (serde_json::Value::Null, 0);
    }
    let start = c.find('\n').unwrap() + 1;
    let mut pos = start;
    for line in c[start..].split_inclusive('\n') {
        let t = line.trim_end();
        if t == "---" || t == "..." {
            let yaml = &c[start..pos];
            let v: serde_json::Value = serde_yaml::from_str::<serde_yaml::Value>(yaml)
                .ok()
                .and_then(|y| serde_json::to_value(y).ok())
                .unwrap_or(serde_json::Value::Null);
            return (v, bom + pos + line.len());
        }
        pos += line.len();
    }
    (serde_json::Value::Null, 0)
}

fn norm_tag(t: &str) -> String {
    t.trim().trim_start_matches('#').trim().to_lowercase()
}

fn fm_tags(fm: &serde_json::Value) -> Vec<String> {
    let mut out = vec![];
    for key in ["tags", "tag", "keywords"] {
        match fm.get(key) {
            Some(serde_json::Value::Array(a)) => {
                for v in a {
                    if let Some(s) = v.as_str() {
                        out.push(norm_tag(s));
                    }
                }
            }
            Some(serde_json::Value::String(s)) => {
                for p in s.split(|c: char| c == ',' || c.is_whitespace()) {
                    if !p.trim().is_empty() {
                        out.push(norm_tag(p));
                    }
                }
            }
            _ => {}
        }
    }
    out.retain(|t| !t.is_empty());
    out
}

/// Strip fenced and inline code so tags/links inside code are ignored.
pub fn strip_code(body: &str) -> String {
    let s = FENCE_RE.replace_all(body, "");
    INLINE_CODE_RE.replace_all(&s, "").into_owned()
}

pub fn parse_note(rel: &str, content: &str, mtime: i64, ctime: i64, size: u64) -> NoteMeta {
    let (fm, off) = split_frontmatter(content);
    let body = &content[off..];
    let clean = strip_code(body);

    let mut tags = fm_tags(&fm);
    for cap in TAG_RE.captures_iter(&clean) {
        let t = norm_tag(&cap[1]);
        let t = t.trim_end_matches('/').to_string();
        if !t.is_empty() {
            tags.push(t);
        }
    }
    let mut seen = HashSet::new();
    tags.retain(|t| seen.insert(t.clone()));

    let mut links = vec![];
    for cap in WIKILINK_RE.captures_iter(&clean) {
        links.push(cap[1].trim().to_string());
    }
    for cap in MDLINK_RE.captures_iter(&clean) {
        let l = cap[1].trim();
        if !l.contains("://") {
            links.push(l.replace("%20", " "));
        }
    }
    let mut seen = HashSet::new();
    links.retain(|l| seen.insert(l.to_lowercase()));

    let stem = Path::new(rel).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let title = fm
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| HEADING_RE.captures(&clean).map(|c| c[1].trim().to_string()))
        .unwrap_or(stem);

    let words = clean.split_whitespace().count();

    NoteMeta { path: rel.to_string(), title, tags, links, mtime, ctime, size, words, frontmatter: fm }
}

/// Read and parse one note file (used by the parallel scan).
fn read_note_file(root: &Path, abs: &Path) -> Option<(String, Note)> {
    let rel = to_rel(root, abs)?;
    let content = fs::read_to_string(abs).ok()?;
    let md = fs::metadata(abs).ok()?;
    let meta = parse_note(&rel, &content, ts(md.modified()), ts(md.created()), md.len());
    Some((rel, Note { meta, content }))
}

/// Windows returns real paths as `\\?\C:\...`, which other apps and the web view can't use.
pub fn plain_path(p: PathBuf) -> PathBuf {
    if cfg!(windows) {
        if let Some(rest) = p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            if rest.as_bytes().get(1) == Some(&b':') && rest.len() < 240 {
                return PathBuf::from(rest);
            }
        }
    }
    p
}

/// Can a file or folder have this name on Windows?
pub fn windows_name_ok(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    !(device || name.ends_with(['.', ' ']) || name.chars().any(|c| c.is_control() || "<>:\"|?*\\".contains(c)))
}

/// Resolve a user/AI supplied relative path safely inside the vault.
pub fn safe_join(root: &Path, rel: &str) -> Result<PathBuf> {
    let rel = rel.trim().trim_start_matches('/');
    if rel.is_empty() {
        return Ok(root.to_path_buf());
    }
    let p = Path::new(rel);
    for c in p.components() {
        match c {
            // On Windows "a:b" would write a hidden stream of the file "a" instead of a file.
            Component::Normal(n) if cfg!(windows) && !windows_name_ok(&n.to_string_lossy()) => {
                bail!("Windows doesn't allow this name: {rel}")
            }
            Component::Normal(_) | Component::CurDir => {}
            _ => bail!("path escapes the vault: {rel}"),
        }
    }
    Ok(root.join(p))
}

pub fn ensure_md(rel: &str) -> String {
    if rel.to_lowercase().ends_with(".md") {
        rel.to_string()
    } else {
        format!("{rel}.md")
    }
}

pub fn sanitize_filename(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '-' } else { c })
        .collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() {
        "Untitled".into()
    } else {
        s
    }
}

impl Vault {
    pub fn open(root: PathBuf) -> Result<Self> {
        if !root.is_dir() {
            bail!("vault folder does not exist: {}", root.display());
        }
        let root = plain_path(root.canonicalize().unwrap_or(root));
        let mut v = Vault { root, notes: BTreeMap::new(), link_ix: OnceCell::new() };
        v.rescan();
        Ok(v)
    }

    pub fn rescan(&mut self) {
        self.notes.clear();
        self.link_ix.take();
        let root = self.root.clone();
        let files: Vec<PathBuf> = WalkDir::new(&root)
            .follow_links(true)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !is_hidden(&e.file_name().to_string_lossy()))
            .flatten()
            .filter(|e| e.file_type().is_file() && is_note(e.path()))
            .map(|e| e.into_path())
            .collect();
        // Reading + parsing (regex, YAML) is the startup cost on big vaults: spread it over cores.
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).min(8);
        if threads <= 1 || files.len() < 64 {
            for f in &files {
                if let Some((rel, note)) = read_note_file(&root, f) {
                    self.notes.insert(rel, note);
                }
            }
            return;
        }
        let chunk = files.len().div_ceil(threads);
        let parsed: Vec<Vec<(String, Note)>> = std::thread::scope(|sc| {
            let handles: Vec<_> = files
                .chunks(chunk)
                .map(|part| {
                    let root = &root;
                    sc.spawn(move || part.iter().filter_map(|f| read_note_file(root, f)).collect::<Vec<_>>())
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        self.notes.extend(parsed.into_iter().flatten());
    }

    fn load_file(&mut self, abs: &Path) -> Option<()> {
        let rel = to_rel(&self.root, abs)?;
        let content = fs::read_to_string(abs).ok()?;
        let md = fs::metadata(abs).ok()?;
        let (mtime, ctime) = (ts(md.modified()), ts(md.created()));
        // Watcher echoes of our own writes (and touch-only events): same bytes, skip the re-parse.
        if let Some(n) = self.notes.get_mut(&rel) {
            if n.content == content {
                n.meta.mtime = mtime;
                n.meta.size = md.len();
                return Some(());
            }
        }
        self.insert_note(rel, content, mtime, ctime, md.len());
        Some(())
    }

    fn insert_note(&mut self, rel: String, content: String, mtime: i64, ctime: i64, size: u64) {
        let meta = parse_note(&rel, &content, mtime, ctime, size);
        self.link_ix.take();
        self.notes.insert(rel, Note { meta, content });
    }

    fn links(&self) -> &LinkIndex {
        self.link_ix.get_or_init(|| LinkIndex::build(&self.notes))
    }

    /// Refresh one absolute path after a filesystem event. Returns its relative path.
    pub fn refresh_path(&mut self, abs: &Path) -> Option<String> {
        let rel = to_rel(&self.root, abs)?;
        if rel.split('/').any(is_hidden) {
            return None;
        }
        if abs.is_dir() {
            // A folder appeared (e.g. moved in): index everything beneath it.
            for e in WalkDir::new(abs).into_iter().flatten() {
                if e.file_type().is_file() && is_note(e.path()) {
                    self.load_file(e.path());
                }
            }
            return Some(rel);
        }
        if abs.is_file() {
            if is_note(abs) {
                self.load_file(abs);
            }
        } else {
            // Removed: drop the note or everything under a removed folder.
            let prefix = format!("{rel}/");
            let before = self.notes.len();
            self.notes.retain(|k, _| k != &rel && !k.starts_with(&prefix));
            if self.notes.len() != before {
                self.link_ix.take();
            }
        }
        Some(rel)
    }

    pub fn abs(&self, rel: &str) -> Result<PathBuf> {
        safe_join(&self.root, rel)
    }

    pub fn tree(&self) -> TreeNode {
        fn walk(root: &Path, dir: &Path) -> Vec<TreeNode> {
            let mut entries: Vec<_> = match fs::read_dir(dir) {
                Ok(r) => r.flatten().collect(),
                Err(_) => return vec![],
            };
            entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());
            let mut dirs = vec![];
            let mut files = vec![];
            for e in entries {
                let name = e.file_name().to_string_lossy().to_string();
                if is_hidden(&name) {
                    continue;
                }
                let p = e.path();
                let rel = to_rel(root, &p).unwrap_or_default();
                if p.is_dir() {
                    dirs.push(TreeNode { name, path: rel, is_dir: true, kind: "dir".into(), children: walk(root, &p) });
                } else {
                    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
                    if name.to_lowercase().ends_with(".ink.json") {
                        continue; // handwriting layers live next to their note, hidden from the tree
                    }
                    let kind = if ext == NOTE_EXT {
                        "note"
                    } else if ATTACHMENT_EXTS.contains(&ext.as_str()) {
                        "attachment"
                    } else {
                        continue;
                    };
                    files.push(TreeNode { name, path: rel, is_dir: false, kind: kind.into(), children: vec![] });
                }
            }
            dirs.extend(files);
            dirs
        }
        TreeNode {
            name: self.root.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
            path: String::new(),
            is_dir: true,
            kind: "dir".into(),
            children: walk(&self.root, &self.root),
        }
    }

    pub fn index(&self) -> Vec<NoteMeta> {
        self.notes.values().map(|n| n.meta.clone()).collect()
    }

    pub fn read(&self, rel: &str) -> Result<String> {
        let p = self.abs(rel)?;
        fs::read_to_string(&p).with_context(|| format!("cannot read {rel}"))
    }

    pub fn write(&mut self, rel: &str, content: &str) -> Result<NoteMeta> {
        let p = self.abs(rel)?;
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)?;
        }
        // Atomic-ish write: temp file then rename, so watchers never see half a note.
        let tmp = p.with_extension("md.mymind-tmp");
        fs::write(&tmp, content)?;
        fs::rename(&tmp, &p)?;
        if !is_note(&p) {
            // Sidecar/attachment text files (e.g. handwriting layers) are stored but not indexed.
            let md = fs::metadata(&p)?;
            let mut meta = parse_note(rel, "", ts(md.modified()), ts(md.created()), md.len());
            meta.title = Path::new(rel).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            return Ok(meta);
        }
        // Index from the bytes we just wrote (no re-read); the watcher echo is then a no-op.
        let Some(rel_key) = to_rel(&self.root, &p) else { bail!("note not indexed after write") };
        let md = fs::metadata(&p)?;
        self.insert_note(rel_key.clone(), content.to_string(), ts(md.modified()), ts(md.created()), md.len());
        self.notes.get(&rel_key).map(|n| n.meta.clone()).ok_or_else(|| anyhow!("note not indexed after write"))
    }

    pub fn unique_path(&self, dir: &str, stem: &str) -> String {
        let dir = dir.trim_matches('/');
        let base = sanitize_filename(stem);
        let mk = |s: &str| if dir.is_empty() { format!("{s}.md") } else { format!("{dir}/{s}.md") };
        let mut cand = mk(&base);
        let mut i = 1;
        while self.root.join(&cand).exists() {
            cand = mk(&format!("{base} {i}"));
            i += 1;
        }
        cand
    }

    pub fn create_note(&mut self, dir: &str, title: &str, body: Option<&str>) -> Result<String> {
        let rel = self.unique_path(dir, title);
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
        let content = match body {
            Some(b) => b.to_string(),
            None => format!("---\ntitle: {}\ncreated: {now}\ntags: []\n---\n\n# {}\n\n", yaml_str(title), title),
        };
        self.write(&rel, &content)?;
        Ok(rel)
    }

    pub fn create_folder(&self, rel: &str) -> Result<()> {
        fs::create_dir_all(self.abs(rel)?)?;
        Ok(())
    }

    /// Move a note or folder to the vault's .trash folder (recoverable).
    pub fn trash(&mut self, rel: &str) -> Result<()> {
        let src = self.abs(rel)?;
        if src == self.root {
            bail!("refusing to delete the vault root");
        }
        let trash = self.root.join(".trash");
        fs::create_dir_all(&trash)?;
        let name = src.file_name().ok_or_else(|| anyhow!("bad path"))?.to_string_lossy().to_string();
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let dst = trash.join(format!("{stamp} {name}"));
        fs::rename(&src, &dst)?;
        self.refresh_path(&src);
        Ok(())
    }

    /// Rename/move a note or folder and rewrite [[wiki links]] that pointed at it.
    pub fn rename(&mut self, from: &str, to: &str) -> Result<usize> {
        let src = self.abs(from)?;
        let dst = self.abs(to)?;
        if dst.exists() {
            bail!("{to} already exists");
        }
        if to.trim_matches('/').starts_with(&format!("{}/", from.trim_matches('/'))) {
            bail!("cannot move a folder into itself");
        }
        if !src.exists() {
            bail!("{from} does not exist");
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        let was_note = src.is_file() && is_note(&src);
        let was_dir = src.is_dir();
        let old_stem = Path::new(from).file_stem().map(|s| s.to_string_lossy().to_string());
        let new_stem = Path::new(to).file_stem().map(|s| s.to_string_lossy().to_string());
        fs::rename(&src, &dst)?;
        self.refresh_path(&src);
        self.refresh_path(&dst);

        let mut updated = 0;
        if let (true, Some(old), Some(new)) = (was_note, old_stem, new_stem) {
            let old_noext = from.trim_end_matches(".md");
            let new_noext = to.trim_end_matches(".md");
            let pat = format!(
                r"(!?\[\[)(?i:{}|{})((?:[#\^][^\]\|]*)?(?:\|[^\]]*)?\]\])",
                regex::escape(old_noext),
                regex::escape(&old)
            );
            let re = Regex::new(&pat)?;
            let replacement_target = if new == old { new_noext.to_string() } else { new.clone() };
            let paths: Vec<String> = self.notes.keys().cloned().collect();
            for p in paths {
                let content = self.notes[&p].content.clone();
                if re.is_match(&content) {
                    let out = re.replace_all(&content, |c: &regex::Captures| {
                        format!("{}{}{}", &c[1], replacement_target, &c[2])
                    });
                    self.write(&p, &out)?;
                    updated += 1;
                }
            }
        }
        if was_dir {
            updated += self.rewrite_folder_links(from, to)?;
        }
        Ok(updated)
    }

    /// After a folder move, point path-style links (`[[Old/Note]]`, `[x](Old/Note.md)`) at the new folder.
    fn rewrite_folder_links(&mut self, from: &str, to: &str) -> Result<usize> {
        let (from, to) = (from.trim_matches('/'), to.trim_matches('/'));
        let mut rules: Vec<(Regex, String)> = vec![];
        let mut forms = vec![(from.to_string(), to.to_string())];
        if from.contains(' ') || to.contains(' ') {
            forms.push((from.replace(' ', "%20"), to.replace(' ', "%20")));
        }
        for (old, new) in forms {
            let e = regex::escape(&old);
            let new = new.replace('$', "$$");
            rules.push((Regex::new(&format!(r"(!?\[\[)(?i:{e})/"))?, format!("${{1}}{new}/")));
            rules.push((Regex::new(&format!(r"(\]\(<?(?:\./)?)(?i:{e})/"))?, format!("${{1}}{new}/")));
        }
        let mut updated = 0;
        let paths: Vec<String> = self.notes.keys().cloned().collect();
        for p in paths {
            let content = self.notes[&p].content.clone();
            let mut out = content.clone();
            for (re, rep) in &rules {
                out = re.replace_all(&out, rep.as_str()).into_owned();
            }
            if out != content {
                self.write(&p, &out)?;
                updated += 1;
            }
        }
        Ok(updated)
    }

    /// Number of notes inside a folder (any depth).
    pub fn count_notes_under(&self, rel: &str) -> usize {
        let prefix = format!("{}/", rel.trim_matches('/'));
        self.notes.keys().filter(|k| k.starts_with(&prefix)).count()
    }

    /// All folders (vault-relative, nested paths), hidden ones excluded.
    pub fn folders(&self) -> Vec<String> {
        let mut out = vec![];
        fn walk(n: &TreeNode, out: &mut Vec<String>) {
            for c in &n.children {
                if c.is_dir {
                    out.push(c.path.clone());
                    walk(c, out);
                }
            }
        }
        walk(&self.tree(), &mut out);
        out
    }

    /// Resolve a link target (wiki name or relative path) to a note path.
    pub fn resolve(&self, target: &str, from: Option<&str>) -> Option<String> {
        let t = target.trim().trim_start_matches("./").replace("%20", " ");
        if t.is_empty() {
            return None;
        }
        let with_md = ensure_md(&t);
        // Relative to the linking note's folder.
        if let Some(from) = from {
            if let Some(dir) = Path::new(from).parent() {
                let cand = normalize(&dir.join(&with_md));
                if self.notes.contains_key(&cand) {
                    return Some(cand);
                }
            }
        }
        if self.notes.contains_key(&with_md) {
            return Some(with_md);
        }
        let lower = with_md.to_lowercase();
        let target_stem = Path::new(&lower).file_stem().map(|s| s.to_string_lossy().to_string())?;
        let ix = self.links();
        if t.contains('/') {
            let suffix = format!("/{lower}");
            if let Some((_, k)) = ix.lower.iter().find(|(kl, _)| *kl == lower || kl.ends_with(&suffix)) {
                return Some(k.clone());
            }
        } else if let Some(k) = ix.exact.get(&lower).or_else(|| ix.by_stem.get(&target_stem)) {
            return Some(k.clone());
        }
        // Also allow linking by title.
        ix.by_title.get(&t.to_lowercase()).cloned()
    }

    pub fn backlinks(&self, rel: &str) -> Vec<Backlink> {
        let mut out = vec![];
        let stem = Path::new(rel).file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        for n in self.notes.values() {
            if n.meta.path == rel {
                continue;
            }
            if n.meta.links.iter().any(|l| self.resolve(l, Some(&n.meta.path)).as_deref() == Some(rel)) {
                let snippet = n
                    .content
                    .lines()
                    .find(|l| l.to_lowercase().contains(&stem))
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(220)
                    .collect();
                out.push(Backlink { path: n.meta.path.clone(), title: n.meta.title.clone(), snippet });
            }
        }
        out
    }

    pub fn graph(&self) -> Graph {
        let mut nodes: HashMap<String, GraphNode> = HashMap::new();
        let mut edges = vec![];
        let mut seen = HashSet::new();
        for n in self.notes.values() {
            let folder = Path::new(&n.meta.path).parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
            nodes.insert(
                n.meta.path.clone(),
                GraphNode {
                    id: n.meta.path.clone(),
                    title: n.meta.title.clone(),
                    tags: n.meta.tags.clone(),
                    folder,
                    degree: 0,
                    exists: true,
                },
            );
        }
        for n in self.notes.values() {
            for l in &n.meta.links {
                let target = match self.resolve(l, Some(&n.meta.path)) {
                    Some(t) => t,
                    None => {
                        let id = format!("?{}", l.to_lowercase());
                        nodes.entry(id.clone()).or_insert(GraphNode {
                            id: id.clone(),
                            title: l.clone(),
                            tags: vec![],
                            folder: String::new(),
                            degree: 0,
                            exists: false,
                        });
                        id
                    }
                };
                if target == n.meta.path {
                    continue;
                }
                if seen.insert((n.meta.path.clone(), target.clone())) {
                    edges.push(GraphEdge { source: n.meta.path.clone(), target });
                }
            }
        }
        for e in &edges {
            if let Some(n) = nodes.get_mut(&e.source) {
                n.degree += 1;
            }
            if let Some(n) = nodes.get_mut(&e.target) {
                n.degree += 1;
            }
        }
        Graph { nodes: nodes.into_values().collect(), edges }
    }

    pub fn tags(&self) -> Vec<TagCount> {
        let mut m: BTreeMap<String, usize> = BTreeMap::new();
        for n in self.notes.values() {
            for t in &n.meta.tags {
                *m.entry(t.clone()).or_default() += 1;
            }
        }
        let mut v: Vec<_> = m.into_iter().map(|(tag, count)| TagCount { tag, count }).collect();
        v.sort_by(|a, b| b.count.cmp(&a.count).then(a.tag.cmp(&b.tag)));
        v
    }

    /// Ranked full-text search. Supports `tag:x`, `path:x`, and "quoted phrases".
    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        let mut terms = vec![];
        let mut tag_f = vec![];
        let mut path_f = vec![];
        let mut rest = query.to_string();
        for c in PHRASE_RE.captures_iter(query) {
            terms.push(c[1].to_lowercase());
        }
        rest = PHRASE_RE.replace_all(&rest, " ").into_owned();
        for w in rest.split_whitespace() {
            let wl = w.to_lowercase();
            if let Some(t) = wl.strip_prefix("tag:").or_else(|| wl.strip_prefix('#')) {
                if !t.is_empty() {
                    tag_f.push(t.to_string());
                }
            } else if let Some(p) = wl.strip_prefix("path:") {
                path_f.push(p.to_string());
            } else {
                terms.push(wl);
            }
        }
        if terms.is_empty() && tag_f.is_empty() && path_f.is_empty() {
            return vec![];
        }

        // Score everything first; build snippets only for the hits we return.
        let now = chrono::Utc::now().timestamp_millis();
        let mut scored: Vec<(f64, &Note, Option<usize>)> = vec![];
        'notes: for n in self.notes.values() {
            let m = &n.meta;
            for t in &tag_f {
                if !m.tags.iter().any(|x| x == t || x.starts_with(&format!("{t}/"))) {
                    continue 'notes;
                }
            }
            let pl = m.path.to_lowercase();
            for p in &path_f {
                if !pl.contains(p) {
                    continue 'notes;
                }
            }
            let title = m.title.to_lowercase();
            let body = n.content.to_lowercase();
            let mut score = 0.0;
            let mut first: Option<usize> = None;
            for t in &terms {
                let mut s = 0.0;
                if title == *t {
                    s += 30.0;
                } else if title.contains(t.as_str()) {
                    s += 12.0;
                }
                if pl.contains(t.as_str()) {
                    s += 4.0;
                }
                if m.tags.iter().any(|x| x.contains(t.as_str())) {
                    s += 6.0;
                }
                let count = body.matches(t.as_str()).count();
                if count > 0 {
                    s += 1.0 + (count as f64).ln_1p() * 2.0;
                    if first.is_none() {
                        first = body.find(t.as_str());
                    }
                }
                if s == 0.0 {
                    continue 'notes; // every term must match somewhere
                }
                score += s;
            }
            if terms.is_empty() {
                score = 1.0;
            }
            // Recency boost: small, so relevance dominates.
            let age_days = ((now - m.mtime) as f64 / 86_400_000.0).max(0.0);
            score += 1.5 / (1.0 + age_days / 30.0);
            scored.push((score, n, first));
        }
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        scored.truncate(limit);
        scored
            .into_iter()
            .map(|(score, n, first)| {
                let m = &n.meta;
                let (snippet, line) = match first {
                    Some(pos) => make_snippet(&n.content, pos),
                    None => (n.content.lines().find(|l| !l.trim().is_empty() && !l.starts_with("---")).unwrap_or("").chars().take(160).collect(), 0),
                };
                SearchHit { path: m.path.clone(), title: m.title.clone(), tags: m.tags.clone(), score, snippet, line }
            })
            .collect()
    }
}

static FILE_MARKER_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?m)^[ \t]*(?:<!--\s*file:\s*(.+?)\s*-->|={3,}\s*file:\s*(.+?)\s*={3,})[ \t]*\r?$").unwrap());
static WRAP_FENCE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?s)^\s*(`{3,}|~{3,})[ \t]*(?:markdown|md)?[ \t]*\r?\n(.*?)\r?\n[ \t]*(`{3,}|~{3,})\s*$").unwrap());

/// Remove a single fence wrapping the whole text (what chat UIs produce when copying a code block).
fn unwrap_fence(text: &str) -> String {
    if let Some(c) = WRAP_FENCE_RE.captures(text) {
        if c[1] == c[3] {
            return c[2].to_string();
        }
    }
    text.to_string()
}

/// One note parsed out of pasted AI output: (suggested vault-relative path or None, content).
pub fn split_import(text: &str) -> Vec<(Option<String>, String)> {
    let text = unwrap_fence(text.trim_start_matches('\u{feff}'));
    let marks: Vec<_> = FILE_MARKER_RE.captures_iter(&text).collect();
    if marks.is_empty() {
        let t = text.trim();
        return if t.is_empty() { vec![] } else { vec![(None, format!("{t}\n"))] };
    }
    let mut out = vec![];
    for (i, c) in marks.iter().enumerate() {
        let m = c.get(0).unwrap();
        let path = c.get(1).or(c.get(2)).map(|x| x.as_str().trim().trim_matches('`').to_string());
        let end = marks.get(i + 1).map(|n| n.get(0).unwrap().start()).unwrap_or(text.len());
        let body = unwrap_fence(text[m.end()..end].trim());
        if !body.trim().is_empty() {
            out.push((path, format!("{}\n", body.trim())));
        }
    }
    out
}

impl Vault {
    /// Import pasted markdown (possibly several notes) and return the created paths.
    /// Path priority: file marker, frontmatter `path`, frontmatter `folder` + title, default dir + title.
    pub fn import_markdown(&mut self, text: &str, default_dir: &str) -> Result<Vec<String>> {
        let mut created = vec![];
        for (marker, content) in split_import(text) {
            let meta = parse_note("x.md", &content, 0, 0, 0);
            let fm = &meta.frontmatter;
            let explicit = marker.or_else(|| fm.get("path").and_then(|v| v.as_str()).map(String::from));
            let rel = match explicit {
                Some(p) => {
                    let p = ensure_md(p.trim().trim_start_matches('/'));
                    safe_join(&self.root, &p)?;
                    let dir = Path::new(&p).parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_default();
                    let stem = Path::new(&p).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                    self.unique_path(&dir, &stem)
                }
                None => {
                    let folder = fm.get("folder").and_then(|v| v.as_str()).map(|s| s.trim_matches('/').to_string()).unwrap_or_else(|| default_dir.to_string());
                    safe_join(&self.root, &folder)?;
                    let title = if meta.title == "x" {
                        format!("Pasted note {}", chrono::Local::now().format("%Y-%m-%d %H%M"))
                    } else {
                        meta.title.clone()
                    };
                    self.unique_path(&folder, &title)
                }
            };
            self.write(&rel, &content)?;
            created.push(rel);
        }
        if created.is_empty() {
            bail!("clipboard has no markdown to import");
        }
        Ok(created)
    }
}

fn make_snippet(content: &str, byte_pos: usize) -> (String, usize) {
    // byte_pos was found in the lowercased text; clamp to a char boundary in the original.
    let mut pos = byte_pos.min(content.len());
    while pos > 0 && !content.is_char_boundary(pos) {
        pos -= 1;
    }
    let line = content[..pos].matches('\n').count();
    let mut start = pos.saturating_sub(70);
    while start > 0 && !content.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (pos + 130).min(content.len());
    while end < content.len() && !content.is_char_boundary(end) {
        end += 1;
    }
    let mut s = content[start..end].replace('\n', " ");
    if start > 0 {
        s = format!("…{s}");
    }
    if end < content.len() {
        s.push('…');
    }
    (s, line)
}

fn normalize(p: &Path) -> String {
    let mut out: Vec<String> = vec![];
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s.to_string_lossy().to_string()),
            _ => {}
        }
    }
    out.join("/")
}

pub fn yaml_str(s: &str) -> String {
    if s.chars().any(|c| matches!(c, ':' | '#' | '"' | '\'' | '[' | ']' | '{' | '}' | ',' | '&' | '*' | '!' | '|' | '>' | '%' | '@' | '`'))
    {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter_tags_links() {
        let c = "---\ntitle: Hello\ntags: [AI, research/llm]\n---\n# Ignored\nSee [[Other Note|alias]] and [x](sub/thing.md) #inline-tag\n```\n#notatag [[NotALink]]\n```\n";
        let m = parse_note("a.md", c, 0, 0, 0);
        assert_eq!(m.title, "Hello");
        assert_eq!(m.tags, vec!["ai", "research/llm", "inline-tag"]);
        assert_eq!(m.links, vec!["Other Note", "sub/thing.md"]);
    }

    #[test]
    fn heading_title_and_no_frontmatter() {
        let m = parse_note("x/y.md", "# Big Title\n\nbody #t1, #2024 nope", 0, 0, 0);
        assert_eq!(m.title, "Big Title");
        assert_eq!(m.tags, vec!["t1"]);
    }

    #[test]
    fn windows_names() {
        for n in ["a:b", "What?.md", "con", "NUL.md", "com1.txt", "x.", "x ", "a\\b"] {
            assert!(!windows_name_ok(n), "{n}");
        }
        for n in ["Note.md", "console.md", "com10.md", "Été 2027.md", ".trash"] {
            assert!(windows_name_ok(n), "{n}");
        }
    }

    #[test]
    fn safe_join_blocks_escape() {
        let r = Path::new("/tmp/v");
        assert!(safe_join(r, "../etc/passwd").is_err());
        assert!(safe_join(r, "a/../../b").is_err());
        assert!(safe_join(r, "a/b.md").is_ok());
    }

    #[test]
    fn vault_ops() {
        let dir = std::env::temp_dir().join(format!("mymind-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut v = Vault::open(dir.clone()).unwrap();
        v.write("Projects/Alpha.md", "# Alpha\n#project links to [[Beta]]").unwrap();
        v.write("Beta.md", "# Beta\nrust tauri notes").unwrap();
        assert_eq!(v.resolve("Beta", Some("Projects/Alpha.md")).as_deref(), Some("Beta.md"));
        assert_eq!(v.backlinks("Beta.md").len(), 1);
        assert_eq!(v.search("tauri", 10)[0].path, "Beta.md");
        assert_eq!(v.search("tag:project", 10)[0].path, "Projects/Alpha.md");
        let n = v.rename("Beta.md", "Gamma.md").unwrap();
        assert_eq!(n, 1);
        assert!(v.read("Projects/Alpha.md").unwrap().contains("[[Gamma]]"));
        v.trash("Gamma.md").unwrap();
        assert!(!v.notes.contains_key("Gamma.md"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nested_folders_move_rename_and_links() {
        let dir = std::env::temp_dir().join(format!("mymind-fold-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut v = Vault::open(dir.clone()).unwrap();
        v.create_folder("Projects/2027/Q1").unwrap();
        v.create_folder("Empty").unwrap();
        assert!(v.folders().contains(&"Projects/2027/Q1".to_string()));
        assert!(v.folders().contains(&"Empty".to_string()));
        v.write("Projects/2027/Q1/Plan.md", "# Plan").unwrap();
        v.write("Index.md", "see [[Projects/2027/Q1/Plan]] and [p](Projects/2027/Q1/Plan.md) and [[Plan]]").unwrap();
        assert_eq!(v.count_notes_under("Projects"), 1);
        // Moving a folder into itself is refused.
        assert!(v.rename("Projects", "Projects/2027/Inner").is_err());
        // Rename the top folder: notes move, path links are rewritten, name links still resolve.
        let n = v.rename("Projects", "Work").unwrap();
        assert_eq!(n, 1);
        let idx = v.read("Index.md").unwrap();
        assert!(idx.contains("[[Work/2027/Q1/Plan]]"), "{idx}");
        assert!(idx.contains("](Work/2027/Q1/Plan.md)"), "{idx}");
        assert!(v.notes.contains_key("Work/2027/Q1/Plan.md"));
        assert!(!v.notes.contains_key("Projects/2027/Q1/Plan.md"));
        assert_eq!(v.resolve("Plan", Some("Index.md")).as_deref(), Some("Work/2027/Q1/Plan.md"));
        // Move a nested folder under another, then trash it with everything inside.
        v.rename("Work/2027", "Empty/2027").unwrap();
        assert!(v.notes.contains_key("Empty/2027/Q1/Plan.md"));
        assert!(v.folders().contains(&"Work".to_string()), "emptied folders stay");
        v.trash("Empty").unwrap();
        assert!(v.notes.keys().all(|k| !k.starts_with("Empty/")));
        assert!(!dir.join("Empty").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_multi_and_fenced() {
        let dir = std::env::temp_dir().join(format!("mymind-imp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut v = Vault::open(dir.clone()).unwrap();
        let one = "```markdown\n---\ntitle: Hello GPT\nfolder: AI/GPT\ntags: [test]\n---\n# Hello GPT\nHi\n```";
        assert_eq!(v.import_markdown(one, "Inbox").unwrap(), vec!["AI/GPT/Hello GPT.md"]);
        assert!(!v.read("AI/GPT/Hello GPT.md").unwrap().contains("```"));
        let multi = "Here you go:\n<!-- file: Ideas/A.md -->\n# A\nlink [[B]]\n<!-- file: Ideas/B -->\n# B\n";
        assert_eq!(v.import_markdown(multi, "Inbox").unwrap(), vec!["Ideas/A.md", "Ideas/B.md"]);
        assert_eq!(v.import_markdown("# Plain\ntext", "Inbox").unwrap(), vec!["Inbox/Plain.md"]);
        assert!(v.import_markdown("<!-- file: ../evil.md -->\nx", "Inbox").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
    /// Timing harness for a 2000-note vault: `cargo test --release --lib perf_2000 -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn perf_2000() {
        use std::time::Instant;
        let dir = std::env::temp_dir().join(format!("mymind-perf-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for i in 0..2000 {
            let folder = dir.join(format!("Folder {:02}", i % 40));
            fs::create_dir_all(&folder).unwrap();
            let mut body = format!("---\ntitle: Note {i}\ntags: [t{}, area/{}]\n---\n\n# Note {i}\n\n", i % 25, i % 7);
            for k in 0..12 {
                body.push_str(&format!("alpha beta gamma rust tauri vault graph search index render editor line {k} #tag{}\n\n", k % 9));
            }
            body.push_str(&format!("```js\nconst x = {i};\n```\n\nSee [[Note {}]], [[Note {}]], [[Note {}]], [[Missing {}]]\n", (i * 7) % 2000, (i * 13) % 2000, (i + 1) % 2000, i % 50));
            fs::write(folder.join(format!("Note {i}.md")), body).unwrap();
        }
        let t = Instant::now();
        let v = Vault::open(dir.clone()).unwrap();
        eprintln!("open/index 2000: {:?}", t.elapsed());
        let t = Instant::now();
        let _ = v.tree();
        eprintln!("tree: {:?}", t.elapsed());
        let t = Instant::now();
        let ix = v.index();
        eprintln!("index clone: {:?} ({} notes, json {} KB)", t.elapsed(), ix.len(), serde_json::to_vec(&ix).unwrap().len() / 1024);
        let t = Instant::now();
        for q in ["tauri", "graph memory", "tag:t3 rust", "zzzz", "\"beta gamma\""] {
            let _ = v.search(q, 50);
        }
        eprintln!("search x5: {:?}", t.elapsed() / 5);
        let t = Instant::now();
        let g = v.graph();
        eprintln!("graph: {:?} ({} nodes, {} edges)", t.elapsed(), g.nodes.len(), g.edges.len());
        let t = Instant::now();
        let b = v.backlinks("Folder 01/Note 1.md");
        eprintln!("backlinks: {:?} ({})", t.elapsed(), b.len());
        let t = Instant::now();
        for i in 0..50 {
            let _ = v.resolve(&format!("Note {}", i * 37), Some("Folder 00/Note 0.md"));
        }
        eprintln!("resolve x50: {:?}", t.elapsed());
        let mut v = v;
        let t = Instant::now();
        for i in 0..20 {
            v.write(&format!("Folder 00/Note {}.md", i * 40), "# changed\n[[Note 1]] #x").unwrap();
        }
        eprintln!("write x20: {:?}", t.elapsed() / 20);
        let t = Instant::now();
        for i in 0..20 {
            v.refresh_path(&dir.join(format!("Folder 00/Note {}.md", i * 40)));
        }
        eprintln!("watcher refresh (unchanged) x20: {:?}", t.elapsed() / 20);
        let _ = fs::remove_dir_all(&dir);
    }
}
