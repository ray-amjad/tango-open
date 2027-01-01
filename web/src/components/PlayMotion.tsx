import { useLayoutEffect, useRef } from "preact/hooks";
import { canMove, play } from "../motion";
import { PauseIcon, PlayIcon } from "./Icons";

/** Play turns into pause with a quick twist, and one ring when the sound starts. The icon itself changes at once with the
 *  playback state; the old icon and the ring are only painted over it. The button around it is position: relative. */
export function PlayMotion({ playing }: { playing: boolean }) {
  const iconRef = useRef<HTMLSpanElement>(null);
  const layerRef = useRef<HTMLSpanElement>(null);
  const beforeRef = useRef({ playing, svg: null as Node | null });
  useLayoutEffect(() => {
    const old = beforeRef.current;
    const svg = iconRef.current?.querySelector("svg") ?? null;
    beforeRef.current = { playing, svg: svg?.cloneNode(true) ?? null };
    const layer = layerRef.current;
    if (old.playing === playing || !layer) return;
    // A second tap while it still moves: drop the first one's leftovers.
    layer.replaceChildren();
    svg?.getAnimations().forEach((a) => a.cancel());
    if (!canMove()) return;
    if (old.svg) {
      const ghost = old.svg as SVGElement;
      layer.appendChild(ghost);
      void play(ghost, [{ transform: "none", opacity: 1 }, { transform: "scale(.5) rotate(-40deg)", opacity: 0 }], 90, { easing: "ease-in", fill: "forwards" }).then(() => ghost.remove());
    }
    void play(svg, [{ transform: "scale(.5) rotate(40deg)", opacity: 0 }, { transform: "none", opacity: 1 }], 170, { delay: 90, easing: "cubic-bezier(.3,1.5,.5,1)" });
    if (playing) {
      const ring = document.createElement("i");
      layer.appendChild(ring);
      void play(ring, [{ transform: "none", opacity: 0.9 }, { transform: "scale(1.6)", opacity: 0 }], 450, { fill: "forwards" }).then(() => ring.remove());
    }
  }, [playing]);
  return (
    <>
      <span ref={iconRef} className="pm-icon">
        {playing ? <PauseIcon /> : <PlayIcon />}
      </span>
      <span ref={layerRef} className="pm-layer" aria-hidden="true" />
    </>
  );
}
