// Live preview for the CodeMirror editor (Obsidian-style): markdown syntax is hidden except on the
// lines the cursor/selection touches, and rich blocks (diagrams, charts, tables, math, frontmatter)
// render in place when the cursor is outside them.
//
// Perf notes: inline decorations are built for the visible ranges only (ViewPlugin). Block widgets
// must come from a StateField; it walks only the top-level syntax nodes, and every widget compares
// by source so CodeMirror keeps its DOM across keystrokes. Rendered rich blocks are cached by
// source+theme so moving the cursor in and out never re-runs Mermaid/Chart.js.
import { EditorState, Facet, Range, StateField, Extension } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";

export interface LiveOpts {
  /** Render a markdown snippet into rich DOM (the preview renderer). */
  render(src: string): Promise<HTMLElement>;
  /** Render TeX to HTML. */
  tex(src: string, display: boolean): string;
  /** Resolve an image src (relative to the note) to a loadable URL. */
  imageUrl(src: string): string;
  theme(): string;
}

export const liveOpts = Facet.define<LiveOpts, LiveOpts | null>({ combine: (v) => v[0] ?? null });

export function frontmatterEnd(state: EditorState): number {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text.trim() !== "---") return 0;
  for (let i = 2; i <= Math.min(doc.lines, 400); i++) {
    const tx = doc.line(i).text.trim();
    if (tx === "---" || tx === "...") return i;
  }
  return 0;
}

const SAFE_COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\)|var\(--[\w-]+\))$/i;

// ---------- rich block cache ----------
const rendered = new Map<string, HTMLElement>(); // key -> detached rendered DOM, ready to adopt
const heights = new Map<string, number>();
function cacheKey(kind: string, src: string, theme: string) {
  return `${theme}\u0000${kind}\u0000${src}`;
}
function park(key: string, el: HTMLElement) {
  rendered.delete(key);
  rendered.set(key, el);
  if (rendered.size > 40) rendered.delete(rendered.keys().next().value!);
}

function placeCursor(view: EditorView, el: HTMLElement, offset: (from: number) => number) {
  let from: number;
  try {
    from = view.posAtDOM(el);
  } catch {
    return;
  }
  const pos = Math.min(view.state.doc.length, offset(from));
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
  view.focus();
}

/** Diagram, chart, csv, table: rendered by the preview renderer. */
class RichWidget extends WidgetType {
  constructor(readonly kind: string, readonly src: string, readonly theme: string, readonly opts: LiveOpts) {
    super();
  }
  get key() {
    return cacheKey(this.kind, this.src, this.theme);
  }
  eq(o: RichWidget) {
    return o.kind === this.kind && o.src === this.src && o.theme === this.theme;
  }
  get estimatedHeight() {
    return heights.get(this.key) ?? (this.kind === "table" ? 120 : 260);
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = `cm-lp-block cm-lp-${this.kind}`;
    wrap.title = "Click to edit";
    const key = this.key;
    const cached = rendered.get(key);
    if (cached) {
      rendered.delete(key);
      wrap.appendChild(cached);
    } else {
      const h = heights.get(key);
      if (h) wrap.style.minHeight = `${h}px`;
      this.opts
        .render(this.src)
        .then((out) => {
          out.classList.add("cm-lp-md");
          wrap.replaceChildren(out);
          wrap.style.minHeight = "";
          requestAnimationFrame(() => {
            if (wrap.isConnected) heights.set(key, wrap.offsetHeight);
            view.requestMeasure();
          });
        })
        .catch(() => (wrap.textContent = this.src));
    }
    wrap.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      // Let the block's own controls (fullscreen, copy, links, sort) work.
      if (t.closest("button, a, th, .mm-block-actions, input")) return;
      e.preventDefault();
      // Fenced blocks: put the cursor on the first content line; tables: at the start.
      const firstLineLen = this.src.indexOf("\n");
      placeCursor(view, wrap, (from) => (this.kind === "table" || firstLineLen < 0 ? from : from + firstLineLen + 1));
    });
    return wrap;
  }
  destroy(dom: HTMLElement) {
    const el = dom.firstElementChild as HTMLElement | null;
    if (el && el.classList.contains("cm-lp-md")) {
      heights.set(this.key, dom.offsetHeight || heights.get(this.key) || 0);
      park(this.key, el);
    }
  }
  ignoreEvent() {
    return true;
  }
}

