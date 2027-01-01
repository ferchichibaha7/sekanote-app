//! Handwriting sidecars (`<note>.ink.json`, format v1..v3; spec in seed/CONVENTIONS.md) for the
//! MCP server: find notes with ink, group strokes into regions anchored to the note's text, render
//! each region to a PNG an AI can read, and turn a region into markdown text.
//!
//! The JSON is edited as a `serde_json::Value`, so fields this code does not know survive.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use tiny_skia::{FillRule, LineCap, LineJoin, Paint, PathBuilder, Pixmap, Rect, Stroke as SkStroke, Transform};

pub const SUFFIX: &str = ".ink.json";

/// `Notes/Idea.md` → `Notes/Idea.ink.json`.
pub fn sidecar_for(note: &str) -> String {
    let stem = note.strip_suffix(".md").or_else(|| note.strip_suffix(".MD")).unwrap_or(note);
    format!("{stem}{SUFFIX}")
}

/// `Notes/Idea.ink.json` → `Notes/Idea.md`.
pub fn note_for(sidecar: &str) -> String {
    format!("{}.md", sidecar.strip_suffix(SUFFIX).unwrap_or(sidecar))
}

// ---------- parsed model ----------

#[derive(Debug, Clone, Default)]
pub struct Anchor {
    pub line: i64,
    pub snippet: Option<String>,
    pub tail: Option<String>,
    pub orphan: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    Ink { tool: String, size: f64, points: Vec<[f64; 3]> },
    Shape { kind: String, x1: f64, y1: f64, x2: f64, y2: f64, size: f64 },
    Text { text: String },
}

#[derive(Debug, Clone)]
pub struct Item {
    pub id: String,
    pub kind: Kind,
    pub bbox: [f64; 4], // x0, y0, x1, y1 (reference px)
    pub anchor: Option<Anchor>,
    pub quote: Option<String>, // highlighter: the text it covers (v3)
}

fn f(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn parse_anchor(v: &Value) -> Option<Anchor> {
    let a = v.get("anchor")?;
    if !a.is_object() {
        return None;
    }
    let b = a.get("b");
    let st = |k: &str| b.and_then(|b| b.get(k)).and_then(|x| x.as_str()).map(|s| s.to_string());
    Some(Anchor {
        line: a.get("line").and_then(|x| x.as_f64()).map(|x| x as i64).unwrap_or(-1),
        snippet: st("s"),
        tail: st("e"),
        orphan: a.get("o").map(|o| o.as_bool().unwrap_or(o.as_i64() == Some(1))).unwrap_or(false),
    })
}

pub fn parse_items(doc: &Value) -> Vec<Item> {
    let mut out = vec![];
    for s in doc.get("strokes").and_then(|x| x.as_array()).into_iter().flatten() {
        let Some(pts) = s.get("points").and_then(|x| x.as_array()) else { continue };
        let points: Vec<[f64; 3]> = pts
            .iter()
            .filter_map(|p| {
                let a = p.as_array()?;
                Some([a.first()?.as_f64()?, a.get(1)?.as_f64()?, a.get(2).and_then(|x| x.as_f64()).unwrap_or(0.5)])
            })
            .collect();
        if points.is_empty() {
            continue;
        }
        let size = s.get("size").and_then(|x| x.as_f64()).unwrap_or(2.8);
        let r = size / 2.0;
        let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for p in &points {
            b = [b[0].min(p[0] - r), b[1].min(p[1] - r), b[2].max(p[0] + r), b[3].max(p[1] + r)];
        }
        let tool = s.get("tool").and_then(|x| x.as_str()).unwrap_or("pen").to_string();
        let quote = s.pointer("/hl/q").and_then(|x| x.as_str()).map(|q| q.to_string());
        out.push(Item { id: id_of(s), kind: Kind::Ink { tool, size, points }, bbox: b, anchor: parse_anchor(s), quote });
    }
    for s in doc.get("shapes").and_then(|x| x.as_array()).into_iter().flatten() {
        let (x1, y1, x2, y2, size) = (f(s, "x1"), f(s, "y1"), f(s, "x2"), f(s, "y2"), s.get("size").and_then(|x| x.as_f64()).unwrap_or(2.8));
        let kind = s.get("kind").and_then(|x| x.as_str()).unwrap_or("line").to_string();
        let r = size * 3.0;
        let bbox = [x1.min(x2) - r, y1.min(y2) - r, x1.max(x2) + r, y1.max(y2) + r];
        out.push(Item { id: id_of(s), kind: Kind::Shape { kind, x1, y1, x2, y2, size }, bbox, anchor: parse_anchor(s), quote: None });
    }
    for t in doc.get("texts").and_then(|x| x.as_array()).into_iter().flatten() {
        let Some(text) = t.get("text").and_then(|x| x.as_str()) else { continue };
        let (x, y, w) = (f(t, "x"), f(t, "y"), t.get("w").and_then(|x| x.as_f64()).unwrap_or(160.0).max(40.0));
        let h = text.lines().count().max(1) as f64 * t.get("size").and_then(|x| x.as_f64()).unwrap_or(17.0) * 1.7;
        out.push(Item { id: id_of(t), kind: Kind::Text { text: text.to_string() }, bbox: [x, y, x + w, y + h], anchor: parse_anchor(t), quote: None });
    }
    out
}

fn id_of(v: &Value) -> String {
    match v.get("id") {
        Some(Value::String(s)) => s.clone(),
        Some(x) if !x.is_null() => x.to_string(),
        _ => String::new(),
    }
}

// ---------- markdown blocks ----------

#[derive(Debug, Clone)]
pub struct MdBlock {
    pub start: usize, // first line (0-based, same numbering as the app's data-source-line)
    pub end: usize,   // one past the last line
    pub kind: &'static str,
    pub level: usize, // heading level (0 = not a heading)
    pub text: String, // raw markdown
    pub plain: String, // markup stripped, whitespace collapsed (close to the rendered text)
}

fn is_fence(l: &str) -> Option<&str> {
    let t = l.trim_start();
    if t.starts_with("```") {
        Some("```")
    } else if t.starts_with("~~~") {
        Some("~~~")
    } else {
        None
    }
}

fn heading_level(l: &str) -> usize {
    let t = l.trim_start();
    let n = t.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&n) && t[n..].starts_with([' ', '\t']) || (1..=6).contains(&n) && t.len() == n {
        n
    } else {
        0
    }
}

