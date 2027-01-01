// Phone / tablet behaviour: layout classes, drawer sidebar with live edge swipe, keyboard-aware bars,
// rotation handling, long-press menus. Layout lives in src/mobile.css; this file only toggles body
// classes / CSS variables and wires gestures.
//
// Body classes:
//   is-touch      coarse pointer (tablet, phone) or a phone-sized window
//   is-tablet     touch device that is not phone-sized
//   is-phone      viewport narrower than 600px
//   is-drawer     sidebar is a slide-over drawer (narrow window, or a tablet in portrait)
//   is-portrait / is-landscape
//   kb-open       on-screen keyboard is up (visualViewport shrank); --kb holds its height
//   rotating      set for a couple of frames after a layout switch so nothing animates mid-rotation
import "../mobile.css";

const PHONE_MAX = 600;
const DRAWER_MAX = 900; // any window narrower than this uses the drawer
const TABLET_PORTRAIT_DRAWER_MAX = 1100; // touch + portrait up to this width also uses the drawer
const PERSIST_KEY = "mymind.sbPersistentCollapsed";

function setViewport() {
  let m = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!m) {
    m = document.createElement("meta");
    m.name = "viewport";
    document.head.appendChild(m);
  }
  // viewport-fit=cover enables env(safe-area-inset-*); interactive-widget keeps the layout viewport
  // stable when the keyboard opens (we lift the bars ourselves with visualViewport).
  m.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content";
}

const body = () => document.body.classList;
const isDrawer = () => body().contains("is-drawer");
function drawerOpen() {
  return isDrawer() && !body().contains("sb-collapsed");
}
/** Uses the shell's own toggle so its saved state stays consistent. */
function toggleDrawer() {
  document.querySelector<HTMLElement>('.topbar [data-act="toggle-sb"], [data-act="toggle-sb"]')?.click();
}
function setDrawer(open: boolean) {
  if (drawerOpen() !== open) toggleDrawer();
}
function setCollapsed(collapsed: boolean) {
  if (body().contains("sb-collapsed") !== collapsed) toggleDrawer();
}

export function initMobile() {
  setViewport();
  const touchMq = matchMedia("(pointer: coarse), (any-pointer: coarse)");
  let wasDrawer: boolean | null = null;
  let lastSig = "";

  const apply = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const touch = touchMq.matches || w < PHONE_MAX;
    const phone = w < PHONE_MAX;
    const portrait = h >= w;
    const drawer = w < DRAWER_MAX || (touch && portrait && w < TABLET_PORTRAIT_DRAWER_MAX);
    const sig = `${touch}${phone}${portrait}${drawer}`;
    if (sig === lastSig) return;
    lastSig = sig;

    // No transitions while the layout swaps (rotation): avoids the drawer/dock sliding across the screen.
    body().add("rotating");
    body().toggle("is-touch", touch);
    body().toggle("is-phone", phone);
    body().toggle("is-tablet", touch && !phone);
    body().toggle("is-drawer", drawer);
    body().toggle("is-portrait", portrait);
    body().toggle("is-landscape", !portrait);

    if (drawer && wasDrawer !== true) {
      // Entering drawer layout: remember the persistent-pane state, then start closed so the note is visible.
      if (wasDrawer === false) localStorage.setItem(PERSIST_KEY, body().contains("sb-collapsed") ? "1" : "0");
      setCollapsed(true);
    } else if (!drawer && wasDrawer === true) {
      // Back to a persistent pane (e.g. rotated to landscape): restore what the user had there.
      setCollapsed(localStorage.getItem(PERSIST_KEY) === "1");
    }
    wasDrawer = drawer;
    requestAnimationFrame(() => requestAnimationFrame(() => body().remove("rotating")));
  };

  // Run after the shell has built its DOM and applied saved prefs.
  requestAnimationFrame(apply);
  let raf = 0;
  const schedule = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(apply);
  };
  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", () => setTimeout(schedule, 60));
  touchMq.addEventListener("change", schedule);

  initKeyboardInset();

  // Scrim behind the drawer.
  const scrim = document.createElement("div");
  scrim.className = "drawer-scrim";
  scrim.addEventListener("click", () => setDrawer(false));
  document.body.appendChild(scrim);

  // Picking a note (or a nav item) in the drawer closes it.
  document.addEventListener(
    "click",
    (e) => {
      if (!drawerOpen()) return;
      const t = e.target as HTMLElement;
      const row = t.closest(".tree-row.note, .sb-nav [data-nav='daily'], .sb-nav [data-nav='graph'], .search-hit, .tag-note, .s-hit, [data-act='settings'], [data-act='ai'], [data-sync-ind]");
      if (row && t.closest(".sidebar")) setTimeout(() => setDrawer(false), 120);
    },
    true,
  );

  initDrawerSwipe(scrim);
  initLongPress();

  // Android back gesture / Escape closes the drawer first.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && drawerOpen()) {
        setDrawer(false);
        e.stopPropagation();
      }
    },
    true,
  );
}

