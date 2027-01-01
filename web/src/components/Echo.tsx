import type { Echo, EchoTake } from "../echo";
import { MicIcon, PlayIcon, ReplayIcon, StopIcon } from "./Icons";
import { Wave } from "./Wave";

/** A key cap, as in the reviewer: shown only where there is a keyboard. */
const K = ({ children }: { children: string }) => (
  <kbd className="k" aria-hidden>
    {children}
  </kbd>
);

/** One lane: its bars over the lane's share of the longer of the two clips, brighter where playback has passed. */
function Lane(props: { label: string; kind: "native" | "you"; bars: number[] | null; ms: number; span: number; playing: boolean; progress: number; onPlay: () => void }) {
  const { bars, playing } = props;
  const width = props.span ? Math.max(8, Math.min(100, (props.ms / props.span) * 100)) : 100;
  return (
    <div className={`echo-lane echo-${props.kind}`}>
      <span className="echo-lbl">{props.label}</span>
      <div className="echo-track">
        {bars && bars.length > 0 && (
          <svg viewBox={`0 0 ${bars.length * 4} 40`} preserveAspectRatio="none" style={{ width: `${width}%` }} aria-hidden>
            {bars.map((v, i) => {
              const h = Math.max(2, Math.min(1, v) * 38);
              const dim = playing && (i + 1) / bars.length > props.progress;
              return <rect key={i} className={dim ? "dim" : undefined} x={i * 4 + 0.5} y={20 - h / 2} width={3} height={h} rx={1} />;
            })}
          </svg>
        )}
      </div>
      <button className={`play${playing ? " playing" : ""}`} onClick={props.onPlay} aria-label={`${playing ? "Stop" : "Play"} ${props.label.toLowerCase()}`}>
        {playing ? <StopIcon /> : <PlayIcon />}
      </button>
    </div>
  );
}

function Status({ e, take }: { e: Echo; take: EchoTake | null }) {
  if (e.error) return <span className="echo-status error">{e.error}</span>;
  if (e.phase === "listen") return <span className="echo-status"><b>Listen…</b></span>;
  if (e.phase === "rec")
    return (
      <span className="echo-status">
        <i className="echo-dot on" /> <b>Your turn</b> — say it now
      </span>
    );
  if (!take) return <span className="echo-status">Shadow this line without leaving the card</span>;
  if (take.state === "saving") return <span className="echo-status">Take {take.n} saving…</span>;
  if (take.state === "failed")
    return (
      <span className="echo-status error">
        Take {take.n} not saved{take.error ? ` (${take.error})` : ""} ·{" "}
        <button className="link" onClick={() => e.retry(take)}>
          Retry
        </button>
      </span>
    );
  return (
    <span className="echo-status">
      Take {take.n} saved · <a href={take.id ? `/shadow/take/${take.id}` : "/shadow"}>in Shadow</a>
    </span>
  );
}

/** The reviewer's inline Shadow panel, under the sentence on a card's back. */
export function EchoPanel({ e }: { e: Echo }) {
  const take = e.selected;
  const busy = e.phase !== "idle";
  const span = Math.max(e.nativeMs, take?.durationMs ?? 0);
  return (
    // Idle with no take yet: on phones the bottom bar's Shadow button starts it, so this panel stays hidden there.
    <div className={`echo${!busy && !take ? " echo-idle" : ""}`} data-phase={e.phase} data-takes={e.takes.length}>
      <div className="echo-row">
        <Status e={e} take={busy ? null : take} />
        {busy ? (
          <button className={`btn sm echo-go${e.phase === "rec" ? " on" : ""}`} onClick={() => e.press()} title={e.phase === "rec" ? "Stop (s)" : "Start recording now (s)"}>
            {e.phase === "rec" ? <StopIcon /> : <MicIcon />}
            {e.phase === "rec" ? "Stop" : "Speak now"}
            <K>s</K>
          </button>
        ) : (
          !take && (
            <button className="btn sm echo-go" onClick={() => e.press()} title="Shadow this sentence (s)">
              <i className="echo-dot" />
              Shadow
              <K>s</K>
            </button>
          )
        )}
      </div>
      {e.phase === "rec" && <Wave levels={e.live} n={48} />}
      {take && !busy && (
        <div className="echo-cmp">
          <Lane label="Native" kind="native" bars={e.nativePeaks} ms={e.nativeMs} span={span} playing={e.playing === "native"} progress={e.progress} onPlay={() => e.toggleNative()} />
          <Lane label="You" kind="you" bars={take.levels} ms={take.durationMs} span={span} playing={e.playing === take.n} progress={e.progress} onPlay={() => e.toggleTake(take.n)} />
          <div className="echo-acts">
            <div className="echo-takes" role="radiogroup" aria-label="Takes">
              {e.takes.length > 1 &&
                e.takes.map((t) => (
                  <button key={t.n} role="radio" aria-checked={t === take} className={`echo-take${t === take ? " on" : ""}${t.state === "failed" ? " failed" : ""}`} onClick={() => e.pick(t.n)}>
                    Take {t.n}
                  </button>
                ))}
            </div>
            <div className="echo-btns">
              <button className="btn sm tonal" onClick={() => e.both()} title="Native, then your take (b)">
                <PlayIcon />
                Native → you
                <K>b</K>
              </button>
              <button className="btn sm tonal" onClick={() => e.press()} title="Record another take (s)">
                <ReplayIcon />
                Again
                <K>s</K>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
