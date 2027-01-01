// Task parsing for the vault-wide Tasks view (pure; tested in tests/features.test.ts).
//
// A task is a Markdown list item with a checkbox: `- [ ] text`, `* [x] text`, `1. [ ] text`.
// Due dates (any of): `📅 2026-12-20`, `due:2026-12-20`, `due: 2026-12-20`, `@due(2026-12-20)`,
// `[due:: 2026-12-20]`. When typing a task, `due:today|tomorrow|mon..sun|+3d` is normalised to a date.

export interface Task {
  path: string;
  /** 0-based source line. */
  line: number;
  /** Text after the checkbox, as written. */
  text: string;
  /** Text without the due marker (for display). */
  title: string;
  done: boolean;
  due: string | null;
  tags: string[];
  indent: number;
}

export const TASK_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s?(.*)$/;
const DUE_RES: RegExp[] = [
  /\s*📅\s*(\d{4}-\d{2}-\d{2})/u,
  /\s*🗓️?\s*(\d{4}-\d{2}-\d{2})/u,
  /\s*\[due::\s*(\d{4}-\d{2}-\d{2})\]/i,
  /\s*@due\((\d{4}-\d{2}-\d{2})\)/i,
  /\s*\bdue:\s*(\d{4}-\d{2}-\d{2})\b/i,
];
const TAG_RE = /(?:^|\s)#([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu;

export function extractDue(text: string): { due: string | null; rest: string } {
  for (const re of DUE_RES) {
    const m = re.exec(text);
    if (m) return { due: m[1], rest: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim() };
  }
  return { due: null, rest: text.trim() };
}

/** All checkbox items in a note, skipping frontmatter and fenced code. */
export function parseTasks(path: string, content: string): Task[] {
  const lines = content.split("\n");
  const out: Task[] = [];
  let i = 0;
  if (lines[0]?.replace(/^﻿/, "").trim() === "---") {
    for (i = 1; i < lines.length; i++) if (/^(---|\.\.\.)\s*$/.test(lines[i])) break;
    i++;
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s*(```+|~~~+)/.exec(l);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const m = TASK_RE.exec(l.replace(/\r$/, ""));
    if (!m) continue;
    const text = m[4].trim();
    if (!text) continue; // empty placeholders like "- [ ] " in templates
    const { due, rest } = extractDue(text);
    const tags = Array.from(text.matchAll(TAG_RE), (t) => t[1].toLowerCase());
    out.push({ path, line: i, text, title: rest, done: m[3] !== " ", due, tags, indent: m[1].replace(/\t/g, "  ").length });
  }
  return out;
}

/** Set the checkbox of a task line. Returns null when the line isn't a task. */
export function setTaskDone(line: string, done: boolean): string | null {
  const m = TASK_RE.exec(line);
  if (!m) return null;
  return line.replace(/\[([ xX])\]/, done ? "[x]" : "[ ]");
}

/**
 * Toggle the task at `line` in `content`. The line must still hold the same task text (notes can
 * change under us, e.g. written by an AI); otherwise the task is searched by text. Null if gone.
 */
export function toggleTaskInContent(content: string, line: number, text: string, done: boolean): string | null {
  const lines = content.split("\n");
  const matches = (i: number) => {
    const m = TASK_RE.exec(lines[i]?.replace(/\r$/, "") ?? "");
    return !!m && m[4].trim() === text;
  };
  let at = matches(line) ? line : -1;
  if (at < 0) at = lines.findIndex((_, i) => matches(i));
  if (at < 0) return null;
  const next = setTaskDone(lines[at], done);
  if (next === null) return null;
  lines[at] = next;
  return lines.join("\n");
}

export function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(d: Date, n: number): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const FULL_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Resolve a relative day word to YYYY-MM-DD (today, tomorrow, yesterday, mon..sun = next such day, +3d, +2w). */
export function relativeDate(word: string, now: Date): string | null {
  const w = word.toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w;
  if (w === "today" || w === "tod") return ymd(now);
  if (w === "tomorrow" || w === "tom" || w === "tmr") return ymd(addDays(now, 1));
  if (w === "yesterday") return ymd(addDays(now, -1));
  const rel = /^\+(\d{1,3})([dw])$/.exec(w);
  if (rel) return ymd(addDays(now, Number(rel[1]) * (rel[2] === "w" ? 7 : 1)));
  const wd = WEEKDAYS.findIndex((d, i) => w === d || w === FULL_DAYS[i]);
  if (wd >= 0) {
    let n = (wd - now.getDay() + 7) % 7;
    if (n === 0) n = 7;
    return ymd(addDays(now, n));
  }
  return null;
}

/** `due:tomorrow` / `due:fri` / `due:+3d` -> `📅 YYYY-MM-DD` (leaves anything else alone). */
export function normalizeDue(text: string, now: Date): string {
  return text.replace(/(^|\s)due:\s*([+\w-]+)/i, (all, pre: string, word: string) => {
    const d = relativeDate(word, now);
    return d ? `${pre}📅 ${d}` : all;
  });
}

export type Bucket = "overdue" | "today" | "upcoming" | "later" | "none";

/** Which group a due date falls into (upcoming = next 7 days). */
export function bucketOf(due: string | null, today: string): Bucket {
  if (!due) return "none";
  if (due < today) return "overdue";
  if (due === today) return "today";
  const [y, m, d] = today.split("-").map(Number);
  return due <= ymd(new Date(y, m - 1, d + 7)) ? "upcoming" : "later";
}

/** Human label for a due date relative to today ("Today", "Tomorrow", "Fri", "Dec 24", "3d overdue"). */
export function dueLabel(due: string, today: string): string {
  const [y, m, d] = due.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  const days = Math.round((new Date(y, m - 1, d).getTime() - new Date(ty, tm - 1, td).getTime()) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  if (days < 0) return `${-days}d overdue`;
  const dt = new Date(y, m - 1, d);
  if (days < 7) return dt.toLocaleDateString("en-US", { weekday: "short" });
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(y !== ty ? { year: "numeric" } : {}) });
}

/** Sort: open first, then by due date (no date last), then path and line. */
export function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort(
    (a, b) =>
      Number(a.done) - Number(b.done) ||
      (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
      a.path.localeCompare(b.path) ||
      a.line - b.line
  );
}
