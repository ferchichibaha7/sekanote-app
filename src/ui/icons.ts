// Icon set: Phosphor, bundled at build time. Same API as before: icon(name, size).
// Use icon(name, size, "bold") for a heavier weight where it helps emphasis: only the bold
// files listed in ICON_FILES are bundled; any other weight/icon combination falls back to regular.
//
// Perf: only the icons named below are bundled, inlined into the app chunk (~100 regular SVGs + a few bold),
// instead of globbing all ~6k Phosphor files per weight (that produced a 1.3 MB lazy-import map
// in the startup chunk plus ~400 tiny requests at boot).
// When you add a NAMES entry, add its file name to the brace list in ICON_FILES too
// (import.meta.glob only accepts literals); dev builds warn about any that are missing.
const NAMES: Record<string, string> = {"files": "file-text", "search": "magnifying-glass", "tag": "tag", "hash": "hash", "graph": "graph", "calendar": "calendar-blank", "settings": "gear-six", "folder": "folder-simple", "folderOpen": "folder-open", "folderPlus": "folder-simple-plus", "note": "file-text", "notePlus": "file-plus", "image": "image", "paperclip": "paperclip", "chevron": "caret-right", "chevronDown": "caret-down", "x": "x", "plus": "plus", "book": "book-open", "pencil": "pencil-simple", "columns": "columns", "sun": "sun", "moon": "moon", "sidebar": "sidebar-simple", "panelRight": "list-dashes", "command": "command", "sparkles": "sparkle", "trash": "trash", "edit": "pencil-simple-line", "move": "arrow-bend-up-right", "external": "arrow-square-out", "copy": "copy", "check": "check", "link": "link-simple", "list": "list-bullets", "info": "info", "alert": "warning-circle", "refresh": "arrows-clockwise", "download": "download-simple", "sort": "sort-ascending", "clock": "clock", "vault": "archive", "bot": "robot", "zap": "lightning", "more": "dots-three", "arrowLeft": "arrow-left", "arrowRight": "arrow-right", "enter": "arrow-elbow-down-left", "brain": "brain", "zoomIn": "magnifying-glass-plus", "zoomOut": "magnifying-glass-minus", "eye": "eye", "width": "arrows-out-line-horizontal", "clipboard": "clipboard-text", "text": "text-aa", "cloud": "cloud", "cloudCheck": "cloud-check", "cloudUp": "cloud-arrow-up", "cloudSlash": "cloud-slash", "cloudWarn": "cloud-warning", "google": "google-logo", "spinner": "spinner-gap", "bold": "text-b", "italic": "text-italic", "strike": "text-strikethrough", "highlight": "highlighter", "palette": "palette", "code": "code", "codeBlock": "code-block", "h1": "text-h-one", "h2": "text-h-two", "h3": "text-h-three", "quote": "quotes", "listNum": "list-numbers", "task": "check-square", "center": "text-align-center", "table": "table", "diagram": "tree-structure", "flow": "flow-arrow", "users": "users-three", "chartBar": "chart-bar", "chartLine": "chart-line", "chartPie": "chart-pie-slice", "callout": "chat-centered-text", "lightbulb": "lightbulb", "question": "question", "math": "function", "minus": "minus", "footnote": "text-superscript", "inkPen": "pen-nib", "inkHighlighter": "highlighter", "inkMarker": "marker-circle", "eraser": "eraser", "lasso": "lasso", "textT": "text-t", "shapes": "shapes", "lineSeg": "line-segment", "arrowUR": "arrow-up-right", "square": "square", "circleShape": "circle", "undo": "arrow-counter-clockwise", "redo": "arrow-clockwise", "eyeSlash": "eye-slash", "scribble": "scribble", "notebook": "notebook", "frameCorners": "frame-corners", "lock": "lock-simple"};
const ICON_FILES = {
  ...import.meta.glob("/node_modules/@phosphor-icons/core/assets/regular/{archive,arrow-bend-up-right,arrow-clockwise,arrow-counter-clockwise,arrow-elbow-down-left,arrow-left,arrow-right,arrow-square-out,arrow-up-right,arrows-clockwise,arrows-out-line-horizontal,book-open,brain,calendar-blank,caret-down,caret-right,chart-bar,chart-line,chart-pie-slice,chat-centered-text,check,check-square,circle,clipboard-text,clock,cloud,cloud-arrow-up,cloud-check,cloud-slash,cloud-warning,code,code-block,columns,command,copy,dots-three,download-simple,eraser,eye,eye-slash,file-plus,file-text,flow-arrow,folder-open,folder-simple,folder-simple-plus,frame-corners,function,gear-six,google-logo,graph,hash,highlighter,image,info,lasso,lightbulb,lightning,line-segment,link-simple,list-bullets,lock-simple,list-dashes,list-numbers,magnifying-glass,magnifying-glass-minus,magnifying-glass-plus,marker-circle,minus,moon,notebook,palette,paperclip,pen-nib,pencil-simple,pencil-simple-line,plus,question,quotes,robot,scribble,shapes,sidebar-simple,sort-ascending,sparkle,spinner-gap,square,sun,table,tag,text-aa,text-align-center,text-b,text-h-one,text-h-three,text-h-two,text-italic,text-strikethrough,text-superscript,text-t,trash,tree-structure,users-three,warning-circle,x}.svg", { query: "?raw", import: "default", eager: true }),
  // Other weights: only the ones the UI actually asks for (anything else falls back to regular).
  ...import.meta.glob("/node_modules/@phosphor-icons/core/assets/bold/{caret-right,caret-down,dots-three,google-logo,x}-bold.svg", { query: "?raw", import: "default", eager: true }),
} as Record<string, string>;

