// CodeMirror 6 markdown editor for mymind.
// Theme follows the CSS variables in styles.css, so dark/light switching is mostly free.
import "./editor.css";
import { Annotation, Compartment, EditorState, Extension, Prec, RangeSetBuilder, Transaction } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  ViewUpdate,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  keymap,
  rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewline, moveLineDown, moveLineUp } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import {
  Completion,
  CompletionContext,
  CompletionResult,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { icon } from "./ui/icons";
import { frontmatterEnd, livePreview, liveOpts, type LiveOpts } from "./editor-live";
import { editorTools, exitBlockOnEnter, insertLink, slashCompletions, toggleTask, wrap } from "./editor-tools";

export interface EditorOpts {
  parent: HTMLElement;
  doc: string;
  theme: "dark" | "light";
  onChange(doc: string): void;
  onSave(): void;
  /** Reports the 1-based line number at the top of the visible area (rAF throttled). */
  onScroll?(topLine: number): void;
  completions: { notes(): { path: string; title: string }[]; tags(): string[] };
  onOpenLink?(target: string): void;
  /** Open a markdown link target ([text](url)); http(s) URLs and relative paths. */
  onOpenUrl?(url: string): void;
  /** Live preview (Obsidian-style) on/off at creation; switch later with setLivePreview. */
  livePreview?: boolean;
  /** Renderers used by live preview widgets. */
  live?: LiveOpts;
  /** Image picker for the insert menu: returns a note-relative path or null. */
  pickImage?(): Promise<string | null>;
}

export interface EditorHandle {
  getDoc(): string;
  /** keepCursor=true: in-place external reload (no undo entry, no onChange). false: fresh document + history. */
  setDoc(doc: string, keepCursor?: boolean): void;
  setTheme(t: "dark" | "light"): void;
  focus(): void;
  destroy(): void;
  /** 1-based line number. */
  scrollToLine(line: number): void;
  insertAtCursor(text: string): void;
  wrapSelection(before: string, after: string): void;
  /** Toggle live preview (Edit mode) vs raw source (Split mode). */
  setLivePreview?(on: boolean): void;
}

/** Marks transactions that come from setDoc so they don't trigger onChange. */
const External = Annotation.define<boolean>();

// ---------- highlighting ----------
const mdHighlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.6em", fontWeight: "650", lineHeight: "1.3", letterSpacing: "-0.02em", color: "var(--text)" },
  { tag: t.heading2, fontSize: "1.3em", fontWeight: "650", lineHeight: "1.35", letterSpacing: "-0.015em", color: "var(--text)" },
  { tag: t.heading3, fontSize: "1.12em", fontWeight: "650", color: "var(--text)" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "650", color: "var(--text)" },
  { tag: t.strong, fontWeight: "650", color: "var(--text)" },
  { tag: t.emphasis, fontStyle: "italic", color: "var(--text)" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--text-3)" },
  { tag: t.link, color: "var(--accent-text)" },
  { tag: t.url, color: "var(--text-3)" },
  { tag: t.monospace, fontFamily: "var(--font-mono)", fontSize: "0.9em", backgroundColor: "var(--bg-3)", borderRadius: "4px", padding: "1px 3px", color: "var(--text)" },
  { tag: t.quote, color: "var(--text-2)" },
  { tag: t.processingInstruction, color: "var(--text-3)" },
  { tag: t.list, color: "var(--text)" },
  { tag: t.contentSeparator, color: "var(--text-3)" },
  { tag: t.meta, color: "var(--text-3)" },
  // code inside fenced blocks: restrained, readable
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "var(--accent-text)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--success)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--warning)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--text-3)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--info)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--accent-2)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--text)" },
  { tag: t.invalid, color: "var(--danger)" },
]);

const baseTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--text)" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--accent-soft) !important",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  "&.cm-focused .cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--bg-3) 40%, transparent)" },
  ".cm-gutters": { display: "none" },
});

// ---------- decorations: wikilinks, tags, frontmatter, code blocks ----------
const wikiDeco = Decoration.mark({ class: "cm-wikilink" });
const wikiMatcher = new MatchDecorator({
  regexp: /!?\[\[[^\]\n]+\]\]/g,
  decoration: () => wikiDeco,
});

