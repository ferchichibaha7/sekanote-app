// Version history (Ctrl+Alt+H, note menu): local snapshots of each note in `.mymind/history/`.
// Snapshots are taken when a note is opened, every 10 minutes while you edit, before an AI (MCP)
// write and before a restore. Browse them, see what changed, restore with one tap.
import { api, type HistoryEntry } from "../api";
import { esc, h } from "../ui/icons";
import { confirmModal, modal } from "../ui/modal";
import { activeTab, on, state, stem, timeAgo, type Tab } from "../ui/state";
import { toast } from "../ui/toast";
import { ficon } from "./ficons";
import { modifyNote } from "./noteio";
import { diffLines, wordStats } from "./text-core";

const EDIT_EVERY = 10 * 60 * 1000;
const lastSnap = new Map<string, number>();

function snap(path: string, content: string, source: string) {
  lastSnap.set(path, Date.now());
  api.historySnapshot(path, content, source).catch(() => {});
}

/** Automatic snapshots: on open (the state before you edit) and periodically while editing. */
export function initHistory() {
  on("active", (tab?: Tab | null) => {
    if (!tab || tab.kind !== "note" || !tab.path || !tab.loaded) return;
    const t = lastSnap.get(tab.path) ?? 0;
    if (Date.now() - t > 60_000) snap(tab.path, tab.disk, "open");
  });
  on("meta", (meta?: { path: string }) => {
    if (!meta?.path) return;
    const tab = state.tabs.find((t) => t.path === meta.path && t.loaded);
    if (!tab) return;
    if (Date.now() - (lastSnap.get(meta.path) ?? 0) > EDIT_EVERY) snap(meta.path, tab.disk, "edit");
  });
}

const SOURCE: Record<string, string> = {
  open: "Opened",
  edit: "While editing",
  ai: "Before AI edit",
  restore: "Before restore",
};

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  const y = new Date(today);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" })} ${time}`;
}

function renderDiff(oldText: string, curText: string): string {
  const ops = diffLines(oldText, curText);
  if (ops.every((o) => o.op === "same")) return `<div class="hist-same">Identical to the current note.</div>`;
  // Show changes with 2 lines of context; collapse long unchanged runs.
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.op !== "same") for (let k = Math.max(0, i - 2); k <= Math.min(ops.length - 1, i + 2); k++) keep[k] = true;
  });
  let out = "";
  let skipped = 0;
  ops.forEach((o, i) => {
    if (!keep[i]) {
      skipped++;
      return;
    }
    if (skipped) out += `<div class="dl gap">⋯ ${skipped} unchanged line${skipped > 1 ? "s" : ""}</div>`;
    skipped = 0;
    // "del" = only in the snapshot (restoring brings it back); "add" = only in the current note.
    const cls = o.op === "same" ? "" : o.op === "del" ? "old" : "cur";
    const sign = o.op === "same" ? " " : o.op === "del" ? "−" : "+";
    out += `<div class="dl ${cls}"><span class="sg">${sign}</span>${esc(o.text) || "&nbsp;"}</div>`;
  });
  if (skipped) out += `<div class="dl gap">⋯ ${skipped} unchanged line${skipped > 1 ? "s" : ""}</div>`;
  return out;
}

