import { useEffect, useLayoutEffect } from "preact/hooks";
import { glide, play } from "../motion";
import { CardsIcon, GearIcon, HeadphonesIcon, MicIcon, WatchIcon } from "./Icons";

export const TestBanner = () => <div className="test-banner">Test database</div>;

// The app's top layer: a centred Flashcards | Shadow | Watch | Listen switch, Settings on the right, and under it the active
// mode's tabs. Settings belongs to no mode: the switch shows with no side on, and no tab row. Shadow has no tabs: it is
// the history of every take, of cards and of books (shadowing itself happens on a card's back or in the book player).
export type NavOn = "decks" | "browse" | "stats" | "shadow" | "watch" | "history" | "saved" | "domains" | "listen" | "lpassive" | "lhighlights" | "settings";
export const MODES = ["flashcards", "shadow", "watch", "listen"] as const;
export type Mode = (typeof MODES)[number];

const FLASHCARD_TABS: [NavOn, string, string][] = [
  ["decks", "Decks", "/"],
  ["browse", "Browse", "/browse"],
  ["stats", "Stats", "/stats"],
];
const SHADOW_TABS: [NavOn, string, string][] = [["shadow", "History", "/shadow"]];
const WATCH_TABS: [NavOn, string, string][] = [
  ["watch", "Home", "/watch"],
  ["history", "History", "/watch/history"],
  ["saved", "Saved cards", "/watch/saved"],
  ["domains", "Domains", "/watch/domains"],
];
const LISTEN_TABS: [NavOn, string, string][] = [
  ["listen", "Library", "/listen"],
  ["lpassive", "Passive", "/listen/passive"],
  ["lhighlights", "Highlights", "/listen/highlights"],
];
const TABS: Record<Mode, [NavOn, string, string][]> = { flashcards: FLASHCARD_TABS, shadow: SHADOW_TABS, watch: WATCH_TABS, listen: LISTEN_TABS };
const SWITCH: [Mode, string, string, () => preact.JSX.Element][] = [
  ["flashcards", "Flashcards", "/", CardsIcon],
  ["shadow", "Shadow", "/shadow", MicIcon],
  ["watch", "Watch", "/watch", WatchIcon],
  ["listen", "Listen", "/listen", HeadphonesIcon],
];
let passiveOn = true;
/** The Passive tab shows only while its switch (Settings) is on. Set by the app shell before it renders a page. */
export const showPassive = (on: boolean) => void (passiveOn = on);

/** Where opening Tango at / goes for each last-used mode (see main.tsx). */
export const MODE_HOME: Record<Mode, string> = { flashcards: "/", shadow: "/shadow", watch: "/watch", listen: "/listen" };

export const modeOf = (on: NavOn): Mode | null => (on === "settings" ? null : (MODES.find((m) => TABS[m].some(([k]) => k === on)) ?? null));

type PillFrom = { left: number; width: number };
let navTap: { kind: "mode" | "tab"; mode: Mode | null; from: PillFrom; fromTab: number } | null = null;
let lastModePill: PillFrom | null = null;
let lastTabPill: PillFrom | null = null;
if (typeof window !== "undefined") addEventListener("popstate", () => { navTap = null; });

function movePill(nav: HTMLElement | null, from: PillFrom, ms: number, className: string, line = false) {
  const to = nav?.querySelector<HTMLElement>(".on");
  if (nav && to) glide(nav, to, from, className, ms, line);
}

export const isModeHomePage = (on: NavOn, pathname: string): boolean => {
  const mode = modeOf(on);
  return mode !== null && MODE_HOME[mode] === pathname;
};

const MODE_KEY = "tango.mode";
/** The last mode used, so opening Tango at / after shadowing or watching goes back there (see main.tsx). */
export function lastMode(): Mode | null {
  try {
    const m = localStorage.getItem(MODE_KEY);
    return (MODES as readonly string[]).includes(m ?? "") ? (m as Mode) : null;
  } catch {
    return null;
  }
}
export function rememberMode(m: Mode) {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    /* private mode */
  }
}

/** A tap on the tab they are already on. */
const toTop = (e: MouseEvent) => {
  e.preventDefault();
  window.scrollTo(0, 0);
};

