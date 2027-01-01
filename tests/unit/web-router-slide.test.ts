import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

describe("page slides", () => {
  it("uses the page stack, with mode and page tabs level and notes above every mode", async () => {
    const { slide } = await import("../../web/src/router");
    const cases: [string, string, "forward" | "back" | null][] = [
      ["/", "/review/deck?card=1", "forward"],
      ["/review/deck", "/", "back"],
      ["/browse", "/review/deck", "forward"],
      ["/", "/browse", null],
      ["/browse", "/stats", null],
      ["/shadow", "/shadow/all", "forward"],
      ["/shadow/all", "/shadow/take/1", "forward"],
      ["/shadow/today/1", "/shadow/all", "back"],
      ["/watch", "/watch/42", "forward"],
      ["/watch/history", "/watch/saved", null],
      ["/watch/42/quiz", "/watch/42", "back"],
      ["/listen", "/listen/book/7", "forward"],
      ["/listen/passive", "/listen/highlights", null],
      ["/watch/42", "/listen/book/7", null],
      ["/listen", "/notes/5", "forward"],
      ["/settings", "/note/5", "forward"],
      ["/notes/5", "/review/deck", "back"],
      ["/notes/5", "/notes/6", null],
      ["/review/deck?card=1", "/review/deck?card=2", null],
      ["/login", "/notes/5", null],
      ["/notes/5", "/login", null],
    ];
    for (const [from, to, result] of cases) expect(slide(from, to), `${from} → ${to}`).toBe(result);
  });

  it("captures the old scroll position before scrolling and updating the new page", async () => {
    vi.resetModules();
    const location = { pathname: "/", search: "" };
    const scrollTo = vi.fn();
    const classes = new Set<string>();
    let update: (() => Promise<void>) | undefined;
    const startViewTransition = vi.fn((callback: () => Promise<void>) => {
      update = callback;
      return { ready: Promise.resolve(), finished: new Promise<void>(() => {}), skipTransition: vi.fn() };
    });
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", { innerWidth: 390, scrollTo });
    vi.stubGlobal("history", { pushState: (_state: unknown, _title: string, to: string) => { location.pathname = to; } });
    vi.stubGlobal("document", {
      visibilityState: "visible", startViewTransition, querySelectorAll: () => [],
      documentElement: { classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) } },
      addEventListener: vi.fn(),
    });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("addEventListener", vi.fn());

    const { navigate } = await import("../../web/src/router");
    navigate("/review/deck");
    expect(location.pathname).toBe("/review/deck"); // pushState is immediate
    expect(startViewTransition).toHaveBeenCalledOnce();
    expect(scrollTo).not.toHaveBeenCalled(); // the old snapshot still has its original scroll
    expect(classes.has("slide-forward")).toBe(true);
    await update!();
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("lets a second navigation win and leaves iOS's own back swipe alone", async () => {
    vi.resetModules();
    const location = { pathname: "/", search: "" };
    const scrollTo = vi.fn();
    const callbacks: (() => Promise<void>)[] = [];
    const skips: ReturnType<typeof vi.fn>[] = [];
    const listeners = new Map<string, (event: { hasUAVisualTransition: boolean }) => void>();
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", { innerWidth: 390, scrollTo });
    vi.stubGlobal("history", { pushState: (_state: unknown, _title: string, to: string) => { location.pathname = to; } });
    vi.stubGlobal("document", {
      visibilityState: "visible", querySelectorAll: () => [],
      documentElement: { classList: { add: vi.fn(), remove: vi.fn() } },
      addEventListener: vi.fn(),
      startViewTransition: (callback: () => Promise<void>) => {
        callbacks.push(callback);
        const skip = vi.fn();
        skips.push(skip);
        return { ready: Promise.resolve(), finished: new Promise<void>(() => {}), skipTransition: skip };
      },
    });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("addEventListener", (type: string, callback: (event: { hasUAVisualTransition: boolean }) => void) => listeners.set(type, callback));

    const { navigate } = await import("../../web/src/router");
    navigate("/review/deck");
    navigate("/browse");
    expect(skips[0]).toHaveBeenCalledOnce();
    await callbacks[0]();
    expect(scrollTo).not.toHaveBeenCalled();
    await callbacks[1]();
    expect(scrollTo).toHaveBeenCalledOnce();
    location.pathname = "/review/deck";
    listeners.get("popstate")!({ hasUAVisualTransition: true });
    expect(skips[1]).toHaveBeenCalledOnce();
    expect(callbacks).toHaveLength(2); // no duplicate slide over the iOS edge swipe
    expect(scrollTo).toHaveBeenCalledOnce(); // browser owns back scroll restoration
    location.pathname = "/browse";
    listeners.get("popstate")!({ hasUAVisualTransition: false });
    expect(callbacks).toHaveLength(3); // ordinary browser back gets its own slide
    expect(scrollTo).toHaveBeenCalledOnce();
  });

  it("falls back immediately when the transition call throws", async () => {
    vi.resetModules();
    const location = { pathname: "/", search: "" };
    const scrollTo = vi.fn();
    const classes = new Set<string>();
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", { innerWidth: 390, scrollTo });
    vi.stubGlobal("history", { pushState: (_state: unknown, _title: string, to: string) => { location.pathname = to; } });
    vi.stubGlobal("document", {
      visibilityState: "visible", querySelectorAll: () => [],
      documentElement: { classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) } },
      addEventListener: vi.fn(), startViewTransition: () => { throw new Error("unavailable"); },
    });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("addEventListener", vi.fn());

    const { navigate } = await import("../../web/src/router");
    navigate("/review/deck");
    expect(location.pathname).toBe("/review/deck");
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(classes.size).toBe(0);
  });
});
