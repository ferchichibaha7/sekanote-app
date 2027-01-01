// Tags pane: cloud of top tags, hierarchical tag tree, notes for the selected tag.
import { esc, h, icon } from "./icons";
import { on, state, timeAgo } from "./state";
import { openNote } from "./tabs";

let host: HTMLElement;

interface TagNode {
  name: string;
  full: string;
  count: number;
  total: number;
  children: Map<string, TagNode>;
}

export function initTags(el: HTMLElement) {
  host = el;
  on("tags", render);
  on("index", render);
  render();
}

export function selectTag(tag: string | null) {
  state.selectedTag = tag;
  render();
  host.querySelector(".tag-notes")?.scrollIntoView({ block: "nearest" });
}

function buildTree(): TagNode {
  const root: TagNode = { name: "", full: "", count: 0, total: 0, children: new Map() };
  for (const { tag, count } of state.tags) {
    let node = root;
    const parts = tag.split("/");
    let acc = "";
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      if (!node.children.has(p)) node.children.set(p, { name: p, full: acc, count: 0, total: 0, children: new Map() });
      node = node.children.get(p)!;
      node.total += count;
    }
    node.count = count;
  }
  return root;
}

const expanded = new Set<string>();

function render() {
  if (!host) return;
  const scroll = host.scrollTop;
  const sel = state.selectedTag;
  host.innerHTML = "";
  if (!state.tags.length) {
    host.appendChild(h(`<div class="empty-state">${icon("hash", 26)}<div>No tags yet.</div><div>Add <code>tags: [idea]</code> to frontmatter or write <code>#idea</code> in a note.</div></div>`));
    return;
  }
  const max = state.tags[0]?.count ?? 1;
  const cloud = h(`<div class="tag-cloud"></div>`);
  for (const t of state.tags.slice(0, 24)) {
    const scale = 0.85 + 0.45 * (t.count / max);
    const c = h(`<span class="chip ${sel === t.tag ? "sel" : ""}" style="font-size:${(11.5 * scale).toFixed(1)}px">#${esc(t.tag)} <span class="count">${t.count}</span></span>`);
    c.onclick = () => selectTag(sel === t.tag ? null : t.tag);
    cloud.appendChild(c);
  }
  host.appendChild(cloud);

  if (sel) host.appendChild(notesFor(sel));

  const list = h(`<div class="pane-body" style="overflow:visible"></div>`);
  const walk = (n: TagNode, depth: number) => {
    const kids = Array.from(n.children.values()).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    for (const k of kids) {
      const hasKids = k.children.size > 0;
      const open = expanded.has(k.full) || (sel ? sel.startsWith(k.full + "/") : false);
      const row = h(`<div class="tag-row ${sel === k.full ? "sel" : ""}" style="padding-left:${depth * 14 + 6}px">
        <span class="chev ${open ? "open" : ""}" style="width:14px;display:flex;justify-content:center;transition:transform .15s;${open ? "transform:rotate(90deg)" : ""}">${hasKids ? icon("chevron", 11, "bold") : ""}</span>
        <span class="hash">#</span><span class="label">${esc(k.name)}</span><span class="n">${k.total}</span>
      </div>`);
      row.onclick = (e) => {
        if (hasKids && (e.target as HTMLElement).closest(".chev")) {
          open ? expanded.delete(k.full) : expanded.add(k.full);
          render();
          return;
        }
        selectTag(sel === k.full ? null : k.full);
      };
      list.appendChild(row);
      if (hasKids && open) walk(k, depth + 1);
    }
  };
  walk(buildTree(), 0);
  host.appendChild(list);
  host.scrollTop = scroll;
}

function notesFor(tag: string): HTMLElement {
  const notes = state.index
    .filter((n) => n.tags.some((t) => t === tag || t.startsWith(tag + "/")))
    .sort((a, b) => b.mtime - a.mtime);
  const box = h(`<div class="tag-notes"><h4>${icon("tag", 13)} #${esc(tag)} <span class="faint">· ${notes.length} note${notes.length === 1 ? "" : "s"}</span>
    <button class="icon-btn sm" style="margin-left:auto" title="Clear">${icon("x", 13)}</button></h4></div>`);
  box.querySelector("button")!.onclick = () => selectTag(null);
  for (const n of notes) {
    const r = h(`<button class="result">
      <div class="r-title">${icon("note", 13)}<span>${esc(n.title)}</span></div>
      <div class="r-path">${esc(n.path)} · ${timeAgo(n.mtime)}</div>
    </button>`);
    r.onclick = (e) => void openNote(n.path, { newTab: e.ctrlKey });
    box.appendChild(r);
  }
  return box;
}
