// Note templates: any note in `Templates/` is a template. Variables: see expandTemplate (text-core).
import { api } from "../api";
import { expandTo, refreshAll } from "../ui/actions";
import { promptModal } from "../ui/modal";
import { openPalette, rank, type PaletteItem } from "../ui/palette";
import { activeTab, dirname, markOwnWrite, state, stem, titleOf } from "../ui/state";
import { activeNoteView, openNote } from "../ui/tabs";
import { toast } from "../ui/toast";
import { dailyDate, DAILY_TEMPLATE, ensureDaily, neighbourDay, TEMPLATES_DIR } from "./daily";
import { placeCursor } from "./noteio";
import { expandTemplate, stripFrontmatter } from "./text-core";

const STARTERS: Record<string, string> = {
  "Daily.md": `---
title: "{{date}}"
tags: [daily]
created: {{datetime}}
---

# {{date:dddd, MMMM D YYYY}}

## Focus
- [ ] {{cursor}}

## Notes

## Log
`,
  "Meeting.md": `---
title: "{{title}}"
tags: [meeting]
created: {{datetime}}
---

# {{title}}
**When:** {{date:ddd D MMM YYYY, HH:mm}} · **With:**

## Agenda
- {{cursor}}

## Notes

## Decisions

## Action items
- [ ]
`,
  "Project.md": `---
title: "{{title}}"
tags: [project]
status: active
created: {{datetime}}
---

# {{title}}

## Goal
{{cursor}}

## Milestones
- [ ]

## Log
- {{date}} Started

## Related
`,
  "Idea.md": `---
title: "{{title}}"
tags: [idea]
created: {{datetime}}
---

# {{title}}

{{cursor}}

## Why it matters

## Next step
- [ ]
`,
};

export function templates() {
  return state.index.filter((n) => n.path.startsWith(`${TEMPLATES_DIR}/`)).sort((a, b) => a.path.localeCompare(b.path));
}

async function createStarters(): Promise<void> {
  for (const [name, body] of Object.entries(STARTERS)) {
    const path = `${TEMPLATES_DIR}/${name}`;
    if (state.byPath.has(path)) continue;
    markOwnWrite(path);
    await api.writeNote(path, body);
  }
  await refreshAll();
  toast("Starter templates added", { kind: "success", detail: `${TEMPLATES_DIR}/ · Daily, Meeting, Project, Idea` });
}

/** Ask for a template (creating the starter set on first use). */
async function pickTemplate(title: string): Promise<string | null> {
  if (!templates().length) await createStarters();
  return new Promise((resolve) => {
    let picked: string | null = null;
    const items = (): PaletteItem[] =>
      templates().map((n) => ({
        title: stem(n.path),
        sub: n.path,
        icon: "copy",
        group: "Templates",
        run: () => {
          picked = n.path;
        },
      }));
    openPalette({ placeholder: title, mode: "Template", source: (q) => rank(q, items()), empty: `No templates in ${TEMPLATES_DIR}/` });
    // The palette has no close callback: resolve once it is gone.
    const iv = window.setInterval(() => {
      if (!document.querySelector(".palette")) {
        clearInterval(iv);
        resolve(picked);
      }
    }, 80);
  });
}

/** New note from a template (Ctrl+Shift+N). */
export async function newFromTemplate(dir?: string) {
  const tplPath = await pickTemplate("Pick a template for the new note…");
  if (!tplPath) return;
  const t = activeTab();
  const folder = dir ?? (t?.path && !t.path.startsWith(`${TEMPLATES_DIR}/`) ? dirname(t.path) : "");
  const title = await promptModal(`New ${stem(tplPath)} note`, {
    label: folder ? `In folder “${folder}”` : "In the vault root",
    value: stem(tplPath) === "Meeting" ? `Meeting ${new Date().toISOString().slice(0, 10)}` : "Untitled",
    ok: "Create",
  });
  if (!title) return;
  try {
    const tpl = await api.readNote(tplPath);
    // Titles land in YAML strings ("{{title}}"): keep them quote-safe.
    const { text, cursor } = expandTemplate(tpl, { title: title.replace(/"/g, "'"), date: new Date(), folder });
    const path = await api.createNote(folder, title, text);
    markOwnWrite(path);
    expandTo(path);
    await refreshAll();
    await openNote(path, { newTab: true, mode: "edit" });
    if (cursor !== null) setTimeout(() => placeCursor(cursor), 120);
  } catch (e) {
    toast("Could not create note", { kind: "error", detail: String(e) });
  }
}

/** Insert a template (without its frontmatter) at the cursor of the open note. */
export async function insertTemplate() {
  const t = activeTab();
  if (!t?.path) return toast("Open a note first", { kind: "warn" });
  const path = t.path;
  const tplPath = await pickTemplate("Insert which template?");
  if (!tplPath) return;
  const tpl = stripFrontmatter(await api.readNote(tplPath));
  const { text } = expandTemplate(tpl, { title: titleOf(path), date: new Date(), folder: dirname(path) });
  activeNoteView()?.insertAtCursor(text);
}

/** Save the open note as a new template. */
export async function saveAsTemplate() {
  const t = activeTab();
  if (!t?.path) return toast("Open a note first", { kind: "warn" });
  const name = await promptModal("Save as template", { label: `Saved to ${TEMPLATES_DIR}/ · use {{title}}, {{date}}, {{cursor}}…`, value: titleOf(t.path), ok: "Save" });
  if (!name) return;
  const path = await api.createNote(TEMPLATES_DIR, name, t.content);
  markOwnWrite(path);
  await refreshAll();
  toast("Template saved", { kind: "success", detail: path, action: { label: "Open", run: () => void openNote(path, { newTab: true, mode: "edit" }) } });
}

/** Open (creating from the template if needed) the daily note for a date. */
export async function openDaily(date: Date) {
  try {
    const p = await ensureDaily(date);
    expandTo(p);
    await refreshAll();
    await openNote(p, { newTab: !dailyDate(activeTab()?.path) });
  } catch (e) {
    toast("Could not open daily note", { kind: "error", detail: String(e) });
  }
}

/** Previous / next daily note, relative to the open daily note (or today). */
export function stepDaily(dir: -1 | 1) {
  const cur = dailyDate(activeTab()?.path) ?? new Date();
  void openDaily(neighbourDay(cur, dir));
}

export async function editDailyTemplate() {
  if (!state.byPath.has(DAILY_TEMPLATE)) {
    markOwnWrite(DAILY_TEMPLATE);
    await api.writeNote(DAILY_TEMPLATE, STARTERS["Daily.md"]);
    await refreshAll();
  }
  await openNote(DAILY_TEMPLATE, { newTab: true, mode: "edit" });
}
