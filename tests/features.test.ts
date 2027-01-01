// Run: node --experimental-strip-types --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bucketOf,
  dueLabel,
  extractDue,
  normalizeDue,
  parseTasks,
  relativeDate,
  sortTasks,
  toggleTaskInContent,
} from "../src/features/tasks-core.ts";
import {
  appendUnderHeading,
  diffLines,
  expandTemplate,
  formatDate,
  stripFrontmatter,
  titleFromText,
  wordStats,
} from "../src/features/text-core.ts";
import { VaultCore } from "../src/backend/vaultcore.ts";
import { historyList, historyRead, historySnapshot, writeAttachment, KEEP } from "../src/backend/history.ts";

test("parseTasks: checkboxes, due formats, tags, skips frontmatter/code/empty", () => {
  const md = [
    "---",
    "title: x",
    "todo: - [ ] not a task",
    "---",
    "- [ ] Write report 📅 2026-12-20 #work",
    "  * [x] Sub done",
    "1. [ ] Numbered due:2026-12-01",
    "- [ ] ",
    "```",
    "- [ ] in code",
    "```",
    "- [X] Caps done [due:: 2026-01-02]",
    "+ [ ] Plus @due(2026-03-04)",
    "- not a task",
  ].join("\n");
  const t = parseTasks("A.md", md);
  assert.equal(t.length, 5);
  assert.deepEqual(
    t.map((x) => [x.line, x.done, x.due, x.title]),
    [
      [4, false, "2026-12-20", "Write report #work"],
      [5, true, null, "Sub done"],
      [6, false, "2026-12-01", "Numbered"],
      [11, true, "2026-01-02", "Caps done"],
      [12, false, "2026-03-04", "Plus"],
    ]
  );
  assert.deepEqual(t[0].tags, ["work"]);
  assert.equal(t[1].indent, 2);
  assert.equal(extractDue("x due: 2026-05-06 y").due, "2026-05-06");
});

test("toggleTaskInContent: by line, follows moved lines, null when gone", () => {
  const md = "# T\n- [ ] one\n- [ ] two\n";
  assert.equal(toggleTaskInContent(md, 2, "two", true), "# T\n- [ ] one\n- [x] two\n");
  // A line was inserted above by someone else: find it by text.
  assert.equal(toggleTaskInContent("new\n" + md, 2, "two", true), "new\n# T\n- [ ] one\n- [x] two\n");
  assert.equal(toggleTaskInContent("# T\n- [x] one\n", 1, "one", false), "# T\n- [ ] one\n");
  assert.equal(toggleTaskInContent(md, 1, "gone", true), null);
});

test("relative due dates, buckets, labels, sort", () => {
  const now = new Date(2026, 11, 15); // Tue 2026-12-15
  assert.equal(relativeDate("today", now), "2026-12-15");
  assert.equal(relativeDate("tomorrow", now), "2026-12-16");
  assert.equal(relativeDate("fri", now), "2026-12-18");
  assert.equal(relativeDate("tuesday", now), "2026-12-22");
  assert.equal(relativeDate("+2w", now), "2026-12-29");
  assert.equal(relativeDate("nope", now), null);
  assert.equal(normalizeDue("Call Bob due:tomorrow", now), "Call Bob 📅 2026-12-16");
  assert.equal(normalizeDue("Ship due:2026-12-31", now), "Ship 📅 2026-12-31");
  assert.equal(normalizeDue("due:someday", now), "due:someday");
  const today = "2026-12-15";
  assert.equal(bucketOf("2026-12-01", today), "overdue");
  assert.equal(bucketOf(today, today), "today");
  assert.equal(bucketOf("2026-12-22", today), "upcoming");
  assert.equal(bucketOf("2026-12-23", today), "later");
  assert.equal(bucketOf(null, today), "none");
  assert.equal(dueLabel("2026-12-16", today), "Tomorrow");
  assert.equal(dueLabel("2026-12-12", today), "3d overdue");
  const s = sortTasks([
    { path: "b", line: 0, text: "", title: "", done: false, due: null, tags: [], indent: 0 },
    { path: "a", line: 0, text: "", title: "", done: true, due: "2020-01-01", tags: [], indent: 0 },
    { path: "c", line: 0, text: "", title: "", done: false, due: "2026-01-01", tags: [], indent: 0 },
  ]);
  assert.deepEqual(s.map((x) => x.path), ["c", "b", "a"]);
});

