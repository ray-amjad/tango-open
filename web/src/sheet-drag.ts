import { canMove } from "./motion";

type Drag = { sheet: HTMLElement; layer: HTMLElement; shade: number; x: number; y: number; lastY: number; trail: { y: number; at: number }[]; moved: boolean; blocked: boolean };

const sheetSelector = ".sheet, .ai-note, .wordcard";
const excluded = "input, textarea, select, [contenteditable], [contenteditable='true'], [data-no-drag], .swipe";

/** A single gesture handler for every phone bottom sheet. */
export function installSheetDrag() {
  let drag: Drag | null = null;
  let suppress = false;
  let timer = 0;

  const reset = (d: Drag) => {
    d.sheet.style.transition = canMove() ? "transform 220ms cubic-bezier(.2,.7,.2,1)" : "none";
    d.sheet.style.transform = "";
    d.layer.style.backgroundColor = "";
    // `animation` stays off: given back, the pop-up would rise a second time.
    window.setTimeout(() => { d.sheet.style.transition = ""; }, canMove() ? 220 : 0);
  };
  const start = (e: TouchEvent) => {
    suppress = false;
    if (e.touches.length !== 1 || !matchMedia("(max-width: 599px)").matches) return;
    const target = e.target;
    if (!(target instanceof Element) || target.closest(excluded)) return;
    const sheet = target.closest<HTMLElement>(sheetSelector);
    const layer = sheet?.parentElement;
    if (!sheet || !layer?.matches(".sheet-layer, .ai-layer, .wcard-layer")) return;
    // Let the innermost scrollable content finish scrolling before the sheet moves.
    for (let node: Element | null = target; node && node !== sheet.parentElement; node = node.parentElement) {
      if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0) return;
    }
    const t = e.touches[0];
    drag = { sheet, layer, shade: layer.matches(".wcard-layer") ? 0.35 : 0.5, x: t.clientX, y: t.clientY, lastY: t.clientY, trail: [{ y: t.clientY, at: e.timeStamp }], moved: false, blocked: false };
    // On the touched element itself: when an answer replaces it mid-drag, its touches no longer reach the document.
    target.addEventListener("touchmove", move as EventListener, { passive: false });
    target.addEventListener("touchend", end as EventListener);
    target.addEventListener("touchcancel", end as EventListener);
  };
  const move = (e: TouchEvent) => {
    const d = drag;
    if (!d || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dy = t.clientY - d.y;
    const dx = t.clientX - d.x;
    if (!d.moved) {
      if (d.blocked || dy < -8 || Math.abs(dx) > Math.max(8, Math.abs(dy))) { d.blocked = true; return; }
      // Claimed from the first move down: Safari starts its own scroll otherwise and the rest can't be stopped.
      if (dy > 0 && dy >= Math.abs(dx) && e.cancelable) e.preventDefault();
      if (dy <= 8) return;
      d.moved = true;
      d.sheet.style.animation = "none";
      d.sheet.style.transition = "none";
    }
    e.preventDefault();
    const offset = Math.max(0, dy);
    if (canMove()) {
      d.sheet.style.transform = `translateY(${offset}px)`;
      d.layer.style.backgroundColor = `rgba(0,0,0,${Math.max(0.1, d.shade - offset / Math.max(d.sheet.offsetHeight, 1) * 0.3)})`;
    }
    d.lastY = t.clientY;
    d.trail = [...d.trail.filter((p) => e.timeStamp - p.at <= 100), { y: t.clientY, at: e.timeStamp }];
  };
  const end = (e: TouchEvent) => {
    const { timeStamp: at, currentTarget: from } = e;
    from?.removeEventListener("touchmove", move as EventListener);
    from?.removeEventListener("touchend", end as EventListener);
    from?.removeEventListener("touchcancel", end as EventListener);
    const d = drag;
    drag = null;
    if (!d?.moved) return;
    const offset = Math.max(0, d.lastY - d.y);
    // The speed over the last tenth of a second: a finger that stopped first is no flick.
    const first = d.trail.find((p) => at - p.at <= 100);
    const speed = first ? (d.lastY - first.y) / Math.max(1, at - first.at) : 0;
    if (e.type !== "touchcancel" && (offset > d.sheet.offsetHeight / 3 || speed > 0.5)) {
      // It slides out from under the finger, then closes the way a tap beside it does (usePopupExit adds no second exit).
      d.sheet.dataset.dragged = "";
      const left = canMove() ? 160 : 0;
      d.sheet.style.transition = `transform ${left}ms ease-out`;
      d.sheet.style.transform = `translateY(${d.sheet.offsetHeight}px)`;
      d.layer.style.transition = `background-color ${left}ms`;
      d.layer.style.backgroundColor = "transparent";
      window.setTimeout(() => {
        d.layer.click();
        // Still open (its own close asked something, or refused): put it back.
        window.setTimeout(() => {
          if (!d.sheet.isConnected) return;
          delete d.sheet.dataset.dragged;
          d.layer.style.transition = "";
          reset(d);
        }, 60);
      }, left);
    } else reset(d);
    suppress = true;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { suppress = false; }, 500);
  };
  const click = (e: MouseEvent) => {
    if (!suppress || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    suppress = false;
  };
  document.addEventListener("touchstart", start, { passive: true });
  document.addEventListener("click", click, true);
}
