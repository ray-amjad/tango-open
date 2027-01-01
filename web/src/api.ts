import { json } from "@/lib/json";

export type Res<T> = { status: number; ok: boolean; body: T & { error?: string } };

/** Set by the app shell: any 401 (outside login) shows the sign-in screen. */
export const auth = { lost: () => {} };

/** fetch + JSON both ways. Throws only on network failure; HTTP errors come back as `status`. */
export async function api<T = Record<string, unknown>>(path: string, init: { method?: string; json?: unknown; keepalive?: boolean } = {}): Promise<Res<T>> {
  const res = await fetch(path, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    // keepalive: the request outlives the page (a session's time sent as the tab hides or closes).
    ...(init.keepalive ? { keepalive: true } : {}),
    headers: init.json === undefined ? undefined : { "content-type": "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  if (res.status === 401 && path !== "/api/login") auth.lost();
  return { status: res.status, ok: res.ok, body: await json(res) };
}

/** Latest-wins ordering for overlapping requests (e.g. a load on arrival and another once answers land): tag each
 *  request with `next()` when it starts, and apply its answer only when `apply(tag, key)` says so, i.e. no answer to a
 *  request started later has been applied for that key yet. An older answer that lands late is dropped. */
export function requestOrder() {
  let issued = 0;
  const applied = new Map<string, number>();
  return {
    next: () => ++issued,
    apply(tag: number, key = "") {
      if (tag <= (applied.get(key) ?? 0)) return false;
      applied.set(key, tag);
      return true;
    },
  };
}
