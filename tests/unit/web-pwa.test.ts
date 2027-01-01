import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("preact/hooks", () => ({ useEffect: () => undefined, useState: () => [0, () => undefined] }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("kept app page", () => {
  it("answers navigation from its own shell without fetching the page; a missing copy goes to the network", async () => {
    const listeners = new Map<string, (e: { request: object; respondWith: (p: Promise<unknown>) => void }) => void>();
    const kept = { from: "shell" }, live = { from: "network" };
    const fetch = vi.fn().mockResolvedValue(live);
    const match = vi.fn().mockResolvedValueOnce(kept).mockResolvedValueOnce(undefined);
    const source = readFileSync(new URL("../../web/sw.js", import.meta.url), "utf8")
      .replace("__FILES__", "[]").replace("__OFF__", "false").replace("__PAGE__", "[]").replace("__HASH__", '"v1"');
    runInNewContext(source, {
      self: { location: { origin: "https://tango.test" }, addEventListener: (type: string, f: (e: { request: object; respondWith: (p: Promise<unknown>) => void }) => void) => listeners.set(type, f) },
      caches: { match }, fetch, URL,
    });
    const navigate = listeners.get("fetch")!;
    const request = { method: "GET", mode: "navigate", url: "https://tango.test/" };
    let response: Promise<unknown> | undefined;
    navigate({ request, respondWith: (p) => { response = p; } });
    expect(await response).toBe(kept);
    expect(fetch).not.toHaveBeenCalled();
    navigate({ request, respondWith: (p) => { response = p; } });
    expect(await response).toBe(live);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(request);
  });
});

type Worker = { state: string; postMessage: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> };

function pageSetup(version = "/assets/new.js", controller = true, stored = new Map<string, string>(), navigation = "navigate") {
  const events = new Map<string, (e?: unknown) => void>();
  const docEvents = new Map<string, (e?: unknown) => void>();
  const regEvents = new Map<string, () => void>();
  const w: Worker = {
    state: "installed",
    postMessage: vi.fn((message: string, ports?: [{ reply: (value: string) => void }]) => {
      if (message === "version") ports?.[0].reply(version);
    }),
    addEventListener: vi.fn(),
  };
  const reg: { waiting: Worker; active: object; installing: Worker | null; update: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> } = {
    waiting: w, active: {}, installing: null, update: vi.fn().mockResolvedValue(undefined),
    addEventListener: vi.fn((name: string, f: () => void) => regEvents.set(name, f)),
  };
  const register = vi.fn().mockResolvedValue(reg);
  const reload = vi.fn();
  let mediaPlaying = false;
  const pageDocument = {
    visibilityState: "visible", activeElement: null as null | { closest: (selector: string) => unknown },
    addEventListener: (name: string, f: () => void) => docEvents.set(name, f),
    querySelectorAll: (selector: string) => selector === "audio, video"
      ? mediaPlaying ? [{ paused: false, ended: false }] : []
      : [{ src: "https://tango.test/assets/old.js" }],
  };
  vi.stubGlobal("navigator", { serviceWorker: { controller: controller ? {} : null, register, addEventListener: (name: string, f: () => void) => events.set(name, f) } });
  vi.stubGlobal("document", pageDocument);
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("performance", { getEntriesByType: () => [{ type: navigation }] });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("MessageChannel", class {
    port1 = { onmessage: null as null | ((event: { data: string }) => void) };
    port2 = { reply: (value: string) => this.port1.onmessage?.({ data: value }) };
  });
  vi.stubEnv("DEV", false);
  return { w, reg, register, reload, events, docEvents, regEvents, stored, pageDocument, setMediaPlaying: () => { mediaPlaying = true; } };
}

const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

describe("app update", () => {
  it("checks on start and swaps a waiting newer worker once while the old kept page is idle", async () => {
    vi.useFakeTimers();
    const p = pageSetup();
    const { startPwa } = await import("../../web/src/pwa");
    await startPwa();
    await flush();
    expect(p.register).toHaveBeenCalledWith("/sw.js", { updateViaCache: "none" });
    expect(p.reg.update).toHaveBeenCalledOnce();
    expect(p.w.postMessage).toHaveBeenCalledWith("skip");
    expect(p.stored.get("tango.autoUpdated")).toBe("1");
    p.events.get("controllerchange")?.();
    vi.advanceTimersByTime(3000);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("offers the button after touch and on a first visit, and does not auto reload twice after a reload", async () => {
    vi.useFakeTimers();
    const p = pageSetup();
    const first = await import("../../web/src/pwa");
    p.docEvents.get("pointerdown")?.();
    await first.startPwa();
    await flush();
    expect(p.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(first.useUpdate().apply).toBeTypeOf("function");

    vi.resetModules();
    const fresh = pageSetup("/assets/new.js", false);
    const firstVisit = await import("../../web/src/pwa");
    await firstVisit.startPwa();
    await flush();
    expect(fresh.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(firstVisit.useUpdate().apply).toBeTypeOf("function");

    vi.resetModules();
    const stored = new Map([["tango.autoUpdated", "1"]]);
    const again = pageSetup("/assets/newer.js", true, stored, "reload");
    const afterReload = await import("../../web/src/pwa");
    await afterReload.startPwa();
    await flush();
    expect(again.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(afterReload.useUpdate().apply).toBeTypeOf("function");
  });

  it("does not reload by itself when they touched the page while the new worker took over; the button then reloads", async () => {
    vi.useFakeTimers();
    const p = pageSetup();
    const pwa = await import("../../web/src/pwa");
    await pwa.startPwa();
    await flush();
    expect(p.w.postMessage).toHaveBeenCalledWith("skip");
    p.docEvents.get("pointerdown")?.();
    p.events.get("controllerchange")?.();
    vi.advanceTimersByTime(3000);
    expect(p.reload).not.toHaveBeenCalled();
    pwa.useUpdate().apply!();
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("uses the newest install when an older worker was already waiting", async () => {
    vi.useFakeTimers();
    const p = pageSetup("/assets/second.js");
    let installed: (() => void) | undefined;
    const newest: Worker = {
      state: "installing",
      addEventListener: vi.fn((_name: string, f: () => void) => { installed = f; }),
      postMessage: vi.fn((message: string, ports?: [{ reply: (value: string) => void }]) => {
        if (message === "version") ports?.[0].reply("/assets/third.js");
      }),
    };
    p.reg.update.mockImplementation(() => {
      p.reg.installing = newest;
      p.regEvents.get("updatefound")?.();
      return Promise.resolve();
    });
    const { startPwa } = await import("../../web/src/pwa");
    await startPwa();
    await flush();
    expect(p.w.postMessage).not.toHaveBeenCalledWith("skip");
    newest.state = "installed";
    p.reg.waiting = newest;
    p.reg.installing = null;
    installed?.();
    await flush();
    expect(newest.postMessage).toHaveBeenCalledWith("skip");
    expect(p.w.postMessage).not.toHaveBeenCalledWith("skip");
  });

  it("switches a matching worker without reload and offers a late update", async () => {
    vi.useFakeTimers();
    const same = pageSetup("/assets/old.js");
    const pwa = await import("../../web/src/pwa");
    await pwa.startPwa();
    await flush();
    expect(same.w.postMessage).toHaveBeenCalledWith("skip");
    expect(same.stored.has("tango.autoUpdated")).toBe(false);
    expect(pwa.useUpdate().apply).toBeNull();

    vi.resetModules();
    const late = pageSetup();
    const pwa2 = await import("../../web/src/pwa");
    vi.setSystemTime(Date.now() + 15_001);
    await pwa2.startPwa();
    await flush();
    expect(late.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(pwa2.useUpdate().apply).toBeTypeOf("function");
  });

  it("keeps the update button for playback, a focused field, or refused session storage", async () => {
    vi.useFakeTimers();
    const playing = pageSetup();
    playing.setMediaPlaying();
    const pwa = await import("../../web/src/pwa");
    await pwa.startPwa();
    await flush();
    expect(playing.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(pwa.useUpdate().apply).toBeTypeOf("function");

    vi.resetModules();
    const focused = pageSetup();
    focused.pageDocument.activeElement = { closest: () => ({}) };
    const pwa2 = await import("../../web/src/pwa");
    await pwa2.startPwa();
    await flush();
    expect(focused.w.postMessage).not.toHaveBeenCalledWith("skip");

    vi.resetModules();
    const refused = pageSetup();
    vi.stubGlobal("sessionStorage", { getItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } });
    const pwa3 = await import("../../web/src/pwa");
    await pwa3.startPwa();
    await flush();
    expect(refused.w.postMessage).not.toHaveBeenCalledWith("skip");
    expect(pwa3.useUpdate().apply).toBeTypeOf("function");
  });
});
