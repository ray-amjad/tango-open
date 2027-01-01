import { useEffect, useState } from "preact/hooks";
import { megabytes } from "../format";
import { remove, retry, space, useDownloads, type Download } from "../listen/downloads";
import { onHomeScreen } from "../pwa";

// What is on this phone, shown where it belongs (no Downloads tab): a small mark at the top right of
// a book's or show's cover and of an episode's row. Tapping it says how much space it takes and removes it.

/** The mark: green with an arrow when all of it is here, a ring while it downloads, a red ! when it stopped. */
export function KeptMark({ title, unit, total, list }: { title: string; unit: "chapter" | "episode"; total?: number; list: Download[] }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!list.length) setOpen(false);
  }, [list.length]);
  if (!list.length) return null;
  const done = list.filter((d) => d.done).length;
  const problem = list.some((d) => d.problem);
  const busy = !problem && done < list.length;
  const share = list.reduce((n, d) => n + d.got, 0) / Math.max(1, list.reduce((n, d) => n + d.size, 0));
  const some = total !== undefined && total > 1 && done < total;
  const says = problem ? "Download stopped" : busy ? `Downloading, ${Math.floor(share * 100)}%` : some || (total === undefined && list.length > 1) ? `${done}${total ? ` of ${total}` : ""} ${unit}s downloaded` : "Downloaded";
  return (
    <>
      <button className={`kept-mark${problem ? " bad" : busy ? " busy" : ""}`} aria-label={`${title}: ${says}. Show or remove`} onClick={() => setOpen(true)} data-testid="kept-mark">
        <span className="disc" style={busy ? { background: `conic-gradient(var(--mint) ${share * 360}deg, rgba(255,255,255,.28) 0)` } : undefined}>
          {problem ? "!" : <ArrowDown />}
        </span>
        {!problem && some && done > 0 && <b>{done}</b>}
      </button>
      {open && <KeptSheet title={title} says={says} list={list} onClose={() => setOpen(false)} />}
    </>
  );
}

const ArrowDown = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M8 2.2v10M3.6 8.2 8 12.6l4.4-4.4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

function KeptSheet({ title, says, list, onClose }: { title: string; says: string; list: Download[]; onClose: () => void }) {
  const downloads = useDownloads();
  const [free, setFree] = useState<number | null>(null);
  useEffect(() => void space().then((s) => setFree(s.free)), [downloads]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [onClose]);
  const used = [...downloads.values()].reduce((n, d) => n + d.got, 0);
  const problem = list.find((d) => d.problem)?.problem;
  return (
    <div className="sheet-layer" onClick={onClose}>
      <div className="sheet kept-sheet" role="dialog" aria-label={`${title} on this phone`} onClick={(e) => e.stopPropagation()}>
        <div className="grab" />
        <h3>On this phone</h3>
        <p className="kept-t">{title}</p>
        <p className="muted">
          {says} · {megabytes(list.reduce((n, d) => n + d.got, 0))}
        </p>
        {problem && <p className="error">{problem}</p>}
        <div className="actions">
          {problem && (
            <button className="btn" onClick={() => list.filter((d) => d.problem).forEach((d) => void retry(d.trackId))}>
              Try again
            </button>
          )}
          <button className="btn danger grow" onClick={() => void remove(list.map((d) => d.trackId)).then(onClose)} data-testid="kept-remove">
            Remove from this phone
          </button>
          <button className="btn" onClick={onClose}>
            Done
          </button>
        </div>
        <p className="hint">
          Your place and what you heard stay. Everything on this phone: {megabytes(used)}
          {free !== null && `, about ${megabytes(free)} free for Tango`}.
          {!onHomeScreen() && " Safari can clear its own downloads after a week unused; the home-screen app keeps them."}
        </p>
      </div>
    </div>
  );
}
