// Editor formatting commands, the floating selection toolbar, the "+" insert handle/menu,
// and the slash-menu items (same catalogue as the insert menu).
import { EditorSelection, EditorState, Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { Completion, snippet } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { icon, esc } from "./ui/icons";

/** Same palette as charts (render/blocks PALETTE), so colored text matches the rest of the app. */
export const TEXT_COLORS: [string, string][] = [
  ["Orange", "#FF6A3D"],
  ["Blue", "#5BA4F5"],
  ["Green", "#4CC38A"],
  ["Amber", "#F5B83D"],
  ["Pink", "#E879A6"],
  ["Teal", "#7DD3C0"],
  ["Sand", "#B8A58A"],
  ["Gray", "#A09F9A"],
];

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const kbd = (s: string) => (isMac ? s.replace(/Ctrl\+/g, "⌘").replace(/Shift\+/g, "⇧").replace(/Alt\+/g, "⌥") : s);

// ---------- commands ----------
export function wrap(view: EditorView, before: string, after: string): boolean {
  const { state } = view;
  const tr = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    const pre = state.sliceDoc(range.from - before.length, range.from);
    const post = state.sliceDoc(range.to, range.to + after.length);
    // Toggle off if already wrapped (outside the selection, or the selection includes the marks).
    if (pre === before && post === after && before) {
      return {
        changes: [
          { from: range.from - before.length, to: range.from },
          { from: range.to, to: range.to + after.length },
        ],
        range: EditorSelection.range(range.from - before.length, range.to - before.length),
      };
    }
    if (text.length >= before.length + after.length && text.startsWith(before) && text.endsWith(after) && before) {
      const inner = text.slice(before.length, text.length - after.length);
      return { changes: { from: range.from, to: range.to, insert: inner }, range: EditorSelection.range(range.from, range.from + inner.length) };
    }
    return {
      changes: { from: range.from, to: range.to, insert: before + text + after },
      range: EditorSelection.range(range.from + before.length, range.to + before.length),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  view.focus();
  return true;
}

function selectedLines(state: EditorState) {
  const lines: { from: number; to: number; text: string; number: number }[] = [];
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    let b = state.doc.lineAt(r.to).number;
    if (b > a && r.to === state.doc.line(b).from) b--; // selection ending at a line start
    for (let n = a; n <= b; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      lines.push(state.doc.line(n));
    }
  }
  return lines.sort((x, y) => x.number - y.number);
}

const LIST_RE = /^(\s*)(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/;

/** Set H1-H3 (or 0 for paragraph) on the selected lines. */
export function setHeading(view: EditorView, level: number): boolean {
  const changes = selectedLines(view.state).map((l) => {
    const m = /^(\s*)(#{1,6}\s+)?/.exec(l.text)!;
    return { from: l.from + m[1].length, to: l.from + m[0].length, insert: level ? "#".repeat(level) + " " : "" };
  });
  view.dispatch({ changes, userEvent: "input" });
  view.focus();
  return true;
}

type LineKind = "quote" | "bullet" | "number" | "task";
const PREFIX_RE: Record<LineKind, RegExp> = {
  quote: /^(\s*)>\s?/,
  bullet: /^(\s*)[-*+]\s+(?!\[[ xX]\])/,
  number: /^(\s*)\d+[.)]\s+/,
  task: /^(\s*)[-*+]\s+\[[ xX]\]\s+/,
};

/** Toggle a line prefix (quote, bullet, numbered, task) on the selected lines. */
export function toggleLines(view: EditorView, kind: LineKind): boolean {
  const lines = selectedLines(view.state).filter((l, _i, all) => l.text.trim() || all.length === 1);
  const all = lines.every((l) => PREFIX_RE[kind].test(l.text));
  let n = 0;
  const changes = lines.map((l) => {
    if (all) {
      const m = PREFIX_RE[kind].exec(l.text)!;
      return { from: l.from + m[1].length, to: l.from + m[0].length, insert: "" };
    }
    const m = LIST_RE.exec(l.text);
    const indent = /^\s*/.exec(l.text)![0];
    const from = l.from + indent.length;
    const to = m ? l.from + m[0].length : from;
    const insert = kind === "quote" ? "> " : kind === "bullet" ? "- " : kind === "task" ? "- [ ] " : `${++n}. `;
    return { from, to, insert };
  });
  view.dispatch({ changes, userEvent: "input" });
  view.focus();
  return true;
}

/** Wrap the selection in a colored span; null removes the color. */
export function colorize(view: EditorView, color: string | null): boolean {
  const { state } = view;
  const tr = state.changeByRange((r) => {
    let from = r.from;
    let to = r.to;
    let text = state.sliceDoc(from, to);
    // Already inside a colored span? Replace it.
    const line = state.doc.lineAt(from);
    const re = /<span style="color:\s*[^";]+;?">([^<]*)<\/span>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line.text))) {
      const s = line.from + m.index;
      const e = s + m[0].length;
      const inner = s + m[0].indexOf(">") + 1;
      if (from >= s && to <= e) {
        from = s;
        to = e;
        text = m[1];
        void inner;
        break;
      }
    }
    const insert = color ? `<span style="color:${color}">${text}</span>` : text;
    const start = color ? from + `<span style="color:${color}">`.length : from;
    return { changes: { from, to, insert }, range: EditorSelection.range(start, start + text.length) };
  });
  view.dispatch(state.update(tr, { userEvent: "input" }));
  view.focus();
  return true;
}