export function Nav({ on, testDb, className, phoneTabs = true }: { on: NavOn; testDb: boolean; className?: string; phoneTabs?: boolean }) {
  const mode = modeOf(on);
  useLayoutEffect(() => {
    const tap = navTap;
    navTap = null;
    if (tap) {
      if (tap.kind === "mode") {
        movePill(document.querySelector(".mswitch"), tap.from, 230, "mode-motion");
        const tabs = document.querySelector(".subnav");
        if (tabs) void play(tabs, [{ opacity: 0 }, { opacity: 1 }], 180);
      } else if (tap.mode === mode) {
        movePill(document.querySelector(".subnav"), tap.from, 220, "subnav-motion", true);
        const next = TABS[mode!].findIndex(([k]) => k === on);
        const main = document.querySelector("main.page");
        if (main && next !== tap.fromTab) void play(main, [{ opacity: 0, transform: `translateX(${next > tap.fromTab ? 14 : -14}px)` }, { opacity: 1, transform: "none" }], 180);
      }
    }
    const activeMode = document.querySelector<HTMLElement>(".mswitch .on");
    if (activeMode) lastModePill = { left: activeMode.offsetLeft, width: activeMode.offsetWidth };
    const activeTab = document.querySelector<HTMLElement>(".subnav .on");
    if (activeTab) lastTabPill = { left: activeTab.offsetLeft, width: activeTab.offsetWidth };
  }, [on, mode]);
  useEffect(() => {
    if (mode) rememberMode(mode);
  }, [mode]);
  // A mode with a single page shows no tab row.
  const tabs = mode && TABS[mode].length > 1 ? TABS[mode].filter(([k]) => k !== "lpassive" || passiveOn) : [];
  return (
    <div className={`modebar${tabs.length ? "" : " no-tabs"}${className ? ` ${className}` : ""}`}>
      {testDb && <TestBanner />}
      <div className="mbar">
        <span />
        <nav className="mswitch" aria-label="Mode">
          {SWITCH.map(([m, label, href, Icon]) => (
            <a key={m} href={href} className={mode === m ? "on" : ""} aria-current={mode === m ? "page" : undefined} onClick={(e) => {
              if (mode === m || e.metaKey || e.ctrlKey || e.shiftKey) return;
              const old = e.currentTarget.parentElement?.querySelector<HTMLElement>(".on");
              const from = old ? { left: old.offsetLeft, width: old.offsetWidth } : lastModePill;
              if (from) navTap = { kind: "mode", mode, from, fromTab: 0 };
            }}>
              <Icon />
              {label}
            </a>
          ))}
        </nav>
        <a href="/settings" className={`msettings${on === "settings" ? " on" : ""}`} aria-label="Settings">
          <GearIcon />
          <span className="lbl">Settings</span>
        </a>
      </div>
      {tabs.length > 0 && (
        <nav className="subnav" aria-label={SWITCH.find(([m]) => m === mode)![1]}>
          {tabs.map(([k, label, href]) => (
            <a key={k} href={href} className={on === k ? "on" : ""} aria-current={on === k ? "page" : undefined} onClick={(e) => {
              if (on === k || e.metaKey || e.ctrlKey || e.shiftKey) return;
              const nav = e.currentTarget.parentElement;
              const old = nav?.querySelector<HTMLElement>(".on");
              const from = old ? { left: old.offsetLeft, width: old.offsetWidth } : lastTabPill;
              if (from) navTap = { kind: "tab", mode, from, fromTab: old ? Array.from(nav!.children).indexOf(old) : 0 };
            }}>
              {label}
            </a>
          ))}
        </nav>
      )}
      {phoneTabs && (
        <nav className="mobile-tabs" aria-label="Mode">
          {SWITCH.map(([m, label, href, Icon]) => {
            const active = mode === m;
            return (
              <a
                key={m}
                href={href}
                className={active ? "on" : ""}
                aria-current={active ? "page" : undefined}
                onClick={active && isModeHomePage(on, location.pathname) ? toTop : undefined}
              >
                <Icon />
                <span>{m === "flashcards" ? "Cards" : label}</span>
              </a>
            );
          })}
          <a href="/settings" onClick={on === "settings" ? toTop : undefined} className={on === "settings" ? "on" : ""} aria-current={on === "settings" ? "page" : undefined}>
            <GearIcon />
            <span>Settings</span>
          </a>
        </nav>
      )}
    </div>
  );
}
