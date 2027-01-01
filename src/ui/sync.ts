// Sync: sidebar indicator + sync panel. Vaults sync through the user's own Google Drive.
import { api, isWeb, type SyncStatus } from "../api";
import { esc, h, icon } from "./icons";
import { confirmModal, modal, type ModalHandle } from "./modal";
import { timeAgo } from "./state";
import { openNote } from "./tabs";
import { toast } from "./toast";

const OFF: SyncStatus = {
  provider: null,
  connected: false,
  account: null,
  has_client: false,
  state: "off",
  last_sync: null,
  last_error: null,
  remote_folder: null,
  conflicts: [],
  uploaded: 0,
  downloaded: 0,
  deleted: 0,
  skipped: [],
};

let status: SyncStatus = { ...OFF };
let backendOk = true;
let indicator: HTMLElement | null = null;
let panel: { m: ModalHandle; render: () => void } | null = null;
let busy: "connect" | "sync" | null = null;
let busyError: string | null = null;
let showClientForm = false;
/** The public web app: everyone uses sekanote's own Google sign-in, so there is nothing to set up. */
const hosted = import.meta.env?.VITE_SIGNIN_SERVER === "1";

function ago(ms: number | null): string {
  if (!ms) return "never";
  const s = (Date.now() - ms) / 1000;
  if (s < 10) return "just now";
  if (s < 60) return `${Math.floor(s)}s ago`;
  return timeAgo(ms);
}

function tipText(s: SyncStatus): string {
  if (!backendOk) return "Sync unavailable";
  switch (s.state) {
    case "syncing":
      return "Syncing…";
    case "error":
      return s.last_error ? `Sync error: ${s.last_error}` : "Sync error";
    case "offline":
      return "Offline. Will sync when back online";
    case "idle":
      return s.last_sync ? `Synced ${ago(s.last_sync)}` : "Sync is on";
    default:
      return s.connected ? "Sync paused" : s.last_error ? s.last_error : "Sync off. Click to set up";
  }
}

function iconFor(s: SyncStatus): string {
  switch (s.state) {
    case "syncing":
      return icon("refresh", 16);
    case "error":
      return icon("cloudWarn", 16);
    case "offline":
      return icon("cloudSlash", 16);
    case "idle":
      return icon("cloudCheck", 16);
    default:
      return icon("cloudSlash", 16);
  }
}

function paintIndicator() {
  if (!indicator) return;
  indicator.innerHTML = iconFor(status);
  indicator.dataset.sync = backendOk ? status.state : "off";
  indicator.dataset.tip = tipText(status);
}

function apply(next: SyncStatus) {
  const prev = status;
  status = { ...OFF, ...next, conflicts: next.conflicts ?? [], skipped: next.skipped ?? [] };
  if (prev.state === "syncing" && status.state === "idle" && status.downloaded > 0) {
    const n = status.downloaded;
    toast(`Synced ${n} change${n === 1 ? "" : "s"} from other devices`, { kind: "info" });
  }
  if (prev.state !== "error" && status.state === "error" && status.last_error) {
    toast("Sync failed", { kind: "error", detail: status.last_error });
  }
  paintIndicator();
  panel?.render();
}

/** Mount the sidebar indicator into the given button and start listening for status. */
export async function initSync(btn: HTMLElement) {
  indicator = btn;
  btn.classList.add("sync-ind");
  btn.addEventListener("click", () => openSyncPanel());
  paintIndicator();
  window.setInterval(paintIndicator, 15_000);
  try {
    await api.onSyncStatus(apply);
  } catch {
    /* backend without events */
  }
  try {
    apply(await api.syncStatus());
  } catch {
    backendOk = false;
    paintIndicator();
  }
}

export async function syncNow() {
  if (!backendOk) return toast("Sync isn't available in this build", { kind: "warn" });
  if (!status.connected) return openSyncPanel();
  busy = "sync";
  busyError = null;
  panel?.render();
  try {
    apply(await api.syncNow());
  } catch (e) {
    busyError = String(e);
    toast("Sync failed", { kind: "error", detail: String(e) });
  } finally {
    busy = null;
    panel?.render();
  }
}

function webGuide(): string {
  const origin = esc(location.origin);
  return `
    <p class="sync-lead">sekanote syncs your vault through your own Google Drive, into the same folder the desktop app uses.
    The web version needs a <b>Web application</b> client ID once. It takes about 3 minutes.</p>
    <ol class="sync-steps">
      <li>Open the <a href="#" data-console>Google Cloud console</a> and pick the <b>same project</b> as your desktop sekanote client.
        <span class="sync-hint">Drive only lets sekanote see files created by clients of the same project, so a different project would see an empty vault.</span></li>
      <li>Go to <b>Credentials</b> → <b>Create credentials</b> → <b>OAuth client ID</b> → type <b>Web application</b>.</li>
      <li>Under <b>Authorized JavaScript origins</b> add <code>${origin}</code>. No redirect URI and no secret are needed.</li>
      <li>Copy the <b>Client ID</b> into the field below.</li>
    </ol>`;
}