const tagDeco = Decoration.mark({ class: "cm-tag-chip" });
const tagMatcher = new MatchDecorator({
  regexp: /(^|[\s(\[,])(#[\p{L}_][\p{L}\p{N}_\-/]*)/gu,
  decorate: (add, from, _to, m) => {
    const start = from + m[1].length;
    add(start, start + m[2].length, tagDeco);
  },
});

function matcherPlugin(m: MatchDecorator) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = m.createDeco(view);
      }
      update(u: ViewUpdate) {
        this.decorations = m.updateDeco(u, this.decorations);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

const fmLine = Decoration.line({ class: "cm-frontmatter" });
const codeLine = Decoration.line({ class: "cm-codeblock" });
const codeLineFirst = Decoration.line({ class: "cm-codeblock cm-codeblock-first" });
const codeLineLast = Decoration.line({ class: "cm-codeblock cm-codeblock-last" });

const blockPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = this.build(u.view);
      }
    }
    build(view: EditorView): DecorationSet {
      const b = new RangeSetBuilder<Decoration>();
      const doc = view.state.doc;
      const fmEnd = frontmatterEnd(view.state);
      const lines = new Map<number, Decoration>();
      for (let i = 1; i <= fmEnd; i++) lines.set(i, fmLine);
      const tree = syntaxTree(view.state);
      for (const { from, to } of view.visibleRanges) {
        tree.iterate({
          from,
          to,
          enter: (node) => {
            if (node.name === "FencedCode" || node.name === "CodeBlock") {
              const first = doc.lineAt(node.from).number;
              const last = doc.lineAt(node.to).number;
              for (let n = first; n <= last; n++) {
                if (n <= fmEnd) continue;
                lines.set(n, n === first ? codeLineFirst : n === last ? codeLineLast : codeLine);
              }
              return false;
            }
          },
        });
      }
      const sorted = [...lines.keys()].sort((a, b) => a - b);
      for (const n of sorted) {
        const line = doc.line(n);
        b.add(line.from, line.from, lines.get(n)!);
      }
      return b.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

// ---------- helpers ----------
function mdLinkAt(state: EditorState, pos: number): string | null {
  for (let n: any = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === "Link" || n.name === "Autolink") {
      const u = n.getChild("URL");
      return u ? state.sliceDoc(u.from, u.to) : null;
    }
  }
  return null;
}

function linkAt(state: EditorState, pos: number): string | null {
  const line = state.doc.lineAt(pos);
  const re = /!?\[\[([^\]\n]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line.text))) {
    const s = line.from + m.index;
    const e = s + m[0].length;
    if (pos >= s && pos <= e) return m[1].split("|")[0].split("#")[0].trim();
  }
  return null;
}

function fuzzyScore(q: string, s: string): number {
  if (!q) return 1;
  const ql = q.toLowerCase();
  const sl = s.toLowerCase();
  const idx = sl.indexOf(ql);
  if (idx === 0) return 100 - sl.length * 0.01;
  if (idx > 0) return 70 - idx * 0.1;
  let qi = 0;
  let score = 0;
  let last = -1;
  for (let i = 0; i < sl.length && qi < ql.length; i++) {
    if (sl[i] === ql[qi]) {
      score += last === i - 1 ? 3 : 1;
      last = i;
      qi++;
    }
  }
  return qi === ql.length ? score : 0;
}

function stemOf(path: string): string {
  const base = path.split("/").pop() || path;
  return base.replace(/\.md$/i, "");
}

