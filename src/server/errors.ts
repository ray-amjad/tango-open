import type { z } from "zod";

/** A failure the caller caused: its message goes back to them as is, with `status`. */
export class HttpError extends Error {
  /** `extra`: more for the caller than words, sent beside the message. */
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** The message to hand back for any thrown error. Anything but an HttpError is a bug, so it is logged. */
export function errorMessage(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  console.error(e);
  return `Internal error: ${(e as Error).message}`;
}

/** HttpError → its status as JSON; anything else → 500 without a stack. */
export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return Response.json({ ...e.extra, error: e.message }, { status: e.status });
  console.error(e);
  return Response.json({ error: "Internal error" }, { status: 500 });
}

export async function jsonBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
}

/** A failed zod parse as one 400 listing each bad field. */
export const invalid = (error: z.ZodError) => new HttpError(400, error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));

/** An integer request parameter's bounds and its value when absent. */
export type IntRange = { min: number; max: number; default: number };
/** A query-string integer within `r` (its default when absent), else a 400 naming `name`. */
export function intParam(name: string, v: string | undefined, r: IntRange): number {
  const n = v == null || v === "" ? r.default : Number(v);
  if (!Number.isInteger(n) || n < r.min || n > r.max) throw new HttpError(400, `${name} must be an integer ${r.min}–${r.max}`);
  return n;
}
/** `v` forced into `r`, for callers that pass numbers rather than raw input. */
export const clampTo = (r: IntRange, v: number | undefined) => Math.max(r.min, Math.min(r.max, Math.floor(v ?? r.default)));
