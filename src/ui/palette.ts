// Command palette / quick open / generic picker.
import { fuzzy, highlight } from "./fuzzy";
import { esc, h, icon } from "./icons";

export interface PaletteItem {
  title: string;
  sub?: string;
  icon?: string;
  keys?: string[];
  group?: string;
  run: () => void | Promise<void>;
  /** Pre-computed highlight html (set by rank()). */
  titleHtml?: string;
  subHtml?: string;
  score?: number;
}

export interface PaletteOpts {
  placeholder: string;
  mode?: string;
  source: (query: string) => PaletteItem[];
  initial?: string;
  empty?: string;
}

let openEl: HTMLElement | null = null;

export function isPaletteOpen() {
  return !!openEl;
}

export function closePalette() {
  openEl?.remove();
  openEl = null;
}

/** Fuzzy-rank items by title (and sub), annotating highlight HTML. */
export function rank(query: string, items: PaletteItem[], limit = 60): PaletteItem[] {
  const q = query.trim();
  if (!q) return items.slice(0, limit).map((it) => ({ ...it, titleHtml: esc(it.title), subHtml: it.sub ? esc(it.sub) : undefined }));
  const out: PaletteItem[] = [];
  for (const it of items) {
    const a = fuzzy(q, it.title);
    const b = it.sub ? fuzzy(q, it.sub) : null;
    if (!a && !b) continue;
    const score = Math.max(a ? a.score + 10 : -1e9, b ? b.score : -1e9) + (it.score ?? 0);
    out.push({
      ...it,
      score,
      titleHtml: a ? highlight(it.title, a.indices, esc) : esc(it.title),
      subHtml: it.sub ? (b && !a ? highlight(it.sub, b.indices, esc) : esc(it.sub)) : undefined,
    });
  }
  out.sort((x, y) => (y.score ?? 0) - (x.score ?? 0));
  return out.slice(0, limit);
}

export function openPalette(opts: PaletteOpts) {
  closePalette();
  const overlay = h(`<div class="overlay"></div>`);
  const el = h(`<div class="palette">
    <div class="palette-input-row">${icon("search", 18)}<input spellcheck="false" autocomplete="off" />${
      opts.mode ? `<span class="mode">${esc(opts.mode)}</span>` : ""
    }</div>
    <div class="palette-list"></div>
    <div class="palette-foot">
      <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
      <span><kbd>↵</kbd> open</span>
      <span><kbd>esc</kbd> close</span>
      <span style="margin-left:auto"><kbd>Ctrl</kbd><kbd>K</kbd> commands · <kbd>Ctrl</kbd><kbd>P</kbd> notes</span>
    </div>
  </div>`);
  overlay.appendChild(el);
  document.body.appendChild(overlay);
  openEl = overlay;

  const input = el.querySelector("input")!;
  const list = el.querySelector<HTMLElement>(".palette-list")!;
  input.placeholder = opts.placeholder;
  input.value = opts.initial ?? "";
  let items: PaletteItem[] = [];
  let sel = 0;

  const render = () => {
    items = opts.source(input.value);
    sel = 0;
    list.innerHTML = "";
    if (!items.length) {
      list.appendChild(h(`<div class="palette-empty">${esc(opts.empty ?? "No matches")}</div>`));
      return;
    }
    let lastGroup: string | undefined;
    items.forEach((it, i) => {
      if (it.group && it.group !== lastGroup) {
        list.appendChild(h(`<div class="palette-group">${esc(it.group)}</div>`));
        lastGroup = it.group;
      }
      const row = h(`<div class="palette-item" data-i="${i}">
        <span class="pi-ico">${icon(it.icon ?? "note", 15)}</span>
        <span class="pi-text"><div class="pi-title">${it.titleHtml ?? esc(it.title)}</div>${
          it.sub ? `<div class="pi-sub">${it.subHtml ?? esc(it.sub)}</div>` : ""
        }</span>
        ${it.keys ? `<span class="pi-key">${it.keys.map((k) => `<kbd>${esc(k)}</kbd>`).join("")}</span>` : ""}
      </div>`);
      row.addEventListener("mousemove", () => {
        if (sel !== i) {
          sel = i;
          paintSel(false);
        }
      });
      row.addEventListener("click", () => choose(i));
      list.appendChild(row);
    });
    paintSel(true);
  };

  const paintSel = (scroll: boolean) => {
    list.querySelectorAll(".palette-item").forEach((r) => {
      const on = Number((r as HTMLElement).dataset.i) === sel;
      r.classList.toggle("sel", on);
      if (on && scroll) (r as HTMLElement).scrollIntoView({ block: "nearest" });
    });
  };

  const choose = (i: number) => {
    const it = items[i];
    if (!it) return;
    closePalette();
    Promise.resolve(it.run()).catch((e) => console.error(e));
  };

  input.addEventListener("input", render);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      sel = Math.min(items.length - 1, sel + 1);
      paintSel(true);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      sel = Math.max(0, sel - 1);
      paintSel(true);
    } else if (e.key === "Enter") choose(sel);
    else if (e.key === "Escape") closePalette();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closePalette();
  });
  render();
  input.focus();
  input.select();
}
