// A view per open tab: note (header + editor/preview) or graph.
import { api, isWeb } from "../api";
import { createEditor, type EditorHandle } from "../editor";
import type { GraphHandle } from "../graph";
import { renderMarkdown, rerenderTheme, destroyCharts, reusedFrom, renderTex, type RenderCtx } from "../render/index";
import { toast } from "./toast";
import { attachInk, type InkHandle } from "../ink";
import { EditorView } from "@codemirror/view";
import { esc, h, icon } from "./icons";
import { emit, state, resolveLinkSync, debounce, savePrefs, timeAgo, type Mode, type Tab, stem } from "./state";

export interface ViewHooks {
  onChange(tab: Tab, doc: string): void;
  save(tab: Tab): Promise<void>;
  openNote(path: string, newTab?: boolean): void;
  openTag(tag: string): void;
  revealFolder(dir: string): void;
  resolveConflict(tab: Tab, keepMine: boolean): void;
}

let hooks: ViewHooks;
export function setViewHooks(h: ViewHooks) {
  hooks = h;
}

export interface View {
  el: HTMLElement;
  tab: Tab;
  show(): void;
  hide(): void;
  destroy(): void;
  setTheme(t: "dark" | "light"): void;
  /** Content changed externally (disk reload). */
  reload(): void;
  updateHeader(): void;
}

function readingStats(content: string) {
  const words = content.replace(/^---[\s\S]*?\n---/, "").split(/\s+/).filter(Boolean).length;
  return { words, minutes: Math.max(1, Math.round(words / 230)) };
}