function guide(): string {
  if (isWeb) return webGuide();
  return `
    <p class="sync-lead">sekanote syncs your vault through your own Google Drive, into a folder only sekanote can see.
    Google needs a free "client" for that once. It takes about 3 minutes.</p>
    <ol class="sync-steps">
      <li>Open the <a href="#" data-console>Google Cloud console</a>, create a project (any name), then search for <b>Google Drive API</b> and click <b>Enable</b>.</li>
      <li>Go to <b>OAuth consent screen</b>: choose <b>External</b>, name it <i>sekanote</i>, add your email as a test user, then click <b>Publish app</b> → <b>In production</b>.
        <span class="sync-hint">sekanote only asks for the limited <code>drive.file</code> permission, so no Google review is needed, and you stay signed in.</span></li>
      <li>Go to <b>Credentials</b> → <b>Create credentials</b> → <b>OAuth client ID</b> → type <b>Desktop app</b>.</li>
      <li>Copy the <b>Client ID</b> and <b>Client secret</b> into the fields below.</li>
    </ol>`;
}

function clientForm(onSaved: () => void): HTMLElement {
  const f = h(`<div class="sync-client">
    <label><span>Client ID</span><input class="input" data-id placeholder="1234…apps.googleusercontent.com" spellcheck="false" autocomplete="off"></label>
    <label ${isWeb ? `style="display:none"` : ""}><span>Client secret</span><input class="input" data-secret placeholder="GOCSPX-…" spellcheck="false" autocomplete="off" type="password"></label>
    <div class="sync-client-actions"><span class="sync-err" data-err></span><button class="btn primary sm" data-save>Save</button></div>
  </div>`);
  const id = f.querySelector<HTMLInputElement>("[data-id]")!;
  const secret = f.querySelector<HTMLInputElement>("[data-secret]")!;
  const err = f.querySelector<HTMLElement>("[data-err]")!;
  const save = f.querySelector<HTMLButtonElement>("[data-save]")!;
  save.onclick = async () => {
    const cid = id.value.trim();
    const cs = secret.value.trim();
    if (!cid.endsWith(".apps.googleusercontent.com")) {
      err.textContent = "That doesn't look like a Google client ID.";
      id.focus();
      return;
    }
    if (!cs && !isWeb) {
      err.textContent = "The client secret is required.";
      secret.focus();
      return;
    }
    save.disabled = true;
    err.textContent = "";
    try {
      await api.syncSetClient(cid, cs);
      showClientForm = false;
      apply(await api.syncStatus());
      onSaved();
    } catch (e) {
      err.textContent = String(e);
    } finally {
      save.disabled = false;
    }
  };
  setTimeout(() => id.focus(), 30);
  return f;
}

function stat(label: string, value: string): string {
  return `<div class="sync-stat"><span>${esc(label)}</span><b>${value}</b></div>`;
}

function stateLine(s: SyncStatus): string {
  const dot = `<span class="sync-dot" data-sync="${s.state}"></span>`;
  switch (s.state) {
    case "syncing":
      return `${dot}Syncing now…`;
    case "error":
      return `${dot}<span class="sync-err-text">${esc(s.last_error ?? "Sync failed")}</span>`;
    case "offline":
      return `${dot}Offline. Changes will sync when you're back online.`;
    case "idle":
      return `${dot}Up to date · syncs automatically`;
    default:
      return `${dot}Paused`;
  }
}

