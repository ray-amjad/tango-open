import { afterEach, describe, expect, it, vi } from "vitest";
import { installSheetDrag } from "../../web/src/sheet-drag";

class Node {
  parentElement: Node | null = null;
  style: Record<string, string> = {};
  scrollHeight = 100;
  clientHeight = 100;
  scrollTop = 0;
  offsetHeight = 300;
  isConnected = false;
  dataset: Record<string, string> = {};
  kind: string;
  constructor(kind: string, parent?: Node) { this.kind = kind; this.parentElement = parent ?? null; }
  matches(selector: string) { return selector.split(", ").includes(this.kind); }
  closest(selector: string): Node | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  click = vi.fn();
  on = new Map<string, EventListener>();
  addEventListener(name: string, f: EventListener) { this.on.set(name, f); }
  removeEventListener(name: string) { this.on.delete(name); }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("phone sheet drag", () => {
  it("closes through the layer after a downward drag, but keeps a scrolled sheet open", () => {
    vi.useFakeTimers();
    const listeners = new Map<string, EventListener>();
    vi.stubGlobal("Element", Node);
    vi.stubGlobal("HTMLElement", Node);
    vi.stubGlobal("document", { addEventListener: (name: string, f: EventListener) => listeners.set(name, f) });
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    installSheetDrag();
    const layer = new Node(".sheet-layer");
    const sheet = new Node(".sheet", layer);
    const row = new Node(".row", sheet);
    const touch = (name: string, y: number, at: number) => {
      const event = { target: row, type: name, currentTarget: row, touches: [{ clientX: 10, clientY: y }], timeStamp: at, preventDefault: vi.fn() };
      (listeners.get(name) ?? row.on.get(name))?.(event as unknown as Event);
      return event;
    };
    touch("touchstart", 0, 0);
    const move = touch("touchmove", 120, 100);
    expect(move.preventDefault).toHaveBeenCalled();
    expect(sheet.style.transform).toBe("translateY(120px)");
    touch("touchend", 120, 110);
    vi.advanceTimersByTime(400);
    expect(layer.click).toHaveBeenCalledOnce();
    const accidental = { isTrusted: true, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    listeners.get("click")!(accidental as unknown as Event);
    expect(accidental.preventDefault).toHaveBeenCalledOnce();

    sheet.scrollHeight = 600;
    sheet.scrollTop = 20;
    touch("touchstart", 0, 200);
    touch("touchmove", 150, 300);
    touch("touchend", 150, 310);
    expect(layer.click).toHaveBeenCalledOnce();

    sheet.scrollTop = 0;
    touch("touchstart", 0, 400);
    touch("touchmove", 30, 440);
    touch("touchcancel", 30, 441);
    expect(row.on.size).toBe(0);
    expect(sheet.style.transform).toBe("");
    expect(layer.click).toHaveBeenCalledOnce();

    // A short pull that stops stays open; the same pull as a flick closes.
    for (const [released, closed] of [[1200, 1], [645, 2]]) {
      touch("touchstart", 0, 600);
      touch("touchmove", 20, 620);
      touch("touchmove", 60, 640);
      touch("touchend", 60, released);
      vi.advanceTimersByTime(400);
      expect(layer.click).toHaveBeenCalledTimes(closed);
    }
  });
});