/** Center the selected lines: <div align="center"> with blank lines so the markdown inside still parses. */
export function toggleCenter(view: EditorView): boolean {
  const { state } = view;
  const lines = selectedLines(state);
  const first = lines[0];
  const last = lines[lines.length - 1];
  const doc = state.doc;
  // Toggle off when the block is already wrapped.
  const above = first.number > 2 ? [doc.line(first.number - 2), doc.line(first.number - 1)] : null;
  const below = last.number + 2 <= doc.lines ? [doc.line(last.number + 1), doc.line(last.number + 2)] : null;
  if (above && below && /^<div align="center">$/i.test(above[0].text.trim()) && !above[1].text.trim() && !below[0].text.trim() && /^<\/div>$/.test(below[1].text.trim())) {
    view.dispatch({ changes: [{ from: above[0].from, to: first.from }, { from: last.to, to: below[1].to }], userEvent: "input" });
    return true;
  }
  const text = doc.sliceString(first.from, last.to);
  const open = `<div align="center">\n\n`;
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: `${open}${text}\n\n</div>` },
    selection: EditorSelection.range(first.from + open.length, first.from + open.length + text.length),
    userEvent: "input",
  });
  view.focus();
  return true;
}

export function insertLink(view: EditorView): boolean {
  const { state } = view;
  const r = state.selection.main;
  const text = state.sliceDoc(r.from, r.to);
  if (/^https?:\/\/\S+$/.test(text)) {
    view.dispatch({ changes: { from: r.from, to: r.to, insert: `[](${text})` }, selection: { anchor: r.from + 1 }, userEvent: "input" });
  } else {
    const label = text || "link";
    const ins = `[${label}](https://)`;
    const urlFrom = r.from + label.length + 3;
    view.dispatch({ changes: { from: r.from, to: r.to, insert: ins }, selection: EditorSelection.range(urlFrom, urlFrom + 8), userEvent: "input" });
  }
  view.focus();
  return true;
}

/**
 * Enter on an empty top-level list item / task / quote line leaves the block with a blank line
 * (so the next paragraph isn't swallowed as a lazy continuation). Everything else falls through
 * to the markdown keymap (continue lists, tasks and quotes).
 */
export function exitBlockOnEnter(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.length > 1) return false;
  const r = state.selection.main;
  if (!r.empty) return false;
  const line = state.doc.lineAt(r.head);
  if (r.head !== line.to) return false;
  if (!/^(?:[-*+](?: \[[ xX]\])?|\d+[.)]|>)\s*$/.test(line.text)) return false;
  for (let n: any = syntaxTree(state).resolveInner(line.from, 1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
  }
  view.dispatch({ changes: { from: line.from, to: line.to, insert: "\n" }, selection: { anchor: line.from + 1 }, scrollIntoView: true, userEvent: "input" });
  return true;
}

export function toggleTask(view: EditorView): boolean {
  const { state } = view;
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const line of selectedLines(state)) {
    const tx = line.text;
    let m = /^(\s*[-*+]\s+)\[([ xX])\]/.exec(tx);
    if (m) {
      const at = line.from + m[1].length + 1;
      changes.push({ from: at, to: at + 1, insert: m[2] === " " ? "x" : " " });
      continue;
    }
    m = /^(\s*[-*+]\s+)/.exec(tx);
    if (m) {
      const at = line.from + m[1].length;
      changes.push({ from: at, to: at, insert: "[ ] " });
      continue;
    }
    const indent = /^\s*/.exec(tx)![0].length;
    changes.push({ from: line.from + indent, to: line.from + indent, insert: "- [ ] " });
  }
  view.dispatch({ changes, userEvent: "input" });
  return true;
}