/// Split markdown into top-level blocks, roughly as markdown-it does.
pub fn md_blocks(md: &str) -> Vec<MdBlock> {
    let lines: Vec<&str> = md.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut out = vec![];
    let mut i = 0;
    if lines.first().map(|l| l.trim() == "---").unwrap_or(false) {
        if let Some(j) = lines.iter().skip(1).position(|l| l.trim() == "---" || l.trim() == "...") {
            i = j + 2;
        }
    }
    let push = |out: &mut Vec<MdBlock>, s: usize, e: usize, kind: &'static str, level: usize| {
        let text = lines[s..e].join("\n");
        let plain = plain_text(&text, kind);
        out.push(MdBlock { start: s, end: e, kind, level, text, plain });
    };
    while i < lines.len() {
        let l = lines[i];
        if l.trim().is_empty() {
            i += 1;
            continue;
        }
        if let Some(fence) = is_fence(l) {
            let mut j = i + 1;
            while j < lines.len() && !lines[j].trim_start().starts_with(fence) {
                j += 1;
            }
            let e = (j + 1).min(lines.len());
            push(&mut out, i, e, "code", 0);
            i = e;
            continue;
        }
        if l.trim() == "$$" {
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim() != "$$" {
                j += 1;
            }
            let e = (j + 1).min(lines.len());
            push(&mut out, i, e, "math", 0);
            i = e;
            continue;
        }
        let lv = heading_level(l);
        if lv > 0 {
            push(&mut out, i, i + 1, "heading", lv);
            i += 1;
            continue;
        }
        let t = l.trim_start();
        let kind = if t.starts_with('>') {
            "quote"
        } else if t.starts_with('|') {
            "table"
        } else if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") || t.split_once(". ").map(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())).unwrap_or(false) {
            "list"
        } else {
            "paragraph"
        };
        let mut j = i + 1;
        while j < lines.len() && !lines[j].trim().is_empty() && is_fence(lines[j]).is_none() && heading_level(lines[j]) == 0 {
            j += 1;
        }
        push(&mut out, i, j, kind, 0);
        i = j;
    }
    out
}

