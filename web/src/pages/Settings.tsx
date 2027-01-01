import { TZ_NAME } from "@/lib/time";
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { sendHeard } from "../heard";
import { clearDownloads, useDownloads } from "../listen/downloads";
import { forgetPlaces, sendPlaces } from "../listen/positions";
import { finish } from "../listen/passive";
import { askForPush, canRemind, dropPush, onHomeScreen, pushAddress, startPwa, stopPwa } from "../pwa";
import { Nav } from "../components/Nav";
import { ask } from "../components/Ask";
import { useSegmentMotion } from "../motion";
import type { Settings as S } from "../types";

export function Settings({ settings, update, signedOut }: { settings: S; update: (s: S) => void; signedOut: () => void }) {
  const segmentClick = useSegmentMotion();
  const change = (patch: Partial<S>) => {
    update({ ...settings, ...patch });
    void api("/api/settings", { method: "PATCH", json: patch });
  };
  const mode = settings.buttonMode;
  const downloads = useDownloads();
  return (
    <>
      <Nav on="settings" testDb={settings.testDb} />
      <main className="page settings-page" onClickCapture={segmentClick}>
        <h1>Settings</h1>
        <div>
          <div className="section-label" id="set-answers">Answer buttons</div>
          <div className="seg wrap" role="group" aria-labelledby="set-answers">
            <button className={mode === "pass_fail" ? "on" : ""} aria-pressed={mode === "pass_fail"} onClick={() => change({ buttonMode: "pass_fail" })}>Fail / Pass</button>
            <button className={mode === "four" ? "on" : ""} aria-pressed={mode === "four"} onClick={() => change({ buttonMode: "four" })}>Again / Hard / Good / Easy</button>
          </div>
          <div className="section-label" id="set-reveal">When I turn a card over, play</div>
          <div className="seg wrap stack" role="group" aria-labelledby="set-reveal">
            {(
              [
                ["explanation", "Explanation only"],
                ["both", "Sentence, then explanation"],
                ["none", "Nothing"],
              ] as const
            ).map(([v, label]) => (
              <button key={v} className={settings.revealAudio === v ? "on" : ""} aria-pressed={settings.revealAudio === v} onClick={() => change({ revealAudio: v })}>
                {label}
              </button>
            ))}
          </div>
          <p className="hint">The sentence still plays when a card first appears.</p>
          <DailyReminder />
          <div className="section-label" id="set-offline">Offline app</div>
          <div className="seg wrap" role="group" aria-labelledby="set-offline">
            {([true, false] as const).map((on) => (
              <button
                key={String(on)}
                className={settings.offlineApp === on ? "on" : ""}
                aria-pressed={settings.offlineApp === on}
                onClick={() => {
                  change({ offlineApp: on });
                  void (on ? startPwa() : stopPwa());
                }}
              >
                {on ? "On" : "Off"}
              </button>
            ))}
          </div>
          <p className="hint">Opens Tango without signal, for downloaded books. Turn it off if Tango ever misbehaves; the daily reminder needs it on.</p>
          <div className="section-label" id="set-passive">Passive listening</div>
          <div className="seg wrap" role="group" aria-labelledby="set-passive">
            {([true, false] as const).map((on) => (
              <button key={String(on)} className={settings.passive === on ? "on" : ""} aria-pressed={settings.passive === on} onClick={() => {
                if (!on) finish();
                change({ passive: on });
              }}>
                {on ? "On" : "Off"}
              </button>
            ))}
          </div>
          <p className="hint">Adds Listen → Passive: things you already heard come back in parts of 5 to 10 minutes while you walk.</p>
          <div className="section-label">Session</div>
          <button
            className="btn"
            onClick={async () => {
              if (downloads.size && !await ask({ title: "Sign out?", text: "Signing out removes your downloaded books from this phone.", yes: "Sign out", danger: true })) return;
              await Promise.all([sendHeard(), sendPlaces()]);
              await clearDownloads().catch(() => undefined);
              forgetPlaces();
              await api("/api/logout", { method: "POST" }).catch(() => null);
              signedOut();
            }}
          >
            Sign out
          </button>
        </div>
      </main>
    </>
  );
}

type Reminder = { on: boolean; time: string; publicKey: string | null };

/** The one notification Tango sends. On only when this phone gets it. */
function DailyReminder() {
  const [r, setR] = useState<Reminder | null>(null);
  const [here, setHere] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void api<Reminder>("/api/reminder").then((x) => x.ok && setR(x.body)).catch(() => undefined);
    void pushAddress().then((a) => setHere(Boolean(a))).catch(() => undefined);
  }, []);
  const on = Boolean(r?.on && here);
  const save = async (next: { on: boolean; time: string }, endpoint?: string) => {
    const x = await api<Reminder>("/api/reminder", { method: "PUT", json: { ...next, endpoint } }).catch(() => null);
    if (x?.ok) setR(x.body);
    else setMsg(x?.body.error ?? "Could not reach Tango");
    return Boolean(x?.ok);
  };
  const turn = async (want: boolean) => {
    if (!r || busy || want === on) return;
    setBusy(true);
    setMsg(null);
    try {
      if (!want) {
        if (await save({ on: false, time: r.time }, (await pushAddress()) ?? undefined)) {
          await dropPush().catch(() => undefined);
          setHere(false);
        }
        return;
      }
      const p = await askForPush(r.publicKey!);
      if ("why" in p) return setMsg(p.why);
      if (await save({ on: true, time: r.time }, p.endpoint)) setHere(true);
    } finally {
      setBusy(false);
    }
  };
  const blocked = !r ? null : !r.publicKey ? "Not set up on the server yet." : !onHomeScreen() || !canRemind() ? "Needs Tango on the home screen: in Safari tap Share → Add to Home Screen, then open it from there." : null;
  return (
    <>
      <div className="section-label" id="set-reminder">Daily reminder</div>
      <div className="set-reminder">
        <div className="seg wrap" role="group" aria-labelledby="set-reminder">
          <button className={on ? "" : "on"} aria-pressed={!on} disabled={busy} onClick={() => void turn(false)}>Off</button>
          <button className={on ? "on" : ""} aria-pressed={on} disabled={busy || !r || Boolean(blocked)} onClick={() => void turn(true)}>On</button>
        </div>
        <input
          className="input"
          type="time"
          aria-label="Reminder time"
          value={r?.time ?? "20:00"}
          disabled={!r || Boolean(blocked)}
          onChange={(e) => {
            const time = (e.target as HTMLInputElement).value;
            if (!r || !time) return;
            setR({ ...r, time });
            if (on) void save({ on: true, time });
          }}
        />
      </div>
      {msg && <p className="error">{msg}</p>}
      <p className="hint">{blocked ?? `One notification a day at this time, ${TZ_NAME}. Tango sends nothing else.`}</p>
    </>
  );
}
