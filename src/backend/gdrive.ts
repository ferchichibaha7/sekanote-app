// Google Drive (REST v3) remote for the browser, with the same layout as the desktop app
// (src-tauri/src/sync/drive.rs): Drive root / "sekanote" / <vault name> / <files>, where each file's
// name and appProperties.path hold its vault-relative path. Scope: drive.file.
import type { Remote, RemoteEntry } from "./syncengine.ts";

export const SCOPE = "https://www.googleapis.com/auth/drive.file";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
// Vaults synced before the rename stay in the old folder.
const TOPS = ["sekanote", "mymind"];
const FIELDS = "id,name,md5Checksum,modifiedTime,appProperties";

export class AuthError extends Error {}
export class OfflineError extends Error {}

type TokenFn = () => string | null;

async function call(token: TokenFn, url: string, init: RequestInit = {}): Promise<Response> {
  const t = token();
  if (!t) throw new AuthError("Google session expired");
  let resp: Response;
  try {
    resp = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${t}` } });
  } catch (e) {
    throw new OfflineError(e instanceof Error ? e.message : String(e));
  }
  if (resp.status === 401) throw new AuthError("Google session expired");
  if (!resp.ok) {
    let msg = await resp.text();
    try {
      msg = JSON.parse(msg)?.error?.message ?? msg;
    } catch {
      /* plain text */
    }
    throw new Error(`Google returned ${resp.status}: ${msg.slice(0, 300)}`);
  }
  return resp;
}

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

function entry(v: any): RemoteEntry | null {
  if (!v?.id) return null;
  const path = v.appProperties?.path ?? v.name;
  if (!path) return null;
  return { id: v.id, path, md5: v.md5Checksum ?? "", modified: v.modifiedTime ?? "" };
}

export class DriveRemote implements Remote {
  private folderId: string | null;
  private token: TokenFn;
  private vaultName: string;
  /** `folderId`: the Drive folder this vault synced with before, if any. */
  constructor(token: TokenFn, vaultName: string, folderId: string | null = null) {
    this.folderId = folderId;
    this.token = token;
    this.vaultName = vaultName;
  }

  async accountEmail(): Promise<string> {
    const r = await call(this.token, `${API}/about?${qs({ fields: "user(emailAddress)" })}`);
    return (await r.json())?.user?.emailAddress ?? "";
  }

  private async findFolder(name: string, parent: string): Promise<string | null> {
    const q = `name = '${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and mimeType = '${FOLDER_MIME}' and '${parent}' in parents and trashed = false`;
    const r = await call(this.token, `${API}/files?${qs({ q, fields: "files(id)", spaces: "drive" })}`);
    return (await r.json())?.files?.[0]?.id ?? null;
  }

  private async createFolder(name: string, parent: string): Promise<string> {
    const r = await call(this.token, `${API}/files?${qs({ fields: "id" })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
    });
    const id = (await r.json())?.id;
    if (!id) throw new Error("folder not created");
    return id;
  }

  private async findTops(): Promise<string[]> {
    const out: string[] = [];
    for (const name of TOPS) {
      const id = await this.findFolder(name, "root");
      if (id) out.push(id);
    }
    return out;
  }

  async folder(): Promise<string> {
    if (this.folderId) return this.folderId;
    const tops = await this.findTops();
    for (const top of tops) {
      this.folderId = await this.findFolder(this.vaultName, top);
      if (this.folderId) return this.folderId;
    }
    this.folderId = await this.createFolder(this.vaultName, tops[0] ?? (await this.createFolder(TOPS[0], "root")));
    return this.folderId;
  }

  /** Whether a folder still exists and isn't in Drive's bin. */
  private async alive(id: string): Promise<boolean> {
    try {
      const r = await call(this.token, `${API}/files/${id}?${qs({ fields: "trashed" })}`);
      return !(await r.json())?.trashed;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Google returned 404")) return false;
      throw e;
    }
  }

  async identity(): Promise<string> {
    // A folder deleted in Drive must not look like "every note was deleted": find or make another
    // one, which has a new id, so the notes are uploaded again.
    if (this.folderId && !(await this.alive(this.folderId))) this.folderId = null;
    return this.folder();
  }

  /** Names of all vaults stored in this Drive. */
  async vaults(): Promise<string[]> {
    const names = new Set<string>();
    for (const top of await this.findTops()) {
      let page: string | null = null;
      do {
        const params: Record<string, string> = {
          q: `'${top}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
          fields: "nextPageToken,files(name)",
          pageSize: "1000",
          spaces: "drive",
        };
        if (page) params.pageToken = page;
        const v = await (await call(this.token, `${API}/files?${qs(params)}`)).json();
        for (const f of v.files ?? []) names.add(f.name);
        page = v.nextPageToken ?? null;
      } while (page);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  /** Rename this vault's Drive folder (only if it already has one). */
  async renameFolder(name: string): Promise<void> {
    if (!this.folderId) return;
    await call(this.token, `${API}/files/${this.folderId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }

  async list(): Promise<RemoteEntry[]> {
    const folder = await this.folder();
    const q = `'${folder}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`;
    const out: RemoteEntry[] = [];
    let page: string | null = null;
    do {
      const params: Record<string, string> = { q, fields: `nextPageToken,files(${FIELDS})`, pageSize: "1000", spaces: "drive" };
      if (page) params.pageToken = page;
      const v = await (await call(this.token, `${API}/files?${qs(params)}`)).json();
      for (const f of v.files ?? []) {
        const e = entry(f);
        if (e) out.push(e);
      }
      page = v.nextPageToken ?? null;
    } while (page);
    return out;
  }

  async download(id: string): Promise<Uint8Array> {
    const r = await call(this.token, `${API}/files/${id}?alt=media`);
    return new Uint8Array(await r.arrayBuffer());
  }

  async upload(path: string, data: Uint8Array, existing: string | null): Promise<RemoteEntry> {
    let r: Response;
    const bytes = data.slice().buffer as ArrayBuffer;
    if (existing) {
      r = await call(this.token, `${UPLOAD}/files/${existing}?${qs({ uploadType: "media", fields: FIELDS })}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes,
      });
    } else {
      const folder = await this.folder();
      const boundary = `sekanote-${Math.random().toString(36).slice(2)}`;
      const meta = JSON.stringify({ name: path, parents: [folder], appProperties: { path } });
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
        `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
        bytes,
        `\r\n--${boundary}--\r\n`,
      ]);
      r = await call(this.token, `${UPLOAD}/files?${qs({ uploadType: "multipart", fields: FIELDS })}`, {
        method: "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      });
    }
    const e = entry(await r.json());
    if (!e) throw new Error("unexpected upload response");
    return e;
  }

  async delete(id: string): Promise<void> {
    await call(this.token, `${API}/files/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    });
  }
}

// ---------- Google Identity Services (token model) ----------

declare global {
  interface Window {
    google?: any;
  }
}

let gisPromise: Promise<void> | null = null;
export function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gisPromise = null;
        reject(new OfflineError("Could not load Google sign-in (offline?)"));
      };
      document.head.appendChild(s);
    });
  }
  return gisPromise;
}

export interface Token { access_token: string; expires_at: number }

const fromGoogle = (r: any): Token => ({ access_token: r.access_token, expires_at: Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60_000 });

/** Ask sekanote's sign-in server (server/worker.mjs), which keeps the browser signed in. */
export async function signinServer(data: { action: "signin"; code: string } | { action: "refresh" } | { action: "signout" }): Promise<Token | null> {
  let r: Response;
  try {
    r = await fetch("/api/google", { method: "POST", headers: { "Content-Type": "application/json", "X-Sekanote": "1" }, body: JSON.stringify(data) });
  } catch {
    throw new OfflineError("You're offline");
  }
  if (r.status === 401) throw new AuthError("Google session expired");
  if (!r.ok) throw new OfflineError("Google sign-in is not reachable right now. Trying again soon.");
  return data.action === "signout" ? null : fromGoogle(await r.json());
}

/** The one-click sign-in window. Must be called from a click. Resolves to a code for the sign-in server. */
export function requestCode(clientId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!window.google?.accounts?.oauth2) return reject(new OfflineError("Google sign-in is still loading, try again"));
    window.google.accounts.oauth2
      .initCodeClient({
        client_id: clientId,
        scope: SCOPE,
        ux_mode: "popup",
        callback: (r: any) => (r?.error || !r?.code ? reject(new AuthError(r?.error_description || r?.error || "sign-in was cancelled")) : resolve(r.code)),
        error_callback: (e: any) => reject(new AuthError(e?.message || e?.type || "sign-in was cancelled")),
      })
      .requestCode();
  });
}

/**
 * Request an access token. Must be called from a user gesture when `interactive` (popup).
 * With interactive=false it tries a prompt-less request (works if the user has an active Google
 * session and already granted access; may still be blocked as a popup outside a gesture).
 */
export function requestToken(clientId: string, interactive: boolean, hint?: string | null): Promise<Token> {
  return new Promise((resolve, reject) => {
    if (!window.google?.accounts?.oauth2) {
      reject(new OfflineError("Google sign-in is still loading, try again"));
      return;
    }
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r: any) => {
        if (r?.error) reject(new AuthError(r.error_description || r.error));
        else resolve(fromGoogle(r));
      },
      error_callback: (e: any) => reject(new AuthError(e?.message || e?.type || "sign-in was cancelled")),
    });
    client.requestAccessToken({ prompt: interactive ? "consent" : "", ...(hint ? { hint } : {}) });
  });
}