/// Markdown → roughly the text the app renders (for matching snippets and showing context).
pub fn plain_text(md: &str, kind: &str) -> String {
    use once_cell::sync::Lazy;
    use regex::Regex;
    static IMG: Lazy<Regex> = Lazy::new(|| Regex::new(r"!\[([^\]]*)\]\([^)]*\)").unwrap());
    static LINK: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[([^\]]*)\]\([^)]*\)").unwrap());
    static WIKI: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[\[(?:[^\]|]*\|)?([^\]]*)\]\]").unwrap());
    static LEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(?:#{1,6}\s+|(?:>\s?)+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+(?:\[[ xX]\]\s+)?)").unwrap());
    static MARK: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\*\*|__|~~|==|`)").unwrap());
    if kind == "code" {
        let inner: Vec<&str> = md.lines().skip(1).filter(|l| is_fence(l).is_none()).collect();
        return inner.join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
    }
    let mut out = vec![];
    for l in md.lines() {
        let mut l = LEAD.replace(l, "").to_string();
        // Nested quote/list markers.
        while LEAD.is_match(&l) && !l.trim().is_empty() {
            let n = LEAD.replace(&l, "").to_string();
            if n == l {
                break;
            }
            l = n;
        }
        out.push(l);
    }
    let s = out.join(" ");
    let s = IMG.replace_all(&s, "$1");
    let s = LINK.replace_all(&s, "$1");
    let s = WIKI.replace_all(&s, "$1");
    let s = MARK.replace_all(&s, "");
    let s = s.replace(['*', '|'], " ");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn bigrams(s: &str) -> HashMap<(char, char), usize> {
    let c: Vec<char> = s.to_lowercase().chars().collect();
    let mut m = HashMap::new();
    for w in c.windows(2) {
        *m.entry((w[0], w[1])).or_insert(0) += 1;
    }
    m
}

/// Sørensen–Dice similarity over character bigrams (same as the app's anchor.ts).
pub fn similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let (la, lb) = (a.chars().count(), b.chars().count());
    if la < 2 || lb < 2 {
        return 0.0;
    }
    let (ma, mb) = (bigrams(a), bigrams(b));
    let inter: usize = ma.iter().map(|(g, n)| (*n).min(*mb.get(g).unwrap_or(&0))).sum();
    2.0 * inter as f64 / (la - 1 + lb - 1) as f64
}

fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
fn tail(s: &str, n: usize) -> String {
    let c: Vec<char> = s.chars().collect();
    c[c.len().saturating_sub(n)..].iter().collect()
}

/// The markdown block an ink item belongs to, or None (orphaned / unanchored).
pub fn resolve(a: &Anchor, blocks: &[MdBlock]) -> Option<usize> {
    if blocks.is_empty() {
        return None;
    }
    let near = |i: usize| (blocks[i].start as i64 - a.line).abs();
    match &a.snippet {
        Some(snip) if !snip.is_empty() => {
            let mut best: Option<(usize, f64)> = None;
            for (i, b) in blocks.iter().enumerate() {
                let mut sc = if snip.chars().count() >= 8 && b.plain.contains(snip.as_str()) { 1.0 } else { similarity(snip, &head(&b.plain, snip.chars().count().max(16))) };
                if let Some(t) = &a.tail {
                    sc = sc.max(similarity(t, &tail(&b.plain, t.chars().count())) * 0.9);
                }
                if sc < 0.5 {
                    continue;
                }
                if b.start as i64 == a.line {
                    sc += 0.15; // ranking only: the app rebases `line` on every save
                }
                if best.map(|(j, s)| sc > s + 1e-9 || ((sc - s).abs() <= 1e-9 && near(i) < near(j))).unwrap_or(true) {
                    best = Some((i, sc));
                }
            }
            best.map(|(i, _)| i)
        }
        _ => {
            if a.line < 0 {
                return None;
            }
            if let Some(i) = blocks.iter().position(|b| (b.start as i64) <= a.line && a.line < b.end as i64) {
                return Some(i);
            }
            (0..blocks.len()).min_by_key(|&i| near(i)).filter(|&i| near(i) <= 5)
        }
    }
}

/// Headings above a block, outermost first ("Project > Ideas").
pub fn heading_path(blocks: &[MdBlock], idx: usize) -> Vec<String> {
    let mut stack: Vec<(usize, String)> = vec![];
    for b in &blocks[..idx] {
        if b.level > 0 {
            stack.retain(|(l, _)| *l < b.level);
            stack.push((b.level, b.plain.clone()));
        }
    }
    if blocks[idx].level > 0 {
        stack.retain(|(l, _)| *l < blocks[idx].level);
    }
    stack.into_iter().map(|(_, t)| t).collect()
}

// ---------- regions ----------

#[derive(Debug, Clone, PartialEq)]
pub enum RegionKind {
    Handwriting,
    Drawing,
    Highlight,
    TextBox,
}

impl RegionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            RegionKind::Handwriting => "handwriting",
            RegionKind::Drawing => "drawing",
            RegionKind::Highlight => "highlight",
            RegionKind::TextBox => "text",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Region {
    pub id: String,
    pub kind: RegionKind,
    pub items: Vec<usize>, // indices into the item list
    pub bbox: [f64; 4],
    pub block: Option<usize>,
    pub orphan: bool,
}

fn median(mut v: Vec<f64>) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn union(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

/// Group items into regions: pen/marker strokes and shapes that sit close together (a word, a line
/// of handwriting, a sketch) form one region; each highlight and each text box is its own region.
/// Each region is anchored to the block most of its ink is anchored to.
pub fn cluster(items: &[Item], blocks: &[MdBlock]) -> Vec<Region> {
    let resolved: Vec<Option<usize>> = items.iter().map(|it| it.anchor.as_ref().and_then(|a| resolve(a, blocks))).collect();
    let orphan_of = |i: usize| items[i].anchor.as_ref().map(|a| a.orphan || (a.snippet.is_some() && resolved[i].is_none())).unwrap_or(false);
    let mut regions = vec![];
    let ink: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, it)| match &it.kind {
            Kind::Ink { tool, .. } => tool != "highlighter",
            Kind::Shape { .. } => true,
            _ => false,
        })
        .map(|(i, _)| i)
        .collect();
    // Typical letter height: median height of pen strokes.
    let mh = median(ink.iter().filter(|&&i| matches!(items[i].kind, Kind::Ink { .. })).map(|&i| items[i].bbox[3] - items[i].bbox[1]).collect()).clamp(8.0, 60.0);
    let (gx, gy) = ((mh * 1.6).clamp(18.0, 70.0), (mh * 0.7).clamp(8.0, 40.0));
    let mut parent: Vec<usize> = (0..ink.len()).collect();
    fn find(p: &mut Vec<usize>, x: usize) -> usize {
        let mut r = x;
        while p[r] != r {
            r = p[r];
        }
        let mut y = x;
        while p[y] != r {
            let n = p[y];
            p[y] = r;
            y = n;
        }
        r
    }
    for a in 0..ink.len() {
        for b in a + 1..ink.len() {
            let (p, q) = (items[ink[a]].bbox, items[ink[b]].bbox);
            let dx = (p[0] - q[2]).max(q[0] - p[2]).max(0.0);
            let dy = (p[1] - q[3]).max(q[1] - p[3]).max(0.0);
            if dx <= gx && dy <= gy {
                let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
                if ra != rb {
                    parent[ra] = rb;
                }
            }
        }
    }
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut gi: HashMap<usize, usize> = HashMap::new();
    for a in 0..ink.len() {
        let r = find(&mut parent, a);
        let g = *gi.entry(r).or_insert_with(|| {
            groups.push(vec![]);
            groups.len() - 1
        });
        groups[g].push(ink[a]);
    }
    for g in groups {
        let bbox = g.iter().map(|&i| items[i].bbox).reduce(union).unwrap();
        // Majority block, weighted by amount of ink.
        let mut votes: HashMap<Option<usize>, f64> = HashMap::new();
        for &i in &g {
            let w = match &items[i].kind {
                Kind::Ink { points, .. } => points.len() as f64,
                _ => 10.0,
            };
            *votes.entry(resolved[i]).or_insert(0.0) += w;
        }
        let block = votes.iter().filter(|(k, _)| k.is_some()).max_by(|a, b| a.1.partial_cmp(b.1).unwrap()).and_then(|(k, _)| *k);
        let strokes = g.iter().filter(|&&i| matches!(items[i].kind, Kind::Ink { .. })).count();
        let shapes = g.len() - strokes;
        let (w, h) = (bbox[2] - bbox[0], bbox[3] - bbox[1]);
        let kind = if strokes >= 2 && shapes == 0 && w >= h * 0.6 && h <= mh * 12.0 { RegionKind::Handwriting } else { RegionKind::Drawing };
        let id = format!("ink-{}", g.iter().map(|&i| items[i].id.as_str()).min().unwrap_or(""));
        let orphan = block.is_none() && g.iter().any(|&i| orphan_of(i));
        regions.push(Region { id, kind, items: g, bbox, block, orphan });
    }
    for (i, it) in items.iter().enumerate() {
        let kind = match &it.kind {
            Kind::Ink { tool, .. } if tool == "highlighter" => RegionKind::Highlight,
            Kind::Text { .. } => RegionKind::TextBox,
            _ => continue,
        };
        let prefix = if kind == RegionKind::Highlight { "hl" } else { "text" };
        regions.push(Region { id: format!("{prefix}-{}", it.id), kind, items: vec![i], bbox: it.bbox, block: resolved[i], orphan: orphan_of(i) });
    }
    // Reading order: by block, then top to bottom.
    regions.sort_by(|a, b| {
        let ka = a.block.map(|x| blocks[x].start).unwrap_or(usize::MAX);
        let kb = b.block.map(|x| blocks[x].start).unwrap_or(usize::MAX);
        ka.cmp(&kb).then(a.bbox[1].partial_cmp(&b.bbox[1]).unwrap_or(std::cmp::Ordering::Equal)).then(a.bbox[0].partial_cmp(&b.bbox[0]).unwrap_or(std::cmp::Ordering::Equal))
    });
    regions
}

// ---------- rendering ----------

pub const MAX_W: f64 = 1000.0;
const MAX_H: f64 = 1400.0;

/// Render items (black on white) cropped to their bounding box plus padding, scaled so that
/// handwriting is comfortably legible (~40 px letters), at most 1000 px wide.
pub fn render_png(items: &[&Item]) -> Result<(Vec<u8>, u32, u32)> {
    let Some(bb) = items.iter().map(|it| it.bbox).reduce(union) else { bail!("nothing to render") };
    let hs: Vec<f64> = items.iter().filter(|it| matches!(it.kind, Kind::Ink { .. })).map(|it| it.bbox[3] - it.bbox[1]).collect();
    let letter = median(hs).max(6.0);
    let pad = 16.0;
    let (w, h) = (bb[2] - bb[0] + 2.0 * pad, bb[3] - bb[1] + 2.0 * pad);
    let scale = (40.0 / letter).clamp(1.0, 4.0).min(MAX_W / w).min(MAX_H / h);
    let (pw, ph) = (((w * scale).ceil() as u32).max(1), ((h * scale).ceil() as u32).max(1));
    let mut pm = Pixmap::new(pw, ph).ok_or_else(|| anyhow!("bad image size"))?;
    pm.fill(tiny_skia::Color::WHITE);
    let tf = Transform::from_row(scale as f32, 0.0, 0.0, scale as f32, ((pad - bb[0]) * scale) as f32, ((pad - bb[1]) * scale) as f32);
    let mut paint = Paint::default();
    paint.set_color_rgba8(0, 0, 0, 255);
    paint.anti_alias = true;
    for it in items {
        match &it.kind {
            Kind::Ink { tool, size, points } => {
                let alpha = if tool == "highlighter" { 90 } else { 255 };
                paint.set_color_rgba8(0, 0, 0, alpha);
                if points.len() == 1 {
                    let p = points[0];
                    if let Some(c) = PathBuilder::from_circle(p[0] as f32, p[1] as f32, (*size / 2.0).max(0.5) as f32) {
                        pm.fill_path(&c, &paint, FillRule::Winding, tf, None);
                    }
                    continue;
                }
                // Width follows pen pressure, segment by segment (round caps join them smoothly).
                for w in points.windows(2) {
                    let pr = (w[0][2] + w[1][2]) / 2.0;
                    let width = if tool == "pen" { size * (0.45 + 1.1 * pr.clamp(0.0, 1.0)) } else { *size };
                    let mut pb = PathBuilder::new();
                    pb.move_to(w[0][0] as f32, w[0][1] as f32);
                    pb.line_to(w[1][0] as f32 + 0.001, w[1][1] as f32);
                    if let Some(path) = pb.finish() {
                        let st = SkStroke { width: width.max(0.6) as f32, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Default::default() };
                        pm.stroke_path(&path, &paint, &st, tf, None);
                    }
                }
            }
            Kind::Shape { kind, x1, y1, x2, y2, size } => {
                paint.set_color_rgba8(0, 0, 0, 255);
                let (x1, y1, x2, y2) = (*x1 as f32, *y1 as f32, *x2 as f32, *y2 as f32);
                let path = match kind.as_str() {
                    "rect" => Rect::from_ltrb(x1.min(x2), y1.min(y2), x1.max(x2), y1.max(y2)).map(PathBuilder::from_rect),
                    "ellipse" => Rect::from_ltrb(x1.min(x2), y1.min(y2), x1.max(x2).max(x1.min(x2) + 1.0), y1.max(y2).max(y1.min(y2) + 1.0)).and_then(PathBuilder::from_oval),
                    _ => {
                        let mut pb = PathBuilder::new();
                        pb.move_to(x1, y1);
                        pb.line_to(x2, y2);
                        if kind == "arrow" {
                            let a = (y2 - y1).atan2(x2 - x1);
                            let l = (*size as f32 * 4.5).max(10.0);
                            pb.move_to(x2 - l * (a - 0.45).cos(), y2 - l * (a - 0.45).sin());
                            pb.line_to(x2, y2);
                            pb.line_to(x2 - l * (a + 0.45).cos(), y2 - l * (a + 0.45).sin());
                        }
                        pb.finish()
                    }
                };
                if let Some(path) = path {
                    let st = SkStroke { width: *size as f32, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Default::default() };
                    pm.stroke_path(&path, &paint, &st, tf, None);
                }
            }
            Kind::Text { .. } => {}
        }
    }
    let png = pm.encode_png().map_err(|e| anyhow!("png: {e}"))?;
    Ok((png, pw, ph))
}

// ---------- vault-level operations ----------

pub struct InkSummary {
    pub sidecar: String,
    pub note: String,
    pub note_exists: bool,
    pub strokes: usize,
    pub highlights: usize,
    pub texts: usize,
    pub shapes: usize,
    pub version: i64,
    pub modified: Option<String>,
}

pub fn list(root: &Path) -> Vec<InkSummary> {
    let mut out = vec![];
    for e in walkdir::WalkDir::new(root)
        .follow_links(true)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.'))
        .flatten()
    {
        let name = e.file_name().to_string_lossy().to_string();
        if !e.file_type().is_file() || !name.to_lowercase().ends_with(SUFFIX) {
            continue;
        }
        let Ok(rel) = e.path().strip_prefix(root) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/");
        let Ok(txt) = fs::read_to_string(e.path()) else { continue };
        let Ok(doc) = serde_json::from_str::<Value>(&txt) else { continue };
        let arr = |k: &str| doc.get(k).and_then(|x| x.as_array()).cloned().unwrap_or_default();
        let strokes = arr("strokes");
        let highlights = strokes.iter().filter(|s| s.get("tool").and_then(|t| t.as_str()) == Some("highlighter")).count();
        let (texts, shapes) = (arr("texts").len(), arr("shapes").len());
        if strokes.is_empty() && texts == 0 && shapes == 0 {
            continue;
        }
        let note = note_for(&rel);
        let modified = e.metadata().ok().and_then(|m| m.modified().ok()).map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339());
        out.push(InkSummary {
            note_exists: root.join(&note).exists(),
            sidecar: rel,
            note,
            strokes: strokes.len() - highlights,
            highlights,
            texts,
            shapes,
            version: doc.get("v").and_then(|x| x.as_i64()).unwrap_or(1),
            modified,
        });
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

fn block_context(blocks: &[MdBlock], b: Option<usize>) -> Value {
    match b {
        Some(i) => {
            let blk = &blocks[i];
            let text: String = if blk.plain.chars().count() > 600 { format!("{}…", head(&blk.plain, 600)) } else { blk.plain.clone() };
            json!({"block_type": blk.kind, "lines": format!("{}-{}", blk.start + 1, blk.end), "text": text, "heading_path": heading_path(blocks, i)})
        }
        None => Value::Null,
    }
}

/// `read_ink`: a JSON overview plus one PNG per handwriting/drawing region.
/// Returns MCP content blocks.
pub fn read(root: &Path, note: &str) -> Result<Vec<Value>> {
    let side = sidecar_for(note);
    let raw = fs::read_to_string(root.join(&side)).with_context(|| format!("{note} has no handwriting ({side} not found)"))?;
    let doc: Value = serde_json::from_str(&raw).context("handwriting file is not valid JSON")?;
    let md = fs::read_to_string(root.join(note)).unwrap_or_default();
    let blocks = md_blocks(&md);
    let items = parse_items(&doc);
    let regions = cluster(&items, &blocks);
    let mut summary = vec![];
    let mut images = vec![];
    for r in &regions {
        let mut o = json!({
            "region_id": r.id,
            "kind": r.kind.as_str(),
            "anchor": block_context(&blocks, r.block),
            "orphaned": r.orphan,
            "bbox": r.bbox.iter().map(|v| (v * 10.0).round() / 10.0).collect::<Vec<_>>(),
        });
        match r.kind {
            RegionKind::Highlight => {
                let it = &items[r.items[0]];
                o["highlighted_text"] = it.quote.clone().map(Value::String).unwrap_or(Value::Null);
                if it.quote.is_none() {
                    o["note"] = json!("older highlight without recorded text: it covers part of the anchor block");
                }
            }
            RegionKind::TextBox => {
                if let Kind::Text { text } = &items[r.items[0]].kind {
                    o["text"] = json!(text);
                }
            }
            _ => {
                o["strokes"] = json!(r.items.len());
                let its: Vec<&Item> = r.items.iter().map(|&i| &items[i]).collect();
                match render_png(&its) {
                    Ok((png, w, h)) => {
                        o["image"] = json!(format!("{w}x{h} PNG below"));
                        images.push((r.id.clone(), r.kind.as_str(), png));
                    }
                    Err(e) => o["image_error"] = json!(e.to_string()),
                }
            }
        }
        summary.push(o);
    }
    let head = json!({
        "note": note,
        "ink_file": side,
        "format_version": doc.get("v").cloned().unwrap_or(json!(1)),
        "page": doc.get("page").cloned().unwrap_or(Value::Null),
        "regions": summary,
        "how_to": "Read each image (black ink on white) to transcribe handwriting. Then call ink_to_text(path, region_id, text) to put the text into the note after its anchor block (mode 'insert_and_remove' by default, 'insert_keep' keeps the ink, 'replace' replaces the anchor block). Highlights are listed by their highlighted_text."
    });
    let mut content = vec![json!({"type": "text", "text": serde_json::to_string_pretty(&head)?})];
    let b64 = base64::engine::general_purpose::STANDARD;
    for (id, kind, png) in images {
        content.push(json!({"type": "text", "text": format!("Region {id} ({kind}):")}));
        content.push(json!({"type": "image", "data": b64.encode(png), "mimeType": "image/png"}));
    }
    Ok(content)
}

pub enum ToTextMode {
    InsertAndRemove,
    InsertKeep,
    Replace,
}

impl ToTextMode {
    pub fn parse(s: Option<&str>) -> Result<Self> {
        Ok(match s.unwrap_or("insert_and_remove") {
            "insert_and_remove" | "insert" | "" => ToTextMode::InsertAndRemove,
            "insert_keep" | "keep" => ToTextMode::InsertKeep,
            "replace" => ToTextMode::Replace,
            m => bail!("unknown mode '{m}' (use insert_and_remove, insert_keep or replace)"),
        })
    }
}

/// A page background (or an opt-out of the fixed page layout) keeps the sidecar even without ink.
fn page_matters(doc: &Value) -> bool {
    let Some(p) = doc.get("page") else { return false };
    let bg = p.get("background").and_then(|b| b.as_str()).map(|b| b != "none").unwrap_or(false);
    bg || p.get("fixed").and_then(|f| f.as_bool()) == Some(false)
}

pub struct ToTextResult {
    pub md: String,
    pub ink: Option<String>, // None = no ink left (delete the sidecar)
    pub message: String,
}

/// Pure part of `ink_to_text`: the new markdown and ink JSON.
pub fn to_text(md: &str, ink_raw: &str, region_id: &str, text: &str, mode: ToTextMode) -> Result<ToTextResult> {
    let mut doc: Value = serde_json::from_str(ink_raw).context("handwriting file is not valid JSON")?;
    let blocks = md_blocks(md);
    let items = parse_items(&doc);
    let regions = cluster(&items, &blocks);
    let Some(region) = regions.iter().find(|r| r.id == region_id) else {
        let ids: Vec<&str> = regions.iter().map(|r| r.id.as_str()).collect();
        bail!("no region '{region_id}' (regions: {}). Call read_ink first.", ids.join(", "));
    };
    let mut text = text.trim().to_string();
    if text.is_empty() {
        if let Kind::Text { text: t } = &items[region.items[0]].kind {
            text = t.trim().to_string();
        }
    }
    if text.is_empty() {
        bail!("text is empty");
    }
    let mut lines: Vec<String> = md.split('\n').map(|s| s.to_string()).collect();
    let new_lines: Vec<String> = text.split('\n').map(|s| s.trim_end_matches('\r').to_string()).collect();
    let (at, delta, msg) = match (region.block, &mode) {
        (Some(b), ToTextMode::Replace) => {
            let blk = &blocks[b];
            let old = blk.end - blk.start;
            lines.splice(blk.start..blk.end, new_lines.clone());
            (blk.end, new_lines.len() as i64 - old as i64, format!("replaced lines {}-{} with the text", blk.start + 1, blk.end))
        }
        (Some(b), _) => {
            let blk = &blocks[b];
            let mut ins = vec![String::new()];
            ins.extend(new_lines.iter().cloned());
            if lines.get(blk.end).map(|l| !l.trim().is_empty()).unwrap_or(false) {
                ins.push(String::new());
            }
            let n = ins.len();
            lines.splice(blk.end..blk.end, ins);
            (blk.end, n as i64, format!("inserted after line {} (\"{}\")", blk.end, head(&blk.plain, 40)))
        }
        (None, _) => {
            while lines.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
                lines.pop();
            }
            let at = lines.len();
            lines.push(String::new());
            lines.extend(new_lines.iter().cloned());
            lines.push(String::new());
            (at, 0, "the ink has no anchor block left, so the text was appended at the end".to_string())
        }
    };
    let remove = !matches!(mode, ToTextMode::InsertKeep);
    let ids: std::collections::HashSet<&str> = region.items.iter().map(|&i| items[i].id.as_str()).collect();
    for key in ["strokes", "shapes", "texts"] {
        if let Some(arr) = doc.get_mut(key).and_then(|x| x.as_array_mut()) {
            if remove {
                arr.retain(|it| !ids.contains(id_of(it).as_str()));
            }
            // Keep source lines right for apps that anchor by line only (pre-v3).
            for it in arr.iter_mut() {
                if let Some(line) = it.pointer_mut("/anchor/line") {
                    if let Some(l) = line.as_i64() {
                        if l >= at as i64 && delta != 0 {
                            *line = json!(l + delta);
                        }
                    }
                }
            }
        }
    }
    let empty = ["strokes", "shapes", "texts"].iter().all(|k| doc.get(*k).and_then(|x| x.as_array()).map(|a| a.is_empty()).unwrap_or(true));
    let ink = if empty && !page_matters(&doc) { None } else { Some(serde_json::to_string(&doc)?) };
    let n = region.items.len();
    let message = format!(
        "{msg}; {}",
        if remove { format!("removed {n} ink item(s) of region {region_id}") } else { format!("kept the ink of region {region_id}") }
    );
    Ok(ToTextResult { md: lines.join("\n"), ink, message })
}

/// Write `content` to a temp file next to `p` (renamed into place by `commit`).
fn stage(p: &Path, content: &str) -> Result<std::path::PathBuf> {
    let tmp = p.with_file_name(format!(".{}.mymind-tmp", p.file_name().and_then(|s| s.to_str()).unwrap_or("x")));
    fs::write(&tmp, content)?;
    Ok(tmp)
}

/// `ink_to_text`: update the note and its ink together, with history snapshots of both.
pub fn apply_to_text(root: &Path, note: &str, region_id: &str, text: &str, mode: ToTextMode) -> Result<String> {
    let side = sidecar_for(note);
    let (md_p, ink_p) = (crate::vault::safe_join(root, note)?, crate::vault::safe_join(root, &side)?);
    let md = fs::read_to_string(&md_p).with_context(|| format!("cannot read {note}"))?;
    let ink_raw = fs::read_to_string(&ink_p).with_context(|| format!("{note} has no handwriting"))?;
    let r = to_text(&md, &ink_raw, region_id, text, mode)?;
    let _ = crate::history::snapshot(root, note, &md, "ai");
    let _ = crate::history::snapshot(root, &side, &ink_raw, "ai");
    // Stage both files first, then swap them in, so a failure leaves both untouched.
    let md_tmp = stage(&md_p, &r.md)?;
    let ink_tmp = match &r.ink {
        Some(s) => match stage(&ink_p, s) {
            Ok(t) => Some(t),
            Err(e) => {
                let _ = fs::remove_file(&md_tmp);
                return Err(e);
            }
        },
        None => None,
    };
    fs::rename(&md_tmp, &md_p)?;
    match ink_tmp {
        Some(t) => fs::rename(t, &ink_p)?,
        None => fs::remove_file(&ink_p)?,
    }
    Ok(format!("Updated {note}: {}", r.message))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTE: &str = "---\ntitle: T\n---\n\n# Groceries\n\nBuy **apples** and [[Pears|pears]].\n\n## Later\n\n- milk\n- eggs\n\nCall the plumber.\n";

    /// A handwritten "word": a few small loops at (x, y).
    fn word(id: &str, x: f64, y: f64, line: i64, snip: &str) -> Value {
        let pts: Vec<Value> = (0..30).map(|i| {
            let t = i as f64 / 4.0;
            json!([x + t * 6.0, y + 8.0 * (t * 2.0).sin(), 0.5, i * 8])
        }).collect();
        json!({"id": id, "tool": "pen", "color": "auto", "size": 2.4, "points": pts, "anchor": {"line": line, "top": 0, "b": {"t": "p", "h": "x", "s": snip, "n": 0}}})
    }

    fn sample() -> Value {
        json!({"v": 3, "width": 700, "strokes": [
            word("a1", 400.0, 60.0, 6, "Buy apples and pears."),
            word("a2", 460.0, 62.0, 6, "Buy apples and pears."),
            word("a3", 520.0, 61.0, 6, "Buy apples and pears."),
            word("b1", 100.0, 400.0, 13, "Call the plumber."),
            word("b2", 160.0, 400.0, 13, "Call the plumber."),
            {"id": "h1", "tool": "highlighter", "color": "#F5B83D", "size": 20, "points": [[0, 50, 0.5, 0], [90, 50, 0.5, 30]],
             "anchor": {"line": 6, "top": 40, "b": {"t": "p", "h": "y", "s": "Buy apples and pears.", "n": 0}}, "hl": {"s": 4, "e": 10, "q": "apples", "x": 0, "y": 40, "w": 50, "n": 1}},
        ], "texts": [{"id": "t1", "x": 10, "y": 300, "w": 100, "text": "remember", "color": "auto", "size": 17, "font": "ui", "anchor": {"line": 10, "top": 0}}],
           "shapes": [], "extra": {"keep": 1}})
    }

    #[test]
    fn blocks_and_plain_text() {
        let b = md_blocks(NOTE);
        let kinds: Vec<_> = b.iter().map(|x| (x.start, x.kind)).collect();
        assert_eq!(kinds, vec![(4, "heading"), (6, "paragraph"), (8, "heading"), (10, "list"), (13, "paragraph")]);
        assert_eq!(b[1].plain, "Buy apples and pears.");
        assert_eq!(b[3].plain, "milk eggs");
        assert_eq!(heading_path(&b, 3), vec!["Groceries".to_string(), "Later".to_string()]);
        assert_eq!(heading_path(&b, 2), vec!["Groceries".to_string()]);
    }

    #[test]
    fn resolves_by_snippet_after_lines_inserted() {
        let md = NOTE.replace("# Groceries\n", "# Groceries\n\nNew paragraph from Claude.\n\nAnother one.\n");
        let b = md_blocks(&md);
        let a = Anchor { line: 6, snippet: Some("Buy apples and pears.".into()), ..Default::default() };
        assert_eq!(b[resolve(&a, &b).unwrap()].plain, "Buy apples and pears.");
        let gone = Anchor { line: 6, snippet: Some("A paragraph that was deleted entirely".into()), ..Default::default() };
        assert_eq!(resolve(&gone, &b), None);
        // v2 anchors (no fingerprint): the block holding that source line.
        let b0 = md_blocks(NOTE);
        let v2 = Anchor { line: 11, ..Default::default() };
        assert_eq!(b0[resolve(&v2, &b0).unwrap()].kind, "list");
    }

    #[test]
    fn clusters_words_into_regions() {
        let items = parse_items(&sample());
        let blocks = md_blocks(NOTE);
        let r = cluster(&items, &blocks);
        let hw: Vec<_> = r.iter().filter(|x| x.kind == RegionKind::Handwriting).collect();
        assert_eq!(hw.len(), 2, "{r:?}");
        assert_eq!(hw[0].id, "ink-a1");
        assert_eq!(hw[0].items.len(), 3);
        assert_eq!(blocks[hw[0].block.unwrap()].plain, "Buy apples and pears.");
        assert_eq!(hw[1].id, "ink-b1");
        assert_eq!(blocks[hw[1].block.unwrap()].plain, "Call the plumber.");
        assert!(r.iter().any(|x| x.kind == RegionKind::Highlight && x.id == "hl-h1"));
        assert!(r.iter().any(|x| x.kind == RegionKind::TextBox && x.id == "text-t1"));
    }

    #[test]
    fn renders_png() {
        let items = parse_items(&sample());
        let its: Vec<&Item> = items.iter().filter(|i| i.id.starts_with('a')).collect();
        let (png, w, h) = render_png(&its).unwrap();
        assert_eq!(&png[1..4], b"PNG");
        // Size: the region bbox plus padding, scaled up for legibility, never wider than MAX_W.
        let bb = its.iter().map(|i| i.bbox).reduce(union).unwrap();
        let (bw, bh) = (bb[2] - bb[0] + 32.0, bb[3] - bb[1] + 32.0);
        assert!(w as f64 <= MAX_W + 1.0 && w > 100, "{w}x{h}");
        assert!(((w as f64 / bw) - (h as f64 / bh)).abs() < 0.05, "aspect kept: {w}x{h} for {bw}x{bh}");
        // Decode and check there is black ink on a white page.
        let pm = Pixmap::decode_png(&png).unwrap();
        assert_eq!((pm.width(), pm.height()), (w, h));
        let dark = pm.pixels().iter().filter(|p| p.red() < 80).count();
        let white = pm.pixels().iter().filter(|p| p.red() > 250).count();
        assert!(dark > 200, "ink drawn ({dark} dark px)");
        assert!(white > dark, "mostly white page");
        // A very wide region is capped at MAX_W.
        let wide = json!({"strokes": [{"id": "w", "tool": "pen", "size": 2, "points": [[0, 0, 0.5, 0], [3000, 10, 0.5, 9]]}]});
        let wi = parse_items(&wide);
        let (_, w2, _) = render_png(&wi.iter().collect::<Vec<_>>()).unwrap();
        assert_eq!(w2, MAX_W as u32);
    }

    #[test]
    fn ink_to_text_inserts_after_anchor_and_removes_strokes() {
        let ink = sample().to_string();
        let r = to_text(NOTE, &ink, "ink-a1", "pick up oranges too", ToTextMode::InsertAndRemove).unwrap();
        let lines: Vec<&str> = r.md.split('\n').collect();
        assert_eq!(lines[6], "Buy **apples** and [[Pears|pears]].");
        assert_eq!(lines[7], "");
        assert_eq!(lines[8], "pick up oranges too");
        assert_eq!(lines[9], "");
        assert_eq!(lines[10], "## Later");
        let doc: Value = serde_json::from_str(r.ink.as_ref().unwrap()).unwrap();
        let ids: Vec<&str> = doc["strokes"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["b1", "b2", "h1"]);
        // Lines below the insertion moved by 2 for line-only readers; unknown fields survive.
        assert_eq!(doc["strokes"][0]["anchor"]["line"], 15);
        assert_eq!(doc["strokes"][2]["anchor"]["line"], 6);
        assert_eq!(doc["texts"][0]["anchor"]["line"], 12);
        assert_eq!(doc["extra"]["keep"], 1);
    }

    #[test]
    fn ink_to_text_keep_and_replace_modes() {
        let ink = sample().to_string();
        let keep = to_text(NOTE, &ink, "ink-b1", "Call the plumber on Monday", ToTextMode::InsertKeep).unwrap();
        let doc: Value = serde_json::from_str(keep.ink.as_ref().unwrap()).unwrap();
        assert_eq!(doc["strokes"].as_array().unwrap().len(), 6);
        assert!(keep.md.contains("Call the plumber.\n\nCall the plumber on Monday"));
        let rep = to_text(NOTE, &ink, "ink-b1", "Call the plumber on **Monday**.", ToTextMode::Replace).unwrap();
        assert!(!rep.md.contains("Call the plumber.\n"));
        assert!(rep.md.contains("- eggs\n\nCall the plumber on **Monday**.\n"));
        // A text box converts to its own text when no text is given; the last item deletes the file.
        let only = json!({"v": 3, "strokes": [], "shapes": [], "texts": [{"id": "t1", "x": 0, "y": 0, "w": 50, "text": "remember", "anchor": {"line": 13, "top": 0}}]});
        let r = to_text(NOTE, &only.to_string(), "text-t1", "", ToTextMode::InsertAndRemove).unwrap();
        assert!(r.md.contains("Call the plumber.\n\nremember"));
        assert!(r.ink.is_none());
        assert!(to_text(NOTE, &ink, "ink-nope", "x", ToTextMode::InsertKeep).is_err());
    }

    #[test]
    fn apply_writes_both_files_with_history() {
        let dir = std::env::temp_dir().join(format!("mymind-ink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("Notes")).unwrap();
        fs::write(dir.join("Notes/Shop.md"), NOTE).unwrap();
        fs::write(dir.join("Notes/Shop.ink.json"), sample().to_string()).unwrap();
        let listed = list(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0].strokes, listed[0].highlights, listed[0].texts), (5, 1, 1));
        let content = read(&dir, "Notes/Shop.md").unwrap();
        assert!(content.iter().filter(|c| c["type"] == "image").count() == 2);
        let msg = apply_to_text(&dir, "Notes/Shop.md", "ink-a1", "oranges", ToTextMode::InsertAndRemove).unwrap();
        assert!(msg.contains("removed 3"), "{msg}");
        assert!(fs::read_to_string(dir.join("Notes/Shop.md")).unwrap().contains("\n\noranges\n"));
        assert_eq!(crate::history::list(&dir, "Notes/Shop.md").unwrap().len(), 1);
        assert_eq!(crate::history::list(&dir, "Notes/Shop.ink.json").unwrap().len(), 1);
        assert!(!fs::read_dir(dir.join("Notes")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("tmp")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_settings_are_kept() {
        let mut d = sample();
        d["page"] = json!({"width": 820, "background": "grid", "spacing": 24});
        let items = parse_items(&d);
        assert!(!items.is_empty());
        // Converting every region leaves a page with a background: the sidecar stays, page intact.
        let mut ink = serde_json::to_string(&d).unwrap();
        let mut md = NOTE.to_string();
        loop {
            let doc: Value = serde_json::from_str(&ink).unwrap();
            let regions = cluster(&parse_items(&doc), &md_blocks(&md));
            let Some(r) = regions.first() else { break };
            let out = to_text(&md, &ink, &r.id, "x", ToTextMode::InsertAndRemove).unwrap();
            md = out.md;
            ink = out.ink.expect("page background keeps the sidecar");
        }
        let doc: Value = serde_json::from_str(&ink).unwrap();
        assert_eq!(doc["page"]["background"], "grid");
        assert!(page_matters(&doc));
        assert!(!page_matters(&json!({"page": {"width": 820}})));
    }
}
