import { local } from "./media";
import { foldLevels, micFailure, peaks, permanentFailure, playFailure, recorderMime, uploadTake } from "./shadow";

// Echo: shadowing inline on a card's back in the reviewer. `s` plays the sentence, then
// the mic opens for the echo; the take stops by itself after the sentence's length ×1.4 (echoLimitMs), or on a tap or
// `s` again. Then the Native and You waveforms stack for comparing, `b` plays them back to back, and `s` records
// another take. Every take is uploaded as a shadow recording (source "review") the moment it ends, so it shows on the
// Shadow tab and to Claude over MCP. Nothing here answers or reschedules the card.
//
// Headphones are not assumed (the learner reviews on their phone's speaker), so it is always listen, then repeat: the take is
// saved with mode "repeat" at speed 1. The mic opens only for the take and closes after it: an open mic on iOS turns
// the speaker down and shows the recording light for the whole review.

/** Bars in a lane's waveform. */
export const BARS = 64;
/** Pause between the sentence ending and the mic opening. */
export const GAP_MS = 150;
/** How long the echo may run: the sentence's length ×1.4, and at least 2.5 s so a short sentence leaves time to react. */
export const echoLimitMs = (nativeMs: number) => Math.round(Math.max(nativeMs * 1.4, 2500));
/** More time when the take starts at the tap, without hearing the sentence first. */
const LEAD_MS = 2000;
/** And when its sentence's length is not known yet: rather too long than cut off. */
const LONG_MS = 10_000;
/** Native duration when the element can't say (no metadata yet). */
const FALLBACK_MS = 3000;

export type EchoTake = {
  n: number;
  noteId: string;
  blob: Blob;
  url: string;
  durationMs: number;
  /** The level trace folded into at most BARS bars, loudest = 1. */
  levels: number[];
  state: "saving" | "saved" | "failed";
  /** The recording's id once saved (links to it on the Shadow tab). */
  id?: string;
  error?: string;
  tries: number;
};

/** The card the panel is on. A new object per card shown, so late callbacks can tell whether they still belong. */
type CardRef = { key: string; noteId: string; audioUrl: string; count: number; from?: number; to?: number };

/** `Uploader`: injectable for tests. */
export type Uploader = typeof uploadTake;

export class Echo {
  /** idle; listen: the sentence plays (then the mic opens); rec: the echo is recording. */
  phase: "idle" | "listen" | "rec" = "idle";
  /** This card's takes, oldest first. */
  takes: EchoTake[] = [];
  /** The take the compare view shows (its n). */
  sel = 0;
  /** What the panel's element plays: the native sentence, a take (its n), or nothing. */
  playing: "native" | number | null = null;
  /** 0–1 through what is playing. */
  progress = 0;
  nativeMs = 0;
  /** The native sentence's waveform; null while it decodes, [] if it couldn't. */
  nativePeaks: number[] | null = null;
  /** The live input level while recording, one per frame. */
  live: number[] = [];
  /** A short message for the panel: mic blocked, can't record here, can't play. */
  error: string | null = null;
  readonly mime: string | null;
  /** Takes still uploading, on any card (the reviewer warns before leaving the page while there are any). */
  readonly saving = new Set<EchoTake>();

  private card: CardRef | null = null;
  private readonly el = new Audio();
  private abNext: number | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private recStart = 0;
  private opening = false;
  /** Bumped by every start and interrupt: a sentence's end or a mic that opens late belongs to one run only. */
  private run = 0;
  private gapTimer?: ReturnType<typeof setTimeout>;
  private stopTimer?: ReturnType<typeof setTimeout>;
  private raf = 0;
  private disposed = false;

  constructor(
    private render: () => void,
    /** Called as a take starts: the reviewer stops its own audio. */
    private onStart: () => void = () => {},
    private upload: Uploader = uploadTake,
    mime: string | null = recorderMime(),
    private options: { immediate?: boolean; onSaved?: (take: EchoTake) => void; onFailed?: (take: EchoTake) => void } = {},
  ) {
    this.mime = mime;
    this.el.preload = "auto";
    this.el.addEventListener("ended", this.onEnded);
    this.el.addEventListener("error", this.onError);
    this.el.addEventListener("timeupdate", this.onTimeUpdate);
    this.el.addEventListener("loadedmetadata", this.onMetadata);
  }