// ---------- insert catalogue (shared by the "+" menu and the slash menu) ----------
export interface InsertHost {
  /** Pick an image inside the vault; returns a note-relative path, or null (the host shows a toast). */
  pickImage?(): Promise<string | null>;
}

export const CODE_LANGS = ["js", "ts", "python", "rust", "bash", "json", "yaml", "sql", "html", "css", "go", "java", "c", "cpp", "md", "text"];

export function tableTemplate(rows: number, cols: number): string {
  const head = "| " + Array.from({ length: cols }, (_, i) => (i === 0 ? "${Column 1}" : `Column ${i + 1}`)).join(" | ") + " |";
  const sep = "| " + Array.from({ length: cols }, () => "---").join(" | ") + " |";
  const row = "| " + Array.from({ length: cols }, () => " ").join(" | ") + " |";
  return [head, sep, ...Array.from({ length: rows }, () => row)].join("\n") + "\n";
}

const MERMAID: Record<string, string> = {
  flowchart: "```mermaid\nflowchart LR\n  A[${Start}] --> B{Decide}\n  B -->|yes| C[Do it]\n  B -->|no| D[Skip]\n```\n",
  sequence: "```mermaid\nsequenceDiagram\n  participant A as ${Alice}\n  participant B as Bob\n  A->>B: Hello\n  B-->>A: Hi!\n```\n",
  mindmap: "```mermaid\nmindmap\n  root((${Idea}))\n    Branch A\n      Leaf\n    Branch B\n```\n",
  gantt: "```mermaid\ngantt\n  title ${Plan}\n  dateFormat YYYY-MM-DD\n  section Build\n  Design :a1, 2026-01-05, 5d\n  Ship   :after a1, 3d\n```\n",
};

const CHARTS: Record<string, string> = {
  bar: "```chart\ntype: bar\ntitle: ${Title}\nlabels: [Mon, Tue, Wed, Thu, Fri]\nseries:\n  - name: Focus\n    data: [3, 4, 2, 5, 4]\n  - name: Meetings\n    data: [2, 1, 3, 1, 2]\n```\n",
  line: "```chart\ntype: line\ntitle: ${Title}\nlabels: [Jan, Feb, Mar, Apr, May]\nseries:\n  - name: Revenue\n    data: [12, 19, 15, 24, 28]\n```\n",
  pie: "```chart\ntype: pie\ntitle: ${Title}\nlabels: [Work, Sleep, Play]\nseries:\n  - data: [8, 8, 8]\n```\n",
};

const CALLOUTS: [string, string, string][] = [
  ["note", "Note", "info"],
  ["tip", "Tip", "lightbulb"],
  ["warning", "Warning", "alert"],
  ["danger", "Danger", "zap"],
  ["question", "Question", "question"],
];