export async function openHistory(path = activeTab()?.path) {
  if (!path) return toast("Open a note first", { kind: "warn" });
  const tab = state.tabs.find((t) => t.path === path && t.loaded);
  const current = () => tab?.content ?? api.readNote(path);
  // Make sure the latest saved state is in history too (dedupes when unchanged).
  try {
    await api.historySnapshot(path, tab?.disk ?? (await api.readNote(path)), "edit");
  } catch {
    /* new / unreadable note */
  }
  let entries: HistoryEntry[] = [];
  try {
    entries = await api.historyList(path);
  } catch (e) {
    return toast("History isn't available for this note", { kind: "warn", detail: String(e) });
  }
  const m = modal(`History · ${state.byPath.get(path)?.title ?? stem(path)}`, { wide: true });
  m.el.classList.add("hist-modal");
  if (!entries.length) {
    m.body.innerHTML = `<div class="tasks-empty">No versions yet. sekanote keeps a snapshot each time you open a note, every 10 minutes while you edit, and before an AI changes it.</div>`;
    return;
  }
  m.body.innerHTML = `<div class="hist">
    <div class="hist-list" role="listbox"></div>
    <div class="hist-view">
      <div class="hist-bar"><div class="seg"><button data-v="diff" class="on">Changes</button><button data-v="full">Full text</button></div><span class="hist-meta"></span></div>
      <div class="hist-body"></div>
    </div>
  </div>`;
  const list = m.body.querySelector<HTMLElement>(".hist-list")!;
  const body = m.body.querySelector<HTMLElement>(".hist-body")!;
  const meta = m.body.querySelector<HTMLElement>(".hist-meta")!;
  let view: "diff" | "full" = "diff";
  let sel = 0;
  let selText = "";
  const restore = h<HTMLButtonElement>(`<button class="btn primary">${ficon("history", 15)}<span>Restore this version</span></button>`);
  const copy = h<HTMLButtonElement>(`<button class="btn ghost">${ficon("copy", 15)}<span>Copy text</span></button>`);
  m.foot.append(copy, restore);

  const show = async () => {
    const e = entries[sel];
    list.querySelectorAll<HTMLElement>(".hist-item").forEach((r, i) => r.classList.toggle("sel", i === sel));
    body.innerHTML = `<div class="tasks-empty">Loading…</div>`;
    try {
      selText = await api.historyRead(path, e.id);
    } catch (err) {
      body.innerHTML = `<div class="tasks-empty">Could not read this version: ${esc(String(err))}</div>`;
      return;
    }
    const cur = await current();
    meta.textContent = `${wordStats(selText).words} words · ${timeAgo(e.ts)}`;
    body.innerHTML = view === "diff" ? `<div class="hist-legend"><span class="old">− only in this version</span><span class="cur">+ only in the current note</span></div>${renderDiff(selText, cur)}` : `<pre class="hist-full">${esc(selText)}</pre>`;
    body.scrollTop = 0;
  };
  entries.forEach((e, i) => {
    const r = h(`<button class="hist-item" role="option"><span class="hw">${esc(when(e.ts))}</span><span class="hs ${e.source === "ai" ? "ai" : ""}">${esc(SOURCE[e.source] ?? e.source)} · ${Math.max(1, Math.round(e.size / 1024))} KB</span></button>`);
    r.onclick = () => {
      sel = i;
      void show();
    };
    list.appendChild(r);
  });
  m.body.querySelectorAll<HTMLElement>("[data-v]").forEach(
    (b) =>
      (b.onclick = () => {
        view = b.dataset.v as "diff" | "full";
        m.body.querySelectorAll<HTMLElement>("[data-v]").forEach((x) => x.classList.toggle("on", x === b));
        void show();
      })
  );
  copy.onclick = async () => {
    await navigator.clipboard?.writeText(selText).catch(() => {});
    toast("Copied this version");
  };
  restore.onclick = async () => {
    const e = entries[sel];
    if (!(await confirmModal("Restore this version?", `The note goes back to <b>${esc(when(e.ts))}</b>. The current text is kept in history, so you can undo this.`, { ok: "Restore" }))) return;
    try {
      const cur = await current();
      await api.historySnapshot(path, cur, "restore");
      const text = selText;
      await modifyNote(path, () => text);
      m.close();
      toast("Version restored", { kind: "success" });
    } catch (err) {
      toast("Restore failed", { kind: "error", detail: String(err) });
    }
  };
  // Start on the newest version that differs from the current text.
  const cur = await current();
  for (let i = 0; i < entries.length; i++) {
    try {
      if ((await api.historyRead(path, entries[i].id)) !== cur) {
        sel = i;
        break;
      }
    } catch {
      /* skip */
    }
  }
  void show();
}
