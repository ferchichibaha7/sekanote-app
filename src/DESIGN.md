# sekanote design system: "calm paper, one spark"

Principles:
1. **Quiet chrome, loud content.** UI is neutral warm graphite / warm paper. The note is the hero.
2. **One accent** (signal orange `--accent`), used sparingly: active states, links, caret, focus, the logo. No gradients, no glows, no neon, no purple.
3. **Fewer boxes.** Prefer whitespace and type hierarchy over borders/cards. Borders are 1px hairlines, used rarely.
4. **Alive through motion, not decoration.** Smooth 160–240ms ease-out transitions, gentle enter animations, hover feedback, springy popovers. Respect `prefers-reduced-motion`.
5. **Wide and roomy.** Default content width is WIDE (1080px); user can switch Normal (760) / Wide (1080) / Full. Zoom 70–170%.

sekanote and sekadrop are one family: same tokens, sidebar shell, controls, icons and type. Only the accent and logo differ
(sekanote orange, sekadrop mint, sekadev black/white). sekadrop keeps its copy in `exchange/web/seka.css`: change both.

## Tokens (defined in src/styles.css; everyone uses only these)
```
:root (shared)
  --font-ui: "Geist Variable", Inter, system-ui, sans-serif;      (import "@fontsource-variable/geist")
  --font-mono: "Geist Mono Variable", ui-monospace, monospace;    (import "@fontsource-variable/geist-mono")
  --font-read: var(--font-ui);
  --radius-sm: 6px; --radius: 8px; --radius-lg: 12px;
  --ease: cubic-bezier(.2,.8,.2,1); --spring: cubic-bezier(.34,1.56,.64,1); --dur: 180ms;
  --zoom: 1;            (content scale, set by the shell on .note-page / editor host; content font sizes are in em/rem * var(--zoom))
  --content-width: 1080px;
dark:
  --bg #0F0F0E   --bg-2 #161615 (sidebar)  --bg-3 #1E1E1C (hover)  --bg-4 #282826 (active/pressed)
  --border #252523  --border-2 #353431
  --text #EDECE9  --text-2 #A09F9A  --text-3 #84837E
  --accent #FF6A3D  --accent-text #FF8F6B (links/text on dark)  --accent-soft rgba(255,106,61,.13)
  --accent-2 #7DD3C0 (secondary, rare: inline code tint)
  --danger #F2555A --warning #F5B83D --success #4CC38A --info #5BA4F5
  --shadow 0 12px 40px -12px rgba(0,0,0,.6), 0 0 0 1px var(--border)
light:
  --bg #FBFAF8  --bg-2 #F4F3F0  --bg-3 #ECEBE7  --bg-4 #E2E1DC
  --border #E7E5E0  --border-2 #D7D5CF
  --text #1B1A19  --text-2 #5E5D59  --text-3 #75736E
  --accent #F0501F  --accent-text #D2431A  --accent-soft rgba(240,80,31,.10)
  --accent-2 #0F8F7A
  --danger #D93D42 --warning #C98A0B --success #1F9D63 --info #2F7FD8
  --shadow 0 12px 40px -14px rgba(30,25,20,.25), 0 0 0 1px var(--border)
```
Chart/diagram palette (both themes, in order): `#FF6A3D #5BA4F5 #4CC38A #F5B83D #E879A6 #7DD3C0 #B8A58A #A09F9A`
(i.e. orange, blue, green, amber, pink, teal, sand, gray). Never purple-first.

## Type scale
UI 13px/1.4 (labels 12px, section captions 11px uppercase tracking .06em text-3).
Reading: base 17px * zoom, line-height 1.72, paragraphs max ~75ch NOT enforced in wide mode (content width governs).
Note title 2.4em weight 650 letter-spacing -0.025em. h1 1.9em, h2 1.45em, h3 1.2em, weights 600–650, tight tracking, no underlines on h2 (no rules under headings).

## Icons & logo
Phosphor icons via `icon(name, size, weight?)` from src/ui/icons.ts (regular default; "fill"/"duotone"/"bold" available). Call `await loadIcons()` before first render (main.ts).
Names available: see NAMES in icons.ts (includes new: zoomIn, zoomOut, eye, width, clipboard, text, arrowRight).
Logo: `logo(size)` returns the orange rounded-square page with a face. Wordmark: "sekanote" in --font-ui weight 650, letter-spacing -0.03em, color --text. No gradient text anywhere.

