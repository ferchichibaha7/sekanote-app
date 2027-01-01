// "Connect AI" and Settings modals.
import { openVaultManager } from "./vaults";
import { openSyncPanel } from "./sync";
import { api, canCount, count, isWeb } from "../api";
import { pickVaultFolder, setTheme } from "./actions";
import { esc, h, icon } from "./icons";
import { modal } from "./modal";
import { savePrefs, state, type Mode } from "./state";
import { toast } from "./toast";

function codeBlock(text: string): HTMLElement {
  const el = h(`<div class="code-block"><pre></pre><button class="btn sm copy">${icon("copy", 13)}Copy</button></div>`);
  el.querySelector("pre")!.textContent = text;
  el.querySelector<HTMLElement>(".copy")!.onclick = async () => {
    await navigator.clipboard.writeText(text);
    toast("Copied to clipboard", { kind: "success" });
  };
  return el;
}

export async function openConnectAI() {
  const m = modal("Connect Claude, GPT & other AIs", { wide: true });
  if (isWeb) return connectAIWeb(m);
  m.body.innerHTML = `<p>Your vault is a plain folder of Markdown files. Anything that writes <code>.md</code> files into it shows up here <b>instantly</b> (sekanote watches the folder). For the best results, connect your AI directly:</p>`;
  let exe = "sekanote";
  let root = state.vault?.root ?? "~/sekanote/Notes";
  try {
    [exe, root] = await api.mcpCommand();
  } catch {
    /* fall back to defaults */
  }
  const cfg = JSON.stringify({ mcpServers: { mymind: { command: exe, args: ["mcp", "--vault", root] } } }, null, 2);
  const auto = h(`<div class="sync-hero"><h3>Connect Claude in one click</h3>
    <p>Adds sekanote to the Claude desktop app and Claude Code on this computer, so Claude can read and write your notes.</p></div>`);
  const go = h<HTMLButtonElement>(`<button class="btn primary lg">${icon("bot", 16)}Connect Claude</button>`);
  const result = h(`<div class="sync-hint"></div>`);
  go.onclick = async () => {
    go.disabled = true;
    try {
      const lines = await api.mcpInstall();
      result.innerHTML = lines.map((l) => `<div>${esc(l)}</div>`).join("");
      toast("Claude connected", { kind: "success" });
    } catch (e) {
      result.textContent = String(e);
    } finally {
      go.disabled = false;
    }
  };
  auto.append(go, result);
  m.body.appendChild(auto);
  const manual = h(`<p class="sync-hint" style="margin-top:18px">Or set it up by hand:</p>`);
  m.body.appendChild(manual);
  const step = (n: number, title: string, desc: string) =>
    h(`<div class="step"><span class="num">${n}</span><div><h4>${esc(title)}</h4><div>${desc}</div></div></div>`);

  m.body.appendChild(
    step(1, "Claude Desktop (MCP)", `Add this to <code>${/Windows/.test(navigator.userAgent) ? "%APPDATA%\\Claude\\" : "~/.config/Claude/"}claude_desktop_config.json</code>, then restart Claude. Claude gets tools to search, read, write, append and move notes.`)
  );
  m.body.appendChild(codeBlock(cfg));
  m.body.appendChild(step(2, "Claude Code (MCP)", "Run once in a terminal:"));
  m.body.appendChild(codeBlock(`claude mcp add --scope user sekanote -- "${exe}" mcp --vault "${root}"`));
  m.body.appendChild(
    step(3, "ChatGPT, Gemini & others", `Paste these conventions into Custom Instructions or a Project so their notes use the right frontmatter, tags, links, Mermaid diagrams and chart blocks. Then copy their answer and press <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>V</kbd> in sekanote to turn it into notes.`)
  );
  const conv = h(`<div class="code-block"><pre>Loading…</pre></div>`);
  m.body.appendChild(conv);
  try {
    const text = await api.conventions();
    conv.replaceWith(codeBlock(text));
  } catch (e) {
    conv.querySelector("pre")!.textContent = String(e);
  }
  const done = h<HTMLButtonElement>(`<button class="btn primary">Done</button>`);
  done.onclick = () => m.close();
  m.foot.appendChild(done);
}

