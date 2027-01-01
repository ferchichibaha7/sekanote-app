// Starred notes: a small "Starred" list at the top of the Notes sidebar (per vault, on this device).
import { esc, h } from "../ui/icons";
import { showMenu } from "../ui/menu";
import { activeTab, on, state, stem } from "../ui/state";
import { openNote } from "../ui/tabs";
import { toast } from "../ui/toast";
import { ficon } from "./ficons";

let host: HTMLElement | null = null;
let stars: string[] = [];
let loadedFor: string | null = null;
const key = () => `mymind.starred:${state.vault?.root ?? ""}`;

function load() {
  loadedFor = key();
  try {
    stars = JSON.parse(localStorage.getItem(key()) || "[]");
  } catch {
    stars = [];
  }
}
function save() {
  localStorage.setItem(key(), JSON.stringify(stars));
  render();
}

export function isStarred(path: string) {
  if (loadedFor !== key()) load();
  return stars.includes(path);
}

export function toggleStar(path = activeTab()?.path) {
  if (!path) return toast("Open a note first", { kind: "warn" });
  const was = isStarred(path);
  stars = was ? stars.filter((p) => p !== path) : [...stars, path];
  save();
  toast(was ? "Removed from Starred" : "Added to Starred", { kind: was ? undefined : "success", detail: state.byPath.get(path)?.title ?? stem(path) });
}

function render() {
  if (loadedFor !== key()) load();
  if (!host) return;
  // Only show stars that exist in the vault (keeps entries of notes that are being re-indexed).
  const shown = state.index.length ? stars.filter((p) => state.byPath.has(p)) : [];
  host.style.display = shown.length ? "" : "none";
  const list = host.querySelector<HTMLElement>(".star-list")!;
  list.innerHTML = "";
  const act = activeTab()?.path;
  for (const p of shown) {
    const b = h(`<button class="star-row ${p === act ? "active" : ""}" title="${esc(p)}">${ficon("starFill", 14)}<span>${esc(state.byPath.get(p)?.title ?? stem(p))}</span></button>`);
    b.onclick = (e) => void openNote(p, { newTab: e.ctrlKey || e.metaKey });
    b.oncontextmenu = (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: "Open in new tab", icon: "plus", run: () => void openNote(p, { newTab: true }) },
        { label: "Remove from Starred", icon: "x", run: () => toggleStar(p) },
      ]);
    };
    list.appendChild(b);
  }
}

/** Insert the Starred section above the file tree caption. */
export function initStarred(filesPane: HTMLElement) {
  host = h(`<div class="star-sec" style="display:none"><div class="sb-caption"><span>Starred</span></div><div class="star-list"></div></div>`);
  filesPane.insertBefore(host, filesPane.firstChild);
  on("index", render);
  on("active", render);
  render();
}

/** Follow renames so stars survive moving a note or folder. */
export function renameStar(from: string, to: string) {
  const next = stars.map((p) => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p));
  if (next.join("\n") !== stars.join("\n")) {
    stars = next;
    save();
  }
}
