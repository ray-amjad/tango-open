import { contour, patternOf, type PitchData } from "@/lib/pitch";

/** Overline over high morae with a tick where pitch drops; first accent primary, others dimmed.
 *  A predicted (not looked-up) accent gets a dashed line. */
export function Pitch({ pitch }: { pitch: PitchData }) {
  return (
    <div className={`pitch${pitch.source === "openjtalk" ? " guess" : ""}`} aria-label="pitch accent">
      {pitch.accents.map((a, i) => {
        const { morae, particle } = contour(a, pitch.morae.length);
        return (
          <span key={a} className={i ? "alt" : undefined} title={`${patternOf(a, pitch.morae.length)} [${a}] · ${pitch.source === "openjtalk" ? "predicted" : pitch.source}`}>
            {pitch.morae.map((m, j) => {
              const high = morae[j];
              const nextHigh = j + 1 < morae.length ? morae[j + 1] : particle;
              return (
                <span key={j} className={`m${high ? " h" : ""}${high && !nextHigh ? " drop" : ""}`}>
                  {m}
                </span>
              );
            })}
          </span>
        );
      })}
    </div>
  );
}

export const primaryPattern = (pitch: PitchData | null) =>
  pitch?.accents.length ? patternOf(pitch.accents[0], pitch.morae.length) : undefined;