class MathWidget extends WidgetType {
  constructor(readonly tex: string, readonly opts: LiveOpts) {
    super();
  }
  eq(o: MathWidget) {
    return o.tex === this.tex;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-lp-block cm-lp-math";
    el.innerHTML = this.opts.tex(this.tex, true);
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      placeCursor(view, el, (from) => from + 3);
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class PropsWidget extends WidgetType {
  constructor(readonly src: string) {
    super();
  }
  eq(o: PropsWidget) {
    return o.src === this.src;
  }
  toDOM(view: EditorView) {
    const keys = this.src
      .split("\n")
      .slice(1, -1)
      .map((l) => /^([\w-]+)\s*:/.exec(l)?.[1])
      .filter(Boolean) as string[];
    const el = document.createElement("div");
    el.className = "cm-lp-props";
    const pill = document.createElement("span");
    pill.className = "cm-lp-props-pill";
    pill.textContent = "Properties";
    const meta = document.createElement("span");
    meta.className = "cm-lp-props-keys";
    meta.textContent = keys.slice(0, 6).join(" · ") + (keys.length > 6 ? ` +${keys.length - 6}` : "");
    el.append(pill, meta);
    el.title = "Click to edit properties";
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      placeCursor(view, el, (from) => from + 4);
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = "cm-lp-check" + (this.checked ? " is-checked" : "");
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      let pos: number;
      try {
        pos = view.posAtDOM(box);
      } catch {
        return;
      }
      const line = view.state.doc.lineAt(pos);
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/.exec(line.text);
      if (!m) return;
      const at = line.from + m[1].length;
      view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === " " ? "x" : " " }, userEvent: "input.toggle" });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

const BULLETS = ["•", "◦", "▪"];
class BulletWidget extends WidgetType {
  constructor(readonly depth: number) {
    super();
  }
  eq(o: BulletWidget) {
    return o.depth === this.depth;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-bullet";
    s.textContent = BULLETS[this.depth % BULLETS.length];
    return s;
  }
}

class InlineMathWidget extends WidgetType {
  constructor(readonly tex: string, readonly opts: LiveOpts) {
    super();
  }
  eq(o: InlineMathWidget) {
    return o.tex === this.tex;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-imath";
    s.innerHTML = this.opts.tex(this.tex, false);
    return s;
  }
}

class CalloutLabel extends WidgetType {
  constructor(readonly kind: string) {
    super();
  }
  eq(o: CalloutLabel) {
    return o.kind === this.kind;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-co-label";
    s.textContent = this.kind;
    return s;
  }
}

const CALLOUT_TONE: Record<string, string> = {
  note: "info", info: "info", todo: "info", abstract: "info", summary: "info",
  tip: "success", hint: "success", success: "success", check: "success", done: "success",
  warning: "warning", caution: "warning", attention: "warning", question: "warning", help: "warning", faq: "warning",
  danger: "danger", error: "danger", bug: "danger", failure: "danger", fail: "danger",
};

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-hr";
    return s;
  }
}

