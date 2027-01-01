import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { EXTRA_NEW_STEPS } from "@/lib/contract";
import { answersLanded } from "../answers";
import { requestOrder } from "../api";
import { DailySession } from "../components/DailySession";
import { Nav } from "../components/Nav";
import { Skeleton } from "../components/Skeleton";
import { HomeHeatmap, StreakLine, useHeatmap } from "../components/Streak";
import { cachedDecks, changeExtraNew, loadDecks, withExtra, type ExtraChange } from "../decks";
import { play } from "../motion";
import type { Deck, Settings } from "../types";

// The Daily session card (a timed run through the decks picked on it) leads; then the decks. A deck row opens the reviewer;
// the + beside it opens +5 / +10 / +20 more new cards from that deck for today only. Shadowing is its own mode now (Shadow
// in the mode switch), across every deck.
export function Decks({ settings }: { settings: Settings }) {
  const [decks, setDecks] = useState(cachedDecks);
  const [loadError, setLoadError] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [landed] = useState(() => answersLanded());
  const order = useRef(requestOrder()).current;
  // Its own request, in parallel: the deck list never waits for it.
  const heat = useHeatmap(landed);
  const load = () => {
    const tag = order.next();
    setLoadError(false);
    void loadDecks().then((all) => {
      if (!order.apply(tag)) return;
      if (all) setDecks(all);
      else setLoadError(true);
    });
  };
  useEffect(() => {
    load();
    // Answers still on their way from the reviewer: count again once the server has them.
    void landed?.then(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landed]);
  // Optimistic, then the server's recount (the source of truth); a failed change reloads the list as it is.
  const change = (id: string, c: ExtraChange) => {
    setDecks((all) => all && withExtra(all, id, c));
    const tag = order.next();
    void changeExtraNew(id, c).then((all) => {
      if (all) {
        if (order.apply(tag)) setDecks(all);
      } else load();
    });
  };
  return (
    <>
      <Nav on="decks" testDb={settings.testDb} />
      <main className="page">
        <DailySession decks={decks} />
        <div className="decks-head">
          <h1>Decks</h1>
        </div>
        <div className="decks">
          {decks?.map((deck) => (
            <DeckRow key={deck.id} deck={deck} open={open === deck.id} onToggle={() => setOpen(open === deck.id ? null : deck.id)} onChange={(c) => change(deck.id, c)} />
          ))}
          {!decks && (loadError ? <p className="error">Couldn't load decks. Pull to refresh.</p> : <Skeleton variant="rows" />)}
        </div>
        <StreakLine heat={heat.heat} error={heat.error} />
        <HomeHeatmap heat={heat.heat} error={heat.error} />
      </main>
    </>
  );
}

/** One deck: the link to its reviewer and, beside it (a sibling, not inside the link), the + that opens today's extras. */
function DeckRow({ deck, open, onToggle, onChange }: { deck: Deck; open: boolean; onToggle: () => void; onChange: (c: ExtraChange) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const oldHeightRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const old = oldHeightRef.current;
    oldHeightRef.current = null;
    const el = row.current;
    if (old === null || !el) return;
    const delta = el.getBoundingClientRect().height - old;
    if (!delta) return;
    void play(el, [{ clipPath: `inset(0 0 ${Math.max(0, delta)}px 0 round 16px)` }, { clipPath: "inset(0 0 0 0 round 16px)" }], open ? 240 : 200);
    // Everything below moves with it: the later decks, then the rest of the page.
    for (let at: Element | null = el; at && !at.matches("main"); at = at.parentElement) {
      for (let next = at.nextElementSibling; next; next = next.nextElementSibling) {
        void play(next, [{ transform: `translateY(${-delta}px)` }, { transform: "none" }], open ? 240 : 200);
      }
    }
    if (open) el.querySelectorAll(".deck-extra-step").forEach((button, i) => void play(button, [{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], 200, { delay: 50 + i * 40 }));
  }, [open]);
  const room = deck.maxExtra - deck.extraNew;
  const left = Math.max(0, deck.unseen - deck.counts.new);
  const panel = `extra-${deck.id}`;
  return (
    <div ref={row} className={`deck-row${open ? " open" : ""}`} data-testid="deck-row">
      <div className="deck-line">
        <a href={`/review/${deck.id}`} className="deck" data-testid="deck">
          <span className="deck-title">
            <span className="name">{deck.name}</span>
            {deck.extraNew > 0 && <span className="deck-badge" data-testid="deck-badge">+{deck.extraNew} today</span>}
          </span>
          <span className="counts">
            <span className={`c-new${deck.counts.new ? "" : " c-zero"}`}>{deck.counts.new}</span>
            <span className={`c-learn${deck.counts.learning ? "" : " c-zero"}`}>{deck.counts.learning}</span>
            <span className={`c-due${deck.counts.review ? "" : " c-zero"}`}>{deck.counts.review}</span>
          </span>
        </a>
        <button type="button" className={`deck-plus${left <= 0 || room <= 0 ? " dim" : ""}`} data-testid="deck-plus" aria-expanded={open} aria-controls={panel} aria-label={`More new cards today from ${deck.name}`} onClick={() => { oldHeightRef.current = row.current?.getBoundingClientRect().height ?? null; onToggle(); }}>
          <span aria-hidden="true">
            <i>+</i>
          </span>
        </button>
      </div>
      {open && (
        <div className="deck-extra" id={panel} data-testid="deck-extra">
          <div className="deck-extra-steps" role="group" aria-label="Add new cards for today">
            {EXTRA_NEW_STEPS.map((n) => (
              <button key={n} type="button" className="deck-extra-step" disabled={room <= 0} onClick={() => onChange({ add: n })}>
                +{n}
              </button>
            ))}
          </div>
          <p className="deck-extra-note" data-testid="deck-extra-note">
            <span>
              +{deck.extraNew} new today · {left} unseen left
            </span>
            {deck.extraNew > 0 && (
              <button type="button" className="deck-extra-undo" onClick={() => onChange({ set: 0 })}>
                Undo
              </button>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