  get noteId() {
    return this.card?.noteId ?? null;
  }
  get selected(): EchoTake | null {
    return this.takes.find((t) => t.n === this.sel) ?? null;
  }
  get pendingCount() {
    return this.saving.size;
  }

  /** The reviewer shows a card (or none). `key` changes with every card shown, so a card seen again starts afresh. */
  setCard(key: string, noteId: string | null | undefined, audioUrl: string | null | undefined, range?: { from: number; to: number }) {
    if (this.card?.key === key && this.card.noteId === noteId) return;
    // A take running on the card being left is stopped and still saved (finishTake knows its card).
    this.interrupt();
    for (const t of this.takes) if (!this.saving.has(t)) URL.revokeObjectURL(t.url);
    this.card = noteId && audioUrl ? { key, noteId, audioUrl, count: 0, ...range } : null;
    this.takes = [];
    this.sel = 0;
    this.nativeMs = range ? range.to - range.from : 0;
    this.nativePeaks = null;
    this.error = null;
    this.live = [];
    this.el.removeAttribute("src");
    // Without the lead-in the sentence's length must be known before the first take, or a long one is cut short.
    if (this.options.immediate && this.card && !range) void this.loadPeaks(this.card);
  }

  /** `s`, the Shadow chip, Again, Stop: start a take; during the sentence, start recording now; while recording, stop. */
  press() {
    if (this.disposed || !this.card) return;
    if (!this.mime) {
      this.error = "This browser can't record audio here.";
      return this.render();
    }
    if (this.phase === "rec") return this.stopTake();
    if (this.phase === "listen") {
      if (this.opening) return;
      this.el.pause();
      this.playing = null;
      clearTimeout(this.gapTimer);
      return void this.beginRecording(this.card, this.run);
    }
    // iOS only lets an AudioContext run if it's made or resumed inside the tap itself, before any await.
    this.wakeContext();
    this.onStart();
    this.stopPlayback();
    this.error = null;
    this.phase = "listen";
    this.run++;
    const card = this.card;
    if (!this.nativePeaks && card.from === undefined) void this.loadPeaks(card);
    if (this.options.immediate) return void this.beginRecording(card, this.run);
    this.playEl(local(card.audioUrl), "native");
  }

  /** Stop whatever the panel is doing before other audio plays or the card is answered. A running take is kept. */
  interrupt() {
    clearTimeout(this.gapTimer);
    this.run++;
    if (this.phase === "listen") this.phase = "idle";
    if (this.phase === "rec") this.stopTake();
    this.stopPlayback();
  }

  toggleNative() {
    if (this.phase !== "idle" || !this.card) return;
    if (this.playing === "native") return this.stopPlayback();
    this.onStart();
    this.playEl(local(this.card.audioUrl), "native");
  }

  toggleTake(n = this.sel) {
    const t = this.takes.find((x) => x.n === n);
    if (this.phase !== "idle" || !t) return;
    if (this.playing === n) return this.stopPlayback();
    this.onStart();
    this.playEl(t.url, n);
  }

  /** `b`: the native sentence, then the selected take. */
  both() {
    const t = this.selected;
    if (this.phase !== "idle" || !t || !this.card) return;
    this.onStart();
    this.playEl(local(this.card.audioUrl), "native");
    this.abNext = t.n;
  }

  pick(n: number) {
    if (!this.takes.some((t) => t.n === n)) return;
    if (this.playing !== null) this.stopPlayback();
    this.sel = n;
    this.render();
  }

  /** Send a take that failed to save again. */
  retry(t: EchoTake) {
    if (t.state !== "failed") return;
    t.tries = 0;
    void this.save(t);
  }

  private playEl(url: string, what: "native" | number) {
    this.el.pause();
    this.abNext = null;
    const from = what === "native" ? this.card?.from : undefined;
    this.el.src = from === undefined ? url : `${url}#t=${(from / 1000).toFixed(3)}`;
    this.el.currentTime = (from ?? 0) / 1000;
    this.playing = what;
    this.progress = 0;
    this.tick();
    this.render();
    // One element for the sentence and the takes: iOS lets an element that a tap started play on (Native → you).
    void this.el.play().catch((e: DOMException) => {
      if (e.name === "AbortError" || this.playing !== what) return; // a pause() or another source took over
      this.playing = null;
      if (this.phase === "listen") this.phase = "idle";
      this.error = e.name === "NotAllowedError" ? "Playback blocked: tap Shadow again" : `Can't play ${what === "native" ? "the sentence" : `take ${what}`} (${playFailure(e)})`;
      this.render();
    });
  }

