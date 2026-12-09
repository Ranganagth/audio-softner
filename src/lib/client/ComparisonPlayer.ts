import type { AudioData } from "../dsp/audio";

export type TrackKey = "original" | "cleaned" | "difference";

const FADE_SEC = 0.012;

/**
 * Web Audio A/B/C comparison player. Switching tracks while playing keeps the playhead
 * position and uses a short crossfade, so differences are heard instantly without clicks.
 */
export class ComparisonPlayer {
  private ctx: AudioContext | null = null;
  private buffers: Partial<Record<TrackKey, AudioBuffer>> = {};
  private source: AudioBufferSourceNode | null = null;
  private sourceGain: GainNode | null = null;
  private startedAt = 0;
  private offset = 0;
  private diffBoost = 1;
  current: TrackKey = "cleaned";
  playing = false;
  onEnded?: () => void;

  private context(): AudioContext {
    this.ctx ??= new AudioContext();
    return this.ctx;
  }

  loadLocalBuffers(audio: Record<TrackKey, AudioData>): Record<TrackKey, AudioBuffer> {
    this.stop();
    const ctx = this.context();
    const makeBuffer = (data: AudioData) => {
      const buffer = ctx.createBuffer(data.channels.length, data.channels[0].length, data.sampleRate);
      data.channels.forEach((channel, index) => buffer.getChannelData(index).set(channel));
      return buffer;
    };
    const buffers = {
      original: makeBuffer(audio.original),
      cleaned: makeBuffer(audio.cleaned),
      difference: makeBuffer(audio.difference),
    };
    this.buffers = buffers;
    this.offset = 0;
    return buffers;
  }

  get duration(): number {
    return this.buffers[this.current]?.duration ?? this.buffers.original?.duration ?? 0;
  }

  get currentTime(): number {
    if (!this.playing || !this.ctx) return this.offset;
    return Math.min(this.duration, this.offset + this.ctx.currentTime - this.startedAt);
  }

  setDifferenceBoost(db: number) {
    this.diffBoost = Math.pow(10, db / 20);
    if (this.sourceGain && this.current === "difference" && this.ctx) {
      this.sourceGain.gain.setTargetAtTime(this.diffBoost, this.ctx.currentTime, 0.02);
    }
  }

  async play(key: TrackKey = this.current, startTime = this.currentTime): Promise<void> {
    const ctx = this.context();
    if (ctx.state === "suspended") await ctx.resume();
    const buffer = this.buffers[key];
    if (!buffer) return;
    if (startTime >= buffer.duration - 0.01) startTime = 0;

    const old = this.source, oldGain = this.sourceGain;
    if (old && oldGain) {
      old.onended = null;
      oldGain.gain.setValueAtTime(oldGain.gain.value, ctx.currentTime);
      oldGain.gain.linearRampToValueAtTime(0, ctx.currentTime + FADE_SEC);
      old.stop(ctx.currentTime + FADE_SEC + 0.005);
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    const level = key === "difference" ? this.diffBoost : 1;
    gain.gain.setValueAtTime(0, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(level, ctx.currentTime + FADE_SEC);
    src.connect(gain).connect(ctx.destination);
    src.start(0, startTime);
    src.onended = () => {
      if (this.source !== src) return;
      this.playing = false;
      this.offset = 0;
      this.source = null;
      this.onEnded?.();
    };
    this.source = src;
    this.sourceGain = gain;
    this.current = key;
    this.startedAt = ctx.currentTime;
    this.offset = startTime;
    this.playing = true;
  }

  /** A/B switch: keeps position; restarts playback on the new track if currently playing. */
  switchTo(key: TrackKey) {
    if (this.playing) void this.play(key, this.currentTime);
    else this.current = key;
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.currentTime;
    this.stopSource();
    this.playing = false;
  }

  seek(time: number) {
    const t = Math.max(0, Math.min(time, this.duration));
    if (this.playing) void this.play(this.current, t);
    else this.offset = t;
  }

  stop() {
    this.stopSource();
    this.playing = false;
    this.offset = 0;
  }

  clearBuffers() {
    this.stop();
    this.buffers = {};
  }

  private stopSource() {
    if (this.source) {
      this.source.onended = null;
      try { this.source.stop(); } catch { /* already stopped */ }
    }
    this.source = null;
    this.sourceGain = null;
  }

  dispose() {
    this.clearBuffers();
    void this.ctx?.close();
    this.ctx = null;
  }
}
