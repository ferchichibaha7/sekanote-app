// Minimal IndexedDB key-value wrapper for the web vault (files, folders, sync state, bases).

const DB_NAME = "mymind";
const STORES = ["files", "folders", "kv"] as const;
export type Store = (typeof STORES)[number];

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function get<T>(store: Store, key: string): Promise<T | undefined> {
  const d = await db();
  return wrap(d.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>;
}

export async function put(store: Store, key: string, value: unknown): Promise<void> {
  const d = await db();
  await wrap(d.transaction(store, "readwrite").objectStore(store).put(value, key));
}

export async function del(store: Store, key: string): Promise<void> {
  const d = await db();
  await wrap(d.transaction(store, "readwrite").objectStore(store).delete(key));
}

/** All [key, value] pairs whose key starts with `prefix`. */
export async function entries<T>(store: Store, prefix: string): Promise<[string, T][]> {
  const d = await db();
  const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
  const os = d.transaction(store).objectStore(store);
  const [keys, vals] = await Promise.all([wrap(os.getAllKeys(range)), wrap(os.getAll(range))]);
  return keys.map((k, i) => [String(k), vals[i] as T]);
}

export async function delPrefix(store: Store, prefix: string): Promise<void> {
  const d = await db();
  await wrap(d.transaction(store, "readwrite").objectStore(store).delete(IDBKeyRange.bound(prefix, `${prefix}￿`)));
}

/** Move every key starting with `from` to the same key under `to`, all or nothing. */
export async function movePrefixes(moves: { store: Store; from: string; to: string }[]): Promise<void> {
  const d = await db();
  const tx = d.transaction([...new Set(moves.map((m) => m.store))], "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  for (const { store, from, to } of moves) {
    const cur = tx.objectStore(store).openCursor(IDBKeyRange.bound(from, `${from}\uffff`));
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      tx.objectStore(store).put(c.value, to + String(c.key).slice(from.length));
      c.delete();
      c.continue();
    };
  }
  return done;
}
