import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";

/**
 * A row of short choices on one line. When they don't fit it scrolls sideways, never wraps a name: the edge with more
 * behind it fades, and the chosen one is brought into view.
 */
export function SideRow({ className, chosen, children, ...rest }: { className: string; chosen?: string | number | null; children: ComponentChildren; role?: "tablist" | "group"; "aria-label"?: string }) {
  // The names can arrive after the choice.
  const names = Array.isArray(children) ? children.flat().length : 0;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const edges = () => {
      el.classList.toggle("more-l", el.scrollLeft > 4);
      el.classList.toggle("more-r", el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    };
    edges();
    el.addEventListener("scroll", edges, { passive: true });
    const seen = new ResizeObserver(edges);
    seen.observe(el);
    for (const c of el.children) seen.observe(c);
    return () => {
      el.removeEventListener("scroll", edges);
      seen.disconnect();
    };
  }, []);
  useEffect(() => {
    const el = ref.current!;
    const on = el.querySelector<HTMLElement>(".on");
    if (!on) return;
    const left = on.offsetLeft - el.offsetLeft;
    if (left < el.scrollLeft + 24 || left + on.offsetWidth > el.scrollLeft + el.clientWidth - 24) el.scrollTo({ left: left - (el.clientWidth - on.offsetWidth) / 2, behavior: "auto" });
  }, [chosen, names]);
  return (
    <div ref={ref} className={`side-row ${className}`} {...rest}>
      {children}
    </div>
  );
}
