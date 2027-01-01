// Vault manager: every vault on this device and in the connected Google Drive, in one place.
import { api, isWeb, type VaultEntry } from "../api";
import { exportVaultZip, openVaultAt, pickVaultFolder } from "./actions";
import { esc, h, icon } from "./icons";
import { showMenu } from "./menu";
import { confirmModal, modal, promptModal } from "./modal";
import { timeAgo } from "./state";
import { openSyncPanel } from "./sync";
import { saveAll } from "./tabs";
import { toast } from "./toast";

const message = (e: unknown) => String(e).replace(/^Error: /, "");
let open = false;

export function openVaultManager() {
  if (open) return;
  open = true;
  const m = modal("Vaults", { onClose: () => (open = false) });
  m.el.classList.add("vaults-modal");
  const here = h(`<div class="vaults-list"></div>`);
  const driveBox = h(`<div></div>`);
  m.body.append(here, driveBox);

  const go = (path: string) => {
    m.close();
    void openVaultAt(path);
  };

  async function rename(v: VaultEntry) {
    const name = await promptModal("Rename vault", {
      label: v.synced ? "Its Google Drive folder is renamed too." : undefined,
      value: v.name,
      ok: "Rename",
    });
    if (!name || name === v.name) return;
    try {
      await saveAll();
      const info = await api.renameVault(v.path, name);
      toast(`Renamed to “${name}”`, {
        kind: "success",
        detail: isWeb ? undefined : "If Claude is connected to this vault, connect it again in Settings.",
      });
      if (v.current) go(info.root);
      else void render();
    } catch (e) {
      toast("Could not rename the vault", { kind: "error", detail: message(e) });
    }
  }

  async function forget(v: VaultEntry) {
    const body = !isWeb
      ? "It leaves this list. The folder and its notes stay on your computer."
      : v.synced
        ? "Its notes are deleted from this browser. The copy in your Google Drive stays."
        : "Its notes are deleted from this browser. They aren't in Google Drive, so this can't be undone. Export the vault first if you want to keep them.";
    const ok = await confirmModal(`${isWeb ? "Delete" : "Remove"} “${esc(v.name)}”?`, body, { ok: isWeb ? "Delete" : "Remove", danger: true });
    if (!ok) return;
    try {
      await api.forgetVault(v.path);
      void render();
    } catch (e) {
      toast("Could not remove the vault", { kind: "error", detail: message(e) });
    }
  }

  function row(v: VaultEntry): HTMLElement {
    const facts = v.exists
      ? [`${v.notes} note${v.notes === 1 ? "" : "s"}`, v.modified ? `edited ${timeAgo(v.modified)}` : "", v.synced ? "in Google Drive" : "only on this device"]
      : ["Folder not found. It was moved or deleted."];
    const el = h(`<div class="vault-row ${v.current ? "on" : ""} ${v.exists ? "" : "gone"}">
      <button class="vault-open" ${v.exists ? "" : "disabled"} title="${esc(v.path)}">
        <span class="vault-ic">${icon(v.current ? "check" : "vault", 16)}</span>
        <span class="vault-text"><b>${esc(v.name)}</b><span>${esc(facts.filter(Boolean).join(" · "))}</span></span>
      </button>
      <button class="icon-btn sm" aria-label="More options for ${esc(v.name)}">${icon("more", 16)}</button>
    </div>`);
    const [openBtn, more] = el.querySelectorAll<HTMLButtonElement>("button");
    openBtn.onclick = () => (v.current ? m.close() : go(v.path));
    more.onclick = () => {
      const r = more.getBoundingClientRect();
      showMenu(r.right - 200, r.bottom + 4, [
        ...(v.exists ? [{ label: "Rename…", icon: "pencil", run: () => void rename(v) }] : []),
        ...(v.current && !isWeb ? [{ label: "Show folder", icon: "external", run: () => void api.openExternal("") }] : []),
        ...(v.current && isWeb ? [{ label: "Export as .zip", icon: "download", run: () => void exportVaultZip() }] : []),
        ...(v.current ? [] : [{ label: isWeb ? "Delete from this browser…" : "Remove from list…", icon: "trash", danger: true, run: () => void forget(v) }]),
      ]);
    };
    return el;
  }

  async function create(name: string | null) {
    if (!name) return;
    try {
      await saveAll();
      go((await api.createVault(name)).root);
    } catch (e) {
      toast("Could not create the vault", { kind: "error", detail: message(e) });
    }
  }

  async function renderDrive(local: VaultEntry[]) {
    const cap = (text: string) => h(`<div class="vaults-cap">${esc(text)}</div>`);
    const s = await api.syncStatus().catch(() => null);
    if (!s) return driveBox.replaceChildren();
    if (!s.connected) {
      const b = h(`<button class="vault-connect">${icon("google", 16, "bold")}<span><b>Connect Google Drive</b><span>${s.has_client ? "Keep your vaults in sync on all your devices" : "Coming soon"}</span></span></button>`);
      b.onclick = () => {
        m.close();
        openSyncPanel();
      };
      return driveBox.replaceChildren(b);
    }
    driveBox.replaceChildren(cap("In Google Drive"), h(`<p class="sync-hint">Looking in your Drive…</p>`));
    try {
      const names = new Set(local.filter((v) => v.exists).map((v) => v.name.toLowerCase()));
      const rest = (await api.driveVaults()).filter((n) => !names.has(n.toLowerCase()));
      if (!rest.length) return driveBox.replaceChildren(cap("In Google Drive"), h(`<p class="sync-hint">Every vault in your Drive is already on this device.</p>`));
      const list = h(`<div class="vaults-list"></div>`);
      for (const n of rest) {
        const el = h(`<div class="vault-row"><button class="vault-open">
          <span class="vault-ic">${icon("cloud", 16)}</span>
          <span class="vault-text"><b>${esc(n)}</b><span>Not on this device yet</span></span>
          <span class="vault-get">Download</span></button></div>`);
        el.querySelector("button")!.onclick = () => void create(n);
        list.appendChild(el);
      }
      driveBox.replaceChildren(cap("In Google Drive"), list);
    } catch (e) {
      driveBox.replaceChildren(cap("In Google Drive"), h(`<p class="sync-err">${esc(message(e))}</p>`));
    }
  }

  async function render() {
    try {
      const all = await api.listVaults();
      here.replaceChildren(...all.map(row));
      void renderDrive(all);
    } catch (e) {
      here.replaceChildren(h(`<p class="sync-err">${esc(message(e))}</p>`));
    }
  }

  const folder = h<HTMLButtonElement>(`<button class="btn">${icon("folderOpen", 14)}${isWeb ? "Import folder…" : "Open folder…"}</button>`);
  folder.onclick = () => {
    m.close();
    void pickVaultFolder();
  };
  const add = h<HTMLButtonElement>(`<button class="btn primary">${icon("plus", 14)}New vault</button>`);
  add.onclick = async () => void create(await promptModal("New vault", { placeholder: "e.g. School", ok: "Create" }));
  m.foot.append(folder, add);
  void render();
}
