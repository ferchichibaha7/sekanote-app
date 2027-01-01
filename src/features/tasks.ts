// Tasks view (Ctrl+Shift+T, sidebar "Tasks"): every `- [ ]` in the vault, grouped by due date.
// Tick a task right here (the note is updated in place), tap a row to jump to it, add new tasks
// to today's daily note with `due:fri`-style dates.
import { api, type NoteMeta } from "../api";
import { esc, h } from "../ui/icons";
import { modal, type ModalHandle } from "../ui/modal";
import { debounce, on, state, stem } from "../ui/state";
import { toast } from "../ui/toast";
import { saveCapture } from "./capture";
import { TEMPLATES_DIR } from "./daily";
import { ficon } from "./ficons";
import { modifyNote, openAtLine } from "./noteio";
import { bucketOf, dueLabel, parseTasks, sortTasks, toggleTaskInContent, ymd, type Bucket, type Task } from "./tasks-core";

const cache = new Map<string, { mtime: number; size: number; tasks: Task[] }>();

function eligible(n: NoteMeta) {
  return !n.path.startsWith(`${TEMPLATES_DIR}/`) && !n.path.split("/").some((c) => c.startsWith("."));
}

/** Parse tasks of every note, re-reading only notes that changed since last time. */
export async function collectTasks(): Promise<Task[]> {
  const notes = state.index.filter(eligible);
  const live = new Set(notes.map((n) => n.path));
  for (const p of cache.keys()) if (!live.has(p)) cache.delete(p);
  const stale = notes.filter((n) => {
    const c = cache.get(n.path);
    return !c || c.mtime !== n.mtime || c.size !== n.size;
  });
  let i = 0;
  const worker = async () => {
    while (i < stale.length) {
      const n = stale[i++];
      try {
        const open = state.tabs.find((t) => t.path === n.path && t.loaded);
        const content = open ? open.disk : await api.readNote(n.path);
        cache.set(n.path, { mtime: n.mtime, size: n.size, tasks: parseTasks(n.path, content) });
      } catch {
        cache.delete(n.path);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(12, stale.length) }, worker));
  return notes.flatMap((n) => cache.get(n.path)?.tasks ?? []);
}

const GROUPS: { id: Bucket; label: string }[] = [
  { id: "overdue", label: "Overdue" },
  { id: "today", label: "Today" },
  { id: "upcoming", label: "Next 7 days" },
  { id: "later", label: "Later" },
  { id: "none", label: "No date" },
];

/** Inline markdown-ish display: escape, show [[links]] as their text, `code`, **bold**. */
function inline(s: string): string {
  return esc(s)
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '<span class="tl">$2</span>')
    .replace(/\[\[([^\]]+)\]\]/g, '<span class="tl">$1</span>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span class="tl">$1</span>')
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|\s)#([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu, '$1<span class="tt">#$2</span>');
}

let badgeEl: HTMLElement | null = null;
async function updateBadge() {
  if (!badgeEl) return;
  const today = ymd(new Date());
  const n = (await collectTasks()).filter((t) => !t.done && t.due && t.due <= today).length;
  badgeEl.textContent = n ? String(n) : "";
  badgeEl.style.display = n ? "" : "none";
  badgeEl.parentElement?.classList.toggle("has-badge", n > 0);
  badgeEl.dataset.tip = `${n} due today or overdue`;
}

/** Wire the sidebar badge (due today + overdue), refreshed lazily as notes change. */
export function initTaskBadge(el: HTMLElement) {
  badgeEl = el;
  const later = debounce(() => void updateBadge(), 2500);
  on("index", later);
  on("meta", later);
  setTimeout(() => void updateBadge(), 4000);
}

let current: ModalHandle | null = null;

