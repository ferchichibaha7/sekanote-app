// Run: node --experimental-strip-types --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { sync, MemRemote, type LocalStore, type SyncStateData } from "../src/backend/syncengine.ts";
import { VaultCore, parseNote, splitImport } from "../src/backend/vaultcore.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

class MemLocal implements LocalStore {
  files = new Map<string, Uint8Array>();
  state: SyncStateData = { files: {} };
  bases = new Map<string, string>();
  trashed: string[] = [];
  list() { return new Map(this.files); }
  read(p: string) { return this.files.get(p) ?? null; }
  write(p: string, d: Uint8Array) { this.files.set(p, d); }
  trash(p: string) { this.files.delete(p); this.trashed.push(p); }
  async loadState() { return structuredClone(this.state); }
  async saveState(s: SyncStateData) { this.state = structuredClone(s); }
  async getBase(m: string) { return this.bases.get(m) ?? null; }
  async putBase(m: string, t: string) { this.bases.set(m, t); }
  async gcBases(keep: Set<string>) { for (const k of [...this.bases.keys()]) if (!keep.has(k)) this.bases.delete(k); }
  w(p: string, s: string) { this.files.set(p, enc.encode(s)); }
  r(p: string) { return dec.decode(this.files.get(p)!); }
}

test("two devices roundtrip, edits, idempotence, delete to trash", async () => {
  const a = new MemLocal(), b = new MemLocal(), cloud = new MemRemote();
  a.w("Notes/One.md", "# One\nhello\n");
  a.w(".trash/x.md", "ignored");
  assert.equal((await sync(a, cloud, "a")).uploaded, 1);
  assert.equal(cloud.files.size, 1);
  assert.equal((await sync(b, cloud, "b")).downloaded, 1);
  assert.equal(b.r("Notes/One.md"), "# One\nhello\n");
  b.w("Notes/One.md", "# One\nhello from b\n");
  await sync(b, cloud, "b");
  assert.equal((await sync(a, cloud, "a")).downloaded, 1);
  assert.equal(a.r("Notes/One.md"), "# One\nhello from b\n");
  const idle = await sync(a, cloud, "a");
  assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0);
  a.files.delete("Notes/One.md");
  await sync(a, cloud, "a");
  assert.equal(cloud.files.size, 0);
  assert.equal((await sync(b, cloud, "b")).deleted, 1);
  assert.deepEqual(b.trashed, ["Notes/One.md"]);
});

test("concurrent edits merge or keep both", async () => {
  const a = new MemLocal(), b = new MemLocal(), cloud = new MemRemote();
  a.w("N.md", "line1\nline2\nline3\nline4\nline5\n");
  await sync(a, cloud, "a"); await sync(b, cloud, "b");
  a.w("N.md", "line1 A\nline2\nline3\nline4\nline5\n");
  b.w("N.md", "line1\nline2\nline3\nline4\nline5 B\n");
  await sync(a, cloud, "a");
  assert.equal((await sync(b, cloud, "b")).merged, 1);
  assert.equal(b.r("N.md"), "line1 A\nline2\nline3\nline4\nline5 B\n");
  await sync(a, cloud, "a");
  assert.equal(a.r("N.md"), b.r("N.md"));
  a.w("N.md", "line1 AAA\nline2\nline3\nline4\nline5 B\n");
  b.w("N.md", "line1 BBB\nline2\nline3\nline4\nline5 B\n");
  await sync(a, cloud, "a");
  const rep = await sync(b, cloud, "b");
  assert.equal(rep.conflicts.length, 1);
  assert.match(b.r("N.md"), /BBB/);
  assert.match(b.r(rep.conflicts[0]), /AAA/);
  await sync(a, cloud, "a");
  assert.match(a.r("N.md"), /BBB/);
  assert.ok(a.files.has(rep.conflicts[0]));
});

test("edit beats delete; same new path on both keeps both", async () => {
  const a = new MemLocal(), b = new MemLocal(), cloud = new MemRemote();
  a.w("K.md", "keep\n");
  await sync(a, cloud, "a"); await sync(b, cloud, "b");
  a.files.delete("K.md");
  b.w("K.md", "keep edited\n");
  await sync(b, cloud, "b"); await sync(a, cloud, "a");
  assert.equal(a.r("K.md"), "keep edited\n");
  a.w("New.md", "from a\n");
  b.w("New.md", "from b\n");
  await sync(a, cloud, "a");
  const rep = await sync(b, cloud, "b");
  assert.equal(rep.conflicts.length, 1);
  await sync(a, cloud, "a");
  assert.equal(a.r("New.md"), "from b\n");
  assert.equal(a.r(rep.conflicts[0]), "from a\n");
});