class ImageWidget extends WidgetType {
  constructor(readonly url: string, readonly alt: string) {
    super();
  }
  eq(o: ImageWidget) {
    return o.url === this.url && o.alt === this.alt;
  }
  get estimatedHeight() {
    return heights.get("img\u0000" + this.url) ?? 200;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-image";
    const img = document.createElement("img");
    img.src = this.url;
    img.alt = this.alt;
    img.loading = "lazy";
    img.draggable = false;
    img.onload = () => {
      heights.set("img\u0000" + this.url, img.offsetHeight);
      view.requestMeasure();
    };
    img.onerror = () => wrap.classList.add("is-broken");
    wrap.appendChild(img);
    wrap.addEventListener("mousedown", (e) => {
      e.preventDefault();
      placeCursor(view, wrap, (from) => from + 2);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

// ---------- block decorations (state field) ----------
const RICH_FENCES = new Set(["mermaid", "chart", "csv"]);
const hrDeco = Decoration.replace({ widget: new HrWidget() });

function touched(state: EditorState, from: number, to: number) {
  for (const r of state.selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

function buildBlocks(state: EditorState): DecorationSet {
  const opts = state.facet(liveOpts);
  if (!opts) return Decoration.none;
  const doc = state.doc;
  const theme = opts.theme();
  const out: Range<Decoration>[] = [];
  const fmEnd = frontmatterEnd(state);
  const fmTo = fmEnd ? doc.line(fmEnd).to : -1;
  if (fmEnd && !touched(state, 0, fmTo)) {
    out.push(Decoration.replace({ widget: new PropsWidget(doc.sliceString(0, fmTo)), block: true }).range(0, fmTo));
  }
  let center = false;
  const tree = syntaxTree(state);
  const cur = tree.topNode.cursor();
  if (!cur.firstChild()) return Decoration.set(out, true);
  do {
    const { from, to, name } = cur;
    if (from <= fmTo) continue;
    if (name === "HTMLBlock") {
      const tx = doc.sliceString(from, to).trim();
      if (/^<div\s+align=["']?center["']?\s*>$/i.test(tx) || /^<\/div>$/i.test(tx)) {
        center = !tx.startsWith("</");
        if (!touched(state, from, to)) out.push(Decoration.line({ class: "cm-lp-tagline" }).range(doc.lineAt(from).from));
      }
      continue;
    }
    if (center) {
      for (let p = from; p <= to; ) {
        const line = doc.lineAt(p);
        out.push(Decoration.line({ class: "cm-lp-center" }).range(line.from));
        p = line.to + 1;
      }
    }
    if (touched(state, from, to)) continue;
    if (name === "FencedCode") {
      const info = cur.node.getChild("CodeInfo");
      const lang = info ? doc.sliceString(info.from, info.to).trim().toLowerCase() : "";
      const last = doc.lineAt(to).text.trim();
      if (RICH_FENCES.has(lang) && /^(`{3,}|~{3,})$/.test(last) && doc.lineAt(to).number > doc.lineAt(from).number) {
        const src = doc.sliceString(from, to);
        out.push(Decoration.replace({ widget: new RichWidget(lang, src, theme, opts), block: true }).range(from, to));
      }
    } else if (name === "Table") {
      const src = doc.sliceString(from, to);
      out.push(Decoration.replace({ widget: new RichWidget("table", src, theme, opts), block: true }).range(from, to));
    } else if (name === "Paragraph") {
      const tx = doc.sliceString(from, to);
      const m = /^\$\$([\s\S]+?)\$\$\s*$/.exec(tx);
      if (m) out.push(Decoration.replace({ widget: new MathWidget(m[1].trim(), opts), block: true }).range(from, to));
    }
  } while (cur.nextSibling());
  return Decoration.set(out, true);
}

const blockField = StateField.define<DecorationSet>({
  create: (s) => buildBlocks(s),
  update(deco, tr) {
    if (tr.docChanged || tr.selection || tr.reconfigured || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      return buildBlocks(tr.state);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------- inline decorations (visible ranges) ----------
const hide = Decoration.replace({});
const markHl = Decoration.mark({ class: "cm-lp-highlight" });
const linkText = (href: string) => Decoration.mark({ class: "cm-lp-link", attributes: { "data-href": href, title: `${href}\nCtrl+click to open` } });
const quoteLine = Decoration.line({ class: "cm-lp-quote" });
const headingLine = (n: number) => Decoration.line({ class: `cm-lp-h cm-lp-h${n}` });

function activeLines(state: EditorState): Set<number> {
  const set = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = Math.min(state.doc.lineAt(r.to).number, a + 3000);
    for (let n = a; n <= b; n++) set.add(n);
  }
  return set;
}

function inCode(node: SyntaxNode | null): boolean {
  for (let n = node; n; n = n.parent) if (n.name === "InlineCode" || n.name === "FencedCode" || n.name === "CodeBlock" || n.name === "CodeText") return true;
  return false;
}

function listDepth(node: SyntaxNode): number {
  let d = 0;
  for (let n = node.parent; n; n = n.parent) if (n.name === "BulletList" || n.name === "OrderedList") d++;
  return Math.max(0, d - 1);
}

function buildInline(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const act = activeLines(state);
  const isActive = (pos: number) => act.has(doc.lineAt(pos).number);
  const fmEnd = frontmatterEnd(state);
  const fmTo = fmEnd ? doc.line(fmEnd).to : -1;
  const out: Range<Decoration>[] = [];
  const tree = syntaxTree(state);

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (n) => {
        if (n.to <= fmTo) return false;
        switch (n.name) {
          case "FencedCode":
          case "CodeBlock":
          case "Table":
          case "HTMLBlock":
            return false;
          case "ATXHeading1":
          case "ATXHeading2":
          case "ATXHeading3":
          case "ATXHeading4":
          case "ATXHeading5":
          case "ATXHeading6":
            out.push(headingLine(+n.name.slice(-1)).range(doc.lineAt(n.from).from));
            return;
          case "HeaderMark": {
            if (isActive(n.from)) return;
            const parent = n.node.parent?.name ?? "";
            if (parent.startsWith("ATX")) {
              // leading "## " (and an optional closing "##")
              const end = doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
              out.push(hide.range(n.from, end));
            } else if (parent.startsWith("Setext")) {
              out.push(hide.range(n.from, n.to));
            }
            return;
          }
          case "EmphasisMark":
          case "StrikethroughMark":
            if (!isActive(n.from)) out.push(hide.range(n.from, n.to));
            return;
          case "CodeMark":
            if (n.node.parent?.name === "InlineCode" && !isActive(n.from)) out.push(hide.range(n.from, n.to));
            return;
          case "Link": {
            if (isActive(n.from)) return false;
            const marks = n.node.getChildren("LinkMark");
            const url = n.node.getChild("URL");
            if (marks.length >= 2 && url) {
              const close = marks[1]; // "]"
              out.push(hide.range(marks[0].from, marks[0].to));
              if (marks[0].to < close.from) out.push(linkText(doc.sliceString(url.from, url.to)).range(marks[0].to, close.from));
              out.push(hide.range(close.from, n.to));
            }
            return false;
          }
          case "Image": {
            if (isActive(n.from)) return false;
            const url = n.node.getChild("URL");
            const marks = n.node.getChildren("LinkMark");
            if (url && marks.length >= 2) {
              const alt = doc.sliceString(marks[0].to, marks[1].from);
              const opts = state.facet(liveOpts);
              const src = doc.sliceString(url.from, url.to).replace(/^<|>$/g, "");
              out.push(Decoration.replace({ widget: new ImageWidget(opts ? opts.imageUrl(src) : src, alt) }).range(n.from, n.to));
            }
            return false;
          }
          case "Blockquote": {
            const first = doc.lineAt(n.from);
            const co = /^(\s*>\s*)\[!([\w-]+)\][+-]?/.exec(first.text);
            if (co) {
              const kind = co[2].toLowerCase();
              const tone = CALLOUT_TONE[kind] ?? "accent";
              const body = Decoration.line({ class: `cm-lp-callout tone-${tone}` });
              const title = Decoration.line({ class: `cm-lp-callout cm-lp-callout-title tone-${tone}` });
              for (let p = n.from; p <= n.to; ) {
                const line = doc.lineAt(p);
                out.push((line.number === first.number ? title : body).range(line.from));
                p = line.to + 1;
              }
              if (!act.has(first.number)) {
                const s0 = first.from + co[1].length;
                const e0 = first.from + co[0].length;
                const end = doc.sliceString(e0, e0 + 1) === " " ? e0 + 1 : e0;
                out.push(Decoration.replace({ widget: new CalloutLabel(kind) }).range(s0, end));
              }
              return;
            }
            for (let p = n.from; p <= n.to; ) {
              const line = doc.lineAt(p);
              out.push(quoteLine.range(line.from));
              p = line.to + 1;
            }
            return;
          }
          case "QuoteMark":
            if (!isActive(n.from)) {
              const end = doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
              out.push(hide.range(n.from, end));
            }
            return;
          case "ListItem": {
            if (isActive(n.from)) return;
            const mark = n.node.getChild("ListMark");
            if (!mark) return;
            const task = n.node.getChild("Task");
            const tm = task?.getChild("TaskMarker");
            if (tm) {
              const checked = /x/i.test(doc.sliceString(tm.from, tm.to));
              const end = doc.sliceString(tm.to, tm.to + 1) === " " ? tm.to + 1 : tm.to;
              out.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(mark.from, end));
              if (checked && task) out.push(Decoration.mark({ class: "cm-lp-done" }).range(end, doc.lineAt(task.from).to));
            } else if (n.node.parent?.name === "BulletList") {
              out.push(Decoration.replace({ widget: new BulletWidget(listDepth(n.node)) }).range(mark.from, mark.to));
            }
            return;
          }
          case "HorizontalRule":
            if (!isActive(n.from)) out.push(hrDeco.range(n.from, n.to));
            return;
        }
      },
    });

    // Things the markdown grammar doesn't know: ==highlight==, <span style="color">, [[wiki|alias]].
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (line.to <= fmTo || !line.text) continue;
      const active = act.has(line.number);
      const tx = line.text;
      let m: RegExpExecArray | null;
      if (tx.includes("==")) {
        const re = /==(?=\S)([^=\n]+?)==/g;
        while ((m = re.exec(tx))) {
          const s = line.from + m.index;
          const e = s + m[0].length;
          if (inCode(tree.resolveInner(s + 2, 1))) continue;
          out.push(markHl.range(s + 2, e - 2));
          if (!active) out.push(hide.range(s, s + 2), hide.range(e - 2, e));
        }
      }
      if (!active && tx.includes("$")) {
        const opts = state.facet(liveOpts);
        const re = /(?<![\\$])\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?![\d$])/g;
        while (opts && (m = re.exec(tx))) {
          const s = line.from + m.index;
          if (inCode(tree.resolveInner(s + 1, 1))) continue;
          out.push(Decoration.replace({ widget: new InlineMathWidget(m[1], opts) }).range(s, s + m[0].length));
        }
      }
      if (tx.includes("<span")) {
        const re = /<span\s+style="(?:color|background-color)\s*:\s*([^";]+?)\s*;?">([^<]*?)<\/span>/g;
        while ((m = re.exec(tx))) {
          const color = m[1].trim();
          if (!SAFE_COLOR.test(color) || !m[2]) continue;
          const s = line.from + m.index;
          const open = m[0].indexOf(">") + 1;
          const textFrom = s + open;
          const textTo = textFrom + m[2].length;
          if (inCode(tree.resolveInner(textFrom, 1))) continue;
          const bg = m[0].includes("background-color");
          out.push(Decoration.mark({ attributes: { style: bg ? `background-color:${color}` : `color:${color}` }, class: "cm-lp-color" }).range(textFrom, textTo));
          if (!active) out.push(hide.range(s, textFrom), hide.range(textTo, s + m[0].length));
        }
      }
      if (!active && tx.includes("[[")) {
        const re = /!?\[\[([^\]\n]+)\]\]/g;
        while ((m = re.exec(tx))) {
          if (m[0].startsWith("!")) continue;
          const s = line.from + m.index;
          const e = s + m[0].length;
          if (inCode(tree.resolveInner(s + 2, 1))) continue;
          const bar = m[1].indexOf("|");
          out.push(hide.range(s, bar >= 0 ? s + 2 + bar + 1 : s + 2), hide.range(e - 2, e));
        }
      }
    }
  }
  return Decoration.set(out, true);
}

/** Replaced ranges (hidden marks, widgets) only: these move the cursor as one unit. */
function atomsOf(set: DecorationSet): DecorationSet {
  const out: Range<Decoration>[] = [];
  const it = set.iter();
  for (; it.value; it.next()) if (it.to > it.from && it.value.point) out.push(it.value.range(it.from, it.to));
  return Decoration.set(out);
}

const inlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atoms: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInline(view);
      this.atoms = atomsOf(this.decorations);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = buildInline(u.view);
        this.atoms = atomsOf(this.decorations);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    // Hidden marks behave as single units for the cursor.
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.atoms ?? Decoration.none),
  },
);

/** Live preview extension. Put it in a Compartment to switch it on/off per mode. */
export function livePreview(): Extension {
  return [blockField, inlinePlugin, EditorView.editorAttributes.of({ class: "cm-live" })];
}
