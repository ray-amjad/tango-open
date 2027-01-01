// A few small records that must survive the app being killed. Safari drops an app's database connection now and then
// (after a long time in the background): a failed call reopens it and tries once more.
const NAME = "tango";
const STORES = ["heard"] as const;
type Store = (typeof STORES)[number];

let conn: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  return (conn ??= new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => STORES.forEach((s) => r.result.objectStoreNames.contains(s) || r.result.createObjectStore(s, { keyPath: "id" }));
    r.onsuccess = () => {
      r.result.onclose = () => (conn = null);
      r.result.onversionchange = () => r.result.close();
      ok(r.result);
    };
    r.onerror = () => no(r.error);
    r.onblocked = () => no(new Error("database blocked"));
  }).catch((e) => {
    conn = null;
    throw e;
  }));
}

/** Runs `f` in one transaction and resolves once it is durable, with the value `f` returned (or its request's result). */
export async function tx<T>(store: Store, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const run = async () => {
    const d = await open();
    return new Promise<T | undefined>((ok, no) => {
      const t = d.transaction(store, mode);
      const r = f(t.objectStore(store));
      t.oncomplete = () => ok(r ? r.result : undefined);
      t.onerror = t.onabort = () => no(t.error);
    });
  };
  try {
    return await run();
  } catch {
    conn = null;
    return run();
  }
}
