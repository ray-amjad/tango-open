import { useEffect, useState } from "preact/hooks";
import { api } from "./api";
import type { Deck } from "./types";

// Last known list: the decks page renders it at once on return, and the reviewer and shadow session take their title from it.
let cached: Deck[] | null = null;

export async function loadDecks(): Promise<Deck[] | null> {
  const res = await api<{ decks: Deck[] }>("/api/decks").catch(() => null);
  if (res?.ok) cached = res.body.decks;
  return cached;
}
export const cachedDecks = () => cached;

export type ExtraChange = { add: number } | { set: number };

/** The deck list as it will be once `change` lands (the optimistic view): the server's clamp, 0..maxExtra, where an
 *  add never lowers what is there, and the new count moved by the same amount, never past the unseen cards. */
export function withExtra(decks: Deck[], id: string, change: ExtraChange): Deck[] {
  return decks.map((d) => {
    if (d.id !== id) return d;
    const extraNew = "set" in change
      ? Math.max(0, Math.min(change.set, d.maxExtra))
      : Math.max(d.extraNew, Math.min(d.extraNew + change.add, d.maxExtra));
    const fresh = Math.max(0, Math.min(d.unseen, d.counts.new + extraNew - d.extraNew));
    return { ...d, extraNew, counts: { ...d.counts, new: fresh } };
  });
}

/** Changes a deck's extra new cards for today; the server answers with the whole list, recounted. Null on failure. */
export async function changeExtraNew(id: string, change: ExtraChange): Promise<Deck[] | null> {
  const res = await api<{ decks: Deck[] }>(`/api/decks/${encodeURIComponent(id)}/extra-new`, { json: change }).catch(() => null);
  if (!res?.ok) return null;
  cached = res.body.decks;
  return cached;
}

/** A deck's name from the cached list, loading the list if the deck isn't in it. `missing` once the list says it doesn't exist. */
export function useDeckName(deckId: string): { name: string | undefined; missing: boolean } {
  const find = () => cachedDecks()?.find((d) => d.id === deckId);
  const [name, setName] = useState(() => find()?.name);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (name) return;
    void loadDecks().then((all) => {
      setName(find()?.name);
      setMissing(!!all && !find());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deckId]);
  return { name, missing };
}
