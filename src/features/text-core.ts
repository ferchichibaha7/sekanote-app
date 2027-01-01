// Pure text helpers for templates, daily notes, quick capture and version diffs
// (tested in tests/features.test.ts).

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const p2 = (n: number) => String(n).padStart(2, "0");

/** ISO-8601 week number. */
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - y0.getTime()) / 86400000 + 1) / 7);
}

/**
 * Moment-style date formatting: YYYY YY MMMM MMM MM M DD D dddd ddd HH H hh h mm ss A a WW W.
 * Text in [brackets] is literal.
 */
export function formatDate(d: Date, fmt: string): string {
  const h12 = d.getHours() % 12 || 12;
  const tokens: Record<string, () => string> = {
    YYYY: () => String(d.getFullYear()),
    YY: () => String(d.getFullYear()).slice(-2),
    MMMM: () => MONTHS[d.getMonth()],
    MMM: () => MONTHS[d.getMonth()].slice(0, 3),
    MM: () => p2(d.getMonth() + 1),
    M: () => String(d.getMonth() + 1),
    DD: () => p2(d.getDate()),
    D: () => String(d.getDate()),
    dddd: () => DAYS[d.getDay()],
    ddd: () => DAYS[d.getDay()].slice(0, 3),
    HH: () => p2(d.getHours()),
    H: () => String(d.getHours()),
    hh: () => p2(h12),
    h: () => String(h12),
    mm: () => p2(d.getMinutes()),
    ss: () => p2(d.getSeconds()),
    A: () => (d.getHours() < 12 ? "AM" : "PM"),
    a: () => (d.getHours() < 12 ? "am" : "pm"),
    WW: () => p2(isoWeek(d)),
    W: () => String(isoWeek(d)),
  };
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a|WW|W/g, (m, lit: string | undefined) =>
    lit !== undefined ? lit : tokens[m]()
  );
}

function shift(d: Date, days: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
}

export interface TemplateVars {
  title: string;
  date: Date;
  folder?: string;
}

/**
 * Expand template variables:
 *   {{title}} {{folder}} {{date}} {{time}} {{datetime}} {{weekday}} {{yesterday}} {{tomorrow}} {{week}}
 *   {{date:FORMAT}} {{time:FORMAT}} (moment-style FORMAT, e.g. {{date:dddd, MMMM D}})
 *   {{date+1d:FORMAT}} / {{date-7d}} offsets, and {{cursor}} (removed; its offset is returned).
 * Unknown variables are left untouched.
 */
export function expandTemplate(tpl: string, vars: TemplateVars): { text: string; cursor: number | null } {
  const d = vars.date;
  const text = tpl.replace(/\{\{\s*([a-zA-Z]+)([+-]\d+[dw])?\s*(?::([^}]*))?\}\}/g, (all, name: string, off: string | undefined, fmt: string | undefined) => {
    const n = name.toLowerCase();
    let base = d;
    if (off) base = shift(d, Number(off.slice(0, -1)) * (off.endsWith("w") ? 7 : 1));
    switch (n) {
      case "title":
        return vars.title;
      case "folder":
        return vars.folder ?? "";
      case "date":
        return formatDate(base, fmt?.trim() || "YYYY-MM-DD");
      case "time":
        return formatDate(base, fmt?.trim() || "HH:mm");
      case "datetime":
        return formatDate(base, fmt?.trim() || "YYYY-MM-DD HH:mm");
      case "weekday":
        return formatDate(base, "dddd");
      case "week":
        return formatDate(base, "YYYY-[W]WW");
      case "yesterday":
        return formatDate(shift(d, -1), fmt?.trim() || "YYYY-MM-DD");
      case "tomorrow":
        return formatDate(shift(d, 1), fmt?.trim() || "YYYY-MM-DD");
      case "cursor":
        return "\u0000";
      default:
        return all;
    }
  });
  const at = text.indexOf("\u0000");
  return { text: text.replace(/\u0000/g, ""), cursor: at >= 0 ? at : null };
}

