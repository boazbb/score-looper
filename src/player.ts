import { audioBufferToWav } from "./wav";

export interface PlayerLoop {
  enabled: boolean;
  start: number;
  end: number;
}

export type CountInMode = "off" | "start" | "loop";

export class PracticePlayer {
  readonly ctx: AudioContext;
  private media: HTMLAudioElement;
  private objectUrl: string | null = null;
  private wavCache = new WeakMap<AudioBuffer, ArrayBuffer>();
  private durationSec = 0;
  private speed = 1;
  private pendingSpeed = 1;
  private playing = false;
  private originRec = 0;
  private loop: PlayerLoop = { enabled: false, start: 0, end: 0 };
  private countInMode: CountInMode = "off";
  private countInBeats = 4;
  private countInBpm = 100;
  private countInUntil = 0;
  private countInTimers: number[] = [];
  private countInResolve: (() => void) | null = null;
  private loopWatch: number | null = null;
  private wrapping = false;
  onEnded: (() => void) | null = null;
  onCountIn: ((beat: number, total: number) => void) | null = null;

  constructor() {
    const AudioContextCtor =
      globalThis.AudioContext ||
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) throw new Error("Web Audio is not available in this browser.");
    this.ctx = new AudioContextCtor();
    this.media = new Audio();
    this.media.preload = "auto";
    this.media.setAttribute("playsinline", "true");
    this.media.style.display = "none";
    document.body.appendChild(this.media);
    this.applyPitchPreservation();
    this.media.addEventListener("ended", () => {
      if (this.loop.enabled && this.playing) {
        void this.wrapLoop();
        return;
      }
      this.playing = false;
      this.originRec = this.durationSec;
      this.stopLoopWatch();
      this.onEnded?.();
    });
  }

  get duration(): number {
    return this.durationSec || this.media.duration || 0;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentSpeed(): number {
    return this.speed;
  }

  get playbackRate(): number {
    return this.media.playbackRate;
  }

  get preservesPitch(): boolean {
    const media = this.media as HTMLAudioElement & {
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    return media.preservesPitch !== false && media.webkitPreservesPitch !== false && media.mozPreservesPitch !== false;
  }

  get isCountingIn(): boolean {
    return this.playing && this.ctx.currentTime < this.countInUntil;
  }

  resetSpeed(): void {
    this.speed = 1;
    this.pendingSpeed = 1;
    this.applyRate();
  }

  async setBuffer(buffer: AudioBuffer): Promise<void> {
    this.stop();
    this.durationSec = buffer.duration;
    await this.loadMedia(this.wavFor(buffer), "audio/wav");
  }

  private wavFor(buffer: AudioBuffer): ArrayBuffer {
    const cached = this.wavCache.get(buffer);
    if (cached) return cached;
    const wav = audioBufferToWav(buffer);
    this.wavCache.set(buffer, wav);
    return wav;
  }

  async setSpeed(speed: number): Promise<void> {
    const next = Math.max(0.25, Math.min(2, speed));
    this.pendingSpeed = next;
    this.speed = next;
    this.applyRate();
  }

  setLoop(loop: PlayerLoop): void {
    const next = {
      enabled: !!loop.enabled,
      start: Number.isFinite(loop.start) ? loop.start : 0,
      end: Number.isFinite(loop.end) ? loop.end : 0,
    };
    const changed =
      next.enabled !== this.loop.enabled ||
      Math.abs(next.start - this.loop.start) > 0.0005 ||
      Math.abs(next.end - this.loop.end) > 0.0005;
    this.loop = next;
    if (!changed || !this.playing || this.wrapping || this.isCountingIn) return;
    const t = this.media.currentTime;
    if (this.loop.enabled && (t < this.loop.start || t >= this.loop.end)) {
      this.media.currentTime = this.loop.start;
      this.originRec = this.loop.start;
    }
  }

  setCountIn(mode: CountInMode, beats: number, bpm: number): void {
    this.countInMode = mode;
    this.countInBeats = Math.max(1, Math.round(beats) || 4);
    this.countInBpm = Math.max(20, bpm || 100);
  }

  async resumeContext(): Promise<void> {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  recordingTime(): number {
    if (!this.playing) return this.originRec;
    if (this.isCountingIn || this.wrapping) return this.originRec;
    const t = Number.isFinite(this.media.currentTime) ? this.media.currentTime : this.originRec;
    if (this.loop.enabled) {
      if (t >= this.loop.end) return this.loop.start;
      return Math.max(this.loop.start, Math.min(this.loop.end, t));
    }
    return Math.min(this.duration, Math.max(0, t));
  }

  async play(from?: number, countInBeats = 0, countInBpm = 100): Promise<void> {
    if (!this.media.src) return;
    await this.resumeContext();
    await this.waitForMedia();
    this.clearCountIn();
    this.wrapping = false;
    const startAt = Math.max(0, Math.min(Math.max(0, this.duration - 0.01), from ?? this.originRec));
    this.originRec = startAt;
    await this.seekMedia(startAt);
    this.applyRate();
    this.playing = true;
    const modeCountIn = this.countInMode === "start" || this.countInMode === "loop";
    const beats = countInBeats > 0 ? countInBeats : modeCountIn ? this.countInBeats : 0;
    const bpm = countInBpm || this.countInBpm;
    if (beats > 0) {
      this.media.muted = true;
      await this.media.play();
      this.media.pause();
      this.media.muted = false;
      await this.seekMedia(startAt);
      await this.runCountIn(beats, bpm);
      if (!this.playing) return;
    }
    this.media.muted = false;
    await this.media.play();
    this.startLoopWatch();
  }

  pause(): void {
    if (!this.playing) return;
    this.originRec = this.recordingTime();
    this.media.pause();
    this.clearCountIn();
    this.stopLoopWatch();
    this.playing = false;
    this.wrapping = false;
  }

  stop(): void {
    this.media.pause();
    this.clearCountIn();
    this.stopLoopWatch();
    this.playing = false;
    this.wrapping = false;
    this.originRec = 0;
    this.countInUntil = 0;
    if (this.media.src) {
      try {
        this.media.currentTime = 0;
      } catch {
        /* media may not be seekable yet */
      }
    }
  }

  seek(time: number): void {
    const t = Math.max(0, Math.min(this.duration, time));
    this.originRec = t;
    if (this.media.src) {
      try {
        this.media.currentTime = t;
      } catch {
        /* ignore seek before metadata */
      }
    }
  }

  private async loadMedia(bytes: ArrayBuffer, type: string): Promise<void> {
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    const blob = new Blob([bytes], { type });
    this.objectUrl = URL.createObjectURL(blob);
    this.media.src = this.objectUrl;
    this.media.load();
    this.applyPitchPreservation();
    this.applyRate();
    await this.waitForMedia();
    if ((!this.durationSec || this.durationSec <= 0) && Number.isFinite(this.media.duration) && this.media.duration > 0) {
      this.durationSec = this.media.duration;
    }
  }

  private waitForMedia(): Promise<void> {
    if (this.media.readyState >= 2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        cleanup();
        reject(new Error("Recording did not become ready."));
      }, 8000);
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("Could not load the recording for playback."));
      };
      const cleanup = () => {
        window.clearTimeout(timer);
        this.media.removeEventListener("loadeddata", onReady);
        this.media.removeEventListener("canplay", onReady);
        this.media.removeEventListener("error", onError);
      };
      this.media.addEventListener("loadeddata", onReady);
      this.media.addEventListener("canplay", onReady);
      this.media.addEventListener("error", onError);
    });
  }

  private seekMedia(time: number): Promise<void> {
    if (!this.media.src) return Promise.resolve();
    if (Math.abs((this.media.currentTime || 0) - time) < 0.001 && this.media.readyState >= 1) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        cleanup();
        resolve();
      }, 250);
      const onSeeked = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        window.clearTimeout(timer);
        this.media.removeEventListener("seeked", onSeeked);
      };
      this.media.addEventListener("seeked", onSeeked);
      try {
        this.media.currentTime = time;
      } catch {
        cleanup();
        resolve();
      }
    });
  }

  private applyPitchPreservation(): void {
    this.media.preservesPitch = true;
    const media = this.media as HTMLAudioElement & {
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    media.webkitPreservesPitch = true;
    media.mozPreservesPitch = true;
  }

  private applyRate(): void {
    this.applyPitchPreservation();
    this.media.playbackRate = this.pendingSpeed;
    this.media.defaultPlaybackRate = this.pendingSpeed;
  }

  private startLoopWatch(): void {
    this.stopLoopWatch();
    this.loopWatch = window.setInterval(() => this.checkLoop(), 10);
  }

  private stopLoopWatch(): void {
    if (this.loopWatch !== null) {
      window.clearInterval(this.loopWatch);
      this.loopWatch = null;
    }
  }

  private checkLoop(): void {
    if (!this.playing || this.wrapping || this.isCountingIn || !this.loop.enabled) return;
    if (this.media.paused) return;
    if (this.media.currentTime < this.loop.end - 0.008) return;
    void this.wrapLoop();
  }

  private async wrapLoop(): Promise<void> {
    if (!this.playing || this.wrapping) return;
    this.wrapping = true;
    this.originRec = this.loop.start;
    try {
      if (this.countInMode === "loop") {
        this.media.pause();
        await this.seekMedia(this.loop.start);
        await this.runCountIn(this.countInBeats, this.countInBpm);
        if (!this.playing) return;
        this.media.muted = false;
        await this.media.play();
      } else {
        await this.seekMedia(this.loop.start);
        if (this.media.paused && this.playing) await this.media.play();
      }
    } catch {
      this.playing = false;
      this.onEnded?.();
    } finally {
      this.wrapping = false;
    }
  }

  private runCountIn(beats: number, bpm: number): Promise<void> {
    const beat = 60 / Math.max(20, bpm);
    const start = this.ctx.currentTime + 0.02;
    this.countInUntil = start + beats * beat;
    this.scheduleCountIn(start, beats, beat);
    this.onCountIn?.(1, beats);
    for (let i = 1; i < beats; i++) {
      const timer = window.setTimeout(
        () => this.onCountIn?.(i + 1, beats),
        Math.max(0, (start - this.ctx.currentTime + i * beat) * 1000),
      );
      this.countInTimers.push(timer);
    }
    return new Promise((resolve) => {
      this.countInResolve = resolve;
      const timer = window.setTimeout(() => {
        this.countInUntil = 0;
        this.countInResolve = null;
        this.onCountIn?.(0, beats);
        resolve();
      }, Math.max(0, (this.countInUntil - this.ctx.currentTime) * 1000));
      this.countInTimers.push(timer);
    });
  }

  private clearCountIn(): void {
    for (const timer of this.countInTimers) window.clearTimeout(timer);
    this.countInTimers = [];
    this.countInUntil = 0;
    const resolve = this.countInResolve;
    this.countInResolve = null;
    resolve?.();
  }

  private scheduleCountIn(when: number, beats: number, beatSec: number): void {
    for (let i = 0; i < beats; i++) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.frequency.value = i === 0 ? 1320 : 880;
      g.gain.setValueAtTime(0.0001, when + i * beatSec);
      g.gain.exponentialRampToValueAtTime(0.18, when + i * beatSec + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, when + i * beatSec + 0.08);
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start(when + i * beatSec);
      osc.stop(when + i * beatSec + 0.09);
    }
  }
}
