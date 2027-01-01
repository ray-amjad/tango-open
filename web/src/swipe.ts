// The finger work behind components/SwipeRow.tsx, on plain elements: `face` slides left over the Delete button in `box`.

export const OPEN = 88; // the Delete button's width
/** Dragged past this share of the row, letting go deletes at once. */
const FAR = 0.55;
let closeOpen: (() => void) | null = null;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where a row rests when the finger lets go at `at` (px, negative = to the left) of a row `width` wide. */
export const restAt = (at: number, width: number): "delete" | "open" | "closed" => (at < -width * FAR ? "delete" : at < -OPEN / 2 ? "open" : "closed");

export function swipeRow(box: HTMLElement, face: HTMLElement, onDelete: () => void) {
  let x = 0;
  let y = 0;
  let from = 0;
  let at = 0;
  let drag: "wait" | "row" | null = null;
  let moved = false;
  let going = false;
  const put = (to: number, glide: boolean) => {
    at = to;
    face.style.transition = glide && !calm() ? "transform .28s cubic-bezier(.2,.8,.2,1)" : "none";
    face.style.transform = to ? `translateX(${to}px)` : "";
    box.classList.toggle("open", to !== 0);
    box.classList.toggle("far", restAt(to, box.clientWidth) === "delete");
  };
  const close = () => {
    put(0, true);
    if (closeOpen === close) closeOpen = null;
  };
  const open = () => {
    if (closeOpen !== close) closeOpen?.();
    closeOpen = close;
    put(-OPEN, true);
  };
  const remove = () => {
    if (going) return;
    going = true;
    if (closeOpen === close) closeOpen = null;
    if (calm()) return onDelete();
    put(-box.clientWidth, true);
    // The row leaves, then the ones below close the gap.
    const gap = [{ height: `${box.offsetHeight}px`, marginBottom: getComputedStyle(box).marginBottom }, { height: "0px", marginBottom: "0px" }];
    box.animate(gap, { duration: 200, delay: 160, easing: "ease-out", fill: "forwards" }).finished.then(onDelete, onDelete);
  };
  const onDeleteButton = (e: Event) => (e.target as Element).closest?.("[data-delete]");
  const handlers: { [K in keyof HTMLElementEventMap]?: (e: HTMLElementEventMap[K]) => void } = {
    pointerdown(e) {
      if (closeOpen && closeOpen !== close) closeOpen();
      moved = false;
      // A mouse gets no drag: the row's own bin shows on hover.
      if (e.pointerType === "mouse" || !e.isPrimary || going || onDeleteButton(e)) return;
      [x, y, from, drag] = [e.clientX, e.clientY, at, "wait"];
    },
    pointermove(e) {
      if (!e.isPrimary || !drag) return;
      const dx = e.clientX - x;
      const dy = e.clientY - y;
      if (drag === "row") return put(Math.min(0, from + dx), false);
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // Up or down is the page's; right does nothing on a closed row.
      if (Math.abs(dy) > Math.abs(dx) || (dx > 0 && !from)) return void (drag = null);
      drag = "row";
      moved = true;
      x = e.clientX;
      box.setPointerCapture(e.pointerId);
    },
    pointerup() {
      if (drag !== "row") return void (drag = null);
      drag = null;
      const rest = restAt(at, box.clientWidth);
      if (rest === "delete") remove();
      else if (rest === "open") open();
      else close();
    },
    pointercancel() {
      if (drag === "row") close();
      drag = null;
    },
    focusin: (e) => (onDeleteButton(e) && (e.target as Element).matches(":focus-visible") ? open() : undefined),
    focusout: (e) => (onDeleteButton(e) && !going ? close() : undefined),
  };
  // The end of a drag, or a tap on an open row: closes it and opens nothing.
  const click = (e: Event) => {
    if (onDeleteButton(e)) return remove();
    if (!moved && !at) return;
    e.preventDefault();
    e.stopPropagation();
    if (!moved) close();
    moved = false;
  };
  for (const [k, f] of Object.entries(handlers)) box.addEventListener(k, f as EventListener);
  box.addEventListener("click", click, true);
  return () => {
    for (const [k, f] of Object.entries(handlers)) box.removeEventListener(k, f as EventListener);
    box.removeEventListener("click", click, true);
    if (closeOpen === close) closeOpen = null;
  };
}
