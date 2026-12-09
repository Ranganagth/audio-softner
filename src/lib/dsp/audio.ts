/** Planar multichannel float audio. */
export interface AudioData {
  sampleRate: number;
  channels: Float32Array[];
}

export function durationSec(a: AudioData): number {
  return a.channels.length ? a.channels[0].length / a.sampleRate : 0;
}

export function peakOf(channels: Float32Array[]): number {
  let p = 0;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) { const v = Math.abs(ch[i]); if (v > p) p = v; }
  return p;
}

export function toMidSide(left: Float32Array, right: Float32Array): [Float32Array, Float32Array] {
  const mid = new Float32Array(left.length);
  const side = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) { mid[i] = (left[i] + right[i]) / 2; side[i] = (left[i] - right[i]) / 2; }
  return [mid, side];
}

export function fromMidSide(mid: Float32Array, side: Float32Array): [Float32Array, Float32Array] {
  const left = new Float32Array(mid.length);
  const right = new Float32Array(mid.length);
  for (let i = 0; i < mid.length; i++) { left[i] = mid[i] + side[i]; right[i] = mid[i] - side[i]; }
  return [left, right];
}

export function rms(x: Float32Array, start = 0, end = x.length): number {
  let s = 0;
  for (let i = start; i < end; i++) s += x[i] * x[i];
  return end > start ? Math.sqrt(s / (end - start)) : 0;
}

/** Count of samples at or near full scale — used to warn about clipped input. */
export function clippedSampleCount(channels: Float32Array[], threshold = 0.999): number {
  let c = 0;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) if (Math.abs(ch[i]) >= threshold) c++;
  return c;
}

export function sliceAudio(a: AudioData, startSec: number, durSec: number): AudioData {
  const start = Math.max(0, Math.floor(startSec * a.sampleRate));
  const end = Math.min(a.channels[0].length, start + Math.floor(durSec * a.sampleRate));
  return { sampleRate: a.sampleRate, channels: a.channels.map((c) => c.slice(start, end)) };
}

/** Finds the start (sec) of the most energetic window — a good default preview region. */
export function loudestWindowStart(a: AudioData, windowSec: number): number {
  const ch = a.channels[0];
  const sr = a.sampleRate;
  const win = Math.floor(windowSec * sr);
  if (ch.length <= win) return 0;
  const block = Math.max(1, Math.floor(sr / 10));
  const nBlocks = Math.ceil(ch.length / block);
  const e = new Float64Array(nBlocks);
  for (const c of a.channels) for (let i = 0; i < c.length; i++) e[Math.floor(i / block)] += c[i] * c[i];
  const wb = Math.floor(win / block);
  let cur = 0;
  for (let i = 0; i < wb; i++) cur += e[i];
  let best = cur, bestIdx = 0;
  for (let i = wb; i < nBlocks; i++) {
    cur += e[i] - e[i - wb];
    if (cur > best) { best = cur; bestIdx = i - wb + 1; }
  }
  return Math.min((bestIdx * block) / sr, (ch.length - win) / sr);
}