export function openTasks() {
  if (current) return;
  const m = modal("Tasks", { wide: true, onClose: () => (current = null) });
  current = m;
  m.el.classList.add("tasks-sheet");
  const showKey = "mymind.tasks.show";
  let show: "open" | "done" = (localStorage.getItem(showKey) as "open" | "done") || "open";
  let filter = "";
  m.body.innerHTML = `
    <form class="tasks-add">
      <span class="ta-ic">${ficon("plus", 16)}</span>
      <input class="ta-input" placeholder="Add a task to today’s note — try “due:fri” or “due:tomorrow”" enterkeyhint="done" />
      <button class="btn primary sm" type="submit">Add</button>
    </form>
    <div class="tasks-bar">
      <div class="seg"><button data-show="open">Open</button><button data-show="done">Completed</button></div>
      <input class="input tasks-filter" placeholder="Filter by text, #tag or note…" />
    </div>
    <div class="tasks-list"><div class="tasks-empty">Gathering tasks…</div></div>`;
  const list = m.body.querySelector<HTMLElement>(".tasks-list")!;
  const addInput = m.body.querySelector<HTMLInputElement>(".ta-input")!;
  const filterInput = m.body.querySelector<HTMLInputElement>(".tasks-filter")!;
  let tasks: Task[] = [];

  const paintSeg = () => m.body.querySelectorAll<HTMLElement>("[data-show]").forEach((b) => b.classList.toggle("on", b.dataset.show === show));
  m.body.querySelectorAll<HTMLElement>("[data-show]").forEach(
    (b) =>
      (b.onclick = () => {
        show = b.dataset.show as "open" | "done";
        localStorage.setItem(showKey, show);
        paintSeg();
        render();
      })
  );
  paintSeg();

  const render = () => {
    const today = ymd(new Date());
    const q = filter.trim().toLowerCase();
    const mtime = (p: string) => state.byPath.get(p)?.mtime ?? 0;
    let rows = tasks.filter((t) => (show === "open" ? !t.done : t.done));
    if (q) {
      rows = rows.filter((t) => {
        const title = state.byPath.get(t.path)?.title ?? "";
        return (q.startsWith("#") ? t.tags.some((g) => `#${g}`.startsWith(q)) : false) || `${t.text} ${t.path} ${title}`.toLowerCase().includes(q);
      });
    }
    list.innerHTML = "";
    if (!rows.length) {
      list.innerHTML = `<div class="tasks-empty">${
        show === "open" ? (q ? "No open tasks match." : "Nothing to do. Add a task above, or write <code>- [ ] …</code> in any note.") : "No completed tasks yet."
      }</div>`;
      return;
    }
    const groups: [string, Task[]][] =
      show === "done"
        ? [["Completed", sortTasks(rows).sort((a, b) => mtime(b.path) - mtime(a.path)).slice(0, 300)]]
        : GROUPS.map((g) => {
            const ts = sortTasks(rows.filter((t) => bucketOf(t.due, today) === g.id));
            // Undated tasks: most recently edited notes first.
            if (g.id === "none") ts.sort((a, b) => mtime(b.path) - mtime(a.path) || a.path.localeCompare(b.path) || a.line - b.line);
            return [g.label, ts] as [string, Task[]];
          }).filter(([, ts]) => ts.length);
    for (const [label, ts] of groups) {
      const sec = h(`<section class="tasks-group"><div class="tg-head">${esc(label)}<span class="n">${ts.length}</span></div></section>`);
      if (label === "Overdue") sec.classList.add("overdue");
      for (const t of ts) sec.appendChild(row(t, today));
      list.appendChild(sec);
    }
  };

  const row = (t: Task, today: string) => {
    const note = state.byPath.get(t.path);
    const folder = t.path.includes("/") ? t.path.slice(0, t.path.lastIndexOf("/")) : "";
    const due = t.due ? `<span class="due ${bucketOf(t.due, today)}">${esc(dueLabel(t.due, today))}</span>` : "";
    const el = h(`<div class="task-row ${t.done ? "done" : ""}" style="--ind:${Math.min(t.indent, 8)}">
      <button class="task-box" role="checkbox" aria-checked="${t.done}" aria-label="Toggle task">${ficon(t.done ? "checkCircle" : "circle", 20)}</button>
      <button class="task-main">
        <span class="task-text">${inline(t.title || t.text)}</span>
        <span class="task-sub">${due}<span class="task-note">${esc(note?.title ?? stem(t.path))}${folder ? ` · ${esc(folder)}` : ""}</span></span>
      </button>
    </div>`);
    el.querySelector<HTMLElement>(".task-main")!.onclick = () => {
      m.close();
      void openAtLine(t.path, t.line);
    };
    el.querySelector<HTMLElement>(".task-box")!.onclick = async () => {
      const done = !t.done;
      el.classList.toggle("done", done);
      el.querySelector(".task-box")!.innerHTML = ficon(done ? "checkCircle" : "circle", 20);
      try {
        const res = await modifyNote(t.path, (c) => toggleTaskInContent(c, t.line, t.text, done));
        if (res === null) {
          toast("That task changed in the meantime", { kind: "warn", detail: "The list was refreshed." });
        } else {
          t.done = done;
          const meta = state.byPath.get(t.path);
          if (meta) cache.set(t.path, { mtime: meta.mtime, size: meta.size, tasks: parseTasks(t.path, res) });
        }
        // Let the tick animate, then move it to the other list.
        setTimeout(() => void reload(), res === null ? 0 : 450);
      } catch (e) {
        toast("Could not update the task", { kind: "error", detail: String(e) });
        void reload();
      }
    };
    return el;
  };

  const reload = async () => {
    tasks = await collectTasks();
    if (current === m) render();
    void updateBadge();
  };

  m.body.querySelector<HTMLFormElement>(".tasks-add")!.onsubmit = async (e) => {
    e.preventDefault();
    const text = addInput.value.trim();
    if (!text) return;
    addInput.disabled = true;
    try {
      await saveCapture(text, "task");
      addInput.value = "";
      await reload();
    } catch (err) {
      toast("Could not add the task", { kind: "error", detail: String(err) });
    } finally {
      addInput.disabled = false;
      addInput.focus();
    }
  };
  filterInput.addEventListener("input", () => {
    filter = filterInput.value;
    render();
  });
  void reload();
  setTimeout(() => (document.body.classList.contains("is-touch") ? null : addInput.focus()), 40);
}
