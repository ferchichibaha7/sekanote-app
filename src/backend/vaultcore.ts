// Pure TypeScript port of src-tauri/src/vault.rs: parsing, indexing, search, links, graph,
// rename-with-link-rewrite, trash and multi-note import over an in-memory file map.
// Storage-agnostic: the web backend persists `files`/`folders` and calls in here.
import yaml from "js-yaml";
import type { Backlink, Graph, GraphNode, NoteMeta, SearchHit, TagCount, TreeNode } from "./types.ts";

export const NOTE_EXT = "md";
const ATTACHMENT_EXTS = ["png", "jpg", "jpeg", "gif", "svg", "webp", "pdf", "csv", "json"];

const FENCE_RE = /^(```|~~~)[\s\S]*?^(```|~~~)[ \t]*$/gm;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const TAG_RE = /(?:^|[\s(\[,])#([\p{L}_][\p{L}\p{N}_\-/]*)/gmu;
const WIKILINK_RE = /!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const MDLINK_RE = /\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g;
const HEADING_RE = /^#\s+(.+?)\s*#*\s*$/m;
const FILE_MARKER_RE = /^[ \t]*(?:<!--\s*file:\s*(.+?)\s*-->|={3,}\s*file:\s*(.+?)\s*={3,})[ \t]*\r?$/gm;
const WRAP_FENCE_RE = /^\s*(`{3,}|~{3,})[ \t]*(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*(`{3,}|~{3,})\s*$/;

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface FileEntry { data: Uint8Array; mtime: number; ctime: number }

export function isHiddenName(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}
export function isHiddenPath(rel: string): boolean {
  return rel.split("/").some(isHiddenName);
}
function ext(p: string): string {
  const name = p.split("/").pop() || "";
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}
export function isNote(p: string): boolean {
  return ext(p) === NOTE_EXT;
}
function stemOf(p: string): string {
  const name = p.split("/").pop() || "";
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}
function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i) : "";
}

/** Split `---\nyaml\n---\nbody` into (frontmatter, body offset). */
export function splitFrontmatter(content: string): [Record<string, unknown> | null, number] {
  const c = content.startsWith("﻿") ? content.slice(1) : content;
  const bom = content.length - c.length;
  if (!(c.startsWith("---\n") || c.startsWith("---\r\n"))) return [null, 0];
  const start = c.indexOf("\n") + 1;
  let pos = start;
  while (pos <= c.length) {
    const nl = c.indexOf("\n", pos);
    const lineEnd = nl < 0 ? c.length : nl + 1;
    const line = c.slice(pos, lineEnd);
    const t = line.trimEnd();
    if (t === "---" || t === "...") {
      let v: unknown = null;
      try {
        v = yaml.load(c.slice(start, pos), { schema: yaml.CORE_SCHEMA });
      } catch {
        v = null;
      }
      const fm = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      return [fm, bom + lineEnd];
    }
    if (nl < 0) break;
    pos = lineEnd;
  }
  return [null, 0];
}

