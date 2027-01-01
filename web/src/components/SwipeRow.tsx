import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { swipeRow } from "../swipe";
import { TrashIcon } from "./Icons";

/**
 * An iPhone list row: a finger dragging it left uncovers Delete, a long drag deletes at once. Up and down still scroll the
 * page. A mouse gets a bin on hover instead; the keyboard and VoiceOver reach the same Delete button.
 */
export function SwipeRow({ label, onDelete, children }: { label: string; onDelete: () => void; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  const face = useRef<HTMLDivElement>(null);
  const runRef = useRef(onDelete);
  useEffect(() => void (runRef.current = onDelete));
  useEffect(() => swipeRow(box.current!, face.current!, () => runRef.current()), []);
  return (
    <div ref={box} className="swipe">
      <button type="button" className="swipe-del" data-delete aria-label={label}>
        Delete
      </button>
      <div ref={face} className="swipe-face">
        {children}
        <button type="button" className="swipe-bin" data-delete tabIndex={-1} aria-hidden title="Delete">
          <TrashIcon />
        </button>
      </div>
    </div>
  );
}