/** Tracks the on-screen keyboard through visualViewport and exposes its height as --kb. */
function initKeyboardInset() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let last = -1;
  const update = () => {
    // If the WebView resized the layout viewport (adjustResize) this stays ~0 and the bars follow naturally.
    const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    const open = kb > 80 && body().contains("is-touch");
    const v = open ? kb : 0;
    if (v === last) return;
    last = v;
    root.style.setProperty("--kb", `${v}px`);
    body().toggle("kb-open", open);
  };
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  // A focused field on Android with adjustResize also signals the keyboard: track focus as a hint.
  document.addEventListener("focusin", () => setTimeout(update, 300));
  document.addEventListener("focusout", () => setTimeout(update, 300));
  update();
}

/** Edge swipe opens the drawer, the drawer follows the finger, swipe left (or on the scrim) closes it. */
function initDrawerSwipe(scrim: HTMLElement) {
  const EDGE = 28;
  let sx = 0,
    sy = 0,
    st = 0,
    lastX = 0,
    lastT = 0,
    vx = 0,
    mode: "open" | "close" | null = null,
    dragging = false,
    width = 300;
  const sidebar = () => document.querySelector<HTMLElement>(".sidebar");

  const reset = () => {
    const sb = sidebar();
    if (sb) sb.style.transform = "";
    scrim.style.opacity = "";
    body().remove("drawer-dragging");
    mode = null;
    dragging = false;
  };

  document.addEventListener(
    "touchstart",
    (e) => {
      mode = null;
      if (!isDrawer() || e.touches.length !== 1) return;
      const t = e.touches[0] as Touch & { touchType?: string };
      if (t.touchType === "stylus") return; // the pen draws, it never swipes
      if (document.querySelector(".ink-sticky.on") && !drawerOpen()) return; // drawing mode owns the page
      if (document.querySelector(".overlay, .modal")) return;
      sx = lastX = t.clientX;
      sy = t.clientY;
      st = lastT = e.timeStamp;
      vx = 0;
      if (!drawerOpen() && sx <= EDGE) mode = "open";
      else if (drawerOpen() && ((e.target as HTMLElement).closest(".sidebar, .drawer-scrim") || sx > width)) mode = "close";
      width = sidebar()?.offsetWidth || 300;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchmove",
    (e) => {
      if (!mode) return;
      // A file-tree drag (long-press on a row) owns the finger: the drawer stays put.
      if (body().contains("tree-dragging") || document.querySelector(".tree-row.lifted")) {
        if (dragging) reset();
        mode = null;
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - sx;
      const dy = t.clientY - sy;
      if (!dragging) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        // Vertical intent (scrolling the tree / note): let it scroll.
        if (Math.abs(dy) > Math.abs(dx) || (mode === "open" && dx < 0) || (mode === "close" && dx > 0)) {
          mode = null;
          return;
        }
        dragging = true;
        body().add("drawer-dragging");
        if (mode === "open") body().remove("sb-collapsed"); // show it (positioned by the inline transform below)
      }
      const dt = Math.max(1, e.timeStamp - lastT);
      vx = (t.clientX - lastX) / dt;
      lastX = t.clientX;
      lastT = e.timeStamp;
      const offset = mode === "open" ? Math.min(0, dx - width) : Math.min(0, dx);
      const sb = sidebar();
      if (sb) sb.style.transform = `translate3d(${offset}px,0,0)`;
      scrim.style.opacity = String(Math.max(0, Math.min(1, 1 + offset / width)));
    },
    { passive: true },
  );
  const end = (e: TouchEvent) => {
    if (!mode) return;
    if (!dragging) {
      mode = null;
      return;
    }
    const t = e.changedTouches[0];
    const dx = t.clientX - sx;
    const quick = e.timeStamp - st < 250;
    const wasOpenGesture = mode === "open";
    const shouldOpen = wasOpenGesture ? dx > width * 0.35 || (vx > 0.4 && dx > 30) || (quick && dx > 50) : !(dx < -width * 0.3 || vx < -0.4);
    // Put the class state back to "closed" before the toggle so the shell's prefs stay in sync.
    if (wasOpenGesture) body().add("sb-collapsed");
    reset();
    if (shouldOpen) setDrawer(true);
    else setDrawer(false);
  };
  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", () => {
    if (mode === "open" && dragging) body().add("sb-collapsed");
    reset();
  });
}

/** Long-press = right-click (tree rows, tabs, anything with a context menu). */
function initLongPress() {
  let lpTimer = 0,
    lpX = 0,
    lpY = 0,
    lpTarget: HTMLElement | null = null;
  const cancel = () => {
    clearTimeout(lpTimer);
    lpTarget = null;
  };
  document.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return cancel();
      // Tree rows do their own long-press (menu on lift, drag on move): see src/ui/tree.ts.
      if ((e.target as HTMLElement).closest(".tree-row")) return cancel();
      const target = (e.target as HTMLElement).closest<HTMLElement>(".tab, .tree-host");
      if (!target) return;
      lpTarget = target;
      lpX = e.touches[0].clientX;
      lpY = e.touches[0].clientY;
      lpTimer = window.setTimeout(() => {
        if (!lpTarget) return;
        navigator.vibrate?.(12);
        lpTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: lpX, clientY: lpY }));
        lpTarget = null;
      }, 480);
    },
    { passive: true },
  );
  document.addEventListener(
    "touchmove",
    (e) => {
      if (!lpTarget) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - lpX, t.clientY - lpY) > 10) cancel();
    },
    { passive: true },
  );
  document.addEventListener("touchend", cancel, { passive: true });
  document.addEventListener("touchcancel", cancel, { passive: true });
}
