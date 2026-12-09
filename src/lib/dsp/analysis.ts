import type { Mode } from "../settings";
import { forEachFrameAsync, fftFrequencies } from "./stft";

export const N_FFT = 2048;
export const HOP = N_FFT / 4;
/** Secondary high-resolution STFT for isolating thin tonal artifacts. */
export const N_FFT_HIRES = 8192;
const SILENT_FRAME_RMS = 1e-4; // ≈ -80 dBFS
/** Exponentially-distributed noise bin power: mean = P10 / -ln(0.9). */
const MIN_STATS_BIAS = 1 / -Math.log(0.9);

export interface ModeParams {
  sibBand: [number, number];
  ringRange: [number, number];
  grainBand: [number, number];
  harshCutoff: number;
  staticShelfDb: number;
}

export function modeParams(mode: Mode): ModeParams {
  return mode === "bright"
    ? { sibBand: [5000, 10500], ringRange: [2500, 12000], grainBand: [1500, 8000], harshCutoff: 8000, staticShelfDb: 0 }
    : { sibBand: [4000, 9000], ringRange: [2000, 10000], grainBand: [1000, 7000], harshCutoff: 6000, staticShelfDb: 2 };
}

export interface TonalPeak {
  freq: number;
  prominenceDb: number;
  persistence: number;
}

export interface ChannelAnalysis {
  /** Per-bin noise power floor (minimum-statistics percentile). */
  noiseFloor: Float32Array;
  tonalPeaks: TonalPeak[];
  sibMean: number;
  sibStd: number;
  harshMedianDb: number;
  /** Mean per-frame 2–16 kHz energy over non-silent frames, reference for section adaptivity. */
  hfMeanEnergy: number;
}

/** Frame RMS from a one-sided Hann-windowed power spectrum (Parseval, Hann power gain 3/8). */
export function frameRmsFromPower(p: ArrayLike<number>, offset: number, bins: number, nFft: number): number {
  let s = 0;
  for (let k = 0; k < bins; k++) s += p[offset + k];
  return Math.sqrt((2 * s) / (nFft * nFft * 0.375));
}

export const isSilentFrame = (rms: number) => rms < SILENT_FRAME_RMS;

export function bandEnergy(p: ArrayLike<number>, offset: number, freqs: Float64Array, lo: number, hi: number): number {
  let e = 0;
  for (let k = 0; k < freqs.length; k++) if (freqs[k] >= lo && freqs[k] <= hi) e += p[offset + k];
  return e;
}

function percentile(values: Float32Array, q: number): number {
  if (!values.length) return 0;
  const s = Float32Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
}

/**
 * Global (whole-clip) analysis for one channel: noise floor, sibilance statistics,
 * high-frequency balance, and persistent narrow-band tonal peaks.
 */
export async function analyzeChannel(x: Float32Array, sr: number, mode: Mode, toneStrength: number): Promise<ChannelAnalysis> {
  const mp = modeParams(mode);
  const bins = N_FFT / 2 + 1;
  const freqs = fftFrequencies(sr, N_FFT);
  const totalFrames = Math.floor(x.length / HOP) + 1;
  const noiseStride = Math.max(1, Math.ceil(totalFrames / 1500));
  const noiseFrames: Float32Array[] = [];
  const sibRatios: number[] = [];
  const harsh: number[] = [];
  let hfSum = 0, hfCount = 0;
  const frameP = new Float32Array(bins);

  await forEachFrameAsync(x, N_FFT, HOP, (t, re, im) => {
    for (let k = 0; k < bins; k++) frameP[k] = re[k] * re[k] + im[k] * im[k];
    if (isSilentFrame(frameRmsFromPower(frameP, 0, bins, N_FFT))) return;
    let full = 0, sib = 0, high = 0, mid = 0, hf = 0;
    for (let k = 0; k < bins; k++) {
      const f = freqs[k], v = frameP[k];
      full += v;
      if (f >= mp.sibBand[0] && f <= mp.sibBand[1]) sib += v;
      if (f >= mp.harshCutoff && f <= 16000) high += v;
      if (f >= 1000 && f <= 4000) mid += v;
      if (f >= 2000 && f <= 16000) hf += v;
    }
    sibRatios.push(sib / (full + 1e-12));
    harsh.push(10 * Math.log10((high + 1e-12) / (mid + 1e-12)));
    hfSum += hf; hfCount++;
    if (t % noiseStride === 0) noiseFrames.push(Float32Array.from(frameP));
  });

  const noiseFloor = new Float32Array(bins);
  if (noiseFrames.length) {
    const col = new Float32Array(noiseFrames.length);
    const raw = new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      for (let i = 0; i < noiseFrames.length; i++) col[i] = noiseFrames[i][k];
      raw[k] = percentile(col, 0.1) * MIN_STATS_BIAS;
    }
    // Hiss is spectrally smooth while music is peaky: follow the valleys between harmonics
    // (running minimum across frequency), then smooth.
    const valley = new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      let m = Infinity;
      for (let j = Math.max(0, k - 8); j <= Math.min(bins - 1, k + 8); j++) m = Math.min(m, raw[j]);
      valley[k] = m;
    }
    for (let k = 0; k < bins; k++) {
      let s = 0, c = 0;
      for (let j = Math.max(0, k - 4); j <= Math.min(bins - 1, k + 4); j++) { s += valley[j]; c++; }
      noiseFloor[k] = s / c;
    }
  }

  const sibMean = sibRatios.length ? sibRatios.reduce((a, b) => a + b, 0) / sibRatios.length : 0;
  const sibStd = sibRatios.length
    ? Math.sqrt(sibRatios.reduce((a, b) => a + (b - sibMean) ** 2, 0) / sibRatios.length)
    : 0;
  const harshMedianDb = harsh.length ? percentile(Float32Array.from(harsh), 0.5) : 0;

  return {
    noiseFloor,
    tonalPeaks: toneStrength > 0 ? await detectTonalPeaks(x, sr, 12 - 5 * toneStrength) : [],
    sibMean,
    sibStd,
    harshMedianDb,
    hfMeanEnergy: hfCount ? hfSum / hfCount : 0,
  };
}