test("rejects bad remote paths", async () => {
  const a = new MemLocal(), cloud = new MemRemote();
  await cloud.upload("../escape.md", enc.encode("x"), null);
  await cloud.upload("/abs.md", enc.encode("x"), null);
  await cloud.upload("ok/fine.md", enc.encode("x"), null);
  await sync(a, cloud, "a");
  assert.deepEqual([...a.files.keys()], ["ok/fine.md"]);
});

test("vault core mirrors the Rust behaviour", () => {
  const m = parseNote("a.md", "---\ntitle: Hello\ntags: [AI, research/llm]\n---\n# Ignored\nSee [[Other Note|alias]] and [x](sub/thing.md) #inline-tag\n```\n#notatag [[NotALink]]\n```\n", 0, 0, 0);
  assert.equal(m.title, "Hello");
  assert.deepEqual(m.tags, ["ai", "research/llm", "inline-tag"]);
  assert.deepEqual(m.links, ["Other Note", "sub/thing.md"]);
  const h = parseNote("x/y.md", "# Big Title\n\nbody #t1, #2024 nope", 0, 0, 0);
  assert.equal(h.title, "Big Title");
  assert.deepEqual(h.tags, ["t1"]);

  const v = new VaultCore("V");
  v.write("Projects/Alpha.md", "# Alpha\n#project links to [[Beta]]");
  v.write("Beta.md", "# Beta\nrust tauri notes");
  assert.equal(v.resolve("Beta", "Projects/Alpha.md"), "Beta.md");
  assert.equal(v.backlinks("Beta.md").length, 1);
  assert.equal(v.search("tauri")[0].path, "Beta.md");
  assert.equal(v.search("tag:project")[0].path, "Projects/Alpha.md");
  assert.equal(v.rename("Beta.md", "Gamma.md"), 1);
  assert.match(v.read("Projects/Alpha.md"), /\[\[Gamma\]\]/);
  v.trash("Gamma.md");
  assert.ok(!v.notes.has("Gamma.md"));
  assert.ok([...v.files.keys()].some((k) => k.startsWith(".trash/")));
  assert.throws(() => v.write("../etc/passwd", "x"));
  const tree = v.tree();
  assert.deepEqual(tree.children.map((c) => c.name), ["Projects"]);
  assert.equal(v.graph().edges.length, 1); // Alpha -> Gamma
});

test("import splits multi-note paste and unwraps fences", () => {
  const v = new VaultCore("V");
  const one = "```markdown\n---\ntitle: Hello GPT\nfolder: AI/GPT\ntags: [test]\n---\n# Hello GPT\nHi\n```";
  assert.deepEqual(v.importMarkdown(one, "Inbox"), ["AI/GPT/Hello GPT.md"]);
  assert.ok(!v.read("AI/GPT/Hello GPT.md").includes("```"));
  const multi = "Here you go:\n<!-- file: Ideas/A.md -->\n# A\nlink [[B]]\n<!-- file: Ideas/B -->\n# B\n";
  assert.deepEqual(v.importMarkdown(multi, "Inbox"), ["Ideas/A.md", "Ideas/B.md"]);
  assert.deepEqual(v.importMarkdown("# Plain\ntext", "Inbox"), ["Inbox/Plain.md"]);
  assert.throws(() => v.importMarkdown("<!-- file: ../evil.md -->\nx", "Inbox"));
  assert.equal(splitImport("").length, 0);
});

// ---- DriveRemote against a fake Drive REST v3 (same requests the browser makes) ----
import { createHash } from "node:crypto";
import { DriveRemote, AuthError } from "../src/backend/gdrive.ts";

