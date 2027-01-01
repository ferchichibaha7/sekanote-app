// Quick capture (Ctrl+J, sidebar "Capture", touch FAB): jot a thought without leaving what you're
// doing. Goes to today's daily note (Log or Tasks) or becomes a new note in Inbox/.
import { api } from "../api";
import { refreshAll } from "../ui/actions";
import { esc, h } from "../ui/icons";
import { modal } from "../ui/modal";
import { markOwnWrite } from "../ui/state";
import { openNote } from "../ui/tabs";
import { toast } from "../ui/toast";
import { ensureDaily } from "./daily";
import { ficon } from "./ficons";
import { modifyNote } from "./noteio";
import { normalizeDue } from "./tasks-core";
import { appendUnderHeading, formatDate, titleFromText } from "./text-core";

export type CaptureDest = "log" | "task" | "inbox";
const DEST_KEY = "mymind.capture.dest";
const DRAFT_KEY = "mymind.capture.draft";
export const INBOX_DIR = "Inbox";

const DESTS: { id: CaptureDest; label: string; ic: string; hint: string }[] = [
  { id: "log", label: "Today’s log", ic: "calendar", hint: "Adds a timestamped line under “Log” in today’s daily note" },
  { id: "task", label: "Task", ic: "listChecks", hint: "Adds “- [ ] …” to today’s note · try due:fri or due:tomorrow" },
  { id: "inbox", label: "New note", ic: "tray", hint: "Creates a note in Inbox/ titled by the first line" },
];

/** Format captured text for the daily note (pure; exported for tests through capture flows). */
export function formatCapture(text: string, dest: CaptureDest, now: Date): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  if (dest === "task") {
    return lines
      .filter((l) => l.trim())
      .map((l) => `- [ ] ${normalizeDue(l.trim().replace(/^[-*+]\s+(\[[ xX]\]\s*)?/, ""), now)}`)
      .join("\n");
  }
  const [first, ...rest] = lines;
  return [`- ${formatDate(now, "HH:mm")} ${first.trim()}`, ...rest.map((l) => (l.trim() ? `  ${l}` : ""))].join("\n");
}

export async function saveCapture(text: string, dest: CaptureDest, now = new Date()): Promise<string> {
  if (dest === "inbox") {
    const title = titleFromText(text);
    const body = `---\ntitle: ${JSON.stringify(title)}\ncreated: ${formatDate(now, "YYYY-MM-DD HH:mm")}\nsource: human\ntags: [inbox]\n---\n\n${text.trim()}\n`;
    const path = await api.createNote(INBOX_DIR, title, body);
    markOwnWrite(path);
    await refreshAll();
    return path;
  }
  const path = await ensureDaily(now);
  const entry = formatCapture(text, dest, now);
  await modifyNote(path, (c) => {
    const heading = dest === "log" ? "Log" : /^#{1,6}\s+tasks\s*$/im.test(c) ? "Tasks" : /^#{1,6}\s+focus\s*$/im.test(c) ? "Focus" : "Tasks";
    return appendUnderHeading(c, heading, entry);
  });
  await refreshAll();
  return path;
}

export function openCapture(initialDest?: CaptureDest) {
  if (document.querySelector(".capture-modal")) return;
  let dest: CaptureDest = initialDest ?? ((localStorage.getItem(DEST_KEY) as CaptureDest) || "log");
  const m = modal("Quick capture");
  m.el.classList.add("capture-modal");
  m.body.innerHTML = `
    <textarea class="capture-text" rows="4" spellcheck="true" placeholder="What’s on your mind?"></textarea>
    <div class="capture-dests" role="radiogroup">${DESTS.map(
      (d) => `<button role="radio" data-dest="${d.id}" data-tip="${esc(d.hint)}">${ficon(d.ic, 16)}<span>${esc(d.label)}</span></button>`
    ).join("")}</div>
    <div class="capture-hint"></div>`;
  const ta = m.body.querySelector<HTMLTextAreaElement>(".capture-text")!;
  const hint = m.body.querySelector<HTMLElement>(".capture-hint")!;
  ta.value = sessionStorage.getItem(DRAFT_KEY) ?? "";
  const paint = () => {
    m.body.querySelectorAll<HTMLElement>("[data-dest]").forEach((b) => {
      b.classList.toggle("on", b.dataset.dest === dest);
      b.setAttribute("aria-checked", String(b.dataset.dest === dest));
    });
    hint.textContent = DESTS.find((d) => d.id === dest)!.hint;
  };
  m.body.querySelectorAll<HTMLElement>("[data-dest]").forEach(
    (b) =>
      (b.onclick = () => {
        dest = b.dataset.dest as CaptureDest;
        localStorage.setItem(DEST_KEY, dest);
        paint();
        ta.focus();
      })
  );
  paint();
  const save = h<HTMLButtonElement>(`<button class="btn primary">${ficon("send", 15)}<span>Save</span><kbd>Ctrl ↵</kbd></button>`);
  const cancel = h<HTMLButtonElement>(`<button class="btn ghost">Cancel</button>`);
  m.foot.append(cancel, save);
  cancel.onclick = () => m.close();
  ta.addEventListener("input", () => sessionStorage.setItem(DRAFT_KEY, ta.value));
  let busy = false;
  const submit = async () => {
    const text = ta.value;
    if (!text.trim() || busy) return ta.focus();
    busy = true;
    save.disabled = true;
    try {
      const path = await saveCapture(text, dest);
      sessionStorage.removeItem(DRAFT_KEY);
      m.close();
      const where = dest === "inbox" ? "Inbox" : dest === "task" ? "today’s tasks" : "today’s log";
      toast(`Captured to ${where}`, { kind: "success", action: { label: "Open", run: () => void openNote(path, { newTab: true }) } });
    } catch (e) {
      busy = false;
      save.disabled = false;
      toast("Capture failed", { kind: "error", detail: String(e) });
    }
  };
  save.onclick = () => void submit();
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void submit();
    }
  });
  setTimeout(() => ta.focus(), 30);
}