function fmtProp(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(fmtProp).join(", ");
  if (typeof v === "object") return esc(JSON.stringify(v));
  const s = String(v);
  if (/^https?:\/\//.test(s)) return `<a href="#" data-ext="${esc(s)}">${esc(s)}</a>`;
  return esc(s);
}

/** Same block, ignoring its own data-source-line (lines shift when you press Enter above it). */
function sameBlock(o: Element, n: Element): boolean {
  if (o === n) return true;
  if (o.tagName !== n.tagName) return false;
  const nl = n.getAttribute("data-source-line");
  const ol = o.getAttribute("data-source-line");
  if (nl !== null && ol !== null && nl !== ol) {
    n.setAttribute("data-source-line", ol);
    const eq = o.isEqualNode(n);
    n.setAttribute("data-source-line", nl);
    if (eq) o.setAttribute("data-source-line", nl);
    return eq;
  }
  return o.isEqualNode(n);
}

/** Make `target`'s children match `source`'s, keeping unchanged nodes. Returns removed nodes. */
function morphChildren(target: HTMLElement, source: HTMLElement): Node[] {
  const oldKids = Array.from(target.children);
  // Diagrams/charts already drawn on screen stand in for their fresh (empty) placeholders.
  const newKids = Array.from(source.children).map((n) => {
    const old = reusedFrom.get(n);
    if (old) old.dataset.sourceLine = (n as HTMLElement).dataset.sourceLine ?? "";
    return old ?? n;
  });
  const final: Element[] = [];
  let j = 0;
  for (const n of newKids) {
    const o = oldKids[j];
    if (o && sameBlock(o, n)) {
      final.push(o);
      j++;
    } else if (oldKids[j + 1] && sameBlock(oldKids[j + 1], n)) {
      final.push(oldKids[j + 1]);
      j += 2;
    } else {
      final.push(n);
      // A block was inserted: keep the old pointer where it is.
    }
  }
  const keep = new Set(final);
  const removed = oldKids.filter((o) => !keep.has(o));
  removed.forEach((o) => o.remove());
  final.forEach((el, i) => {
    if (target.children[i] !== el) target.insertBefore(el, target.children[i] ?? null);
  });
  while (target.children.length > final.length) target.lastElementChild!.remove();
  return removed;
}

export class NoteView implements View {
  el: HTMLElement;
  tab: Tab;
  private editor: EditorHandle | null = null;
  private editorPane: HTMLElement;
  private previewPane: HTMLElement;
  private previewInner: HTMLElement;
  private body: HTMLElement;
  private head: HTMLElement;
  private headEdit: HTMLElement;
  private slim: HTMLElement;
  private editorHost: HTMLElement;
  private banner: HTMLElement | null = null;
  private renderToken = 0;
  private renderedFor: string | null = null;
  private syncLock = 0;
  private ink: InkHandle | null = null;
  // Live preview: wait for a short pause in typing, then render off the keystroke path.
  private schedulePreview = debounce(() => {
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
    if (ric) ric(() => void this.renderPreview(), { timeout: 600 });
    else void this.renderPreview();
  }, 320);

  constructor(tab: Tab) {
    this.tab = tab;
    this.el = h(`<div class="view note-view">
      <div class="note-slimhead"></div>
      <div class="note-body">
        <div class="editor-pane"><div class="page"><header class="note-head"></header><div class="editor-host"></div></div></div>
        <div class="preview-pane"><div class="page"><header class="note-head"></header><div class="preview-inner"></div></div></div>
      </div>
    </div>`);
    this.slim = this.el.querySelector(".note-slimhead")!;
    const heads = this.el.querySelectorAll<HTMLElement>(".note-head");
    this.headEdit = heads[0];
    this.head = heads[1];
    this.body = this.el.querySelector(".note-body")!;
    this.editorPane = this.el.querySelector(".editor-pane")!;
    this.editorHost = this.el.querySelector(".editor-host")!;
    this.previewPane = this.el.querySelector(".preview-pane")!;
    this.previewInner = this.el.querySelector(".preview-inner")!;
    this.previewPane.addEventListener("scroll", () => this.onPreviewScroll(), { passive: true });
    this.editorPane.addEventListener("scroll", () => this.onEditorPaneScroll(), { passive: true });
    this.updateHeader();
    this.ink = attachInk({
      pane: this.previewPane,
      root: () => this.previewRoot(),
      path: () => this.tab.path ?? "",
      mode: () => this.tab.mode,
      setMode: (m) => this.setMode(m),
      active: () => this.el.classList.contains("active"),
    });
    this.applyMode();
  }

  get path() {
    return this.tab.path!;
  }

  // ---------- header ----------
  /** Display title: frontmatter/heading title, else file name. */
  title(): string {
    const meta = state.byPath.get(this.path);
    return meta?.title || stem(this.path);
  }

  private headerHtml(): string {
    const parts = this.path.split("/");
    parts.pop();
    let acc = "";
    // Folder path as tappable segments: each one reveals that folder in the file tree.
    const crumbs = [
      `<button data-dir="" class="nh-root" title="Show the vault root in the file tree">${icon(parts.length ? "folderOpen" : "folder", 13)}<span>${esc(state.vault?.name ?? "Vault")}</span></button>`,
      ...parts.map((p) => {
        acc = acc ? `${acc}/${p}` : p;
        return `<button data-dir="${esc(acc)}" title="Show “${esc(acc)}” in the file tree">${esc(p)}</button>`;
      }),
    ].join(`<span class="sep">/</span>`);
    const meta = state.byPath.get(this.path);
    const fm = (meta?.frontmatter ?? {}) as Record<string, unknown>;
    const { words, minutes } = readingStats(this.tab.content);
    const tags = (meta?.tags ?? []).map((t) => `<button class="nh-tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join("");
    const source = typeof fm.source === "string" && fm.source.trim() ? `<span class="nh-source">${esc(fm.source.trim())}</span>` : "";
    const edited = meta?.mtime ? `Edited ${timeAgo(meta.mtime)}` : "";
    const statsTxt = [edited, `${words.toLocaleString()} words`, `${minutes} min read`].filter(Boolean).join(" · ");

    const rows: string[] = [];
    for (const [k, v] of Object.entries(fm)) {
      if (["title", "tags", "tag"].includes(k)) continue;
      rows.push(`<div class="k">${esc(k)}</div><div class="v">${fmtProp(v)}</div>`);
    }
    if (meta?.ctime) rows.push(`<div class="k">file created</div><div class="v">${esc(new Date(meta.ctime).toLocaleString())}</div>`);
    rows.push(`<div class="k">links</div><div class="v">${meta?.links.length ?? 0}</div>`);
    rows.push(`<div class="k">path</div><div class="v selectable">${esc(this.path)}</div>`);
    const open = state.prefs.propsOpen;
    return `
      <nav class="nh-path" aria-label="Folder">${crumbs}</nav>
      <h1 class="nh-title selectable">${esc(this.title())}</h1>
      <div class="nh-meta"><span class="nh-stats">${esc(statsTxt)}</span>${tags ? `<span class="nh-tags">${tags}</span>` : ""}${source}</div>
      <div class="nh-props ${open ? "open" : ""}">
        <button class="nh-props-toggle">${icon("chevron", 11, "bold")}<span>Properties</span></button>
        <div class="nh-props-body"><div class="nh-props-grid">${rows.join("")}</div></div>
      </div>`;
  }

  updateHeader() {
    const html = this.headerHtml();
    for (const head of [this.head, this.headEdit]) {
      head.innerHTML = html;
      head.querySelectorAll<HTMLElement>("[data-dir]").forEach((b) => (b.onclick = () => hooks.revealFolder(b.dataset.dir!)));
      head.querySelectorAll<HTMLElement>("[data-tag]").forEach((b) => (b.onclick = () => hooks.openTag(b.dataset.tag!)));
      head.querySelectorAll<HTMLElement>("[data-ext]").forEach(
        (a) =>
          (a.onclick = (e) => {
            e.preventDefault();
            void api.openExternal(a.dataset.ext!);
          })
      );
      head.querySelector<HTMLElement>(".nh-props-toggle")!.onclick = () => {
        state.prefs.propsOpen = !state.prefs.propsOpen;
        savePrefs();
        this.el.querySelectorAll(".nh-props").forEach((p) => p.classList.toggle("open", state.prefs.propsOpen));
      };
    }
    const parts = this.path.split("/");
    parts.pop();
    const { words } = readingStats(this.tab.content);
    let sacc = "";
    this.slim.innerHTML = `<span class="sh-path">${parts
      .map((p) => {
        sacc = sacc ? `${sacc}/${p}` : p;
        return `<button data-dir="${esc(sacc)}">${esc(p)}</button> / `;
      })
      .join("")}</span><span class="sh-title">${esc(this.title())}</span><span class="sh-meta">${words.toLocaleString()} words</span>`;
    this.slim.querySelectorAll<HTMLElement>("[data-dir]").forEach(
      (b) =>
        (b.onclick = (e) => {
          e.stopPropagation();
          hooks.revealFolder(b.dataset.dir!);
        })
    );
    this.hideDupTitle();
  }

  /** Hide the body's leading "# Title" when it repeats the header title. */
  private hideDupTitle() {
    const root = this.previewRoot();
    if (!root) return;
    root.querySelectorAll(".dup-title").forEach((e) => e.classList.remove("dup-title"));
    let first = root.firstElementChild as HTMLElement | null;
    while (first && (first.textContent ?? "").trim() === "" && !first.querySelector("img,svg,canvas")) first = first.nextElementSibling as HTMLElement | null;
    if (first && first.tagName === "H1" && (first.textContent ?? "").replace(/#$/, "").trim().toLowerCase() === this.title().trim().toLowerCase())
      first.classList.add("dup-title");
  }

  /** Play the soft "page enters" animation. */
  animateIn() {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    this.el.querySelectorAll<HTMLElement>(".page").forEach((p) =>
      p.animate(
        [
          { opacity: 0, transform: "translateY(6px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 240, easing: "cubic-bezier(.2,.8,.2,1)" }
      )
    );
  }

  // ---------- modes ----------
  setMode(mode: Mode) {
    if (this.tab.mode === mode) return;
    // Carry the reading position across modes.
    const line = this.currentLine();
    this.tab.mode = mode;
    this.applyMode();
    this.updateHeader();
    emit("tabs");
    requestAnimationFrame(() => {
      if (line != null) this.scrollToLine(line);
      if (mode !== "read") this.editor?.focus();
    });
  }

  private applyMode() {
    const m = this.tab.mode;
    this.body.className = `note-body mode-${m}`;
    this.el.dataset.mode = m;
    if (m !== "read") this.ensureEditor();
    this.ink?.modeChanged();
    this.editor?.setLivePreview?.(m === "edit");
    // Only render while visible: Mermaid/Chart.js measure their container.
    if (m !== "edit" && this.el.classList.contains("active")) {
      if (this.renderedFor !== this.tab.content) void this.renderPreview();
    }
  }

  private ensureEditor() {
    if (this.editor || !this.tab.loaded) return;
    this.editor = createEditor({
      parent: this.editorHost,
      doc: this.tab.content,
      theme: state.theme,
      onChange: (doc) => {
        hooks.onChange(this.tab, doc);
        if (this.tab.mode === "split") this.schedulePreview();
        this.updateStatsLazy();
      },
      onSave: () => void hooks.save(this.tab),
      onScroll: (top) => this.onEditorScroll(top),
      completions: {
        notes: () => state.index.map((n) => ({ path: n.path, title: n.title })),
        tags: () => state.tags.map((t) => t.tag),
      },
      onOpenLink: (target) => {
        const p = resolveLinkSync(target, this.path);
        hooks.openNote(p ?? (/\.md$/i.test(target) ? target : `${target}.md`), true);
      },
      onOpenUrl: (url) => {
        if (/^[a-z][\w+.-]*:/i.test(url)) return void api.openExternal(url).catch(() => {});
        const clean = decodeURI(url.split("#")[0]);
        if (!clean) return;
        const rel = normPath(`${dirOf(this.path)}/${clean}`);
        if (/\.md$/i.test(rel)) hooks.openNote(rel, true);
        else void api.openExternal(rel).catch(() => {});
      },
      livePreview: this.tab.mode === "edit",
      live: {
        render: (src) => renderMarkdown(src, this.ctx()),
        tex: (src, display) => renderTex(src, display),
        imageUrl: (src) => {
          if (/^(https?:|data:|blob:)/i.test(src) || !state.vault) return src;
          const rel = normPath(src.startsWith("/") ? src : `${dirOf(this.path)}/${safeDecodeURI(src)}`);
          try {
            return api.fileUrl(`${state.vault.root.replace(/\/+$/, "")}/${rel}`);
          } catch {
            return src;
          }
        },
        theme: () => state.theme,
      },
      pickImage: () => this.pickImage(),
    });
  }

  /** Web: upload an image into the vault's attachments folder and return its path relative to this note. */
  private async pickImageWeb(): Promise<string | null> {
    const file = await new Promise<File | null>((resolve) => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = "image/*";
      inp.onchange = () => resolve(inp.files?.[0] ?? null);
      inp.click();
    });
    if (!file) return null;
    try {
      const { webExtras } = await import("../backend/web");
      return relPath(dirOf(this.path), await webExtras.addAttachment(file));
    } catch (e) {
      toast("Could not add image", { kind: "error", detail: String(e) });
      return null;
    }
  }

  /** Pick an image inside the vault and return its path relative to this note. Never copies files. */
  private async pickImage(): Promise<string | null> {
    const root = state.vault?.root?.replace(/\/+$/, "");
    if (!root) return null;
    if (isWeb) return this.pickImageWeb();
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const file = await open({
        multiple: false,
        directory: false,
        defaultPath: root,
        title: "Insert image from your vault",
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"] }],
      });
      if (typeof file !== "string" || !file) return null;
      if (!file.startsWith(root + "/")) {
        toast("That image is outside your vault", { kind: "warn", detail: "Move it into the vault folder first, then insert it." });
        return null;
      }
      return relPath(dirOf(this.path), file.slice(root.length + 1));
    } catch (e) {
      toast("Image picker failed", { kind: "error", detail: String(e) });
      return null;
    }
  }

  private updateStatsLazy = debounce(() => {
    const { words, minutes } = readingStats(this.tab.content);
    const meta = state.byPath.get(this.path);
    const txt = [meta?.mtime ? `Edited ${timeAgo(meta.mtime)}` : "", `${words.toLocaleString()} words`, `${minutes} min read`].filter(Boolean).join(" · ");
    this.el.querySelectorAll(".nh-stats").forEach((e) => (e.textContent = txt));
    const sm = this.slim.querySelector(".sh-meta");
    if (sm) sm.textContent = `${words.toLocaleString()} words`;
    emit("stats");
  }, 300);

  // ---------- preview ----------
  private ctx(): RenderCtx {
    return {
      notePath: this.path,
      vaultRoot: state.vault?.root ?? "",
      theme: state.theme,
      resolveLink: (t) => resolveLinkSync(t, this.path),
      onOpenNote: (p, newTab) => hooks.openNote(p, newTab),
      onOpenTag: (t) => hooks.openTag(t),
      onToggleTask: (line, checked) => this.toggleTask(line, checked),
    };
  }

  async renderPreview() {
    if (!this.tab.loaded) return;
    const src = this.tab.content;
    const token = ++this.renderToken;
    const scroll = this.previewPane.scrollTop;
    try {
      const prevRoot = this.previewRoot();
      const out = await renderMarkdown(src, this.ctx(), prevRoot);
      if (token !== this.renderToken) return;
      if (prevRoot && prevRoot.dataset.theme === out.dataset.theme) {
        // Patch only the blocks that changed: no full re-layout, no flicker, scroll stays put.
        const removed = morphChildren(prevRoot, out);
        removed.forEach((n) => n instanceof HTMLElement && destroyCharts(n));
      } else {
        this.previewInner.replaceChildren(out);
        if (prevRoot) destroyCharts(prevRoot);
      }
      this.renderedFor = src;
      this.hideDupTitle();
      this.previewPane.scrollTop = scroll;
      emit("rendered", this.tab.id);
      this.ink?.relayout();
    } catch (e) {
      console.error(e);
      if (token !== this.renderToken) return;
      this.previewInner.innerHTML = `<div class="render-error">Render failed:\n${esc(String(e))}</div>`;
    }
  }

  previewRoot(): HTMLElement | null {
    return this.previewInner.firstElementChild as HTMLElement | null;
  }

  private toggleTask(line: number, checked: boolean) {
    const lines = this.tab.content.split("\n");
    if (line < 0 || line >= lines.length) return;
    lines[line] = lines[line].replace(/\[( |x|X)\]/, checked ? "[x]" : "[ ]");
    const doc = lines.join("\n");
    this.editor?.setDoc(doc, true);
    hooks.onChange(this.tab, doc);
    void hooks.save(this.tab);
    // The renderer flips the checkbox itself; keep our cache in sync without a full re-render.
    this.renderedFor = doc;
  }

  // ---------- scroll sync ----------
  private lineEls(): HTMLElement[] {
    return Array.from(this.previewInner.querySelectorAll<HTMLElement>("[data-source-line]")).filter(
      (e) => e.dataset.sourceLine !== ""
    );
  }

  private onEditorScroll(topLine1: number) {
    if (this.tab.mode !== "split" || Date.now() < this.syncLock) return;
    const target = topLine1 - 1;
    let best: HTMLElement | null = null;
    for (const e of this.lineEls()) {
      if (Number(e.dataset.sourceLine) <= target) best = e;
      else break;
    }
    this.syncLock = Date.now() + 120;
    const base = this.previewPane.getBoundingClientRect().top;
    this.previewPane.scrollTop = best ? this.previewPane.scrollTop + best.getBoundingClientRect().top - base - 12 : 0;
  }

  /** In edit mode the whole page (header + editor) scrolls in .editor-pane. */
  private onEditorPaneScroll() {
    this.el.classList.toggle("scrolled", this.editorPane.scrollTop > 8);
  }

  private cmView(): EditorView | null {
    const dom = this.editorHost.querySelector<HTMLElement>(".cm-editor");
    return dom ? EditorView.findFromDOM(dom) : null;
  }

  private onPreviewScroll() {
    this.el.classList.toggle("scrolled", this.previewPane.scrollTop > 8);
    if (this.tab.mode !== "split" || Date.now() < this.syncLock) return;
    const line = this.previewTopLine();
    if (line == null) return;
    this.syncLock = Date.now() + 120;
    this.editor?.scrollToLine(line + 1);
  }

  private previewTopLine(): number | null {
    const base = this.previewPane.getBoundingClientRect().top;
    for (const e of this.lineEls()) {
      if (e.getBoundingClientRect().bottom > base + 4) return Number(e.dataset.sourceLine);
    }
    return null;
  }

  /** Approximate 0-based source line at the top of whatever is visible. */
  currentLine(): number | null {
    if (this.tab.mode === "edit") {
      const v = this.cmView();
      if (!v) return null;
      const hostTop = this.editorHost.getBoundingClientRect().top - this.editorPane.getBoundingClientRect().top + this.editorPane.scrollTop;
      const y = this.editorPane.scrollTop - hostTop;
      if (y <= 0) return 0;
      return v.state.doc.lineAt(v.lineBlockAtHeight(y).from).number - 1;
    }
    return this.previewTopLine();
  }

  /** Scroll to a 0-based source line in every visible pane. */
  scrollToLine(line: number) {
    if (this.tab.mode === "edit") {
      const v = this.cmView();
      if (v) {
        const ln = v.state.doc.line(Math.min(Math.max(line + 1, 1), v.state.doc.lines));
        const block = v.lineBlockAt(ln.from);
        const hostTop = this.editorHost.getBoundingClientRect().top - this.editorPane.getBoundingClientRect().top + this.editorPane.scrollTop;
        this.editorPane.scrollTo({ top: hostTop + block.top - 24, behavior: "smooth" });
        return;
      }
    }
    if (this.tab.mode !== "read") this.editor?.scrollToLine(line + 1);
    if (this.tab.mode !== "edit") {
      let best: HTMLElement | null = null;
      for (const e of this.lineEls()) {
        if (Number(e.dataset.sourceLine) <= line) best = e;
        else break;
      }
      this.syncLock = Date.now() + 200;
      const base = this.previewPane.getBoundingClientRect().top;
      if (best) {
        this.previewPane.scrollTo({ top: this.previewPane.scrollTop + best.getBoundingClientRect().top - base - 16, behavior: "smooth" });
        best.animate?.([{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "transparent" }], { duration: 900 });
      } else this.previewPane.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  // ---------- conflict banner ----------
  setConflict(on: boolean) {
    this.tab.conflict = on;
    if (on && !this.banner) {
      this.banner = h(`<div class="conflict">${icon("alert", 16)}<span class="grow">This note changed on disk while you were editing.</span>
        <button class="btn sm" data-a="mine">Keep mine</button><button class="btn sm primary" data-a="disk">Load disk version</button></div>`);
      this.banner.querySelector<HTMLElement>('[data-a="mine"]')!.onclick = () => hooks.resolveConflict(this.tab, true);
      this.banner.querySelector<HTMLElement>('[data-a="disk"]')!.onclick = () => hooks.resolveConflict(this.tab, false);
      this.slim.after(this.banner);
    } else if (!on && this.banner) {
      this.banner.remove();
      this.banner = null;
    }
  }

  // ---------- lifecycle ----------
  /** Called once content has been loaded from disk. */
  loaded() {
    this.applyMode();
    this.updateHeader();
    this.animateIn();
  }

  reload() {
    if (this.editor) this.editor.setDoc(this.tab.content, true);
    if (this.tab.mode !== "edit" && this.el.classList.contains("active")) void this.renderPreview();
    else this.renderedFor = null;
    this.updateHeader();
  }

  insertAtCursor(text: string) {
    if (this.tab.mode === "read") this.setMode("edit");
    this.editor?.insertAtCursor(text);
  }

  focusEditor() {
    this.editor?.focus();
  }

  show() {
    const was = this.el.classList.contains("active");
    this.el.classList.add("active");
    if (this.tab.mode !== "edit" && this.renderedFor !== this.tab.content) void this.renderPreview();
    if (!was) this.animateIn();
    this.ink?.shown();
  }
  hide() {
    this.el.classList.remove("active");
    this.ink?.hidden();
  }
  setTheme(t: "dark" | "light") {
    this.editor?.setTheme(t);
    const root = this.previewRoot();
    if (root) void rerenderTheme(root, t).catch(() => this.renderPreview());
  }
  destroy() {
    this.schedulePreview.cancel();
    this.ink?.destroy();
    this.editor?.destroy();
    this.el.remove();
  }
}

export class GraphView implements View {
  el: HTMLElement;
  tab: Tab;
  graph: GraphHandle | null = null;
  private dead = false;

  constructor(tab: Tab) {
    this.tab = tab;
    this.el = h(`<div class="view graph-view-wrap"><div class="graph-view"></div></div>`);
    const host = this.el.querySelector<HTMLElement>(".graph-view")!;
    // d3-force + the graph canvas load on first use, not at startup.
    void import("../graph").then(({ mountGraph }) => {
      if (this.dead) return;
      this.graph = mountGraph(host, {
        getGraph: () => api.graph(),
        theme: state.theme,
        currentPath: state.recent[0] ?? null,
        onOpen: (p) => hooks.openNote(p, false),
      });
    });
  }
  show() {
    this.el.classList.add("active");
  }
  hide() {
    this.el.classList.remove("active");
  }
  setTheme(t: "dark" | "light") {
    this.graph?.setTheme(t);
  }
  reload() {
    void this.graph?.refresh();
  }
  updateHeader() {}
  destroy() {
    this.dead = true;
    this.graph?.destroy();
    this.el.remove();
  }
}

// ---------- path helpers (vault-relative, "/" separated) ----------
function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}
function normPath(p: string): string {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}
function relPath(fromDir: string, to: string): string {
  const a = fromDir ? fromDir.split("/") : [];
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill(".."), ...b.slice(i)].join("/");
}
function safeDecodeURI(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}
