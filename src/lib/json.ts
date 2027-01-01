/** Parses a fetch response body, tolerating empty or non-JSON bodies. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function json<T = Record<string, any>>(res: Response): Promise<T> {
  return (await res.json().catch(() => ({}))) as T;
}
