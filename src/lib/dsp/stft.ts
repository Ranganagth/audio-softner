import { getFFT } from "./fft";

/** Complex spectrogram stored frame-major: index = frame * bins + bin. */
export interface Spectrogram {
  nFft: number;
  hop: number;
  frames: number;
  bins: number;
  length: number;
  re: Float32Array;
  im: Float32Array;
}

const windowCache = new Map<number, Float64Array>();
export function hann(n: number): Float64Array {
  let w = windowCache.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    windowCache.set(n, w);
  }
  return w;
}

export function fftFrequencies(sr: number, nFft: number): Float64Array {
  const bins = nFft / 2 + 1;
  const f = new Float64Array(bins);
  for (let k = 0; k < bins; k++) f[k] = (k * sr) / nFft;
  return f;
}

export function frameCount(length: number, hop: number): number {
  return Math.floor(Math.max(length, 1) / hop) + 1;
}

/**
 * Centered STFT (zero-padded by nFft/2 on both sides) with a periodic Hann window.
 * Calls onFrame (if given) instead of storing when you only need streaming statistics.
 */
export function stft(signal: Float32Array, nFft = 2048, hop = nFft / 4): Spectrogram {
  const bins = nFft / 2 + 1;
  const frames = frameCount(signal.length, hop);
  const re = new Float32Array(frames * bins);
  const im = new Float32Array(frames * bins);
  forEachFrame(signal, nFft, hop, (t, fr, fi) => {
    const o = t * bins;
    for (let k = 0; k < bins; k++) { re[o + k] = fr[k]; im[o + k] = fi[k]; }
  });
  return { nFft, hop, frames, bins, length: signal.length, re, im };
}

/** Streams STFT frames without materializing the full spectrogram. */
export function forEachFrame(
  signal: Float32Array,
  nFft: number,
  hop: number,
  onFrame: (t: number, re: Float64Array, im: Float64Array) => void,
  frameStride = 1,
): number {
  const fft = getFFT(nFft);
  const w = hann(nFft);
  const pad = nFft / 2;
  const frames = frameCount(signal.length, hop);
  const fr = new Float64Array(nFft);
  const fi = new Float64Array(nFft);
  for (let t = 0; t < frames; t += frameStride) {
    const start = t * hop - pad;
    for (let i = 0; i < nFft; i++) {
      const idx = start + i;
      fr[i] = idx >= 0 && idx < signal.length ? signal[idx] * w[i] : 0;
      fi[i] = 0;
    }
    fft.transform(fr, fi);
    onFrame(t, fr, fi);
  }
  return frames;
}

/**
 * Same as forEachFrame, but periodically yields to the event loop (every `sliceMs`) so
 * long whole-track passes don't starve concurrent HTTP requests on the server.
 */
export async function forEachFrameAsync(
  signal: Float32Array,
  nFft: number,
  hop: number,
  onFrame: (t: number, re: Float64Array, im: Float64Array) => void,
  frameStride = 1,
  sliceMs = 30,
): Promise<number> {
  const fft = getFFT(nFft);
  const w = hann(nFft);
  const pad = nFft / 2;
  const frames = frameCount(signal.length, hop);
  const fr = new Float64Array(nFft);
  const fi = new Float64Array(nFft);
  let sliceStart = Date.now();
  for (let t = 0; t < frames; t += frameStride) {
    const start = t * hop - pad;
    for (let i = 0; i < nFft; i++) {
      const idx = start + i;
      fr[i] = idx >= 0 && idx < signal.length ? signal[idx] * w[i] : 0;
      fi[i] = 0;
    }
    fft.transform(fr, fi);
    onFrame(t, fr, fi);
    if (Date.now() - sliceStart >= sliceMs) {
      await new Promise<void>((r) => setTimeout(r, 0));
      sliceStart = Date.now();
    }
  }
  return frames;
}

/** Inverse STFT using weighted overlap-add with squared-window normalization. */
export function istft(spec: Spectrogram, length = spec.length): Float32Array {
  const { nFft, hop, frames, bins, re, im } = spec;
  const fft = getFFT(nFft);
  const w = hann(nFft);
  const pad = nFft / 2;
  const out = new Float64Array(length);
  const wsum = new Float64Array(length);
  const fr = new Float64Array(nFft);
  const fi = new Float64Array(nFft);
  for (let t = 0; t < frames; t++) {
    const o = t * bins;
    for (let k = 0; k < bins; k++) { fr[k] = re[o + k]; fi[k] = im[o + k]; }
    for (let k = bins; k < nFft; k++) { fr[k] = re[o + nFft - k]; fi[k] = -im[o + nFft - k]; }
    fft.transform(fr, fi, true);
    const start = t * hop - pad;
    for (let i = 0; i < nFft; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= length) continue;
      out[idx] += fr[i] * w[i];
      wsum[idx] += w[i] * w[i];
    }
  }
  const res = new Float32Array(length);
  for (let i = 0; i < length; i++) res[i] = wsum[i] > 1e-8 ? out[i] / wsum[i] : 0;
  return res;
}

/** Multiplies a real-valued gain mask into a complex spectrogram ("noisy phase" reconstruction). */
export function applyGain(spec: Spectrogram, gain: Float32Array): void {
  for (let i = 0; i < gain.length; i++) { spec.re[i] *= gain[i]; spec.im[i] *= gain[i]; }
}

/**
 * Blends a suppression mask toward unity: strength=1 → mask as predicted, 0 → bypass.
 * adjusted = 1 - strength * (1 - mask)
 */
export function blendMask(mask: Float32Array, strength: number): Float32Array {
  const s = Math.min(1, Math.max(0, strength));
  const out = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = 1 - s * (1 - mask[i]);
  return out;
}

export function power(spec: Spectrogram): Float32Array {
  const p = new Float32Array(spec.re.length);
  for (let i = 0; i < p.length; i++) p[i] = spec.re[i] * spec.re[i] + spec.im[i] * spec.im[i];
  return p;
}
