// mymind app shell entry point.
import { openVaultManager } from "./ui/vaults";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles.css";
import { api, count, isWeb } from "./api";
import {
  copyMarkdown,
  currentDir,
  copyPath,
  dailyNote,
  deletePath,
  exportHtml,
  moveDialog,
  newFolder,
  newNote,
  pasteFromAI,
  pickVaultFolder,
  exportVaultZip,
  refreshAll,
  reveal,
  toggleTheme,
} from "./ui/actions";
import { commandPalette, quickOpen, setShellHooks } from "./ui/commands";
import { openConnectAI, openSettings } from "./ui/connect";
import { esc, h, icon, loadIcons, logo } from "./ui/icons";
import { closeMenu, showMenu } from "./ui/menu";
import { isModalOpen } from "./ui/modal";
import { closePalette, isPaletteOpen } from "./ui/palette";
import { initPanels } from "./ui/panels";
import { focusSearch, initSearch } from "./ui/search";
import { activeTab, debounce, isOwnWrite, loadRecent, loadSession, on, savePrefs, state, type LeftPane, type Mode } from "./ui/state";
import { initTags, selectTag } from "./ui/tags";
import {
  activeNoteView,
  closeTab,
  cycleTab,
  handleDiskChanges,
  initTabs,
  openGraph,
  restoreTabs,
  saveAll,
  saveTab,
  setActiveMode,
} from "./ui/tabs";
import { toast } from "./ui/toast";
import { collapseAll, expandAll, initTree, render as renderTree, revealInTree, startRename } from "./ui/tree";
import { applyViewPrefs, cycleWidth, WIDTH_LABEL, zoomIn, zoomOut, zoomReset } from "./ui/viewprefs";
import { initWelcome } from "./ui/welcome";
import { initSync } from "./ui/sync";
import { initMobile } from "./ui/mobile";
import { featureNoteMenu, handleFeatureKey, initFeatures } from "./features";

async function start() {
  await loadIcons();
  applyViewPrefs();
  buildShell();
  count.start();
}

