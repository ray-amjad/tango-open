import { useLayoutEffect, useRef } from "preact/hooks";

const EASE = "cubic-bezier(.2,.7,.2,1)";

export const canMove = () => typeof matchMedia !== "undefined" && !matchMedia("(prefers-reduced-motion: reduce)").matches;

export function play(el: Element | null | undefined, frames: Keyframe[], ms: number, opts: KeyframeAnimationOptions = {}): Promise<void> {
  if (!el || !canMove() || typeof el.animate !== "function") return Promise.resolve();
  return el.animate(frames, { duration: ms, easing: EASE, fill: "backwards", ...opts }).finished.then(() => undefined, () => undefined);
}

const lineSequences = new WeakMap<HTMLElement, number>();
/** One marker lives in a Preact-owned shell, so DOM painting never changes the rendered row children. */
export function glideLine(group: HTMLElement | null, from: HTMLElement | null, to: HTMLElement | null, marker: HTMLElement | null) {
  if (!group || !marker) return;
  const seq = (lineSequences.get(marker) ?? 0) + 1;
  lineSequences.set(marker, seq);
  const moving = marker.style.display !== "none";
  const start = moving ? marker.getBoundingClientRect() : from?.getBoundingClientRect();
  marker.getAnimations().forEach((a) => a.cancel());
  group.querySelectorAll<HTMLElement>(".line-motion-target").forEach((row) => row.classList.remove("line-motion-target"));
  marker.style.display = "none";
  if (!to || !start || !from || !from.isConnected || !canMove()) return;
  const end = to.getBoundingClientRect();
  const box = group.getBoundingClientRect();
  const scroller = group.scrollHeight > group.clientHeight;
  const visibleTop = scroller ? box.top : 0;
  const visibleBottom = scroller ? box.bottom : window.innerHeight;
  const viewport = visibleBottom - visibleTop;
  if (!end.width || start.bottom <= visibleTop || start.top >= visibleBottom || end.bottom <= visibleTop || end.top >= visibleBottom || Math.abs((start.top + start.height / 2) - (end.top + end.height / 2)) > viewport) return;
  Object.assign(marker.style, { display: "block", left: `${end.left - box.left + group.scrollLeft}px`, top: `${end.top - box.top + group.scrollTop}px`, width: `${end.width}px`, height: `${end.height}px` });
  to.classList.add("line-motion-target");
  void play(marker, [
    { transform: `translate(${start.left - end.left}px, ${start.top - end.top}px) scale(${start.width / end.width}, ${start.height / end.height})` },
    { transform: "none" },
  ], 260, { fill: "both" }).then(() => {
    if (lineSequences.get(marker) !== seq) return;
    marker.style.display = "none";
    to.classList.remove("line-motion-target");
  });
}

export const answerDirection = (grade: number) => grade === 1 ? -1 : 1;

// Set the true value first; the displayed count is only a visual overlay on that state.
export function countUp(el: HTMLElement | null, from: number, to: number, ms: number, format: (n: number) => string = String): () => void {
  if (!el) return () => {};
  // Write into the text node the page already owns: replacing it would leave later updates on a detached node.
  const show = (n: number) => {
    const node = el.firstChild;
    if (node?.nodeType === 3) (node as Text).data = format(n);
    else el.textContent = format(n);
  };
  show(to);
  if (!canMove() || from === to) return () => {};
  let frame = 0;
  let start: number | null = null;
  const tick = (now: number) => {
    if (!el.isConnected) return;
    if (start === null) start = now;
    const p = Math.min(1, (now - start) / ms);
    show(Math.round(from + (to - from) * (1 - (1 - p) ** 3)));
    if (p < 1) frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => { cancelAnimationFrame(frame); show(to); };
}

/** A marker glides from the old place to the selected item, which shows its own fill again once it has arrived. */
export function glide(group: HTMLElement, to: HTMLElement, from: { left: number; width: number }, className: string, ms: number, line = false) {
  if (!canMove() || !to.offsetWidth) return;
  group.querySelectorAll(`:scope > .${className}`).forEach((m) => m.remove());
  const marker = document.createElement("i");
  marker.className = className;
  const height = line ? 2 : to.offsetHeight;
  Object.assign(marker.style, { left: `${to.offsetLeft}px`, top: `${to.offsetTop + to.offsetHeight - height}px`, width: `${to.offsetWidth}px`, height: `${height}px` });
  // Without this the item's own colour transition would fade a second pill in and out beside the moving one.
  Object.assign(to.style, { transition: "none", background: "none", boxShadow: "none" });
  group.appendChild(marker);
  void play(marker, [{ transform: `translateX(${from.left - to.offsetLeft}px) scaleX(${from.width / to.offsetWidth})` }, { transform: "none" }], ms).then(() => {
    marker.remove();
    to.style.background = to.style.boxShadow = "";
    void to.offsetWidth;
    to.style.transition = "";
  });
}

// One handler works for every segmented control in a page.
export function useSegmentMotion() {
  const previousRef = useRef<{ group: HTMLElement; left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const old = previousRef.current;
    previousRef.current = null;
    if (!old || !canMove() || !old.group.isConnected) return;
    const selected = old.group.querySelector<HTMLElement>(".on, [aria-pressed='true'], [aria-checked='true']");
    if (!selected || selected.offsetLeft === old.left && selected.offsetWidth === old.width) return;
    glide(old.group, selected, old, "seg-motion", 220);
  });
  return (e: MouseEvent) => {
    const target = e.target as Element;
    const group = target.closest<HTMLElement>(".seg");
    const selected = group?.querySelector<HTMLElement>(".on, [aria-pressed='true'], [aria-checked='true']");
    if (group && selected) previousRef.current = { group, left: selected.offsetLeft, width: selected.offsetWidth };
  };
}

