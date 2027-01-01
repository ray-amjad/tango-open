import { Empty } from "../components/Empty";
import { Reviewer } from "../components/Reviewer";
import { useDeckName } from "../decks";
import type { Settings } from "../types";

export function Review({ deckId, settings }: { deckId: string; settings: Settings }) {
  const { name, missing } = useDeckName(deckId);
  if (missing) return <main className="page"><Empty title="No such deck" action={{ href: "/", label: "Back to decks" }}>This deck is no longer here.</Empty></main>;
  const p = new URLSearchParams(location.search);
  return <Reviewer deckId={deckId} deckName={name ?? ""} settings={settings} initialCard={p.get("card") ?? undefined} video={p.get("video") ?? undefined} />;
}