export interface InsertItem {
  id: string;
  label: string;
  icon: string;
  hint?: string;
  /** Snippet template ("${}" fields) inserted as a block. */
  tpl?: string;
  /** Custom action (from..to is the range to replace, e.g. the "/query"). */
  run?(view: EditorView, from: number, to: number, host: InsertHost): void;
  /** Submenu. */
  sub?: InsertItem[];
  /** Special pickers in the + menu. */
  picker?: "table";
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function insertFootnote(view: EditorView, from: number, to: number) {
  const docText = view.state.doc.toString();
  let n = 1;
  while (docText.includes(`[^${n}]`)) n++;
  const ref = `[^${n}]`;
  const end = view.state.doc.length;
  const tail = `${docText.endsWith("\n") ? "" : "\n"}\n${ref}: `;
  view.dispatch({
    changes: [
      { from, to, insert: ref },
      { from: end, insert: tail },
    ],
    selection: { anchor: end - (to - from) + ref.length + tail.length },
    scrollIntoView: true,
    userEvent: "input",
  });
}

async function insertImage(view: EditorView, from: number, to: number, host: InsertHost) {
  if (!host.pickImage) return;
  const rel = await host.pickImage();
  if (!rel) return;
  const ins = `![](${/\s/.test(rel) ? `<${rel}>` : rel})`;
  view.dispatch({ changes: { from, to, insert: ins }, selection: { anchor: from + ins.length }, userEvent: "input" });
  view.focus();
}

export const INSERT_ITEMS: InsertItem[] = [
  { id: "table", label: "Table", icon: "table", hint: "Rows × columns", tpl: tableTemplate(2, 3), picker: "table" },
  {
    id: "code",
    label: "Code block",
    icon: "codeBlock",
    tpl: "```${lang}\n${}\n```\n",
    sub: CODE_LANGS.map((l) => ({ id: "code-" + l, label: l, icon: "code", tpl: "```" + l + "\n${}\n```\n" })),
  },
  {
    id: "diagram",
    label: "Diagram",
    icon: "diagram",
    hint: "Mermaid",
    sub: [
      { id: "flowchart", label: "Flowchart", icon: "flow", tpl: MERMAID.flowchart },
      { id: "sequence", label: "Sequence", icon: "users", tpl: MERMAID.sequence },
      { id: "mindmap", label: "Mind map", icon: "diagram", tpl: MERMAID.mindmap },
      { id: "gantt", label: "Gantt", icon: "calendar", tpl: MERMAID.gantt },
    ],
  },
  {
    id: "chart",
    label: "Chart",
    icon: "chartBar",
    sub: [
      { id: "bar", label: "Bar chart", icon: "chartBar", tpl: CHARTS.bar },
      { id: "line", label: "Line chart", icon: "chartLine", tpl: CHARTS.line },
      { id: "pie", label: "Pie chart", icon: "chartPie", tpl: CHARTS.pie },
    ],
  },
  {
    id: "callout",
    label: "Callout",
    icon: "callout",
    sub: CALLOUTS.map(([id, label, ic]) => ({ id, label, icon: ic, tpl: `> [!${id}] \${${label}}\n> \${}\n` })),
  },
  { id: "math", label: "Math block", icon: "math", hint: "LaTeX", tpl: "$$\n${E = mc^2}\n$$\n" },
  { id: "divider", label: "Divider", icon: "minus", tpl: "\n---\n${}" },
  { id: "image", label: "Image", icon: "image", hint: "From the vault", run: (v, f, t, h) => void insertImage(v, f, t, h) },
  { id: "date", label: "Today's date", icon: "calendar", run: (v, f, t) => v.dispatch({ changes: { from: f, to: t, insert: today() }, selection: { anchor: f + today().length }, userEvent: "input" }) },
  { id: "footnote", label: "Footnote", icon: "footnote", run: insertFootnote },
];

/** Insert a template as its own block: on an empty line in place, otherwise on a new line below. */
export function insertTemplate(view: EditorView, tpl: string, from?: number, to?: number) {
  const { state } = view;
  let f = from ?? state.selection.main.from;
  let t = to ?? state.selection.main.to;
  let tpl2 = tpl;
  if (from == null) {
    const line = state.doc.lineAt(f);
    if (line.text.trim()) {
      f = t = line.to;
      tpl2 = "\n" + tpl;
    } else {
      f = line.from;
      t = line.to;
    }
  }
  // Blocks (tables, fences, math, callouts) need a blank line above to parse as their own block.
  if (/^(```|\||\$\$|> \[!)/.test(tpl)) {
    const line = state.doc.lineAt(f);
    const prev = line.number > 1 ? state.doc.line(line.number - 1).text : "";
    if (f === line.from && prev.trim()) tpl2 = "\n" + tpl2;
    else if (tpl2.startsWith("\n") && line.text.trim()) tpl2 = "\n" + tpl2;
  }
  snippet(tpl2)(view, null as unknown as Completion, f, t);
  view.focus();
}

export function runItem(view: EditorView, item: InsertItem, host: InsertHost, from?: number, to?: number) {
  if (item.run) {
    const r = view.state.selection.main;
    item.run(view, from ?? r.from, to ?? r.to, host);
    view.focus();
  } else if (item.tpl) insertTemplate(view, item.tpl, from, to);
}

/** Flattened catalogue for the "/" menu. */
export function slashCompletions(host: InsertHost): Completion[] {
  const flat: InsertItem[] = [
    { id: "h1", label: "Heading 1", icon: "h1", tpl: "# ${}" },
    { id: "h2", label: "Heading 2", icon: "h2", tpl: "## ${}" },
    { id: "h3", label: "Heading 3", icon: "h3", tpl: "### ${}" },
    { id: "task", label: "Task list", icon: "task", tpl: "- [ ] ${}" },
    { id: "bullet", label: "Bullet list", icon: "list", tpl: "- ${}" },
    { id: "numbered", label: "Numbered list", icon: "listNum", tpl: "1. ${}" },
    { id: "quote", label: "Quote", icon: "quote", tpl: "> ${}" },
  ];
  for (const it of INSERT_ITEMS) {
    if (it.id === "code") flat.push({ ...it, sub: undefined });
    else if (it.sub) flat.push(...it.sub);
    else flat.push(it);
  }
  return flat.map((it, i) => ({
    label: "/" + it.id,
    boost: 99 - Math.min(i, 198),
    displayLabel: it.label,
    detail: "/" + it.id,
    type: "mm-" + it.icon,
    apply: (view: EditorView, _c: Completion, from: number, to: number) => {
      const line = view.state.doc.lineAt(from);
      const onlyThis = !view.state.sliceDoc(line.from, from).trim() && !view.state.sliceDoc(to, line.to).trim();
      if (it.tpl && onlyThis) insertTemplate(view, it.tpl, line.from, line.to);
      else runItem(view, it, host, from, to);
    },
  }));
}

// ---------- floating UI ----------
function btn(name: string, title: string, ic: string, extra = "") {
  return `<button type="button" class="ftb-btn ${extra}" data-cmd="${name}" title="${esc(title)}" aria-label="${esc(title)}">${icon(ic, 16)}</button>`;
}

function positionFixed(el: HTMLElement, x: number, top: number, bottom: number, gap = 8) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2));
  // Prefer above the selection (never on the line being typed); flip below if there is no room.
  let y = top - h - gap;
  let below = false;
  if (y < 52) {
    y = bottom + gap;
    below = true;
  }
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(y)}px`;
  el.classList.toggle("is-below", below);
}

class Popover {
  el: HTMLElement | null = null;
  /** Other elements that count as "inside" (e.g. a submenu). */
  inside: () => (HTMLElement | null)[] = () => [];
  onClose: (() => void) | null = null;
  close() {
    const had = !!this.el;
    this.el?.remove();
    this.el = null;
    document.removeEventListener("mousedown", this.outside, true);
    document.removeEventListener("keydown", this.esc, true);
    if (had) this.onClose?.();
  }
  open(el: HTMLElement, anchor: DOMRect, side: "below" | "right" = "below") {
    this.close();
    this.el = el;
    document.body.appendChild(el);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let x = side === "right" ? anchor.right + 6 : anchor.left;
    let y = side === "right" ? anchor.top - 6 : anchor.bottom + 6;
    if (x + w > window.innerWidth - 8) x = side === "right" ? anchor.left - w - 6 : window.innerWidth - w - 8;
    if (y + h > window.innerHeight - 8) y = Math.max(8, (side === "right" ? anchor.bottom : anchor.top) - h - 6);
    el.style.left = `${Math.max(8, x)}px`;
    el.style.top = `${Math.max(8, y)}px`;
    setTimeout(() => {
      document.addEventListener("mousedown", this.outside, true);
      document.addEventListener("keydown", this.esc, true);
    });
  }
  private outside = (e: MouseEvent) => {
    const t = e.target as Node;
    if (this.el && !this.el.contains(t) && !this.inside().some((x) => x?.contains(t))) this.close();
  };
  private esc = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      this.close();
    }
  };
}

const HEADINGS: [number, string, string][] = [
  [0, "Text", "text"],
  [1, "Heading 1", "h1"],
  [2, "Heading 2", "h2"],
  [3, "Heading 3", "h3"],
];

function currentHeading(state: EditorState): number {
  const m = /^#{1,6}(?=\s)/.exec(state.doc.lineAt(state.selection.main.from).text);
  return m ? m[0].length : 0;
}

/** Notion-style toolbar that floats above a non-empty selection. */
function selectionToolbar(): Extension {
  return ViewPlugin.fromClass(
    class {
      dom: HTMLElement;
      pop = new Popover();
      mouseDown = false;
      visible = false;
      timer = 0;
      constructor(readonly view: EditorView) {
        this.dom = document.createElement("div");
        this.dom.className = "mm-ftb";
        this.dom.setAttribute("role", "toolbar");
        this.dom.innerHTML = [
          `<button type="button" class="ftb-btn ftb-head" data-cmd="heading" title="Turn into">${icon("text", 15)}<span>Text</span>${icon("chevronDown", 12)}</button>`,
          `<span class="ftb-sep"></span>`,
          btn("bold", `Bold  ${kbd("Ctrl+B")}`, "bold"),
          btn("italic", `Italic  ${kbd("Ctrl+I")}`, "italic"),
          btn("strike", `Strikethrough  ${kbd("Ctrl+Shift+S")}`, "strike"),
          btn("highlight", `Highlight  ${kbd("Ctrl+Shift+H")}`, "highlight"),
          btn("color", "Text color", "palette", "ftb-color"),
          `<span class="ftb-sep"></span>`,
          btn("code", `Inline code  ${kbd("Ctrl+Shift+K")}`, "code"),
          btn("link", `Link  ${kbd("Ctrl+Shift+L")}`, "link"),
          `<span class="ftb-sep"></span>`,
          btn("quote", "Quote", "quote"),
          btn("bullet", "Bullet list", "list"),
          btn("number", "Numbered list", "listNum"),
          btn("task", `Task  ${kbd("Ctrl+Shift+X")}`, "task"),
          btn("center", "Align center", "center"),
        ].join("");
        // Keep the editor selection: never take focus.
        this.dom.addEventListener("mousedown", (e) => e.preventDefault());
        this.dom.addEventListener("click", (e) => this.onClick(e));
        view.dom.addEventListener("mousedown", this.onDown);
        document.addEventListener("mouseup", this.onUp);
        window.addEventListener("scroll", this.onScroll, true);
      }
      onDown = () => {
        this.mouseDown = true;
        this.hide();
      };
      onUp = () => {
        if (!this.mouseDown) return;
        this.mouseDown = false;
        this.schedule(10);
      };
      onScroll = () => {
        if (this.visible) this.view.requestMeasure({ read: () => this.measure(), write: (m) => this.place(m), key: this });
      };
      update(u: ViewUpdate) {
        if (u.selectionSet || u.docChanged || u.focusChanged) this.schedule(u.docChanged ? 0 : 120);
      }
      schedule(ms: number) {
        clearTimeout(this.timer);
        const sel = this.view.state.selection.main;
        if (sel.empty || !this.view.hasFocus || this.mouseDown) {
          if (!this.pop.el || sel.empty) this.hide();
          return;
        }
        this.timer = window.setTimeout(() => this.view.requestMeasure({ read: () => this.measure(), write: (m) => this.place(m), key: this }), ms);
      }
      measure() {
        const sel = this.view.state.selection.main;
        if (sel.empty) return null;
        const a = this.view.coordsAtPos(sel.from, 1);
        const b = this.view.coordsAtPos(sel.to, -1);
        if (!a || !b) return null;
        const pane = this.view.scrollDOM.closest(".editor-pane") ?? this.view.scrollDOM;
        const r = pane.getBoundingClientRect();
        const content = this.view.contentDOM.getBoundingClientRect();
        if (b.bottom < r.top || a.top > r.bottom) return null;
        const x = a.top === b.top ? (a.left + b.right) / 2 : content.left + Math.min(content.width, 520) / 2;
        return { x, top: Math.max(a.top, r.top), bottom: Math.min(b.bottom, r.bottom) };
      }
      place(m: { x: number; top: number; bottom: number } | null) {
        if (!m || this.view.state.selection.main.empty) return this.hide();
        if (!this.dom.isConnected) document.body.appendChild(this.dom);
        const lvl = currentHeading(this.view.state);
        const head = this.dom.querySelector(".ftb-head span");
        if (head) head.textContent = lvl ? `H${lvl}` : "Text";
        positionFixed(this.dom, m.x, m.top, m.bottom);
        if (!this.visible) {
          this.visible = true;
          this.dom.classList.remove("is-in");
          void this.dom.offsetWidth;
          this.dom.classList.add("is-in");
        }
      }
      hide() {
        clearTimeout(this.timer);
        this.pop.close();
        if (!this.visible) return;
        this.visible = false;
        this.dom.classList.remove("is-in");
        this.dom.remove();
      }
      onClick(e: MouseEvent) {
        const b = (e.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
        if (!b) return;
        const v = this.view;
        switch (b.dataset.cmd) {
          case "bold": wrap(v, "**", "**"); break;
          case "italic": wrap(v, "*", "*"); break;
          case "strike": wrap(v, "~~", "~~"); break;
          case "highlight": wrap(v, "==", "=="); break;
          case "code": wrap(v, "`", "`"); break;
          case "link": insertLink(v); break;
          case "quote": toggleLines(v, "quote"); break;
          case "bullet": toggleLines(v, "bullet"); break;
          case "number": toggleLines(v, "number"); break;
          case "task": toggleLines(v, "task"); break;
          case "center": toggleCenter(v); break;
          case "color": return this.openColors(b);
          case "heading": return this.openHeadings(b);
        }
      }
      openColors(anchor: HTMLElement) {
        const el = document.createElement("div");
        el.className = "mm-pop mm-colors";
        el.innerHTML =
          `<div class="pop-label">Text color</div><div class="sw-grid">` +
          TEXT_COLORS.map(([n, c]) => `<button type="button" class="sw" data-c="${c}" title="${n}" style="--sw:${c}"><span>A</span></button>`).join("") +
          `</div><button type="button" class="pop-item" data-c="">${icon("x", 14)}<span>Default color</span></button>`;
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("click", (e) => {
          const s = (e.target as HTMLElement).closest<HTMLElement>("[data-c]");
          if (!s) return;
          colorize(this.view, s.dataset.c || null);
          this.pop.close();
        });
        this.pop.open(el, anchor.getBoundingClientRect());
      }
      openHeadings(anchor: HTMLElement) {
        const cur = currentHeading(this.view.state);
        const el = document.createElement("div");
        el.className = "mm-pop mm-headings";
        el.innerHTML = HEADINGS.map(
          ([lvl, label, ic]) => `<button type="button" class="pop-item ${lvl === cur ? "is-on" : ""}" data-h="${lvl}">${icon(ic, 15)}<span class="ph-${lvl}">${label}</span>${lvl === cur ? icon("check", 13) : ""}</button>`,
        ).join("");
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("click", (e) => {
          const s = (e.target as HTMLElement).closest<HTMLElement>("[data-h]");
          if (!s) return;
          setHeading(this.view, +s.dataset.h!);
          this.pop.close();
          this.schedule(0);
        });
        this.pop.open(el, anchor.getBoundingClientRect());
      }
      destroy() {
        this.hide();
        this.view.dom.removeEventListener("mousedown", this.onDown);
        document.removeEventListener("mouseup", this.onUp);
        window.removeEventListener("scroll", this.onScroll, true);
      }
    },
  );
}

/** A "+" handle beside an empty line; opens the insert menu. */
function insertHandle(host: InsertHost): Extension {
  return ViewPlugin.fromClass(
    class {
      dom: HTMLButtonElement;
      pop = new Popover();
      shown = false;
      line = -1;
      constructor(readonly view: EditorView) {
        this.dom = document.createElement("button");
        this.dom.type = "button";
        this.dom.className = "mm-plus";
        this.dom.title = "Insert block (or type /)";
        this.dom.innerHTML = icon("plus", 16);
        this.dom.addEventListener("mousedown", (e) => e.preventDefault());
        this.dom.addEventListener("click", () => this.openMenu());
        window.addEventListener("scroll", this.onScroll, true);
        this.sync();
      }
      onScroll = () => {
        if (this.shown) this.sync();
      };
      update(u: ViewUpdate) {
        if (u.selectionSet || u.docChanged || u.focusChanged || u.geometryChanged) this.sync();
      }
      sync() {
        this.view.requestMeasure({
          key: this,
          read: () => {
            const { state } = this.view;
            const sel = state.selection.main;
            if (!this.view.hasFocus && !this.pop.el) return null;
            if (!sel.empty) return null;
            const line = state.doc.lineAt(sel.head);
            if (line.text.trim()) return null;
            const c = this.view.coordsAtPos(line.from);
            if (!c) return null;
            const content = this.view.contentDOM.getBoundingClientRect();
            const pane = (this.view.scrollDOM.closest(".editor-pane") ?? this.view.scrollDOM).getBoundingClientRect();
            if (c.top < pane.top || c.bottom > pane.bottom) return null;
            return { x: content.left + (parseFloat(getComputedStyle(this.view.contentDOM).paddingLeft) || 0), y: (c.top + c.bottom) / 2, line: line.number };
          },
          write: (m) => {
            if (!m) {
              if (!this.pop.el) this.hide();
              return;
            }
            if (!this.dom.isConnected) document.body.appendChild(this.dom);
            this.dom.style.left = `${Math.round(m.x - 34)}px`;
            this.dom.style.top = `${Math.round(m.y - 13)}px`;
            if (!this.shown || this.line !== m.line) {
              this.dom.classList.remove("is-in");
              void this.dom.offsetWidth;
              this.dom.classList.add("is-in");
            }
            this.shown = true;
            this.line = m.line;
          },
        });
      }
      hide() {
        if (!this.shown) return;
        this.shown = false;
        this.dom.remove();
      }
      openMenu() {
        const view = this.view;
        const el = document.createElement("div");
        el.className = "mm-pop mm-insert";
        const sub = new Popover();
        const render = () => {
          el.innerHTML =
            `<div class="pop-label">Insert</div>` +
            INSERT_ITEMS.map(
              (it, i) =>
                `<button type="button" class="pop-item" data-i="${i}">${icon(it.icon, 16)}<span>${esc(it.label)}</span>${
                  it.sub || it.picker ? `<i class="pop-caret">${icon("chevron", 12)}</i>` : it.hint ? `<em>${esc(it.hint)}</em>` : ""
                }</button>`,
            ).join("");
        };
        render();
        const close = () => {
          sub.close();
          this.pop.close();
        };
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("mouseover", (e) => {
          const b = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
          if (!b) return;
          el.querySelectorAll(".is-hover").forEach((x) => x.classList.remove("is-hover"));
          const it = INSERT_ITEMS[+b.dataset.i!];
          if (!it.sub && !it.picker) return sub.close();
          if (sub.el?.dataset.for === it.id) return;
          b.classList.add("is-hover");
          sub.open(this.subMenu(it, close), b.getBoundingClientRect(), "right");
          sub.el!.dataset.for = it.id;
        });
        el.addEventListener("click", (e) => {
          const b = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
          if (!b) return;
          const it = INSERT_ITEMS[+b.dataset.i!];
          if (it.sub && !it.tpl) return;
          close();
          runItem(view, it, host);
        });
        this.pop.inside = () => [sub.el];
        this.pop.onClose = () => {
          sub.close();
          this.sync();
        };
        this.pop.open(el, this.dom.getBoundingClientRect());
      }
      subMenu(it: InsertItem, close: () => void): HTMLElement {
        const el = document.createElement("div");
        el.className = "mm-pop mm-sub";
        el.addEventListener("mousedown", (e) => e.preventDefault());
        if (it.picker === "table") {
          const R = 8;
          const C = 8;
          el.classList.add("mm-tablepick");
          el.innerHTML =
            `<div class="pop-label">Table <b class="tp-size">3 × 3</b></div><div class="tp-grid" style="--cols:${C}">` +
            Array.from({ length: R * C }, (_, i) => `<span data-r="${Math.floor(i / C) + 1}" data-c="${(i % C) + 1}"></span>`).join("") +
            `</div>`;
          const size = el.querySelector(".tp-size")!;
          const cells = Array.from(el.querySelectorAll<HTMLElement>(".tp-grid span"));
          const paint = (r: number, c: number) => {
            size.textContent = `${r} × ${c}`;
            cells.forEach((s) => s.classList.toggle("on", +s.dataset.r! <= r && +s.dataset.c! <= c));
          };
          paint(3, 3);
          el.addEventListener("mouseover", (e) => {
            const s = (e.target as HTMLElement).closest<HTMLElement>("[data-r]");
            if (s) paint(+s.dataset.r!, +s.dataset.c!);
          });
          el.addEventListener("click", (e) => {
            const s = (e.target as HTMLElement).closest<HTMLElement>("[data-r]");
            if (!s) return;
            close();
            // rows picked include the header row
            insertTemplate(this.view, tableTemplate(Math.max(1, +s.dataset.r! - 1), +s.dataset.c!));
          });
          return el;
        }
        const items = it.sub ?? [];
        el.classList.toggle("mm-langs", it.id === "code");
        el.innerHTML = items
          .map((s, i) => `<button type="button" class="pop-item" data-s="${i}">${it.id === "code" ? "" : icon(s.icon, 15)}<span>${esc(s.label)}</span></button>`)
          .join("");
        el.addEventListener("click", (e) => {
          const b = (e.target as HTMLElement).closest<HTMLElement>("[data-s]");
          if (!b) return;
          close();
          runItem(this.view, items[+b.dataset.s!], host);
        });
        return el;
      }
      destroy() {
        this.pop.close();
        this.dom.remove();
        window.removeEventListener("scroll", this.onScroll, true);
      }
    },
  );
}

export function editorTools(host: InsertHost): Extension {
  return [selectionToolbar(), insertHandle(host)];
}