type FakeFile = { id: string; name: string; mimeType: string; parents: string[]; trashed: boolean; appProperties?: Record<string, string>; data: Uint8Array };
function fakeDrive() {
  const files = new Map<string, FakeFile>();
  let n = 0;
  const md5 = (d: Uint8Array) => createHash("md5").update(d).digest("hex");
  const meta = (f: FakeFile) => ({ id: f.id, name: f.name, md5Checksum: f.mimeType.includes("folder") ? undefined : md5(f.data), modifiedTime: "2026-01-01T00:00:00Z", appProperties: f.appProperties });
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetchFn = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    assert.match(String((init.headers as any)?.Authorization), /^Bearer tok$/);
    const method = init.method ?? "GET";
    const m = url.pathname.match(/\/files\/([^/]+)$/);
    if (url.pathname.endsWith("/about")) return json({ user: { emailAddress: "me@example.com" } });
    if (method === "GET" && url.pathname === "/drive/v3/files") {
      const q = url.searchParams.get("q")!;
      const parent = q.match(/'([^']+)' in parents/)![1];
      const name = q.match(/^name = '((?:[^'\\]|\\.)*)'/)?.[1]?.replace(/\\(.)/g, "$1");
      const wantFolder = q.includes("mimeType = 'application/vnd.google-apps.folder'");
      const res = [...files.values()].filter((f) => !f.trashed && f.parents.includes(parent) && (name === undefined || f.name === name) && (wantFolder ? f.mimeType.includes("folder") : !f.mimeType.includes("folder")));
      return json({ files: res.map(meta) });
    }
    if (method === "POST" && url.pathname === "/drive/v3/files") {
      const b = JSON.parse(String(init.body));
      const f: FakeFile = { id: `id${++n}`, name: b.name, mimeType: b.mimeType, parents: b.parents, trashed: false, data: new Uint8Array() };
      files.set(f.id, f);
      return json({ id: f.id });
    }
    if (method === "POST" && url.pathname.endsWith("/upload/drive/v3/files")) {
      assert.equal(url.searchParams.get("uploadType"), "multipart");
      const raw = new Uint8Array(await (init.body as Blob).arrayBuffer());
      const text = new TextDecoder("latin1").decode(raw);
      const boundary = String((init.headers as any)["Content-Type"]).split("boundary=")[1];
      const parts = text.split(`--${boundary}`);
      const metaJson = JSON.parse(Buffer.from(parts[1].split("\r\n\r\n")[1].trim(), "latin1").toString("utf8"));
      const start = text.indexOf("\r\n\r\n", text.indexOf(parts[2])) + 4;
      const end = text.lastIndexOf(`\r\n--${boundary}--`);
      const f: FakeFile = { id: `id${++n}`, name: metaJson.name, mimeType: "application/octet-stream", parents: metaJson.parents, trashed: false, appProperties: metaJson.appProperties, data: raw.slice(start, end) };
      files.set(f.id, f);
      return json(meta(f));
    }
    if (m && method === "PATCH" && url.pathname.includes("/upload/")) {
      const f = files.get(m[1])!;
      f.data = new Uint8Array(init.body as ArrayBuffer);
      return json(meta(f));
    }
    if (m && method === "PATCH") {
      const f = files.get(m[1])!;
      Object.assign(f, JSON.parse(String(init.body)));
      return json(meta(f));
    }
    if (m && method === "GET" && url.searchParams.get("fields") === "trashed") return json({ trashed: files.get(m[1])!.trashed });
    if (m && method === "GET" && url.searchParams.get("alt") === "media") return new Response(files.get(m[1])!.data);
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { files, fetchFn };
}