  private stopPlayback() {
    this.abNext = null;
    this.el.pause();
    if (this.playing !== null) {
      this.playing = null;
      this.progress = 0;
      this.render();
    }
  }

  private readonly onEnded = () => {
    const was = this.playing;
    this.playing = null;
    this.progress = 0;
    if (was === "native" && this.card?.from === undefined && Number.isFinite(this.el.duration) && this.el.duration > 0) this.nativeMs = this.el.duration * 1000;
    if (this.phase === "listen" && was === "native") {
      const [card, run] = [this.card, this.run];
      this.gapTimer = setTimeout(() => card && void this.beginRecording(card, run), GAP_MS);
    } else if (was === "native" && this.abNext !== null) {
      const n = this.abNext;
      this.abNext = null;
      const t = this.takes.find((x) => x.n === n);
      if (t) this.playEl(t.url, n);
    }
    this.render();
  };

  private readonly onMetadata = () => {
    if (this.playing === "native" && this.card?.from !== undefined && this.el.currentTime * 1000 < this.card.from - 400) this.el.currentTime = this.card.from / 1000;
  };

  private readonly onTimeUpdate = () => {
    if (this.playing === "native" && this.card?.to !== undefined && this.el.currentTime * 1000 >= this.card.to) {
      this.el.pause();
      this.onEnded();
    }
  };

  private readonly onError = () => {
    if (this.disposed || this.playing === null || !this.el.getAttribute("src")) return;
    const what = this.playing;
    this.playing = null;
    if (this.phase === "listen") this.phase = "idle";
    this.error = `Can't play ${what === "native" ? "the sentence" : `take ${what}`} (${playFailure(this.el.error)})`;
    this.render();
  };

  /** The native waveform: the sentence audio decoded once per card. */
  private async loadPeaks(card: CardRef) {
    try {
      const buf = await (await fetch(local(card.audioUrl))).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(buf);
      if (this.card !== card) return;
      this.nativePeaks = peaks(audio.getChannelData(0), BARS);
      if (!this.nativeMs) this.nativeMs = audio.duration * 1000;
    } catch {
      if (this.card === card) this.nativePeaks = [];
    }
    this.render();
  }

  private wakeContext() {
    try {
      this.ctx ??= new AudioContext();
      if (this.ctx.state !== "running") void this.ctx.resume().catch(() => {});
    } catch {
      this.ctx = null; // no live meter; recording still works
    }
  }

  private async openMic(): Promise<boolean> {
    try {
      // Raw sound for Claude's comparison: no echo cancelling, noise suppression or gain riding.
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch (e) {
      this.error = micFailure((e as DOMException)?.name);
      return false;
    }
    try {
      if (!this.ctx) throw new Error("no AudioContext");
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.source = this.ctx.createMediaStreamSource(this.stream);
      this.source.connect(this.analyser);
      void this.ctx.resume().catch(() => {});
    } catch {
      this.analyser = null;
    }
    return true;
  }

  private closeMic() {
    this.source?.disconnect();
    this.source = null;
    this.analyser = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private async beginRecording(card: CardRef, run: number) {
    const live = () => !this.disposed && this.card === card && this.run === run && this.phase === "listen";
    if (!live() || this.opening || !this.mime) return;
    this.opening = true;
    this.render();
    const ok = await this.openMic();
    this.opening = false;
    if (!ok || !live()) {
      this.closeMic();
      // A take that starts at the tap has no sentence playing in "listen": a stale opening must not leave it there.
      if (live() || this.options.immediate) this.phase = "idle";
      return this.render();
    }
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(this.stream!, { mimeType: this.mime });
    } catch (e) {
      this.closeMic();
      this.phase = "idle";
      this.error = `Can't record here (${(e as Error).name || "error"})`;
      return this.render();
    }
    this.recorder = rec;
    this.chunks = [];
    this.live = [];
    rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    rec.onstop = () => this.finishTake(rec, card);
    // No timeslice: one blob on stop. Safari 26 emits empty blobs for small timeslices (WebKit bug 301507).
    rec.start();
    this.recStart = performance.now();
    this.phase = "rec";
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this.stopTake(), echoLimitMs(this.nativeMs || (this.options.immediate ? LONG_MS : FALLBACK_MS)) + (this.options.immediate ? LEAD_MS : 0));
    this.tick();
    this.render();
  }