/** Web version: no local MCP server, so AIs connect through conventions + paste (or the desktop app). */
async function connectAIWeb(m: ReturnType<typeof modal>) {
  m.body.innerHTML = `<p>In the browser, AIs add notes through copy and paste. Paste these conventions into Claude, ChatGPT or Gemini (Custom Instructions or a Project) so their notes use the right frontmatter, tags, links, Mermaid diagrams and chart blocks. Then copy their answer and press <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>V</kbd> in sekanote to turn it into notes.</p>
    <p class="sync-hint">Want Claude to read and write your vault directly (MCP)? Use the sekanote desktop app with sync on (same Google account), and the notes show up here too.</p>`;
  const conv = h(`<div class="code-block"><pre>Loading…</pre></div>`);
  m.body.appendChild(conv);
  try {
    conv.replaceWith(codeBlock(await api.conventions()));
  } catch (e) {
    conv.querySelector("pre")!.textContent = String(e);
  }
  const done = h<HTMLButtonElement>(`<button class="btn primary">Done</button>`);
  done.onclick = () => m.close();
  m.foot.appendChild(done);
}

export function openSettings() {
  const m = modal("Settings");
  const row = (title: string, desc: string, control: HTMLElement) => {
    const r = h(`<div class="setting-row"><div class="sl"><b>${esc(title)}</b><span>${desc}</span></div></div>`);
    r.appendChild(control);
    return r;
  };
  const seg = <T extends string>(opts: [T, string][], cur: T, set: (v: T) => void) => {
    const s = h(`<div class="seg"></div>`);
    for (const [v, label] of opts) {
      const b = h<HTMLButtonElement>(`<button class="${v === cur ? "on" : ""}">${esc(label)}</button>`);
      b.onclick = () => {
        s.querySelectorAll("button").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
        set(v);
      };
      s.appendChild(b);
    }
    return s;
  };
  m.body.appendChild(row("Theme", "Dark or light appearance.", seg([["dark", "Dark"], ["light", "Light"]], state.theme, (v) => setTheme(v))));
  m.body.appendChild(
    row(
      "Open notes in",
      "Default mode when opening a note.",
      seg<Mode>([["read", "Read"], ["edit", "Edit"], ["split", "Split"]], state.prefs.defaultMode, (v) => {
        state.prefs.defaultMode = v;
        savePrefs();
      })
    )
  );
  const vaultBtns = h(`<div style="display:flex;gap:6px"></div>`);
  const sw = h<HTMLButtonElement>(`<button class="btn sm">Manage…</button>`);
  sw.onclick = () => {
    m.close();
    openVaultManager();
  };
  const op = h<HTMLButtonElement>(`<button class="btn sm">${isWeb ? "Import folder…" : "Open folder…"}</button>`);
  op.onclick = () => {
    m.close();
    void pickVaultFolder();
  };
  vaultBtns.append(sw, op);
  m.body.appendChild(row("Vault", `<code>${esc(state.vault?.root ?? "")}</code>`, vaultBtns));
  const ai = h<HTMLButtonElement>(`<button class="btn sm primary">${icon("sparkles", 13)}Connect</button>`);
  ai.onclick = () => {
    m.close();
    void openConnectAI();
  };
  m.body.appendChild(row("AI assistants", "Let Claude / GPT write into this vault.", ai));
  const sy = h<HTMLButtonElement>(`<button class="btn sm">${icon("cloud", 13)}Set up…</button>`);
  sy.onclick = () => {
    m.close();
    openSyncPanel();
  };
  m.body.appendChild(row("Sync", "Keep this vault in sync across devices through your own Google Drive.", sy));
  if (canCount)
    m.body.appendChild(
      row(
        "Anonymous count",
        "Counts how the app is used. Never your notes.",
        seg([["on", "On"], ["off", "Off"]], count.off ? "off" : "on", (v) => { count.off = v === "off"; })
      )
    );
  const close = h<HTMLButtonElement>(`<button class="btn">Close</button>`);
  close.onclick = () => m.close();
  m.foot.appendChild(close);
}
