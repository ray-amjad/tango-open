import { afterEach, describe, expect, it, vi } from "vitest";
import { answerDirection, countUp, glideLine, play } from "../../web/src/motion";

afterEach(() => vi.unstubAllGlobals());

describe("review motion", () => {
  it("sends Fail and Again left, and passing grades right", () => {
    expect(answerDirection(1)).toBe(-1);
    for (const grade of [2, 3, 4]) expect(answerDirection(grade)).toBe(1);
  });

  it("does not animate when reduced motion is requested", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const animate = vi.fn();
    await play({ animate } as unknown as Element, [{ opacity: 0 }, { opacity: 1 }], 200);
    expect(animate).not.toHaveBeenCalled();
  });

  it("ends a count at its settled value", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => (frames.push(f), frames.length));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const el = { textContent: "", isConnected: true } as HTMLElement;
    countUp(el, 3, 20, 600);
    expect(el.textContent).toBe("20");
    frames.shift()!(100);
    frames.shift()!(700);
    expect(el.textContent).toBe("20");
  });
});

describe("line marker", () => {
  const rect = (top: number) => ({ top, bottom: top + 30, left: 0, right: 100, width: 100, height: 30 }) as DOMRect;
  function row(top: number) {
    const classes = new Set<string>();
    return { isConnected: true, getBoundingClientRect: () => rect(top), classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) } } as unknown as HTMLElement;
  }
  it("keeps one marker and restores the final row after a rapid change", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("window", { innerHeight: 500 });
    const rows = [row(10), row(100), row(180)];
    const group = { clientHeight: 500, scrollHeight: 500, scrollLeft: 0, scrollTop: 0, getBoundingClientRect: () => rect(0), querySelectorAll: () => rows.filter((r) => r.classList.contains("line-motion-target")) } as unknown as HTMLElement;
    const finishes: (() => void)[] = [];
    const marker = { style: { display: "none" }, getBoundingClientRect: () => rect(50), getAnimations: () => [], animate: vi.fn(() => ({ finished: new Promise<void>((resolve) => finishes.push(resolve)) })) } as unknown as HTMLElement;
    glideLine(group, rows[0], rows[1], marker);
    glideLine(group, rows[1], rows[2], marker);
    expect(marker.animate).toHaveBeenCalledTimes(2);
    expect(rows[1].classList.contains("line-motion-target")).toBe(false);
    expect(rows[2].classList.contains("line-motion-target")).toBe(true);
    finishes[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows[2].classList.contains("line-motion-target")).toBe(true);
    finishes[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows[2].classList.contains("line-motion-target")).toBe(false);
    expect(marker.style.display).toBe("none");
  });

  it("sets a far jump without animating", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("window", { innerHeight: 500 });
    const from = row(10);
    const to = row(900);
    const group = { clientHeight: 1000, scrollHeight: 1000, getBoundingClientRect: () => rect(0), querySelectorAll: () => [] } as unknown as HTMLElement;
    const marker = { style: { display: "none" }, getAnimations: () => [], animate: vi.fn() } as unknown as HTMLElement;
    glideLine(group, from, to, marker);
    expect(marker.animate).not.toHaveBeenCalled();
    expect(to.classList.contains("line-motion-target")).toBe(false);
  });
});