test("DriveRemote: desktop-compatible layout, roundtrip through sync, trash on delete", async () => {
  const fake = fakeDrive();
  const orig = globalThis.fetch;
  (globalThis as any).fetch = fake.fetchFn;
  try {
    const a = new MemLocal(), b = new MemLocal();
    const ra = new DriveRemote(() => "tok", "MyMind"), rb = new DriveRemote(() => "tok", "MyMind");
    assert.equal(await ra.accountEmail(), "me@example.com");
    a.w("Notes/Café ünïcode.md", "# Café\nhéllo 🌍\n");
    a.w("img/x.png", "\u0000\u0001binary");
    assert.equal((await sync(a, ra, "a")).uploaded, 2);
    const all = [...fake.files.values()];
    const top = all.find((f) => f.name === "sekanote")!;
    assert.deepEqual(top.parents, ["root"]);
    const vault = all.find((f) => f.name === "MyMind")!;
    assert.deepEqual(vault.parents, [top.id]);
    const note = all.find((f) => f.appProperties?.path === "Notes/Café ünïcode.md")!;
    assert.equal(note.name, "Notes/Café ünïcode.md");
    assert.deepEqual(note.parents, [vault.id]);
    assert.equal((await sync(b, rb, "b")).downloaded, 2);
    assert.equal(b.r("Notes/Café ünïcode.md"), "# Café\nhéllo 🌍\n");
    assert.deepEqual([...b.files.get("img/x.png")!], [...a.files.get("img/x.png")!]);
    b.w("Notes/Café ünïcode.md", "# Café\nedited on b\n");
    await sync(b, rb, "b");
    assert.equal((await sync(a, ra, "a")).downloaded, 1);
    assert.equal(a.r("Notes/Café ünïcode.md"), "# Café\nedited on b\n");
    a.files.delete("img/x.png");
    await sync(a, ra, "a");
    assert.equal([...fake.files.values()].find((f) => f.appProperties?.path === "img/x.png")!.trashed, true);
    assert.equal((await sync(b, rb, "b")).deleted, 1);
    const idle = await sync(a, ra, "a");
    assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0);
    await assert.rejects(new DriveRemote(() => null, "MyMind").list(), AuthError);
    assert.deepEqual(await ra.vaults(), ["MyMind"]);
    // The vault's folder thrown away in Drive: notes stay here and are uploaded to a new one.
    vault.trashed = true;
    const again = await sync(a, ra, "a");
    assert.deepEqual([again.uploaded, again.deleted], [1, 0]);
    assert.notEqual(a.state.remote, vault.id);
    // Renaming keeps the link, even for another device that still uses the old name.
    await ra.renameFolder("Work");
    assert.deepEqual(await ra.vaults(), ["Work"]);
    const other = await sync(a, new DriveRemote(() => "tok", "MyMind", a.state.remote!), "a");
    assert.equal(other.uploaded + other.downloaded + other.deleted, 0);
  } finally {
    globalThis.fetch = orig;
  }
});

// ---------- nested / empty folders ----------

/** A sync LocalStore over a VaultCore, the same wiring as the web backend (src/backend/web.ts). */
function vaultLocal(v: VaultCore): LocalStore & { v: VaultCore } {
  let state: SyncStateData = { files: {} };
  const bases = new Map<string, string>();
  return {
    v,
    list() {
      const m = new Map<string, Uint8Array>();
      for (const [p, e] of v.files) m.set(p, e.data);
      return m;
    },
    read: (p) => v.files.get(p)?.data ?? null,
    write: (p, d) => void v.putFile(p, d),
    trash: (p) => v.trash(p),
    dirs: () => v.folders,
    mkdir: (d) => v.createFolder(d),
    rmdir: (d) => v.removeFolderIfEmpty(d),
    loadState: async () => structuredClone(state),
    saveState: async (s) => void (state = structuredClone(s)),
    getBase: async (m) => bases.get(m) ?? null,
    putBase: async (m, t) => void bases.set(m, t),
    gcBases: async () => {},
  };
}
const folderNames = (v: VaultCore) => v.allFolders();

test("vault core: nested folders, folder move rewrites links, emptied folders stay", () => {
  const v = new VaultCore("V");
  v.createFolder("Projects/2027/Q1");
  assert.deepEqual(folderNames(v), ["Projects", "Projects/2027", "Projects/2027/Q1"]);
  v.write("Projects/2027/Q1/Plan.md", "# Plan");
  v.write("Index.md", "see [[Projects/2027/Q1/Plan]], [p](Projects/2027/Q1/Plan.md) and [[Plan]]");
  assert.equal(v.countNotesUnder("Projects"), 1);
  assert.throws(() => v.rename("Projects", "Projects/2027/Inner"));
  assert.equal(v.rename("Projects", "Work"), 1);
  assert.match(v.read("Index.md"), /\[\[Work\/2027\/Q1\/Plan\]\]/);
  assert.match(v.read("Index.md"), /\]\(Work\/2027\/Q1\/Plan\.md\)/);
  assert.ok(v.notes.has("Work/2027/Q1/Plan.md"));
  assert.ok(!folderNames(v).some((f) => f.startsWith("Projects")));
  assert.equal(v.resolve("Plan", "Index.md"), "Work/2027/Q1/Plan.md");
  // Moving the only note out keeps its folder (it would vanish if folders were only implied by files).
  v.createFolder("Inbox");
  v.rename("Work/2027/Q1/Plan.md", "Inbox/Plan.md");
  assert.ok(folderNames(v).includes("Work/2027/Q1"));
  // Trash a folder: it and everything inside go to .trash.
  v.write("Work/2027/Q1/Again.md", "x");
  v.trash("Work");
  assert.ok(!folderNames(v).some((f) => f.startsWith("Work")));
  assert.ok([...v.files.keys()].some((k) => k.startsWith(".trash/") && k.endsWith("/2027/Q1/Again.md")));
  assert.ok(v.removeFolderIfEmpty("Inbox") === false);
});