## Layout (shell)
- NO activity rail, NO status bar, NO always-on right panel.
- Sidebar (default 248px, resizable 200–420, Ctrl+B collapses with a smooth width animation): bg-2, no border except a hairline on its right edge.
  - Top: vault switcher row (logo 18px + vault name + caret) and a collapse-sidebar icon button on the right.
  - "Search ⌘K" field-looking button (opens the command palette / quick open).
  - Nav rows (28px, icon 16 + label, text-2 → text on hover, active row bg-3 + text): Today, Graph, Tags, Search. Search/Tags swap the lower sidebar area into that view with a back button header.
  - Section caption "NOTES" with + (new note), new-folder and a … menu (new folder / new folder in the current note's folder, paste from AI, sort by name / modified, folders first, expand all / collapse all).
  - File tree: 28px rows, 16px indent guides as faint hairlines, folder caret animates rotation, folder note counts in text-3 (replaced by row actions on hover), active note row: bg-3 + text + 2px accent bar on the left. Expanded folders are remembered (prefs.expanded); an open empty folder shows an italic "Empty folder" line.
  - Row actions: hover shows + note / + folder / ⋯ (folders) or ⋯ (notes). On touch screens (`hover: none` or `body.is-touch`) only ⋯ shows, always. Right-click, ⋯ and a touch long-press (lift without moving) open the same row menu.
  - Moving: drag a row (mouse: press + move; touch/pen: long-press then move). A ghost chip follows the pointer with "→ folder"; the drop folder gets the accent outline, empty space = vault root, hovering a closed folder opens it after ~0.65s, the tree auto-scrolls near its edges, Esc cancels. "Move to…" is a searchable folder palette (matches full paths, offers "New folder …" for a typed path that doesn't exist).
  - New folder accepts nested paths (`Projects/2027/Q1` creates every level). Deleting a folder confirms with the number of notes/subfolders inside and goes to `.trash`.
  - Note header breadcrumb: vault root + each folder as a tappable segment that opens the sidebar and reveals that folder.
  - Bottom: small row: Connect AI (sparkle) · theme toggle · settings. Icons only with tooltips, text-3.
- Main area: top bar 38px with minimal tabs (text only, 12.5px; active = bg-3 pill; dirty = small accent dot replacing the ×; × appears on hover), "+" new tab. Right side of top bar: outline/backlinks toggle icon (list-dashes) and "…" note menu.
- Note page (scroll container) centered column `min(var(--content-width), 100% - 96px)`:
  - Header: NO card, NO breadcrumbs strip, NO segmented control. Just:
    - a quiet path line above the title: `Showcase / ` in text-3 12.5px (clickable segments),
    - the title (big),
    - one meta line in text-3 12.5px: `Edited 3m ago · 320 words · 2 min read` then tags as `#tag` in text-2 (hover accent), then source as a tiny pill if frontmatter.source exists (e.g. "claude" / "gpt") using --bg-3,
    - a "Properties" disclosure (caret + "Properties", text-3) that expands a simple two-column key/value list with hairline rows. Collapsed by default.
  - Then the rendered body. In Edit mode the same header stays (title not editable there; frontmatter is in the source).
- Floating **dock** (bottom-center, 12px above the edge): pill, bg-2 at ~85% + backdrop-filter blur(16px), hairline border, --shadow. Contents (icon buttons 30px, tooltips with shortcuts):
  `[Read | Edit | Split]` (3 icons: book, pencil, columns; active one bg-4 + text) · divider · `[zoomOut] 100% [zoomIn]` (clicking % resets) · divider · `[width]` cycles Normal/Wide/Full with a tiny label tooltip · `[panelRight]` outline/backlinks slide-over.
  Dock fades to opacity .35 after 2.5s without mouse movement over the page and while typing; back to 1 on mouse move. Shortcuts: Ctrl+= / Ctrl+- / Ctrl+0 zoom, Ctrl+E read/edit, Ctrl+\ split, Ctrl+Shift+W width cycle (avoid conflicts).
- Outline/backlinks: slide-over panel from the right (300px, bg-2, hairline left border), animated translateX, closes on Esc. Sections: Outline, Backlinks, (no properties; those are in header).
- Welcome (no tabs): vertically centered column 560px: logo 40px, greeting "Good morning/afternoon/evening" 28px weight 600, a large search input (quick open inline results as you type), then "Recent" list (6 notes: title + folder in text-3 + relative time right-aligned), then 3 quiet text buttons: New note · Today · Connect AI.
- Palette (Ctrl+K / Ctrl+P): 640px wide, top 18vh, bg-2, --shadow, radius-lg, input 15px no border; items 36px; selected item bg-3 with accent left bar; enter animation scale .98→1 + fade 140ms with --spring.
- Toasts bottom-right, bg-2, hairline, small; AI-updated toast shows a tiny sparkle icon in accent.
- Modals: same surface style as palette.
- Scrollbars thin, transparent track, thumb --border-2.
- Note switch animation: body fades in + translateY(4px) 220ms.

## Paste from AI
Shortcut Ctrl+Shift+V (when not in the editor or when editor is not focused; inside the editor keep normal paste), command "Paste note from AI (clipboard)", and in the NOTES … menu. Reads clipboard via `readText` from "@tauri-apps/plugin-clipboard-manager", calls `api.importMarkdown(text, currentDir() || "Inbox")`, refreshes, opens the first created note, toast "Imported N notes".