// ---------- completion sources ----------
function wikiSource(opts: EditorOpts) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/!?\[\[[^\]\n|#]*/);
    if (!m) return null;
    const open = m.text.indexOf("[[");
    const from = m.from + open + 2;
    const q = m.text.slice(open + 2);
    const notes = opts.completions.notes();
    const scored = notes
      .map((n) => ({ n, s: Math.max(fuzzyScore(q, n.title), fuzzyScore(q, n.path) * 0.8) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60);
    const options: Completion[] = scored.map(({ n, s }) => ({
      label: n.title,
      detail: n.path.replace(/\.md$/i, ""),
      type: "text",
      boost: Math.min(99, Math.round(s)) - 50,
      apply: (view, _c, f, to) => {
        const stem = stemOf(n.path);
        const hasClose = view.state.sliceDoc(to, to + 2) === "]]";
        const insert = stem + (hasClose ? "" : "]]");
        view.dispatch({
          changes: { from: f, to, insert },
          selection: { anchor: f + insert.length + (hasClose ? 2 : 0) },
          userEvent: "input.complete",
        });
      },
    }));
    return { from, options, filter: false };
  };
}

function tagSource(opts: EditorOpts) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?:^|[\s(\[,])#[\p{L}\p{N}_\-/]*/u);
    if (!m) return null;
    const hash = m.text.indexOf("#");
    const from = m.from + hash;
    const q = m.text.slice(hash + 1);
    const line = ctx.state.doc.lineAt(ctx.pos);
    // "#" at line start with nothing typed is probably a heading.
    if (!q && from === line.from && !ctx.explicit) return null;
    const options: Completion[] = opts.completions
      .tags()
      .map((tag) => ({ tag, s: fuzzyScore(q, tag) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 50)
      .map(({ tag }) => ({ label: "#" + tag, type: "keyword", apply: "#" + tag + " " }));
    if (!options.length) return null;
    return { from, options, filter: false };
  };
}

function slashSource(opts: EditorOpts) {
  const items = slashCompletions({ pickImage: opts.pickImage });
  return (ctx: CompletionContext): CompletionResult | null => {
    // "/" at a line start or after a space.
    const m = ctx.matchBefore(/(?:^|\s)\/[\w-]*/);
    if (!m) return null;
    const slash = m.text.indexOf("/");
    return { from: m.from + slash, options: items, validFor: /^\/[\w-]*$/ };
  };
}

/** Icon column for the slash menu (completion type "mm-<icon>"). */
const completionIcon = {
  render(c: Completion) {
    if (!c.type?.startsWith("mm-")) return null;
    const s = document.createElement("span");
    s.className = "cm-mm-icon";
    s.innerHTML = icon(c.type.slice(3), 16);
    return s;
  },
  position: 20,
};

// ---------- factory ----------
export function createEditor(opts: EditorOpts): EditorHandle {
  const themeComp = new Compartment();
  const liveComp = new Compartment();
  let liveOn = !!(opts.livePreview && opts.live);
  const liveExt = () => (liveOn && opts.live ? [liveOpts.of(opts.live), livePreview()] : []);
  let rafPending = false;

  const extensions: Extension[] = [
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    highlightActiveLine(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorView.lineWrapping,
    EditorState.allowMultipleSelections.of(true),
    markdown({ base: markdownLanguage, codeLanguages: languages, addKeymap: true }),
    syntaxHighlighting(mdHighlight),
    baseTheme,
    themeComp.of(EditorView.darkTheme.of(opts.theme === "dark")),
    matcherPlugin(wikiMatcher),
    matcherPlugin(tagMatcher),
    blockPlugin,
    Prec.highest(keymap.of([{ key: "Enter", run: exitBlockOnEnter }])),
    liveComp.of(liveExt()),
    editorTools({ pickImage: opts.pickImage }),
    autocompletion({
      override: [slashSource(opts), wikiSource(opts), tagSource(opts)],
      icons: false,
      addToOptions: [completionIcon],
      closeOnBlur: true,
      activateOnTyping: true,
    }),
    keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => (opts.onSave(), true) },
      { key: "Mod-b", run: (v) => wrap(v, "**", "**") },
      { key: "Mod-i", run: (v) => wrap(v, "*", "*") },
      { key: "Mod-Shift-k", run: (v) => wrap(v, "`", "`") },
      { key: "Mod-Shift-s", preventDefault: true, run: (v) => wrap(v, "~~", "~~") },
      { key: "Mod-Shift-h", preventDefault: true, run: (v) => wrap(v, "==", "==") },
      { key: "Mod-Shift-l", preventDefault: true, run: insertLink },
      // Enter continues lists/quotes/tasks (markdown keymap); Shift+Enter is a plain new line.
      { key: "Shift-Enter", run: insertNewline },
      { key: "Mod-Shift-x", run: toggleTask },
      { key: "Alt-ArrowUp", run: moveLineUp },
      { key: "Alt-ArrowDown", run: moveLineDown },
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...searchKeymap,
      ...historyKeymap,
      indentWithTab,
      ...defaultKeymap.filter((k) => k.key !== "Mod-d" && k.key !== "Mod-k"),
    ]),
    EditorView.updateListener.of((u) => {
      if (!u.docChanged) return;
      if (u.transactions.some((tr) => tr.annotation(External))) return;
      opts.onChange(u.state.doc.toString());
    }),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
        const hrefEl = (e.target as HTMLElement).closest?.("[data-href]") as HTMLElement | null;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        const url = hrefEl?.dataset.href ?? (pos != null ? mdLinkAt(view.state, pos) : null);
        if (url && opts.onOpenUrl) {
          e.preventDefault();
          opts.onOpenUrl(url);
          return true;
        }
        if (pos == null) return false;
        const target = linkAt(view.state, pos);
        if (target && opts.onOpenLink) {
          e.preventDefault();
          opts.onOpenLink(target);
          return true;
        }
        return false;
      },
      mousemove(e, view) {
        const el = view.contentDOM;
        el.classList.toggle("cm-mod-held", e.ctrlKey || e.metaKey);
        return false;
      },
    }),
  ];

  // Root classes must go through editorAttributes: CodeMirror rewrites view.dom's class attribute on updates.
  let currentTheme: "dark" | "light" = opts.theme;
  const attrComp = new Compartment();
  const rootAttrs = (t: "dark" | "light") => EditorView.editorAttributes.of({ class: `mm-editor cm-theme-${t}` });
  extensions.push(attrComp.of(rootAttrs(currentTheme)));

  // Start below the frontmatter, so live preview opens with properties collapsed.
  const freshState = (doc: string) => {
    const st = EditorState.create({ doc, extensions });
    const fm = frontmatterEnd(st);
    return fm && fm < st.doc.lines ? st.update({ selection: { anchor: st.doc.line(fm + 1).from } }).state : st;
  };
  const view = new EditorView({ parent: opts.parent, state: freshState(opts.doc) });

  const onScroll = () => {
    if (!opts.onScroll || rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
      const block = view.lineBlockAtHeight(Math.max(0, top));
      opts.onScroll!(view.state.doc.lineAt(block.from).number);
    });
  };
  view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });

  return {
    getDoc: () => view.state.doc.toString(),
    setDoc(doc: string, keepCursor = false) {
      if (keepCursor) {
        if (doc === view.state.doc.toString()) return;
        const sel = view.state.selection.main;
        const len = doc.length;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: doc },
          selection: { anchor: Math.min(sel.anchor, len), head: Math.min(sel.head, len) },
          annotations: [Transaction.addToHistory.of(false), External.of(true)],
        });
      } else {
        view.setState(freshState(doc));
        // setState resets compartments to their initial config; re-apply current theme.
        view.dispatch({
          effects: [themeComp.reconfigure(EditorView.darkTheme.of(currentTheme === "dark")), attrComp.reconfigure(rootAttrs(currentTheme)), liveComp.reconfigure(liveExt())],
        });
        view.scrollDOM.scrollTop = 0;
      }
    },
    setTheme(th) {
      currentTheme = th;
      view.dispatch({ effects: [themeComp.reconfigure(EditorView.darkTheme.of(th === "dark")), attrComp.reconfigure(rootAttrs(th)), liveComp.reconfigure(liveExt())] });
    },
    focus: () => view.focus(),
    destroy() {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      view.destroy();
    },
    scrollToLine(line: number) {
      const n = Math.max(1, Math.min(view.state.doc.lines, Math.round(line)));
      const pos = view.state.doc.line(n).from;
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 24 }) });
    },
    insertAtCursor(text: string) {
      view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input" });
      view.focus();
    },
    wrapSelection(before: string, after: string) {
      wrap(view, before, after);
    },
    setLivePreview(on: boolean) {
      if (on === liveOn) return;
      liveOn = on;
      view.dispatch({ effects: liveComp.reconfigure(liveExt()) });
    },
  };
}