test("sync: empty folders travel, renames and deletes of folders propagate", async () => {
  const a = vaultLocal(new VaultCore("A")), b = vaultLocal(new VaultCore("B")), cloud = new MemRemote();
  a.v.createFolder("Projects/2027/Q1");
  a.v.createFolder("Empty");
  a.v.write("Notes/One.md", "# One\n");
  assert.equal((await sync(a, cloud, "a")).uploaded, 3);
  assert.deepEqual([...cloud.files.values()].map((f) => f.path).sort(), ["Empty/.folder", "Notes/One.md", "Projects/2027/Q1/.folder"]);
  await sync(b, cloud, "b");
  assert.deepEqual(folderNames(b.v), ["Empty", "Notes", "Projects", "Projects/2027", "Projects/2027/Q1"]);
  assert.ok(![...b.v.files.keys()].some((k) => k.endsWith(".folder")), "markers are not files");
  let idle = await sync(b, cloud, "b");
  assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0);

  // Add a note to an empty folder on b; rename that folder on a.
  b.v.write("Empty/Now.md", "x\n");
  await sync(b, cloud, "b");
  await sync(a, cloud, "a");
  a.v.rename("Empty", "Full");
  await sync(a, cloud, "a");
  await sync(b, cloud, "b");
  assert.equal(dec.decode(b.v.files.get("Full/Now.md")!.data), "x\n");
  assert.ok(!folderNames(b.v).includes("Empty"), "old folder pruned");

  // Rename an empty nested folder on b.
  b.v.rename("Projects/2027/Q1", "Projects/2027/Q2");
  await sync(b, cloud, "b");
  await sync(a, cloud, "a");
  assert.ok(folderNames(a.v).includes("Projects/2027/Q2"));
  assert.ok(!folderNames(a.v).includes("Projects/2027/Q1"));

  // Move the last note out of a folder: the folder stays on both sides.
  a.v.createFolder("Inbox");
  a.v.rename("Notes/One.md", "Inbox/One.md");
  await sync(a, cloud, "a");
  await sync(b, cloud, "b");
  assert.ok(b.v.files.has("Inbox/One.md"));
  assert.ok(folderNames(b.v).includes("Notes"));

  // Delete folders (empty and non-empty) on a: gone on b.
  a.v.trash("Projects");
  a.v.trash("Full");
  await sync(a, cloud, "a");
  await sync(b, cloud, "b");
  assert.ok(!folderNames(b.v).some((f) => f.startsWith("Projects") || f === "Full"), folderNames(b.v).join());
  assert.ok(folderNames(b.v).includes("Notes"));
  idle = await sync(a, cloud, "a");
  assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0);
  idle = await sync(b, cloud, "b");
  assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0);
});

test("sync: the desktop and web engines agree on folder markers", async () => {
  // A marker written by either side (zero bytes, maybe without a checksum) is accepted by the other.
  const b = vaultLocal(new VaultCore("B")), cloud = new MemRemote();
  await cloud.upload("Deep/A/B/.folder", new Uint8Array(0), null);
  await cloud.upload(".hidden/.folder", new Uint8Array(0), null);
  await cloud.upload("Deep/A/B/.folder", new Uint8Array(0), null); // same folder from a second device
  await sync(b, cloud, "b");
  assert.deepEqual(folderNames(b.v), ["Deep", "Deep/A", "Deep/A/B"]);
  assert.equal([...cloud.files.values()].filter((f) => f.path === "Deep/A/B/.folder").length, 1);
});

test("a vault moved to another remote is uploaded again, never deleted", async () => {
  const a = new MemLocal(), old = new MemRemote("old"), fresh = new MemRemote("new");
  a.w("Notes/One.md", "one");
  await sync(a, old, "a");
  const rep = await sync(a, fresh, "a");
  assert.deepEqual([rep.uploaded, rep.deleted], [1, 0]);
  assert.equal(a.r("Notes/One.md"), "one");
  assert.deepEqual(a.trashed, []);
  // State saved before remotes were recorded (the old cloud) is not trusted either.
  delete a.state.remote;
  assert.equal((await sync(a, new MemRemote("empty"), "a")).deleted, 0);
  assert.equal(a.r("Notes/One.md"), "one");
});
