export const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
export const speedLabel = (s: number) => `${s === 1 ? "1" : s}×`;

const DAY_MS = 86_400_000;

/** Local-day date and time for activity lines. */
export function when(ms: number, now = Date.now()): string {
  const date = new Date(ms);
  const today = new Date(now);
  const dayNumber = (d: Date) => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
  const age = dayNumber(today) - dayNumber(date);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

  if (age === 0) return `Today ${time}`;
  if (age === 1) return `Yesterday ${time}`;
  if (age >= 2 && age <= 6) return `${age} days ago`;

  const year = date.getFullYear() === today.getFullYear() ? undefined : "numeric";
  const label = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year }).format(date);
  return label.replace(",", "");
}

export const megabytes = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