/** Remove a leading frontmatter block (used when inserting a template into an existing note). */
export function stripFrontmatter(s: string): string {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n(---|\.\.\.)\s*(\r?\n|$)/.exec(s);
  return m ? s.slice(m[0].length).replace(/^\s*\n/, "") : s;
}

/**
 * Add `entry` (one or more lines) at the end of the section under heading `heading` (any level,
 * case-insensitive). An empty placeholder task (`- [ ]`) at the section end is replaced. If the
 * heading doesn't exist it is appended as `## heading`.
 */
export function appendUnderHeading(content: string, heading: string, entry: string): string {
  const lines = content.split("\n");
  const want = heading.trim().toLowerCase();
  const hIdx = lines.findIndex((l) => {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    return !!m && m[2].toLowerCase() === want;
  });
  if (hIdx < 0) {
    const body = content.replace(/\s*$/, "");
    return `${body}${body ? "\n\n" : ""}## ${heading}\n${entry}\n`;
  }
  const level = /^(#{1,6})/.exec(lines[hIdx])![1].length;
  let end = lines.length;
  for (let i = hIdx + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  let last = hIdx;
  for (let i = end - 1; i > hIdx; i--) {
    if (lines[i].trim()) {
      last = i;
      break;
    }
  }
  if (last > hIdx && /^\s*[-*+]\s+\[ \]\s*$/.test(lines[last])) {
    lines.splice(last, 1, ...entry.split("\n"));
    return lines.join("\n");
  }
  const ins = entry.split("\n");
  // Keep a blank line before the next heading.
  const needsGap = end < lines.length && last + 1 === end;
  lines.splice(last + 1, 0, ...ins, ...(needsGap ? [""] : []));
  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  return out;
}

export type DiffOp = { op: "same" | "add" | "del"; text: string };

/** Line diff (LCS on the changed middle part). Big inputs fall back to a coarse replace. */
export function diffLines(a: string, b: string): DiffOp[] {
  const A = a.split("\n");
  const B = b.split("\n");
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length;
  let eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) {
    ea--;
    eb--;
  }
  const out: DiffOp[] = A.slice(0, s).map((text) => ({ op: "same" as const, text }));
  const a2 = A.slice(s, ea);
  const b2 = B.slice(s, eb);
  const n = a2.length;
  const m = b2.length;
  if (n * m > 4_000_000) {
    out.push(...a2.map((text) => ({ op: "del" as const, text })), ...b2.map((text) => ({ op: "add" as const, text })));
  } else {
    // lcs[i][j] = LCS length of a2[i..] and b2[j..]
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * w + j] = a2[i] === b2[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) {
        out.push({ op: "same", text: a2[i] });
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) out.push({ op: "del", text: a2[i++] });
      else out.push({ op: "add", text: b2[j++] });
    }
    while (i < n) out.push({ op: "del", text: a2[i++] });
    while (j < m) out.push({ op: "add", text: b2[j++] });
  }
  out.push(...A.slice(ea).map((text) => ({ op: "same" as const, text })));
  return out;
}

/** Count words (frontmatter excluded) and estimated reading minutes. */
export function wordStats(content: string): { words: number; chars: number; minutes: number } {
  const body = stripFrontmatter(content);
  // Same rule as the note header's "N words" so the numbers agree.
  const words = body.split(/\s+/).filter(Boolean).length;
  return { words, chars: body.replace(/\s/g, "").length, minutes: Math.max(1, Math.round(words / 230)) };
}

/** A safe file title from the first line of captured text. */
export function titleFromText(text: string, max = 60): string {
  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const t = first
    .replace(/^#+\s*/, "")
    .replace(/^[-*+]\s+(\[[ xX]\]\s*)?/, "")
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= max) return t || "Untitled";
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > 20 ? cut.slice(0, sp) : cut).trim();
}