export function openSyncPanel() {
  if (panel) return;
  const m = modal("Sync", {
    onClose: () => {
      panel = null;
    },
  });
  m.el.classList.add("sync-modal");

  const render = () => {
    const s = status;
    m.body.innerHTML = "";
    m.foot.innerHTML = "";
    const close = h<HTMLButtonElement>(`<button class="btn">Close</button>`);
    close.onclick = () => m.close();

    if (!backendOk) {
      m.body.appendChild(h(`<p class="sync-lead">Sync isn't available in this build of sekanote.</p>`));
      m.foot.appendChild(close);
      return;
    }

    // 1) No Google client configured yet (or the user wants to change it).
    if (showClientForm) {
      const wrap = h(`<div class="sync-setup">${guide()}</div>`);
      wrap.querySelector<HTMLElement>("[data-console]")!.onclick = (e) => {
        e.preventDefault();
        void api.openExternal("https://console.cloud.google.com/apis/credentials");
      };
      wrap.appendChild(clientForm(render));
      m.body.appendChild(wrap);
      if (showClientForm && s.has_client) {
        const back = h<HTMLButtonElement>(`<button class="btn ghost">Back</button>`);
        back.onclick = () => {
          showClientForm = false;
          render();
        };
        m.foot.appendChild(back);
      }
      m.foot.appendChild(close);
      return;
    }

    // 2) Not signed in.
    if (!s.connected) {
      const hero = h(`<div class="sync-hero">
        <div class="sync-hero-ic">${icon("cloud", 28)}</div>
        <h3>Keep your notes in your own Google Drive</h3>
        <p>Connect the same Google account on each device and your vaults stay in sync. sekanote can only see the files it creates, not the rest of your Drive.</p>
      </div>`);
      if (!s.has_client) {
        hero.appendChild(h(`<p class="sync-err">${hosted ? "Google Drive sync is coming soon. Until then your notes stay in this browser only, so export your vault now and then to keep a copy." : "Google sign-in isn't built into this version yet. You can add your own Google client below."}</p>`));
      } else if (busy === "connect") {
        hero.appendChild(h(`<div class="sync-wait"><span class="sync-spin">${icon("spinner", 18)}</span>Finish signing in in your browser…</div>`));
      } else {
        const b = h<HTMLButtonElement>(`<button class="btn primary lg sync-google">${icon("google", 16, "bold")}Connect Google Drive</button>`);
        b.onclick = async () => {
          busy = "connect";
          busyError = null;
          render();
          try {
            apply(await api.syncConnect());
            toast("Sync is on", { kind: "success" });
          } catch (e) {
            busyError = String(e);
          } finally {
            busy = null;
            render();
          }
        };
        hero.appendChild(b);
      }
      if (busyError) hero.appendChild(h(`<p class="sync-err">${esc(busyError)}</p>`));
      const change = h<HTMLButtonElement>(`<button class="link-btn">Advanced: use your own Google client</button>`);
      change.onclick = () => {
        showClientForm = true;
        render();
      };
      if (!hosted) hero.appendChild(change);
      m.body.appendChild(hero);
      m.foot.append(close);
      return;
    }

    // 3) Connected.
    const syncing = busy === "sync" || s.state === "syncing";
    m.body.appendChild(h(`<div class="sync-account">
      <div class="sync-avatar">${esc((s.account ?? "?").slice(0, 1).toUpperCase())}</div>
      <div class="sync-who"><b>${esc(s.account ?? "Google account")}</b><span class="sync-where">Google Drive${s.remote_folder ? ` › ${esc(s.remote_folder)}` : ""}</span></div>
    </div>`));
    m.body.appendChild(h(`<div class="sync-state">${stateLine(s)}</div>`));
    m.body.appendChild(
      h(`<div class="sync-stats">
        ${stat("Last sync", esc(ago(s.last_sync)))}
        ${stat("Uploaded", String(s.uploaded))}
        ${stat("Downloaded", String(s.downloaded))}
        ${stat("Removed", String(s.deleted))}
      </div>`)
    );
    if (busyError) m.body.appendChild(h(`<p class="sync-err">${esc(busyError)}</p>`));
    if (s.skipped.length) {
      const sk = h(`<div class="sync-conflicts"><div class="sync-cap">Not synced</div>
        <p class="sync-hint">Google Drive did not accept these files. They stay on this device.</p><div class="sync-clist"></div></div>`);
      for (const p of s.skipped.slice(0, 10)) sk.querySelector(".sync-clist")!.appendChild(h(`<div class="sync-crow">${icon("alert", 14)}<span>${esc(p)}</span></div>`));
      m.body.appendChild(sk);
    }

    if (s.conflicts.length) {
      const c = h(`<div class="sync-conflicts">
        <div class="sync-cap">Conflict copies</div>
        <p class="sync-hint">When the same note changed on two devices at once and the edits overlapped, both versions are kept. Compare them and delete the one you don't need.</p>
        <div class="sync-clist"></div>
      </div>`);
      const list = c.querySelector(".sync-clist")!;
      for (const p of s.conflicts.slice(0, 20)) {
        const row = h<HTMLButtonElement>(`<button class="sync-crow">${icon("note", 14)}<span>${esc(p.replace(/\.md$/i, ""))}</span></button>`);
        row.onclick = () => {
          m.close();
          void openNote(p, { newTab: true });
        };
        list.appendChild(row);
      }
      m.body.appendChild(c);
    }

    const links = h(`<div class="sync-links"></div>`);
    const disc = h<HTMLButtonElement>(`<button class="link-btn danger">Disconnect</button>`);
    disc.onclick = async () => {
      const ok = await confirmModal(
        "Disconnect Google Drive?",
        "This device stops syncing. Your notes stay on this device and in Google Drive. Nothing is deleted.",
        { ok: "Disconnect", danger: true }
      );
      if (!ok) return;
      try {
        apply(await api.syncDisconnect());
        toast("Sync disconnected");
      } catch (e) {
        toast("Could not disconnect", { kind: "error", detail: String(e) });
      }
    };
    links.append(disc);
    m.body.appendChild(links);

    const now = h<HTMLButtonElement>(
      `<button class="btn primary" ${syncing ? "disabled" : ""}>${syncing ? `<span class="sync-spin">${icon("refresh", 14)}</span>Syncing…` : `${icon("refresh", 14)}Sync now`}</button>`
    );
    now.onclick = () => void syncNow();
    m.foot.append(close, now);
  };

  // Background refreshes must never wipe what the user is typing into the client form.
  const soft = () => {
    if (m.body.querySelector(".sync-client")) return;
    render();
  };
  panel = { m, render: soft };
  render();
  // Keep relative times fresh while open.
  const t = window.setInterval(() => (panel ? panel.render() : window.clearInterval(t)), 15_000);
}