type Weight = "regular" | "fill" | "duotone" | "bold";
const suffix: Record<Weight, string> = { regular: "", fill: "-fill", duotone: "-duotone", bold: "-bold" };

function key(file: string, w: Weight) {
  return `/node_modules/@phosphor-icons/core/assets/${w}/${file}${suffix[w]}.svg`;
}

/** Kept for API compatibility: icons are bundled synchronously now. Dev builds report missing ones. */
export async function loadIcons(): Promise<void> {
  if (!import.meta.env.DEV) return;
  for (const file of new Set(Object.values(NAMES))) {
    if (!ICON_FILES[key(file, "regular")]) console.warn(`mymind: icon "${file}" is not in ICON_FILES (src/ui/icons.ts)`);
  }
}

// Sized markup per (name, size, weight): icon() runs for every tree row and toolbar button.
const sized = new Map<string, string>();

export type IconName = keyof typeof NAMES;

export function icon(name: string, size = 16, weight: Weight | number = "regular"): string {
  const w: Weight = typeof weight === "number" ? "regular" : weight;
  const ck = `${name}|${size}|${w}`;
  const hit = sized.get(ck);
  if (hit !== undefined) return hit;
  const file = NAMES[name] ?? NAMES.note;
  const svg = ICON_FILES[key(file, w)] ?? ICON_FILES[key(file, "regular")] ?? "";
  const out = svg.replace("<svg ", `<svg width="${size}" height="${size}" class="ic" aria-hidden="true" `);
  sized.set(ck, out);
  return out;
}

/** Build an element from an HTML string (first element). */
export function h<T extends HTMLElement = HTMLElement>(html: string): T {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild as T;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/** The sekanote logo mark (a page with a face) as inline SVG. */
export function logo(size = 20): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 96 96" class="logo-mark" aria-hidden="true"><rect width="96" height="96" rx="22" fill="#FF6A3D"/><path d="M30 18H55L73 36V72A6 6 0 0 1 67 78H30A6 6 0 0 1 24 72V24A6 6 0 0 1 30 18Z" fill="#FFF6EF"/><path d="M55 18V31A5 5 0 0 0 60 36H73Z" fill="#1A0C06"/><circle cx="39" cy="48" r="4.5" fill="#1A0C06"/><circle cx="58" cy="48" r="4.5" fill="#1A0C06"/><path d="M36 62q4.2 6 8.4 0t8.4 0t8.4 0" fill="none" stroke="#1A0C06" stroke-width="4.5" stroke-linecap="round"/></svg>`;
}