  stopTake() {
    clearTimeout(this.stopTimer);
    const rec = this.recorder;
    if (!rec) return;
    if (this.phase === "rec") this.phase = "idle";
    if (rec.state !== "inactive") rec.stop();
    else this.finishTake(rec, this.card);
    this.render();
  }

  private finishTake(rec: MediaRecorder, card: CardRef | null) {
    if (rec !== this.recorder) return;
    this.recorder = null;
    clearTimeout(this.stopTimer);
    if (this.phase === "rec") this.phase = "idle";
    this.closeMic();
    const durationMs = Math.round(performance.now() - this.recStart);
    const blob = new Blob(this.chunks, { type: rec.mimeType || this.mime! });
    this.chunks = [];
    const here = this.card === card;
    if (!card || !blob.size) {
      if (here) this.error = "Nothing was recorded; try again";
      return this.render();
    }
    const take: EchoTake = { n: ++card.count, noteId: card.noteId, blob, url: URL.createObjectURL(blob), durationMs, levels: foldLevels(this.live, BARS), state: "saving", tries: 0 };
    if (here) {
      this.takes.push(take);
      this.sel = take.n;
    }
    void this.save(take);
    this.render();
  }

  /** Upload a take as a shadow recording; retried twice (1 s, 3 s) unless the server says it never will take it. */
  private async save(t: EchoTake): Promise<void> {
    t.tries++;
    t.state = "saving";
    t.error = undefined;
    this.saving.add(t);
    this.render();
    const res = await this.upload(t.blob, { noteId: t.noteId, durationMs: t.durationMs, take: t.n, speed: 1, mode: "repeat", source: "review" });
    if (res.ok) {
      t.state = "saved";
      t.id = res.id;
      this.options.onSaved?.(t);
      this.saving.delete(t);
      // Its card was left: nothing will play it again.
      if (this.disposed || !this.takes.includes(t)) URL.revokeObjectURL(t.url);
      return this.render();
    }
    if (!permanentFailure(res.status) && t.tries < 3) {
      setTimeout(() => void this.save(t), 1000 * 3 ** (t.tries - 1));
      return;
    }
    t.state = "failed";
    t.error = res.status === null ? "offline" : res.error;
    this.saving.delete(t);
    this.options.onFailed?.(t);
    this.render();
  }

  /** One render per frame while something moves: playback progress and the live meter. */
  private tick() {
    if (this.raf) return;
    const buf = new Float32Array(1024);
    const frame = () => {
      this.raf = 0;
      if (this.disposed) return;
      if (this.phase === "rec") {
        let m = 0;
        if (this.analyser) {
          this.analyser.getFloatTimeDomainData(buf);
          for (const v of buf) m = Math.max(m, Math.abs(v));
        }
        this.live.push(Math.min(1, m * 1.4));
      }
      if (this.playing === "native" && this.card?.to !== undefined && this.card.from !== undefined) {
        this.progress = Math.min(1, (this.el.currentTime * 1000 - this.card.from) / (this.card.to - this.card.from));
        this.onTimeUpdate();
      } else if (this.playing !== null && this.el.duration > 0) this.progress = Math.min(1, this.el.currentTime / this.el.duration);
      this.render();
      if (this.playing !== null || this.phase !== "idle") this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  dispose() {
    // A take still recording is stopped and saved first (finishTake runs on the recorder's stop event).
    this.interrupt();
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.gapTimer);
    if (!this.recorder) this.closeMic();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.el.removeEventListener("ended", this.onEnded);
    this.el.removeEventListener("error", this.onError);
    this.el.removeEventListener("timeupdate", this.onTimeUpdate);
    this.el.removeEventListener("loadedmetadata", this.onMetadata);
    this.el.removeAttribute("src");
    this.el.load();
    for (const t of this.takes) if (!this.saving.has(t)) URL.revokeObjectURL(t.url);
  }
}