export function useStaggerRows<T extends HTMLElement>(ready: boolean, selector: string, enabled = true) {
  const container = useRef<T>(null);
  const wasReadyRef = useRef(ready);
  useLayoutEffect(() => {
    if (ready && !wasReadyRef.current && enabled) {
      container.current?.querySelectorAll(selector).forEach((row, i) => {
        if (i < 10) void play(row, [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], 220, { delay: i * 35 });
      });
    }
    wasReadyRef.current = ready;
  }, [ready, selector, enabled]);
  return container;
}

// The real popup unmounts immediately; its inert copy only paints the exit.
export function usePopupExit<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const initial = el?.getBoundingClientRect();
    return () => {
      if (!el || !canMove() || "dragged" in el.dataset) return;
      const scrolled = el.scrollTop;
      const current = el.getBoundingClientRect();
      const rect = current.width ? current : initial;
      if (!rect?.width || !rect.height) return;
      const clone = el.cloneNode(true) as HTMLElement;
      clone.classList.add("motion-exit");
      clone.setAttribute("aria-hidden", "true");
      clone.inert = true;
      clone.removeAttribute("id");
      clone.removeAttribute("data-testid");
      clone.querySelectorAll("[id], [data-testid], audio, video").forEach((n) => {
        n.removeAttribute("id");
        n.removeAttribute("data-testid");
        if (n.matches("audio, video")) n.remove();
      });
      Object.assign(clone.style, { position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, margin: "0", zIndex: "19", pointerEvents: "none" });
      document.body.appendChild(clone);
      clone.scrollTop = scrolled;
      const phone = matchMedia("(max-width: 599px)").matches;
      void play(clone, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: phone ? "translateY(100%)" : "translateY(8px)" }], 180, { easing: "ease-in", fill: "forwards" }).then(() => clone.remove());
    };
  }, []);
  return ref;
}

export function useHeartMotion(on: boolean) {
  const ref = useRef<HTMLButtonElement>(null);
  const beforeRef = useRef(on);
  useLayoutEffect(() => {
    const changed = !beforeRef.current && on;
    beforeRef.current = on;
    const button = ref.current;
    if (!changed || !button || !canMove()) return;
    void play(button.querySelector("svg"), [{ transform: "scale(.6)" }, { transform: "scale(1.3)", offset: .5 }, { transform: "none" }], 340, { easing: "ease-out" });
    for (let i = 0; i < 6; i++) {
      const dot = document.createElement("i");
      dot.className = "heart-burst";
      button.appendChild(dot);
      const angle = i * Math.PI / 3;
      void play(dot, [{ transform: "none", opacity: 1 }, { transform: `translate(${Math.cos(angle) * 20}px, ${Math.sin(angle) * 20}px) scale(.3)`, opacity: 0 }], 420, { fill: "forwards" }).then(() => dot.remove());
    }
  }, [on]);
  return ref;
}
