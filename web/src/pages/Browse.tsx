import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { Empty } from "../components/Empty";
import { Nav } from "../components/Nav";
import { SearchField } from "../components/SearchField";
import { Skeleton } from "../components/Skeleton";
import { useStaggerRows } from "../motion";
import type { NoteView, Settings } from "../types";

type Result = NoteView & { card: { id: string; queue: string; dueDay: number | null; lapses: number; stability: number | null } };

// The last search, so Back from a note returns to the same list.
let lastQ = "";

export function Browse({ settings }: { settings: Settings }) {
  const [q, setQ] = useState(lastQ);
  const [results, setResults] = useState<Result[] | undefined>();
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const rows = useStaggerRows<HTMLDivElement>(results !== undefined, ".result", !q.trim());
  // Not on a phone: iOS opens no keyboard for it, and the bottom menu hides while a field has the focus.
  useEffect(() => {
    if (!matchMedia("(max-width: 600px)").matches) input.current?.focus();
  }, []);

  useEffect(() => {
    lastQ = q;
    let live = true;
    const t = setTimeout(async () => {
      const params = new URLSearchParams({ limit: "100" });
      const tag = q.startsWith("tag:") ? q.slice(4).trim() : "";
      if (tag) params.set("tag", tag);
      else if (q.trim()) params.set("q", q.trim());
      const res = await api<{ results: Result[] }>(`/api/notes?${params}`).catch(() => null);
      if (!live) return;
      setError(null);
      if (res?.ok) setResults(res.body.results);
      else setError(res?.body.error ?? "Couldn't load notes. Pull to refresh.");
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  return (
    <>
      <Nav on="browse" testDb={settings.testDb} />
      <main className="page">
        <h1 className="vh">Browse</h1>
        <SearchField inputRef={input} placeholder="Search words, sentences" value={q} onInput={setQ} />
        <div ref={rows} className="results">
          {results?.map((r) => (
            <a key={r.id} href={`/notes/${r.id}`} className="result">
              {r.pictureUrl ? <img className="thumb" src={r.pictureUrl} alt="" loading="lazy" /> : <span className="thumb" />}
              <span>
                <div className="w">
                  {r.wordForm} <span className="r">{r.reading !== r.wordForm ? r.reading : ""}</span>
                </div>
                <div className="s" dangerouslySetInnerHTML={{ __html: r.sentenceHtml }} />
              </span>
              <span className="meta">
                {r.aiInstructions ? <span title={r.aiInstructions}>held for the AI · </span> : null}
                {r.card.queue}
                {r.card.lapses ? ` · ${r.card.lapses} lapses` : ""}
                {r.card.stability ? <div>S {r.card.stability.toFixed(1)}d</div> : null}
              </span>
            </a>
          ))}
          {results && results.length === 0 && <Empty icon="search" title="No matches">Try the reading, or part of the sentence.</Empty>}
          {!results && !error && <Skeleton variant="rows" />}
          {error && <p className="error">{error}</p>}
        </div>
      </main>
    </>
  );
}
