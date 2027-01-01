# sekanote vault conventions (for AI assistants)

You are writing notes into a **sekanote** vault: a folder of plain Markdown (`.md`) files.
The human reads them in the sekanote desktop app, which renders everything below.
Follow these rules so notes look great and stay organized.

## 1. Files and folders
- One topic per note. File name = short human title, e.g. `Rust Async Basics.md`.
- Use nested folders for structure, e.g. `Projects/sekanote/Roadmap.md`, `Research/AI/Agents.md`, `Journal/2026/2026-12-15.md`.
- Never put secrets in notes.

## 2. Frontmatter (always include it)
```yaml
---
title: Rust Async Basics
created: 2026-12-15 14:30
source: claude            # claude | gpt | human | web
tags: [rust, async, learning]
summary: One sentence describing the note.
status: draft             # optional: draft | active | done | archived
---
```
Tags are lowercase, use `-` for spaces and `/` for hierarchy (`ai/agents`). You can also tag inline with `#tag`.

## 3. Linking
- Link related notes with wiki links: `[[Rust Async Basics]]` or `[[Projects/sekanote/Roadmap|the roadmap]]`.
- Linking to a note that doesn't exist yet is fine; it shows up as a "ghost" node in the graph.
- End notes with a `## Related` section listing links.

## 4. Diagrams (Mermaid)
Use a fenced `mermaid` block. Flowcharts, sequence, class, state, ER, gantt, pie, mindmap, timeline, journey, quadrant, gitGraph all work.
````
```mermaid
flowchart LR
  Idea --> Draft --> Review --> Done
```
````

## 5. Charts
Use a fenced `chart` block with YAML. Types: `bar`, `line`, `area`, `pie`, `doughnut`, `radar`, `polar`, `scatter`.
````
```chart
type: bar
title: Weekly focus hours
labels: [Mon, Tue, Wed, Thu, Fri]
series:
  - name: Deep work
    data: [3, 4, 2, 5, 4]
  - name: Meetings
    data: [2, 1, 3, 1, 2]
stacked: true        # optional
```
````
For full control, a `chartjs` block accepts a raw Chart.js JSON config.

## 6. Tables from CSV
````
```csv
Name, Language, Stars
tauri, Rust, 90000
```
````

## 7. Math, callouts, tasks
- Math: inline `$E = mc^2$`, block `$$ ... $$` (KaTeX).
- Callouts: `> [!note]`, `> [!tip]`, `> [!warning]`, `> [!danger]`, `> [!info]`, `> [!success]`, `> [!question]`, `> [!quote]`. Add a title after it: `> [!tip] Pro move`.
- Tasks: `- [ ] todo` and `- [x] done` (clickable in the app).
- Code: fenced blocks with a language for syntax highlighting.
- Highlight: `==important==`.

## 8. Updating notes
Prefer appending a dated section (`## Update 2026-12-15`) over rewriting a human's note.

## 9. Handwriting and highlights (`.ink.json`)
Notes written on with a pen have a sidecar next to them: `Journal/Today.md` → `Journal/Today.ink.json`.
- **Use the MCP tools instead of parsing it**: `list_ink` (which notes have ink), `read_ink(path)` (regions with the note text they sit on, an image of each handwriting region to read, highlights as their quoted text), `ink_to_text(path, region_id, text)` (puts your transcription into the note after the anchored block and removes those strokes; `mode: "insert_keep"` keeps them, `"replace"` replaces the block).
- When asked to "turn my handwriting into text": `read_ink`, read each image, then `ink_to_text` per region. Keep the user's words; fix only obvious misreads.
- Never rewrite or delete a `.ink.json` by hand. Editing or moving the note is fine: ink finds its paragraph again by content.

Format (JSON, version `v: 3`; every version only adds optional fields, keep unknown fields):
```json
{ "v": 3, "width": 820,
  "page": { "width": 820, "background": "none|lines|grid|dots|margin", "spacing": 32, "fixed": true },
  "strokes": [{ "id": "…", "tool": "pen|marker|highlighter", "color": "auto|#hex", "size": 2.4,
                "points": [[x, y, pressure, ms, tilt?], …],
                "anchor": { "line": 12, "top": 340.5,
                            "b": { "t": "p", "h": "9f3a…", "s": "first 64 chars of the block", "e": "last 32 chars", "n": 0 },
                            "o": 1 },
                "hl": { "s": 10, "e": 21, "q": "highlighted words", "x": 0, "y": 0, "w": 0, "n": 1 } }],
  "texts":  [{ "id": "…", "x": 0, "y": 0, "w": 160, "text": "typed text box", "em": 1, "md": true, "anchor": { … } }],
  "shapes": [{ "id": "…", "kind": "line|arrow|rect|ellipse", "x1": 0, "y1": 0, "x2": 0, "y2": 0, "anchor": { … } }] }
```
- Coordinates are pixels of the note's text column at `width` (x from its left edge, y from its top).
- `page` (optional) is the fixed page layout: notes with ink are laid out at a text column `page.width` px wide on every device and scaled to fit, so ink coordinates map to the same words everywhere. `background` is the paper (ruled, grid, dots, ruled with a margin line), `spacing` its line distance in page px, `fixed: false` = the note opted out (text reflows; ink follows by `anchor`). A sidecar may hold only `page` (a background on a note without ink); keep it.
- `anchor` is the block (paragraph, heading, list, …) the item was drawn on: `line` = its 0-based line in the markdown file, `top` = its y when last saved, `b` = its fingerprint (`t` tag, `h` FNV-1a hash of the rendered text, `s`/`e` start/end of that text, `n` = which of several identical blocks). The app finds the block by `b` first, then by `line`; `o: 1` means the block was deleted (the ink is kept, shown dimmed).
- `hl` (highlighter only) is the exact text it covers (`q`, character offsets `s`–`e` in the block's text), so highlights follow their words when text re-wraps.
