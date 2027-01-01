// Daily notes with templates: `Daily/YYYY-MM-DD.md`, created from `Templates/Daily.md` when it exists.
import { api, count } from "../api";
import { markOwnWrite, state } from "../ui/state";
import { expandTemplate } from "./text-core";
import { ymd } from "./tasks-core";

export const DAILY_DIR = "Daily";
export const TEMPLATES_DIR = "Templates";
export const DAILY_TEMPLATE = `${TEMPLATES_DIR}/Daily.md`;
const DAILY_RE = /^Daily\/(\d{4}-\d{2}-\d{2})\.md$/;

export function dailyPath(d: Date): string {
  return `${DAILY_DIR}/${ymd(d)}.md`;
}

/** The date of a daily note path, or null. */
export function dailyDate(path: string | undefined | null): Date | null {
  const m = path ? DAILY_RE.exec(path) : null;
  if (!m) return null;
  const [y, mo, d] = m[1].split("-").map(Number);
  return new Date(y, mo - 1, d);
}

/** Built-in daily layout (same as the backend's), for days other than today. */
export const DEFAULT_DAILY = "---\ntitle: \"{{date}}\"\ntags: [daily]\ncreated: {{datetime}}\n---\n\n# {{date:dddd, MMMM D YYYY}}\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n";

async function exists(path: string): Promise<boolean> {
  if (state.byPath.has(path)) return true;
  try {
    await api.readNote(path);
    return true;
  } catch {
    return false;
  }
}

/** Make sure the daily note for `date` exists (from the user's template if any). Returns its path. */
export async function ensureDaily(date = new Date()): Promise<string> {
  const path = dailyPath(date);
  if (await exists(path)) return path;
  let tpl: string | null = null;
  try {
    tpl = await api.readNote(DAILY_TEMPLATE);
  } catch {
    tpl = null;
  }
  const isToday = ymd(date) === ymd(new Date());
  if (tpl === null && isToday) {
    const p = await api.dailyNote();
    count.did("note");
    markOwnWrite(p);
    return p;
  }
  // Keep "now" as the time of day, on the requested date.
  const now = new Date();
  const when = new Date(date.getFullYear(), date.getMonth(), date.getDate(), now.getHours(), now.getMinutes());
  const { text } = expandTemplate(tpl ?? DEFAULT_DAILY, { title: ymd(date), date: when, folder: DAILY_DIR });
  markOwnWrite(path);
  await api.writeNote(path, text);
  count.did("note");
  markOwnWrite(path);
  return path;
}

/** Existing daily note dates, sorted ascending (YYYY-MM-DD). */
export function dailyDates(): string[] {
  return state.index
    .map((n) => DAILY_RE.exec(n.path)?.[1])
    .filter((x): x is string => !!x)
    .sort();
}

/** The neighbouring daily note: the previous/next existing one, or the adjacent day. */
export function neighbourDay(from: Date, dir: -1 | 1): Date {
  const cur = ymd(from);
  const all = dailyDates();
  const hit = dir < 0 ? all.filter((d) => d < cur).pop() : all.find((d) => d > cur);
  if (hit) {
    const [y, m, d] = hit.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date(from.getFullYear(), from.getMonth(), from.getDate() + dir);
}