test("formatDate + expandTemplate", () => {
  const d = new Date(2026, 11, 15, 9, 5, 7); // Tuesday
  assert.equal(formatDate(d, "YYYY-MM-DD HH:mm:ss"), "2026-12-15 09:05:07");
  assert.equal(formatDate(d, "dddd, MMMM D YYYY"), "Tuesday, December 15 2026");
  assert.equal(formatDate(d, "ddd D MMM, h:mm a"), "Tue 15 Dec, 9:05 am");
  assert.equal(formatDate(d, "YYYY-[W]WW"), "2026-W51");
  const r = expandTemplate(
    "---\ntitle: {{title}}\ncreated: {{datetime}}\n---\n# {{ title }}\n{{date:dddd}} · {{yesterday}} · {{tomorrow}} · {{date+7d}}\n{{cursor}}\n{{unknown}} in {{folder}}",
    { title: "Plan", date: d, folder: "Work" }
  );
  assert.equal(
    r.text,
    "---\ntitle: Plan\ncreated: 2026-12-15 09:05\n---\n# Plan\nTuesday · 2026-12-14 · 2026-12-16 · 2026-12-22\n\n{{unknown}} in Work"
  );
  assert.equal(r.text.slice(r.cursor!), "\n{{unknown}} in Work");
  assert.equal(expandTemplate("no cursor", { title: "", date: d }).cursor, null);
  assert.equal(stripFrontmatter("---\na: 1\n---\n\nBody\n"), "Body\n");
  assert.equal(stripFrontmatter("Body"), "Body");
});

test("appendUnderHeading: section end, placeholder task, missing heading", () => {
  const daily = "# Day\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n";
  assert.equal(appendUnderHeading(daily, "Focus", "- [ ] Ship"), "# Day\n\n## Focus\n- [ ] Ship\n\n## Notes\n\n## Log\n");
  const a = appendUnderHeading(daily, "Log", "- 09:00 hello");
  assert.equal(a, "# Day\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n- 09:00 hello\n");
  assert.equal(appendUnderHeading(a, "log", "- 10:00 again"), "# Day\n\n## Focus\n- [ ] \n\n## Notes\n\n## Log\n- 09:00 hello\n- 10:00 again\n");
  assert.equal(appendUnderHeading("# Day\n## Notes\nx\n## Log\n", "Notes", "y"), "# Day\n## Notes\nx\ny\n\n## Log\n");
  assert.equal(appendUnderHeading("Body\n", "Inbox", "- a"), "Body\n\n## Inbox\n- a\n");
  assert.equal(appendUnderHeading("", "Inbox", "- a"), "## Inbox\n- a\n");
});

test("diffLines", () => {
  const ops = diffLines("a\nb\nc\nd", "a\nB\nc\nd\ne");
  assert.deepEqual(
    ops.map((o) => `${o.op[0]}${o.text}`),
    ["sa", "db", "aB", "sc", "sd", "ae"]
  );
  assert.ok(diffLines("same", "same").every((o) => o.op === "same"));
});

test("wordStats + titleFromText", () => {
  assert.deepEqual(wordStats("---\ntitle: x y z\n---\nHello brave new world — ok"), { words: 6, chars: 21, minutes: 1 });
  assert.equal(titleFromText("\n# Meeting: with Ana/Bob\nmore"), "Meeting with Ana Bob");
  assert.equal(titleFromText("- [ ] buy milk"), "buy milk");
  assert.equal(titleFromText("   "), "Untitled");
  assert.ok(titleFromText("word ".repeat(40)).length <= 60);
});

test("web history: snapshots dedupe, list newest first, prune, safe paths; attachments", () => {
  const v = new VaultCore("T", {});
  v.write("Notes/A.md", "# A");
  assert.equal(historySnapshot(v, "Notes/A.md", "v1", "open", 1000), true);
  assert.equal(historySnapshot(v, "Notes/A.md", "v1", "edit", 2000), false);
  assert.equal(historySnapshot(v, "Notes/A.md", "v2", "ai", 500), true); // clock went back: id still increases
  const l = historyList(v, "Notes/A.md");
  assert.deepEqual(l.map((e) => [e.ts, e.source]), [[1001, "ai"], [1000, "open"]]);
  assert.equal(historyRead(v, "Notes/A.md", l[0].id), "v2");
  for (let i = 0; i < KEEP + 3; i++) historySnapshot(v, "Notes/A.md", `x${i}`, "edit", 5000 + i);
  assert.equal(historyList(v, "Notes/A.md").length, KEEP);
  // History files are hidden: never indexed as notes.
  assert.equal(v.index().filter((n) => n.path.startsWith(".mymind")).length, 0);
  assert.throws(() => historyList(v, "../x.md"));
  assert.throws(() => historyRead(v, "Notes/A.md", "../../x"));
  const enc = new TextEncoder();
  assert.equal(writeAttachment(v, "attachments", "shot.png", enc.encode("1")), "attachments/shot.png");
  assert.equal(writeAttachment(v, "attachments", "shot.png", enc.encode("2")), "attachments/shot 1.png");
  assert.equal(writeAttachment(v, "attachments", "a:b.pdf", enc.encode("3")), "attachments/a-b.pdf");
  assert.throws(() => writeAttachment(v, ".mymind", "x.png", enc.encode("4")));
});