function buildShell() {
  // ---------------------------------------------------------------- layout
  const app = document.getElementById("app")!;
  app.innerHTML = `
  <div class="workspace">
    <aside class="sidebar">
      <div class="sb-inner">
        <div class="sb-top">
          <button class="vault-switch" data-tip="Switch vault">${logo(20)}<span class="name">Vault</span><span class="live-dot"></span>${icon("chevronDown", 11, "bold")}</button>
          <button class="icon-btn sm" data-act="toggle-sb" data-tip="Hide sidebar" data-key="Ctrl B">${icon("sidebar", 17)}</button>
        </div>
        <button class="sb-search" data-act="quick">${icon("search", 15)}<span>Quick open</span><kbd>Ctrl P</kbd></button>
        <nav class="sb-nav">
          <button data-nav="daily">${icon("calendar", 16)}<span>Today</span><kbd>Ctrl D</kbd></button>
          <button data-nav="graph">${icon("graph", 16)}<span>Graph</span><kbd>Ctrl G</kbd></button>
          <button data-nav="tags">${icon("hash", 16)}<span>Tags</span></button>
          <button data-nav="search">${icon("text", 16)}<span>Search in notes</span><kbd>Ctrl ⇧ F</kbd></button>
        </nav>
        <div class="sb-panes">
          <section class="pane" data-pane="files">
            <div class="sb-caption"><span>Notes</span>
              <button class="icon-btn xs" data-tact="note" data-tip="New note" data-key="Ctrl N">${icon("plus", 14)}</button>
              <button class="icon-btn xs" data-tact="folder" data-tip="New folder">${icon("folderPlus", 15)}</button>
              <button class="icon-btn xs" data-tact="more" data-tip="More">${icon("more", 15, "bold")}</button>
            </div>
            <div class="pane-body tree-host"></div>
          </section>
          <section class="pane" data-pane="search">
            <div class="pane-head"><button class="icon-btn xs" data-back>${icon("arrowLeft", 14)}</button><span>Search</span></div>
            <div class="search-host"></div>
          </section>
          <section class="pane" data-pane="tags">
            <div class="pane-head"><button class="icon-btn xs" data-back>${icon("arrowLeft", 14)}</button><span>Tags</span></div>
            <div class="pane-body tags-host"></div>
          </section>
        </div>
        <div class="sb-bottom">
          <button class="icon-btn sm" data-sync-ind data-tip="Sync">${icon("cloudSlash", 16)}</button>
          <button class="icon-btn sm" data-act="ai" data-tip="Connect AI">${icon("sparkles", 16)}</button>
          <button class="icon-btn sm" data-act="paste" data-tip="Paste note from AI" data-key="Ctrl ⇧ V">${icon("clipboard", 16)}</button>
          <span class="grow"></span>
          <button class="icon-btn sm" data-act="theme" data-tip="Toggle theme">${icon(state.theme === "dark" ? "sun" : "moon", 16)}</button>
          <button class="icon-btn sm" data-act="settings" data-tip="Settings" data-key="Ctrl ,">${icon("settings", 16)}</button>
        </div>
      </div>
    </aside>
    <div class="resizer" data-resize="left"></div>
    <main class="main">
      <div class="topbar">
        <button class="icon-btn sm sb-open" data-act="toggle-sb" data-tip="Show sidebar" data-key="Ctrl B">${icon("sidebar", 17)}</button>
        <div class="tabs"><div class="tabs-actions"><button class="icon-btn xs" data-act="quick" data-tip="Open a note" data-key="Ctrl P">${icon("plus", 14)}</button></div></div>
        <div class="top-actions">
          <button class="icon-btn sm" data-act="right" data-tip="Outline & backlinks" data-key="Ctrl ⇧ B">${icon("panelRight", 17)}</button>
          <button class="icon-btn sm" data-act="note-menu" data-tip="Note actions">${icon("more", 17, "bold")}</button>
        </div>
      </div>
      <div class="views"><div class="welcome"></div></div>
      <div class="dock" role="toolbar">
        <div class="dock-seg">
          <span class="dock-ind"></span>
          <button data-mode="read" data-tip="Read" data-key="Ctrl E">${icon("book", 16)}</button>
          <button data-mode="edit" data-tip="Edit" data-key="Ctrl E">${icon("pencil", 16)}</button>
          <button data-mode="split" data-tip="Split" data-key="Ctrl \\">${icon("columns", 16)}</button>
        </div>
        <span class="dock-div"></span>
        <button data-dock="zout" data-tip="Zoom out" data-key="Ctrl −">${icon("zoomOut", 16)}</button>
        <button class="dock-zoom" data-dock="zreset" data-tip="Reset zoom" data-key="Ctrl 0">100%</button>
        <button data-dock="zin" data-tip="Zoom in" data-key="Ctrl +">${icon("zoomIn", 16)}</button>
        <span class="dock-div"></span>
        <button data-dock="width" data-tip="Page width" data-key="Ctrl ⇧ W">${icon("width", 16)}</button>
        <button data-dock="outline" data-tip="Outline & backlinks" data-key="Ctrl ⇧ B">${icon("panelRight", 16)}</button>
      </div>
      <aside class="rpanel"></aside>
    </main>
  </div>`;

  const sidebar = app.querySelector<HTMLElement>(".sidebar")!;
  const rpanel = app.querySelector<HTMLElement>(".rpanel")!;
  const dock = app.querySelector<HTMLElement>(".dock")!;
  const main = app.querySelector<HTMLElement>(".main")!;

  // ---------------------------------------------------------------- sidebar panes
  function showPane(p: LeftPane, reveal = true) {
    state.prefs.leftPane = p;
    if (reveal && state.prefs.sidebarCollapsed) setSidebarCollapsed(false);
    app.querySelectorAll<HTMLElement>(".pane").forEach((el) => el.classList.toggle("active", el.dataset.pane === p));
    app.querySelectorAll<HTMLElement>(".sb-nav [data-nav]").forEach((el) => el.classList.toggle("active", el.dataset.nav === p));
    savePrefs();
  }
  app.querySelectorAll<HTMLElement>("[data-back]").forEach((b) => (b.onclick = () => showPane("files")));

  function setSidebarCollapsed(c: boolean) {
    state.prefs.sidebarCollapsed = c;
    document.body.classList.toggle("sb-collapsed", c);
    savePrefs();
  }
  function toggleSidebar() {
    setSidebarCollapsed(!state.prefs.sidebarCollapsed);
  }

  function applyRight() {
    rpanel.classList.toggle("open", state.prefs.rightOpen);
    app.querySelectorAll('[data-act="right"], [data-dock="outline"]').forEach((b) => b.classList.toggle("on", state.prefs.rightOpen));
  }
  function setRight(open: boolean) {
    state.prefs.rightOpen = open;
    savePrefs();
    applyRight();
  }
  const toggleRight = () => setRight(!state.prefs.rightOpen);
  document.addEventListener("mymind:right", (e) => setRight(!!(e as CustomEvent).detail));

  const setSbWidth = (w: number) => document.documentElement.style.setProperty("--sbw", `${w}px`);
  setSbWidth(state.prefs.sidebarWidth);
  setSidebarCollapsed(state.prefs.sidebarCollapsed);
  applyRight();
  // Enable layout transitions only after the first paint (no animation on boot).
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add("ready")));

  // sidebar resizer
  const resizer = app.querySelector<HTMLElement>(".resizer")!;
  resizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebar.offsetWidth;
    resizer.classList.add("dragging");
    document.body.classList.add("resizing");
    const move = (ev: MouseEvent) => {
      const w = Math.max(200, Math.min(420, startW + ev.clientX - startX));
      state.prefs.sidebarWidth = w;
      setSbWidth(w);
    };
    const up = () => {
      resizer.classList.remove("dragging");
      document.body.classList.remove("resizing");
      savePrefs();
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
  resizer.addEventListener("dblclick", () => {
    state.prefs.sidebarWidth = 248;
    setSbWidth(248);
    savePrefs();
  });

  // nav rows
  app.querySelectorAll<HTMLElement>(".sb-nav [data-nav]").forEach((b) => {
    b.onclick = () => {
      const n = b.dataset.nav!;
      if (n === "daily") return void dailyNote();
      if (n === "graph") return openGraph();
      const p = n as LeftPane;
      if (state.prefs.leftPane === p) showPane("files");
      else {
        showPane(p);
        if (p === "search") focusSearch();
      }
    };
  });

  // generic actions
  const themeBtn = app.querySelector<HTMLElement>('[data-act="theme"]')!;
  on("theme", () => (themeBtn.innerHTML = icon(state.theme === "dark" ? "sun" : "moon", 16)));
  const run: Record<string, (el: HTMLElement) => void> = {
    "toggle-sb": toggleSidebar,
    quick: () => quickOpen(),
    ai: () => void openConnectAI(),
    paste: () => void pasteFromAI(),
    theme: toggleTheme,
    settings: openSettings,
    right: toggleRight,
    "note-menu": (el) => noteMenu(el),
  };
  app.querySelectorAll<HTMLElement>("[data-act]").forEach((b) => {
    const f = run[b.dataset.act!];
    if (f) b.addEventListener("click", () => f(b));
  });

  function noteMenu(anchor: HTMLElement) {
    const t = activeTab();
    const r = anchor.getBoundingClientRect();
    const p = t?.path;
    showMenu(r.right - 220, r.bottom + 6, [
      ...(p
        ? [
            { label: "Rename", icon: "edit", hint: "F2", run: () => startRename(p) },
            { label: "Move to…", icon: "move", run: () => moveDialog(p) },
            { label: "New folder here", icon: "folderPlus", run: () => void newFolder(currentDir()) },
            { label: "Copy as Markdown", icon: "copy", run: () => void copyMarkdown() },
            { label: "Copy path", icon: "link", run: () => void copyPath(p) },
            { label: "Export as HTML", icon: "download", run: () => void exportHtml() },
            { sep: true as const },
            ...featureNoteMenu(p),
            ...(isWeb ? [] : [{ label: "Reveal in file manager", icon: "external", run: () => void reveal(p) }]),
            { sep: true as const },
            { label: "Delete", icon: "trash", danger: true, run: () => void deletePath(p) },
          ]
        : [{ label: "New note", icon: "notePlus", hint: "Ctrl N", run: () => void newNote() }]),
    ]);
  }

  // NOTES section header
  app.querySelectorAll<HTMLElement>("[data-tact]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      if (b.dataset.tact === "note") return void newNote("");
      if (b.dataset.tact === "folder") return void newFolder("");
      const r = b.getBoundingClientRect();
      const here = currentDir();
      showMenu(r.left, r.bottom + 6, [
        { label: "New note", icon: "notePlus", hint: "Ctrl N", run: () => void newNote("") },
        { label: "New folder", icon: "folderPlus", run: () => void newFolder("") },
        ...(here ? [{ label: `New folder in “${here.split("/").pop()}”`, icon: "folderPlus", run: () => void newFolder(here) }] : []),
        { label: "Paste note from AI", icon: "clipboard", hint: "Ctrl ⇧ V", run: () => void pasteFromAI() },
        { sep: true },
        { header: "Sort by" },
        { label: "Name", icon: state.prefs.sort === "name" ? "check" : undefined, run: () => setSort("name") },
        { label: "Last modified", icon: state.prefs.sort === "modified" ? "check" : undefined, run: () => setSort("modified") },
        {
          label: "Folders first",
          icon: state.prefs.foldersFirst !== false ? "check" : undefined,
          run: () => {
            state.prefs.foldersFirst = state.prefs.foldersFirst === false;
            savePrefs();
            renderTree();
          },
        },
        { sep: true },
        { label: "Expand all folders", icon: "folderOpen", run: () => expandAll() },
        { label: "Collapse all folders", icon: "folder", run: collapseAll },
      ]);
    };
  });
  function setSort(s: "name" | "modified") {
    state.prefs.sort = s;
    savePrefs();
    renderTree();
  }

  // vault switcher
  const vaultBtn = app.querySelector<HTMLElement>(".vault-switch")!;
  vaultBtn.onclick = () => {
    const r = vaultBtn.getBoundingClientRect();
    const recent = (state.vault?.recent ?? []).filter((p) => p !== state.vault?.root);
    showMenu(r.left, r.bottom + 6, [
      { header: state.vault?.root ?? "Vault" },
      ...(isWeb
        ? [{ label: "Export vault (.zip)", icon: "download", run: () => void exportVaultZip() }]
        : [{ label: "Reveal vault folder", icon: "external", run: () => void api.openExternal("") }]),
      ...(recent.length ? [{ sep: true as const }, { header: "Recent vaults" }] : []),
      ...recent.slice(0, 6).map((p) => ({
        label: p.split("/").pop() || p,
        hint: p.length > 28 ? "…" + p.slice(-26) : p,
        icon: "archive",
        run: () => void import("./ui/actions").then((m) => m.openVaultAt(p)),
      })),
      { sep: true },
      { label: "Manage vaults…", icon: "vault", run: openVaultManager },
    ]);
  };
  function renderVaultName() {
    vaultBtn.querySelector(".name")!.textContent = state.vault?.name ?? "Vault";
  }
  on("vault", renderVaultName);

  // ---------------------------------------------------------------- dock
  const ind = dock.querySelector<HTMLElement>(".dock-ind")!;
  const zoomLbl = dock.querySelector<HTMLElement>(".dock-zoom")!;
  function renderDock() {
    const t = activeTab();
    const m: Mode | null = t?.kind === "note" ? t.mode : null;
    const seg = dock.querySelector<HTMLElement>(".dock-seg")!;
    const btns = Array.from(seg.querySelectorAll<HTMLElement>("[data-mode]"));
    btns.forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
    const on = btns.find((b) => b.dataset.mode === m);
    if (on) {
      ind.style.opacity = "1";
      ind.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
      ind.style.width = `${on.offsetWidth}px`;
      ind.style.height = `${on.offsetHeight}px`;
    } else ind.style.opacity = "0";
    zoomLbl.textContent = `${Math.round(state.prefs.zoom * 100)}%`;
    dock.querySelector<HTMLElement>('[data-dock="width"]')!.dataset.tip = WIDTH_LABEL[state.prefs.width];
  }
  dock.querySelectorAll<HTMLElement>("[data-mode]").forEach((b) => (b.onclick = () => {
    const v = activeNoteView();
    if (v) {
      v.setMode(b.dataset.mode as Mode);
      renderDock();
    }
  }));
  const dockRun: Record<string, () => void> = { zin: zoomIn, zout: zoomOut, zreset: zoomReset, width: cycleWidth, outline: toggleRight };
  dock.querySelectorAll<HTMLElement>("[data-dock]").forEach((b) => (b.onclick = () => dockRun[b.dataset.dock!]?.()));
  on("active", renderDock);
  on("tabs", renderDock);
  on("viewprefs", renderDock);
  requestAnimationFrame(renderDock);
  // Touch / phone layouts resize the dock buttons (and rotation reflows it): keep the indicator glued on.
  new ResizeObserver(() => renderDock()).observe(dock.querySelector(".dock-seg")!);

  // Dock fades back when you're reading or typing, and wakes on mouse movement.
  let idleTimer: number | undefined;
  const wake = () => {
    dock.classList.remove("idle");
    clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      if (!dock.matches(":hover")) dock.classList.add("idle");
    }, 2500);
  };
  main.addEventListener("mousemove", wake, { passive: true });
  main.addEventListener(
    "keydown",
    (e) => {
      if ((e.target as HTMLElement).closest?.(".cm-editor") && !e.ctrlKey && !e.metaKey) {
        clearTimeout(idleTimer);
        dock.classList.add("idle");
      }
    },
    true
  );
  wake();

  // ---------------------------------------------------------------- tooltips
  const tip = h(`<div class="tooltip" role="tooltip"></div>`);
  document.body.appendChild(tip);
  let tipTimer: number | undefined;
  let tipFor: HTMLElement | null = null;
  const hideTip = () => {
    clearTimeout(tipTimer);
    tip.classList.remove("show");
    tipFor = null;
  };
  document.addEventListener("mouseover", (e) => {
    const el = (e.target as HTMLElement).closest?.<HTMLElement>("[data-tip]");
    if (el === tipFor) return;
    hideTip();
    if (!el) return;
    tipFor = el;
    tipTimer = window.setTimeout(() => {
      if (!el.isConnected) return;
      tip.innerHTML = `${esc(el.dataset.tip!)}${el.dataset.key ? `<kbd>${esc(el.dataset.key)}</kbd>` : ""}`;
      const r = el.getBoundingClientRect();
      tip.style.left = "0px";
      tip.style.top = "0px";
      tip.classList.add("measure");
      const tr = tip.getBoundingClientRect();
      tip.classList.remove("measure");
      const below = r.bottom + tr.height + 10 < window.innerHeight && !el.closest(".dock, .sb-bottom");
      const x = Math.max(8, Math.min(window.innerWidth - tr.width - 8, r.left + r.width / 2 - tr.width / 2));
      const y = below ? r.bottom + 8 : r.top - tr.height - 8;
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
      tip.dataset.side = below ? "below" : "above";
      tip.classList.add("show");
    }, 450);
  });
  document.addEventListener("mousedown", hideTip, true);
  document.addEventListener("keydown", hideTip, true);

  // ---------------------------------------------------------------- modules
  initTree(app.querySelector<HTMLElement>(".tree-host")!);
  initSearch(app.querySelector<HTMLElement>(".search-host")!);
  initTags(app.querySelector<HTMLElement>(".tags-host")!);
  initPanels(rpanel);
  void initSync(app.querySelector<HTMLElement>("[data-sync-ind]")!);
  initMobile();
  initFeatures(app);
  const welcomeEl = app.querySelector<HTMLElement>(".welcome")!;
  initTabs(app.querySelector<HTMLElement>(".tabs")!, app.querySelector<HTMLElement>(".views")!, welcomeEl, {
    openTag: (tag) => {
      showPane("tags");
      selectTag(tag);
    },
    revealFolder: (dir) => {
      showPane("files");
      revealInTree(dir);
    },
  });
  initWelcome(welcomeEl, {
    newNote: () => void newNote(""),
    daily: () => void dailyNote(),
    quickOpen,
    graph: openGraph,
    connect: () => void openConnectAI(),
  });
  setShellHooks({
    toggleSidebar,
    toggleRight,
    showPane,
    focusSearch: () => {
      showPane("search");
      focusSearch();
    },
  });
  document.addEventListener("mymind:palette", () => commandPalette());
  document.addEventListener("mymind:pane", (e) => showPane((e as CustomEvent).detail));
  showPane(state.prefs.leftPane, false);

  // ---------------------------------------------------------------- keyboard
  const inEditor = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.(".cm-editor");
  const inField = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.("input, textarea");

  window.addEventListener(
    "keydown",
    (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (isModalOpen()) return;
      if (isPaletteOpen()) {
        if (mod && (k === "k" || k === "p")) {
          e.preventDefault();
          closePalette();
          k === "k" ? commandPalette() : quickOpen();
        }
        return;
      }
      if (handleFeatureKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      let handled = true;
      if (mod && !e.altKey && (k === "=" || k === "+")) zoomIn();
      else if (mod && !e.altKey && (k === "-" || k === "_")) zoomOut();
      else if (mod && !e.altKey && k === "0") zoomReset();
      else if (mod && e.shiftKey && k === "f") {
        showPane("search");
        focusSearch();
      } else if (mod && e.shiftKey && k === "b") toggleRight();
      else if (mod && e.shiftKey && k === "w") cycleWidth();
      else if (mod && e.shiftKey && k === "v" && !inEditor(e.target) && !inField(e.target)) void pasteFromAI();
      else if (mod && e.key === "Tab") cycleTab(e.shiftKey ? -1 : 1);
      else if (mod && !e.shiftKey && !e.altKey) {
        switch (k) {
          case "k":
            commandPalette();
            break;
          case "p":
          case "o":
            quickOpen();
            break;
          case "n":
            void newNote();
            break;
          case "d":
            void dailyNote();
            break;
          case "g":
            openGraph();
            break;
          case "e":
            setActiveMode("toggle");
            renderDock();
            break;
          case "\\":
            setActiveMode("split");
            renderDock();
            break;
          case "w":
            if (state.activeId) void closeTab(state.activeId);
            break;
          case "s":
            void saveTab(activeTab());
            break;
          case ",":
            openSettings();
            break;
          case "b":
            // Inside the editor Ctrl+B is bold; elsewhere it toggles the sidebar.
            if (inEditor(e.target)) handled = false;
            else toggleSidebar();
            break;
          default:
            handled = false;
        }
      } else if (e.key === "F2" && !inEditor(e.target) && !inField(e.target)) {
        const p = activeTab()?.path;
        if (p) {
          showPane("files");
          startRename(p);
        }
      } else if (e.key === "Escape") {
        closeMenu();
        if (state.prefs.rightOpen && !inEditor(e.target)) setRight(false);
        else handled = false;
      } else handled = false;
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  // Ctrl + mouse wheel zooms the page content.
  main.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.deltaY < 0 ? zoomIn() : zoomOut();
    },
    { passive: false }
  );

  // Disable the browser context menu except on text fields, the editor and rendered notes.
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, .cm-editor, .md-body, .selectable")) return;
    e.preventDefault();
  });

  // Save on blur and before unload.
  window.addEventListener("blur", () => void saveAll());
  window.addEventListener("beforeunload", () => void saveAll());

  // ---------------------------------------------------------------- live reload
  const liveDot = app.querySelector<HTMLElement>(".live-dot")!;
  const refreshDebounced = debounce(() => void refreshAll(), 150);
  on("refresh", () => void refreshAll());
  const refreshLazy = debounce(() => void refreshAll(), 1500);
  on("refresh-lazy", refreshLazy);

  // ---------------------------------------------------------------- boot
  void (async () => {
    try {
      state.vault = await api.getVault();
    } catch (e) {
      toast("Could not open vault", { kind: "error", detail: String(e), ms: 10000 });
      return;
    }
    loadRecent();
    renderVaultName();
    await refreshAll();
    await restoreTabs(loadSession());
    renderDock();
    await api.onVaultChanged((paths) => {
      // Our own autosaves echo back from the watcher: the index entry was already updated from
      // writeNote's result, so skip the full refresh and keep typing smooth.
      if (paths.every((p) => isOwnWrite(p))) return;
      liveDot.classList.remove("pulse");
      void liveDot.offsetWidth;
      liveDot.classList.add("pulse");
      refreshDebounced();
      // Wait a beat so the index refresh lands first (titles in toasts).
      setTimeout(() => void handleDiskChanges(paths), 200);
    });
  })();

  // Expose for debugging in devtools.
  (window as unknown as { mymind: unknown }).mymind = { state, esc };
}

void start();
