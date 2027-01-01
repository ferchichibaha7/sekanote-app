// Custom markdown-it plugins: wiki links, #tags, ==highlight==, math, task lists,
// heading ids, and data-source-line attributes for scroll sync.
import type MarkdownIt from "markdown-it";

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .trim()
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "section"
  );
}

const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp|avif)$/i;

// ---------- [[wiki links]] and ![[embeds]] ----------
function wikilinks(md: MarkdownIt) {
  md.inline.ruler.before("link", "wikilink", (state: any, silent: boolean) => {
    const src: string = state.src;
    let pos: number = state.pos;
    let embed = false;
    if (src.charCodeAt(pos) === 0x21 /* ! */) {
      embed = true;
      pos++;
    }
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
    const end = src.indexOf("]]", pos + 2);
    if (end < 0) return false;
    const inner = src.slice(pos + 2, end);
    if (!inner.trim() || inner.includes("\n") || inner.includes("[")) return false;
    if (!silent) {
      const pipe = inner.indexOf("|");
      const targetPart = pipe >= 0 ? inner.slice(0, pipe) : inner;
      const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
      const hashIdx = targetPart.search(/[#^]/);
      const target = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
      const heading = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() : "";
      const tok = state.push("wikilink", "", 0);
      tok.meta = { target, heading, alias, embed };
    }
    state.pos = end + 2;
    return true;
  });

  md.renderer.rules.wikilink = (tokens: any[], idx: number, _o: any, env: any) => {
    const { target, heading, alias, embed } = tokens[idx].meta;
    if (embed && IMAGE_EXT.test(target)) {
      const w = /^\d+(x\d+)?$/.test(alias) ? alias.split("x") : null;
      const size = w ? ` width="${w[0]}"${w[1] ? ` height="${w[1]}"` : ""}` : "";
      const alt = w ? target : alias || target;
      return `<img class="wiki-embed" data-wiki-src="${escapeHtml(target)}" alt="${escapeHtml(alt)}"${size}>`;
    }
    const resolved: string | null = target ? env?.ctx?.resolveLink?.(target) ?? null : null;
    const label = alias || (target ? (heading ? `${target} › ${heading}` : target) : heading);
    const cls = ["wikilink"];
    if (target && !resolved) cls.push("unresolved");
    if (embed) cls.push("embed-note");
    const attrs = [
      `class="${cls.join(" ")}"`,
      `href="#"`,
      `data-target="${escapeHtml(target)}"`,
      heading ? `data-heading="${escapeHtml(heading)}"` : "",
      resolved ? `data-path="${escapeHtml(resolved)}"` : "",
      `title="${escapeHtml(resolved || target || heading)}"`,
    ]
      .filter(Boolean)
      .join(" ");
    return `<a ${attrs}>${embed ? "↪ " : ""}${escapeHtml(label)}</a>`;
  };
}

// ---------- inline #tags ----------
const TAG_RE = /^#([\p{L}_][\p{L}\p{N}_\-/]*)/u;
function tags(md: MarkdownIt) {
  md.inline.ruler.after("wikilink", "hashtag", (state: any, silent: boolean) => {
    const src: string = state.src;
    const pos: number = state.pos;
    if (src.charCodeAt(pos) !== 0x23) return false;
    if (pos > 0 && !/[\s(\[,]/.test(src[pos - 1])) return false;
    const m = TAG_RE.exec(src.slice(pos, state.posMax));
    if (!m) return false;
    const tag = m[1].replace(/\/+$/, "");
    if (!silent) {
      const tok = state.push("hashtag", "", 0);
      tok.meta = { tag };
    }
    state.pos = pos + 1 + tag.length;
    return true;
  });
  md.renderer.rules.hashtag = (tokens: any[], idx: number) => {
    const t = tokens[idx].meta.tag as string;
    return `<a class="tag" href="#" data-tag="${escapeHtml(t.toLowerCase())}">#${escapeHtml(t)}</a>`;
  };
}

// ---------- ==highlight== ----------
function mark(md: MarkdownIt) {
  md.inline.ruler.before("emphasis", "mark", (state: any, silent: boolean) => {
    const src: string = state.src;
    const start: number = state.pos;
    if (src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) return false;
    const end = src.indexOf("==", start + 2);
    if (end < 0 || end === start + 2 || end > state.posMax) return false;
    if (/\s/.test(src[start + 2])) return false;
    if (!silent) {
      const oldMax = state.posMax;
      state.pos = start + 2;
      state.posMax = end;
      state.push("mark_open", "mark", 1);
      state.md.inline.tokenize(state);
      state.push("mark_close", "mark", -1);
      state.posMax = oldMax;
    }
    state.pos = end + 2;
    return true;
  });
}

// ---------- KaTeX math ----------
// KaTeX (~270 KB + CSS) is loaded on demand. renderMarkdown awaits loadKatex() when a note has
// math, so rendered notes are final; other sync callers (editor live-preview widgets) get a
// placeholder that is swapped in place once KaTeX arrives.
type Katex = typeof import("katex").default;
let katex: Katex | null = null;
let katexLoading: Promise<void> | null = null;

export function loadKatex(): Promise<void> {
  katexLoading ??= import("./katex-lazy").then(
    (m) => {
      katex = m.default;
      document.querySelectorAll<HTMLElement>(".math-pending").forEach((el) => {
        el.outerHTML = renderTex(el.dataset.tex ?? "", el.dataset.display === "1");
      });
    },
    (e) => {
      katexLoading = null; // retry on the next math render (e.g. offline chunk fetch failed)
      throw e;
    }
  );
  return katexLoading;
}

/** Cheap pre-check: could this source contain math? (false positives are fine) */
export const mayHaveMath = (src: string) => src.includes("$") || /^[ \t]*(`{3,}|~{3,})[ \t]*(math|latex|katex|tex)\b/im.test(src);

const texCache = new Map<string, string>();
export function renderTex(tex: string, display: boolean): string {
  const key = (display ? "D" : "I") + tex;
  const hit = texCache.get(key);
  if (hit !== undefined) return hit;
  if (!katex) {
    void loadKatex().catch(() => {});
    return `<span class="math-pending" data-display="${display ? 1 : 0}" data-tex="${escapeHtml(tex)}"><code>${escapeHtml(tex)}</code></span>`;
  }
  let out: string;
  try {
    out = katex.renderToString(tex, { displayMode: display, throwOnError: false, output: "htmlAndMathml", strict: "ignore" });
  } catch (e) {
    out = `<code class="math-error">${escapeHtml(tex)}</code>`;
  }
  if (texCache.size > 500) texCache.clear();
  texCache.set(key, out);
  return out;
}

function math(md: MarkdownIt) {
  md.inline.ruler.after("escape", "math_inline", (state: any, silent: boolean) => {
    const src: string = state.src;
    const start: number = state.pos;
    if (src.charCodeAt(start) !== 0x24) return false;
    const display = src.charCodeAt(start + 1) === 0x24;
    const open = display ? 2 : 1;
    let end = start + open;
    for (;;) {
      end = src.indexOf(display ? "$$" : "$", end);
      if (end < 0 || end >= state.posMax + (display ? 0 : 1)) return false;
      if (src[end - 1] === "\\") {
        end++;
        continue;
      }
      break;
    }
    const content = src.slice(start + open, end);
    if (!content.trim()) return false;
    if (!display) {
      if (/^\s/.test(content) || /\s$/.test(content)) return false;
      if (/\d/.test(src[end + 1] || "")) return false; // "$5 and $6" isn't math
    }
    if (!silent) {
      const tok = state.push(display ? "math_display" : "math_inline", "", 0);
      tok.content = content;
    }
    state.pos = end + open;
    return true;
  });

  md.block.ruler.before(
    "fence",
    "math_block",
    (state: any, startLine: number, endLine: number, silent: boolean) => {
      let pos = state.bMarks[startLine] + state.tShift[startLine];
      let max = state.eMarks[startLine];
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;
      if (state.src.slice(pos, pos + 2) !== "$$") return false;
      const first = state.src.slice(pos + 2, max).trim();
      let content = "";
      let line = startLine;
      if (first.endsWith("$$") && first.length >= 2) {
        content = first.slice(0, -2);
      } else {
        const lines: string[] = first ? [first] : [];
        let found = false;
        while (++line < endLine) {
          pos = state.bMarks[line] + state.tShift[line];
          max = state.eMarks[line];
          const text = state.src.slice(pos, max);
          if (text.trim().endsWith("$$")) {
            const t = text.trim().slice(0, -2);
            if (t) lines.push(t);
            found = true;
            break;
          }
          lines.push(state.src.slice(state.bMarks[line], max));
        }
        if (!found) return false;
        content = lines.join("\n");
      }
      if (silent) return true;
      const tok = state.push("math_block", "div", 0);
      tok.block = true;
      tok.content = content;
      tok.map = [startLine, line + 1];
      state.line = line + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] }
  );

  md.renderer.rules.math_inline = (t: any[], i: number) => renderTex(t[i].content, false);
  md.renderer.rules.math_display = (t: any[], i: number) => `<span class="math-display">${renderTex(t[i].content, true)}</span>`;
  md.renderer.rules.math_block = (t: any[], i: number) =>
    `<div class="math-block" data-source-line="${t[i].map?.[0] ?? ""}">${renderTex(t[i].content, true)}</div>\n`;
}

// ---------- task lists, heading ids, source lines ----------
function coreRules(md: MarkdownIt) {
  md.core.ruler.push("mymind_tasks", (state: any) => {
    const toks = state.tokens;
    for (let i = 2; i < toks.length; i++) {
      const t = toks[i];
      if (t.type !== "inline" || toks[i - 1].type !== "paragraph_open" || toks[i - 2].type !== "list_item_open") continue;
      const m = /^\[([ xX])\][ \t]/.exec(t.content) || /^\[([ xX])\]$/.exec(t.content);
      if (!m) continue;
      const first = t.children?.[0];
      if (!first || first.type !== "text" || !first.content.startsWith(m[0].replace(/[ \t]$/, ""))) continue;
      first.content = first.content.slice(m[0].length).replace(/^[ \t]/, "");
      const li = toks[i - 2];
      const line = li.map ? li.map[0] : 0;
      const checked = m[1] !== " ";
      const cb = new state.Token("html_inline", "", 0);
      cb.content = `<input type="checkbox" class="task-cb" data-line="${line}"${checked ? " checked" : ""}>`;
      t.children.unshift(cb);
      li.attrJoin("class", checked ? "task-list-item done" : "task-list-item");
      // Mark the enclosing list.
      for (let j = i - 3, depth = 0; j >= 0; j--) {
        const tt = toks[j];
        if (tt.type === "bullet_list_close" || tt.type === "ordered_list_close") depth++;
        if (tt.type === "bullet_list_open" || tt.type === "ordered_list_open") {
          if (depth === 0) {
            if (!(tt.attrGet("class") || "").includes("contains-task-list")) tt.attrJoin("class", "contains-task-list");
            break;
          }
          depth--;
        }
      }
    }
  });

  md.core.ruler.push("mymind_heading_ids", (state: any) => {
    const used = new Map<string, number>();
    const toks = state.tokens;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].type !== "heading_open") continue;
      const text = toks[i + 1]?.children?.map((c: any) => (c.type === "hashtag" ? "" : c.content)).join("") ?? "";
      let slug = slugify(text);
      const n = used.get(slug) ?? 0;
      used.set(slug, n + 1);
      if (n) slug = `${slug}-${n}`;
      toks[i].attrSet("id", slug);
    }
  });

  md.core.ruler.push("mymind_source_lines", (state: any) => {
    for (const t of state.tokens) {
      if (t.map && (t.nesting === 1 || ["fence", "code_block", "hr", "html_block"].includes(t.type))) {
        t.attrSet("data-source-line", String(t.map[0]));
      }
    }
  });
}

export function mymindPlugins(md: MarkdownIt) {
  wikilinks(md);
  tags(md);
  mark(md);
  math(md);
  coreRules(md);
}
