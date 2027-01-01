// Version history + attachments for the web backend (mirrors src-tauri/src/history.rs).
// Snapshots live in hidden vault files `.mymind/history/<note path>/<ms>-<source>.md`, which are
// never indexed or synced (hidden), so history stays on this device.
import { safeRel, type VaultCore } from "./vaultcore.ts";
import type { HistoryEntry } from "./types.ts";

export const KEEP = 60;
const enc = new TextEncoder();
const dec = new TextDecoder();

function dirFor(rel: string): string {
  const p = safeRel(rel.trim().replace(/^\/+/, ""));
  if (!p || p.split("/").some((c) => c.startsWith("."))) throw new Error(`no history for ${rel}`);
  return `.mymind/history/${p}`;
}

function parseId(id: string): { ts: number; source: string } | null {
  const m = /^(\d+)-([A-Za-z0-9]+)$/.exec(id);
  return m ? { ts: Number(m[1]), source: m[2] } : null;
}

export function historyList(v: VaultCore, rel: string): HistoryEntry[] {
  const dir = dirFor(rel) + "/";
  const out: HistoryEntry[] = [];
  for (const [p, e] of v.files) {
    if (!p.startsWith(dir)) continue;
    const name = p.slice(dir.length);
    if (name.includes("/") || !name.endsWith(".md")) continue;
    const id = name.slice(0, -3);
    const parsed = parseId(id);
    if (parsed) out.push({ id, ts: parsed.ts, source: parsed.source, size: e.data.length });
  }
  return out.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
}

export function historyRead(v: VaultCore, rel: string, id: string): string {
  if (!parseId(id)) throw new Error("bad snapshot id");
  const e = v.files.get(`${dirFor(rel)}/${id}.md`);
  if (!e) throw new Error("snapshot not found");
  return dec.decode(e.data);
}

export function historySnapshot(v: VaultCore, rel: string, content: string, source: string, now = Date.now()): boolean {
  const src = source.replace(/[^A-Za-z0-9]/g, "").slice(0, 16) || "edit";
  const dir = dirFor(rel);
  const existing = historyList(v, rel);
  if (existing[0] && historyRead(v, rel, existing[0].id) === content) return false;
  if (!content.trim()) return false;
  const ts = Math.max(now, (existing[0]?.ts ?? 0) + 1);
  v.putFile(`${dir}/${ts}-${src}.md`, enc.encode(content));
  for (const old of existing.slice(KEEP - 1)) v.removeFile(`${dir}/${old.id}.md`);
  return true;
}

/** Store a pasted/dropped file under `dir` without overwriting anything; returns its vault path. */
export function writeAttachment(v: VaultCore, dir: string, name: string, data: Uint8Array): string {
  const d = dir.trim().replace(/^\/+|\/+$/g, "");
  if (d.split("/").some((c) => c.startsWith("."))) throw new Error("attachments can't go into hidden folders");
  const clean = name.replace(/[\\/:*?"<>|]/g, "-").trim().replace(/^\.+/, "") || "attachment";
  const dot = clean.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
  const join = (n: string) => safeRel(d ? `${d}/${n}` : n);
  let rel = join(clean);
  for (let i = 1; v.exists(rel); i++) rel = join(`${stem} ${i}${ext}`);
  v.putFile(rel, data);
  return rel;
}