/**
 * Finds narrow spectral peaks that persist over time (whistles / fixed tones) using a
 * high-resolution STFT: a peak must stand `thresholdDb` above its local neighbourhood median
 * in the long-term average spectrum AND be a local peak in at least half of all active frames.
 */
export async function detectTonalPeaks(x: Float32Array, sr: number, thresholdDb = 12, range: [number, number] = [1000, 16000]): Promise<TonalPeak[]> {
  const n = N_FFT_HIRES;
  const hop = n / 4;
  const bins = n / 2 + 1;
  const freqs = fftFrequencies(sr, n);
  const sum = new Float64Array(bins);
  const peakCount = new Float64Array(bins);
  const p = new Float64Array(bins);
  const prefix = new Float64Array(bins + 1);
  let active = 0;
  const kLo = Math.max(2, Math.ceil((range[0] * n) / sr));
  const kHi = Math.min(bins - 3, Math.floor((range[1] * n) / sr));
  const half = 16;

  await forEachFrameAsync(x, n, hop, (_t, re, im) => {
    for (let k = 0; k < bins; k++) { p[k] = re[k] * re[k] + im[k] * im[k]; prefix[k + 1] = prefix[k] + p[k]; }
    if (isSilentFrame(frameRmsFromPower(p, 0, bins, n))) return;
    active++;
    for (let k = 0; k < bins; k++) sum[k] += p[k];
    for (let k = kLo; k <= kHi; k++) {
      if (!(p[k] > p[k - 1] && p[k] >= p[k + 1])) continue;
      const a = Math.max(0, k - half), b = Math.min(bins, k + half + 1);
      const localMean = (prefix[b] - prefix[a]) / (b - a);
      if (p[k] > 4 * localMean) peakCount[k]++;
    }
  });
  if (!active) return [];

  const db = new Float64Array(bins);
  for (let k = 0; k < bins; k++) db[k] = 10 * Math.log10(sum[k] / active + 1e-20);

  const neighborhood = Math.max(8, Math.round((200 * n) / sr));
  const candidates: TonalPeak[] = [];
  for (let k = kLo; k <= kHi; k++) {
    if (!(db[k] > db[k - 1] && db[k] >= db[k + 1])) continue;
    const vals: number[] = [];
    for (let j = Math.max(0, k - neighborhood); j <= Math.min(bins - 1, k + neighborhood); j++) {
      if (Math.abs(j - k) > 3) vals.push(db[j]);
    }
    vals.sort((a, b) => a - b);
    const prominence = db[k] - vals[Math.floor(vals.length / 2)];
    // A tone's energy may straddle adjacent bins, so count persistence over k±1.
    const persistence = Math.max(peakCount[k - 1], peakCount[k], peakCount[k + 1]) / active;
    if (prominence >= thresholdDb && persistence >= 0.5) {
      candidates.push({ freq: freqs[k], prominenceDb: prominence, persistence });
    }
  }
  candidates.sort((a, b) => b.prominenceDb - a.prominenceDb);
  const minDist = (5 * sr) / n;
  const picked: TonalPeak[] = [];
  for (const c of candidates) {
    if (picked.length >= 12) break;
    if (picked.every((q) => Math.abs(q.freq - c.freq) > minDist)) picked.push(c);
  }
  return picked.sort((a, b) => a.freq - b.freq);
}

/**
 * Energy-weighted mean spectral flatness (geometric / arithmetic mean of power) in a band.
 * Noise-like signals → ~0.5+, tonal/musical signals → near 0.
 */
export async function spectralFlatness(
  x: Float32Array,
  sr: number,
  band: [number, number] = [1000, 16000],
  excludeHz: number[] = [],
  excludeWidthHz = 60,
): Promise<number> {
  const bins = N_FFT / 2 + 1;
  const freqs = fftFrequencies(sr, N_FFT);
  const p = new Float64Array(bins);
  let wSum = 0, fSum = 0;
  // Bins around intentionally-removed tones (detected whistles) are ignored: removing a tone is
  // tonal by nature and must not count as over-processing.
  const excluded = new Uint8Array(bins);
  for (const hz of excludeHz) for (let k = 0; k < bins; k++) if (Math.abs(freqs[k] - hz) <= excludeWidthHz) excluded[k] = 1;
  const stride = Math.max(1, Math.ceil((x.length / HOP) / 2000));
  await forEachFrameAsync(x, N_FFT, HOP, (_t, re, im) => {
    let logSum = 0, linSum = 0, count = 0;
    for (let k = 0; k < bins; k++) {
      if (freqs[k] < band[0] || freqs[k] > band[1] || excluded[k]) continue;
      const v = re[k] * re[k] + im[k] * im[k] + 1e-20;
      p[k] = v; logSum += Math.log(v); linSum += v; count++;
    }
    if (!count || linSum < 1e-10) return;
    const flat = Math.exp(logSum / count) / (linSum / count);
    wSum += linSum; fSum += flat * linSum;
  }, stride);
  return wSum > 0 ? fSum / wSum : 1;
}