function normTag(t: string): string {
  return t.trim().replace(/^#+/, "").trim().toLowerCase();
}

function fmTags(fm: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  if (!fm) return out;
  for (const key of ["tags", "tag", "keywords"]) {
    const v = fm[key];
    if (Array.isArray(v)) {
      for (const x of v) if (typeof x === "string") out.push(normTag(x));
    } else if (typeof v === "string") {
      for (const p of v.split(/[,\s]+/)) if (p.trim()) out.push(normTag(p));
    }
  }
  return out.filter((t) => t);
}

export function stripCode(body: string): string {
  return body.replace(FENCE_RE, "").replace(INLINE_CODE_RE, "");
}

function uniq<T>(arr: T[], key: (x: T) => string = (x) => String(x)): T[] {
  const seen = new Set<string>();
  return arr.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function parseNote(rel: string, content: string, mtime: number, ctime: number, size: number): NoteMeta {
  const [fm, off] = splitFrontmatter(content);
  const clean = stripCode(content.slice(off));
  let tags = fmTags(fm);
  for (const m of clean.matchAll(TAG_RE)) {
    const t = normTag(m[1]).replace(/\/+$/, "");
    if (t) tags.push(t);
  }
  tags = uniq(tags);
  let links: string[] = [];
  for (const m of clean.matchAll(WIKILINK_RE)) links.push(m[1].trim());
  for (const m of clean.matchAll(MDLINK_RE)) {
    const l = m[1].trim();
    if (!l.includes("://")) links.push(l.replace(/%20/g, " "));
  }
  links = uniq(links, (l) => l.toLowerCase());
  const fmTitle = fm && typeof fm.title === "string" ? fm.title : null;
  const h = HEADING_RE.exec(clean);
  const title = fmTitle ?? (h ? h[1].trim() : stemOf(rel));
  const words = clean.split(/\s+/).filter(Boolean).length;
  return { path: rel, title, tags, links, mtime, ctime, size, words, frontmatter: fm };
}

/** Validate a vault-relative path (no escaping, no absolute paths). Returns the normalized path. */
export function safeRel(rel: string): string {
  const r = rel.trim().replace(/^\/+/, "");
  if (r === "") return "";
  const parts = r.split("/").filter((p) => p !== "." && p !== "");
  if (parts.some((p) => p === ".." || p.includes("\\"))) throw new Error(`path escapes the vault: ${rel}`);
  return parts.join("/");
}

export function ensureMd(rel: string): string {
  return rel.toLowerCase().endsWith(".md") ? rel : `${rel}.md`;
}

export function sanitizeFilename(name: string): string {
  const s = name.replace(/[/\\:*?"<>|]/g, "-").trim().replace(/^\.+|\.+$/g, "");
  return s || "Untitled";
}

export function yamlStr(s: string): string {
  return /[:#"'[\]{},&*!|>%@`]/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
}

function normalizePath(parts: string[]): string {
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p && p !== ".") out.push(p);
  }
  return out.join("/");
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}
export function localStamp(d = new Date(), fmt: "dt" | "stamp" | "date" | "import" = "dt"): string {
  const Y = d.getFullYear(), M = pad(d.getMonth() + 1), D = pad(d.getDate()), h = pad(d.getHours()), m = pad(d.getMinutes()), s = pad(d.getSeconds());
  if (fmt === "date") return `${Y}-${M}-${D}`;
  if (fmt === "stamp") return `${Y}${M}${D}-${h}${m}${s}`;
  if (fmt === "import") return `${Y}-${M}-${D} ${h}${m}`;
  return `${Y}-${M}-${D} ${h}:${m}`;
}

function unwrapFence(text: string): string {
  const c = WRAP_FENCE_RE.exec(text);
  if (c && c[1] === c[3]) return c[2];
  return text;
}

export function splitImport(text: string): [string | null, string][] {
  const t0 = unwrapFence(text.replace(/^﻿/, ""));
  const marks = [...t0.matchAll(FILE_MARKER_RE)];
  if (marks.length === 0) {
    const t = t0.trim();
    return t ? [[null, `${t}\n`]] : [];
  }
  const out: [string | null, string][] = [];
  marks.forEach((m, i) => {
    const path = (m[1] ?? m[2] ?? "").trim().replace(/^`+|`+$/g, "");
    const end = i + 1 < marks.length ? marks[i + 1].index! : t0.length;
    const body = unwrapFence(t0.slice(m.index! + m[0].length, end).trim());
    if (body.trim()) out.push([path || null, `${body.trim()}\n`]);
  });
  return out;
}

function makeSnippet(content: string, pos: number): [string, number] {
  pos = Math.min(pos, content.length);
  const line = (content.slice(0, pos).match(/\n/g) || []).length;
  const start = Math.max(0, pos - 70);
  const end = Math.min(content.length, pos + 130);
  let s = content.slice(start, end).replace(/\n/g, " ");
  if (start > 0) s = `…${s}`;
  if (end < content.length) s += "…";
  return [s, line];
}

export interface Note { meta: NoteMeta; content: string; lower?: string }

/** Map that counts mutations, so derived lookups (link resolution) know when to rebuild. */
class VersionedMap<K, V> extends Map<K, V> {
  version = 0;
  set(k: K, v: V) {
    this.version++;
    return super.set(k, v);
  }
  delete(k: K) {
    this.version++;
    return super.delete(k);
  }
  clear() {
    this.version++;
    super.clear();
  }
}

/** Precomputed link-resolution tables; resolve() used to sort every note path per call. */
interface LinkIndex {
  version: number;
  sorted: string[];
  sortedLower: string[];
  exact: Map<string, string>;
  byStem: Map<string, string>;
  byTitle: Map<string, string>;
}

export interface VaultHooks {
  onWrite?(path: string, entry: FileEntry): void;
  onDelete?(path: string): void;
  onFolder?(path: string, exists: boolean): void;
}

export class VaultCore {
  files = new Map<string, FileEntry>();
  folders = new Set<string>();
  notes = new VersionedMap<string, Note>();
  private links: LinkIndex | null = null;

  name: string;
  hooks: VaultHooks;
  constructor(name: string, hooks: VaultHooks = {}) {
    this.name = name;
    this.hooks = hooks;
  }

  /** Bulk load (from storage) without firing hooks. */
  load(files: Map<string, FileEntry>, folders: Iterable<string>) {
    this.files = files;
    this.folders = new Set(folders);
    this.reindex();
  }

  reindex() {
    this.notes.clear();
    for (const [p, f] of this.files) this.indexFile(p, f);
  }

  private indexFile(p: string, f: FileEntry) {
    if (!isNote(p) || isHiddenPath(p)) {
      this.notes.delete(p);
      return;
    }
    const content = dec.decode(f.data);
    this.notes.set(p, { meta: parseNote(p, content, f.mtime, f.ctime, f.data.length), content });
  }

  /** Put raw bytes (used by sync downloads and imports). */
  putFile(rel: string, data: Uint8Array, mtime = Date.now()): FileEntry {
    const p = safeRel(rel);
    if (!p) throw new Error("empty path");
    const prev = this.files.get(p);
    const entry: FileEntry = { data, mtime, ctime: prev?.ctime ?? mtime };
    this.files.set(p, entry);
    this.indexFile(p, entry);
    this.hooks.onWrite?.(p, entry);
    return entry;
  }

  removeFile(rel: string) {
    const p = safeRel(rel);
    this.files.delete(p);
    this.notes.delete(p);
    this.hooks.onDelete?.(p);
  }

  exists(rel: string): boolean {
    const p = safeRel(rel);
    if (this.files.has(p) || this.folders.has(p)) return true;
    const prefix = `${p}/`;
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }

  isDir(rel: string): boolean {
    const p = safeRel(rel);
    if (p === "") return true;
    if (this.folders.has(p)) return true;
    const prefix = `${p}/`;
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }

  tree(): TreeNode {
    interface D { dirs: Map<string, D>; files: string[] }
    const root: D = { dirs: new Map(), files: [] };
    const getDir = (parts: string[]): D | null => {
      let d = root;
      for (const part of parts) {
        if (isHiddenName(part)) return null;
        if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
        d = d.dirs.get(part)!;
      }
      return d;
    };
    for (const f of this.folders) getDir(f.split("/"));
    for (const p of this.files.keys()) {
      const parts = p.split("/");
      const name = parts.pop()!;
      if (isHiddenName(name)) continue;
      const d = getDir(parts);
      if (d) d.files.push(name);
    }
    const build = (d: D, prefix: string): TreeNode[] => {
      const key = (s: string) => s.toLowerCase();
      const dirs = [...d.dirs.keys()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      const files = [...d.files].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      const out: TreeNode[] = dirs.map((n) => {
        const path = prefix ? `${prefix}/${n}` : n;
        return { name: n, path, is_dir: true, kind: "dir", children: build(d.dirs.get(n)!, path) };
      });
      for (const n of files) {
        if (n.toLowerCase().endsWith(".ink.json")) continue;
        const e = ext(n);
        const kind = e === NOTE_EXT ? "note" : ATTACHMENT_EXTS.includes(e) ? "attachment" : null;
        if (!kind) continue;
        out.push({ name: n, path: prefix ? `${prefix}/${n}` : n, is_dir: false, kind, children: [] });
      }
      return out;
    };
    return { name: this.name, path: "", is_dir: true, kind: "dir", children: build(root, "") };
  }

  index(): NoteMeta[] {
    return [...this.notes.keys()].sort().map((k) => this.notes.get(k)!.meta);
  }

  read(rel: string): string {
    const p = safeRel(rel);
    const f = this.files.get(p);
    if (!f) throw new Error(`cannot read ${rel}`);
    return dec.decode(f.data);
  }

  write(rel: string, content: string): NoteMeta {
    const p = safeRel(rel);
    this.putFile(p, enc.encode(content));
    const n = this.notes.get(p);
    if (n) return n.meta;
    const f = this.files.get(p)!;
    return parseNote(p, content, f.mtime, f.ctime, f.data.length);
  }

  uniquePath(dir: string, stem: string): string {
    const d = dir.replace(/^\/+|\/+$/g, "");
    const base = sanitizeFilename(stem);
    const mk = (s: string) => (d ? `${d}/${s}.md` : `${s}.md`);
    let cand = mk(base);
    let i = 1;
    while (this.exists(cand)) cand = mk(`${base} ${i++}`);
    return cand;
  }

  createNote(dir: string, title: string, body?: string | null): string {
    const rel = this.uniquePath(dir, title);
    const content = body ?? `---\ntitle: ${yamlStr(title)}\ncreated: ${localStamp()}\ntags: []\n---\n\n# ${title}\n\n`;
    this.write(rel, content);
    return rel;
  }

  createFolder(rel: string) {
    const p = safeRel(rel);
    if (!p) return;
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const f = parts.slice(0, i).join("/");
      if (!this.folders.has(f)) {
        this.folders.add(f);
        this.hooks.onFolder?.(f, true);
      }
    }
  }

  /** All files under a path (a file itself, or everything inside a folder). */
  private under(p: string): string[] {
    if (this.files.has(p)) return [p];
    const prefix = `${p}/`;
    return [...this.files.keys()].filter((k) => k.startsWith(prefix));
  }

  /** Drop an explicit folder if nothing (no file, no subfolder) is inside. True when it is gone. */
  removeFolderIfEmpty(rel: string): boolean {
    const p = safeRel(rel);
    if (!p) return false;
    const prefix = `${p}/`;
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return false;
    for (const f of this.folders) if (f.startsWith(prefix)) return false;
    if (this.folders.delete(p)) this.hooks.onFolder?.(p, false);
    return true;
  }

  /** Notes inside a folder (any depth). */
  countNotesUnder(rel: string): number {
    const prefix = `${safeRel(rel)}/`;
    let n = 0;
    for (const k of this.notes.keys()) if (k.startsWith(prefix)) n++;
    return n;
  }

  /** All folders (explicit and implied by files), hidden ones excluded, sorted. */
  allFolders(): string[] {
    const out: string[] = [];
    const walk = (n: TreeNode) => {
      for (const c of n.children) if (c.is_dir) {
        out.push(c.path);
        walk(c);
      }
    };
    walk(this.tree());
    return out;
  }

  /** Moving/deleting the last item out of a folder leaves the folder in place (like a real disk). */
  private keepParent(p: string) {
    const parent = dirOf(p);
    if (parent && !this.isDir(parent)) this.createFolder(parent);
  }

  trash(rel: string) {
    const p = safeRel(rel);
    if (!p) throw new Error("refusing to delete the vault root");
    const name = p.split("/").pop()!;
    const dst = `.trash/${localStamp(new Date(), "stamp")} ${name}`;
    const isFile = this.files.has(p);
    for (const k of this.under(p)) {
      const f = this.files.get(k)!;
      const target = isFile ? dst : `${dst}/${k.slice(p.length + 1)}`;
      this.files.delete(k);
      this.notes.delete(k);
      this.hooks.onDelete?.(k);
      this.files.set(target, f);
      this.hooks.onWrite?.(target, f);
    }
    for (const f of [...this.folders]) {
      if (f === p || f.startsWith(`${p}/`)) {
        this.folders.delete(f);
        this.hooks.onFolder?.(f, false);
      }
    }
    this.keepParent(p);
  }

  rename(from: string, to: string): number {
    const src = safeRel(from);
    const dst = safeRel(to);
    if (this.exists(dst)) throw new Error(`${to} already exists`);
    if (!this.exists(src)) throw new Error(`${from} does not exist`);
    if (dst.startsWith(`${src}/`)) throw new Error("cannot move a folder into itself");
    const wasNote = this.files.has(src) && isNote(src);
    const isFile = this.files.has(src);
    for (const k of this.under(src)) {
      const f = this.files.get(k)!;
      const target = isFile ? dst : `${dst}/${k.slice(src.length + 1)}`;
      this.files.delete(k);
      this.notes.delete(k);
      this.hooks.onDelete?.(k);
      this.files.set(target, f);
      this.indexFile(target, f);
      this.hooks.onWrite?.(target, f);
    }
    for (const f of [...this.folders]) {
      if (f === src || f.startsWith(`${src}/`)) {
        this.folders.delete(f);
        this.hooks.onFolder?.(f, false);
        const nf = dst + f.slice(src.length);
        this.folders.add(nf);
        this.hooks.onFolder?.(nf, true);
      }
    }
    if (!isFile && this.under(dst).length === 0) this.createFolder(dst);
    this.keepParent(src);
    let updated = 0;
    if (!isFile) updated += this.rewriteFolderLinks(src, dst);
    if (wasNote) {
      const oldStem = stemOf(src);
      const newStem = stemOf(dst);
      const oldNoExt = src.replace(/\.md$/, "");
      const newNoExt = dst.replace(/\.md$/, "");
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(!?\\[\\[)(?:${esc(oldNoExt)}|${esc(oldStem)})((?:[#^][^\\]|]*)?(?:\\|[^\\]]*)?\\]\\])`, "gi");
      const replacement = newStem === oldStem ? newNoExt : newStem;
      for (const p of [...this.notes.keys()]) {
        const content = this.notes.get(p)!.content;
        re.lastIndex = 0;
        if (re.test(content)) {
          re.lastIndex = 0;
          this.write(p, content.replace(re, (_m, a: string, b: string) => `${a}${replacement}${b}`));
          updated++;
        }
      }
    }
    return updated;
  }

  /** After a folder move, point path-style links (`[[Old/Note]]`, `[x](Old/Note.md)`) at the new folder. */
  private rewriteFolderLinks(from: string, to: string): number {
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const forms: [string, string][] = [[from, to]];
    if (from.includes(" ") || to.includes(" ")) forms.push([from.replace(/ /g, "%20"), to.replace(/ /g, "%20")]);
    const rules: [RegExp, string][] = [];
    for (const [o, n] of forms) {
      rules.push([new RegExp(`(!?\\[\\[)${esc(o)}/`, "gi"), n]);
      rules.push([new RegExp(`(\\]\\(<?(?:\\./)?)${esc(o)}/`, "gi"), n]);
    }
    let updated = 0;
    for (const p of [...this.notes.keys()]) {
      const content = this.notes.get(p)!.content;
      let out = content;
      for (const [re, n] of rules) out = out.replace(re, (_m, a: string) => `${a}${n}/`);
      if (out !== content) {
        this.write(p, out);
        updated++;
      }
    }
    return updated;
  }

  private linkIndex(): LinkIndex {
    if (this.links && this.links.version === this.notes.version) return this.links;
    const sorted = [...this.notes.keys()].sort();
    const sortedLower = sorted.map((k) => k.toLowerCase());
    const exact = new Map<string, string>();
    const byStem = new Map<string, string>();
    sorted.forEach((k, i) => {
      const kl = sortedLower[i];
      if (!exact.has(kl)) exact.set(kl, k);
      const st = stemOf(kl);
      const b = byStem.get(st);
      if (b === undefined || k.length < b.length) byStem.set(st, k);
    });
    const byTitle = new Map<string, string>();
    for (const n of this.notes.values()) {
      const tl = n.meta.title.toLowerCase();
      if (!byTitle.has(tl)) byTitle.set(tl, n.meta.path);
    }
    return (this.links = { version: this.notes.version, sorted, sortedLower, exact, byStem, byTitle });
  }

  resolve(target: string, from?: string | null): string | null {
    const t = target.trim().replace(/^\.\//, "").replace(/%20/g, " ");
    if (!t) return null;
    const withMd = ensureMd(t);
    if (from) {
      const dir = dirOf(from);
      const cand = normalizePath([...(dir ? dir.split("/") : []), ...withMd.split("/")]);
      if (this.notes.has(cand)) return cand;
    }
    if (this.notes.has(withMd)) return withMd;
    const lower = withMd.toLowerCase();
    const ix = this.linkIndex();
    if (t.includes("/")) {
      const suffix = `/${lower}`;
      for (let i = 0; i < ix.sorted.length; i++) {
        const kl = ix.sortedLower[i];
        if (kl === lower || kl.endsWith(suffix)) return ix.sorted[i];
      }
    } else {
      const hit = ix.exact.get(lower) ?? ix.byStem.get(stemOf(lower));
      if (hit) return hit;
    }
    return ix.byTitle.get(t.toLowerCase()) ?? null;
  }

  backlinks(rel: string): Backlink[] {
    const out: Backlink[] = [];
    const stem = stemOf(rel).toLowerCase();
    for (const k of [...this.notes.keys()].sort()) {
      const n = this.notes.get(k)!;
      if (k === rel) continue;
      if (n.meta.links.some((l) => this.resolve(l, k) === rel)) {
        const line = n.content.split("\n").find((l) => l.toLowerCase().includes(stem)) ?? "";
        out.push({ path: k, title: n.meta.title, snippet: [...line.trim()].slice(0, 220).join("") });
      }
    }
    return out;
  }

  graph(): Graph {
    const nodes = new Map<string, GraphNode>();
    const edges: { source: string; target: string }[] = [];
    const seen = new Set<string>();
    for (const n of this.notes.values()) {
      nodes.set(n.meta.path, { id: n.meta.path, title: n.meta.title, tags: n.meta.tags, folder: dirOf(n.meta.path), degree: 0, exists: true });
    }
    for (const n of this.notes.values()) {
      for (const l of n.meta.links) {
        let target = this.resolve(l, n.meta.path);
        if (!target) {
          const id = `?${l.toLowerCase()}`;
          if (!nodes.has(id)) nodes.set(id, { id, title: l, tags: [], folder: "", degree: 0, exists: false });
          target = id;
        }
        if (target === n.meta.path) continue;
        const key = `${n.meta.path}\u0000${target}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push({ source: n.meta.path, target });
        }
      }
    }
    for (const e of edges) {
      nodes.get(e.source)!.degree++;
      const t = nodes.get(e.target);
      if (t) t.degree++;
    }
    return { nodes: [...nodes.values()], edges };
  }

  tags(): TagCount[] {
    const m = new Map<string, number>();
    for (const n of this.notes.values()) for (const t of n.meta.tags) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  }

  search(query: string, limit = 50): SearchHit[] {
    const terms: string[] = [];
    const tagF: string[] = [];
    const pathF: string[] = [];
    let rest = query;
    for (const m of query.matchAll(/"([^"]+)"/g)) terms.push(m[1].toLowerCase());
    rest = rest.replace(/"([^"]+)"/g, " ");
    for (const w of rest.split(/\s+/).filter(Boolean)) {
      const wl = w.toLowerCase();
      if (wl.startsWith("tag:") || wl.startsWith("#")) {
        const t = wl.startsWith("tag:") ? wl.slice(4) : wl.slice(1);
        if (t) tagF.push(t);
      } else if (wl.startsWith("path:")) pathF.push(wl.slice(5));
      else terms.push(wl);
    }
    if (!terms.length && !tagF.length && !pathF.length) return [];
    const hits: SearchHit[] = [];
    const now = Date.now();
    outer: for (const n of this.notes.values()) {
      const m = n.meta;
      for (const t of tagF) if (!m.tags.some((x) => x === t || x.startsWith(`${t}/`))) continue outer;
      const pl = m.path.toLowerCase();
      for (const p of pathF) if (!pl.includes(p)) continue outer;
      const title = m.title.toLowerCase();
      const body = (n.lower ??= n.content.toLowerCase());
      let score = 0;
      let first: number | null = null;
      for (const t of terms) {
        let s = 0;
        if (title === t) s += 30;
        else if (title.includes(t)) s += 12;
        if (pl.includes(t)) s += 4;
        if (m.tags.some((x) => x.includes(t))) s += 6;
        const count = body.split(t).length - 1;
        if (count > 0) {
          s += 1 + Math.log1p(count) * 2;
          if (first === null) first = body.indexOf(t);
        }
        if (s === 0) continue outer;
        score += s;
      }
      if (!terms.length) score = 1;
      const ageDays = Math.max(0, (now - m.mtime) / 86_400_000);
      score += 1.5 / (1 + ageDays / 30);
      const [snippet, line] =
        first !== null
          ? makeSnippet(n.content, first)
          : [[...(n.content.split("\n").find((l) => l.trim() && !l.startsWith("---")) ?? "")].slice(0, 160).join(""), 0];
      hits.push({ path: m.path, title: m.title, tags: m.tags, score, snippet, line });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  dailyNote(now = new Date()): string {
    const date = localStamp(now, "date");
    const rel = `Daily/${date}.md`;
    if (!this.exists(rel)) {
      const pretty = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }).replace(",", ",").replace(/, (\d{4})$/, " $1");
      const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
      this.write(rel, `---\ntitle: ${date}\ntags: [daily]\ncreated: ${date} ${time}\n---\n\n# ${pretty}\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n`);
    }
    return rel;
  }

  importMarkdown(text: string, defaultDir: string): string[] {
    const created: string[] = [];
    for (const [marker, content] of splitImport(text)) {
      const meta = parseNote("x.md", content, 0, 0, 0);
      const fm = meta.frontmatter;
      const explicit = marker ?? (fm && typeof fm.path === "string" ? fm.path : null);
      let rel: string;
      if (explicit) {
        const p = safeRel(ensureMd(explicit.trim().replace(/^\/+/, "")));
        rel = this.uniquePath(dirOf(p), stemOf(p));
      } else {
        const folder = safeRel(fm && typeof fm.folder === "string" ? fm.folder.replace(/^\/+|\/+$/g, "") : defaultDir);
        const title = meta.title === "x" ? `Pasted note ${localStamp(new Date(), "import")}` : meta.title;
        rel = this.uniquePath(folder, title);
      }
      this.write(rel, content);
      created.push(rel);
    }
    if (!created.length) throw new Error("clipboard has no markdown to import");
    return created;
  }
}
