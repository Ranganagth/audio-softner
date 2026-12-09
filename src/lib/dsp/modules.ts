import type { Mode, TargetedFixes } from "../settings";
import { type ChannelAnalysis, frameRmsFromPower, isSilentFrame, modeParams } from "./analysis";
import type { Spectrogram } from "./stft";

const MAX_TOTAL_REDUCTION_DB = 36;

export interface MaskContext {
  freqs: Float64Array;
  analysis: ChannelAnalysis;
  fixes: TargetedFixes;
  mode: Mode;
  /** Per-frame sibilance reduction (dB) computed on the mid channel, reused for side. */
  sharedSibilanceDb?: Float32Array;
}

export interface MaskStats {
  sibilantFrames: number;
  activeFrames: number;
  /** Mean reduction (dB) contributed by each module over active frames and its band. */
  moduleMeanReductionDb: Record<string, number>;
}

export interface MaskResult {
  gain: Float32Array;
  sibilanceDb: Float32Array;
  stats: MaskStats;
}

const strengthOf = (fixes: TargetedFixes, key: keyof TargetedFixes) =>
  fixes[key].enabled ? Math.min(1, Math.max(0, fixes[key].strength)) : 0;

/** 0 outside [lo, hi], raised-cosine taper of width `taper` Hz inside each edge, 1 in between. */
export function bandWeight(f: number, lo: number, hi: number, taper: number): number {
  if (f <= lo - taper || f >= hi + taper) return 0;
  if (f < lo) return 0.5 - 0.5 * Math.cos((Math.PI * (f - (lo - taper))) / taper);
  if (f > hi) return 0.5 + 0.5 * Math.cos((Math.PI * (f - hi)) / taper);
  return 1;
}

const toDb = (p: number) => 10 * Math.log10(p + 1e-20);

/**
 * Builds the time-frequency suppression mask for one channel of one segment.
 * Each module contributes a reduction in dB; contributions add (gains multiply).
 */
export function computeMask(spec: Spectrogram, ctx: MaskContext): MaskResult {
  const { frames, bins, nFft } = spec;
  const { freqs, analysis, fixes, mode } = ctx;
  const mp = modeParams(mode);
  const n = frames * bins;
  const P = new Float32Array(n);
  for (let i = 0; i < n; i++) P[i] = spec.re[i] * spec.re[i] + spec.im[i] * spec.im[i];

  const silent = new Uint8Array(frames);
  const frameEnergy = new Float64Array(frames);
  let activeFrames = 0;
  for (let t = 0; t < frames; t++) {
    let e = 0;
    for (let k = 0; k < bins; k++) e += P[t * bins + k];
    frameEnergy[t] = e;
    silent[t] = isSilentFrame(frameRmsFromPower(P, t * bins, bins, nFft)) ? 1 : 0;
    if (!silent[t]) activeFrames++;
  }

  const red = new Float32Array(n);
  const moduleSums: Record<string, number> = {};
  const add = (key: string, idx: number, db: number) => {
    if (db <= 0) return;
    red[idx] += db;
    moduleSums[key] = (moduleSums[key] ?? 0) + db;
  };

  // ---- Broadband hiss: smoothed Wiener filter against the minimum-statistics noise floor ----
  const sHiss = strengthOf(fixes, "hiss");
  if (sHiss > 0) {
    const alpha = 0.5 + 2.5 * sHiss;
    const maxRed = 6 + 12 * sHiss;
    const wf = new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      const f = freqs[k];
      wf[k] = f <= 300 ? 0.25 : f >= 4000 ? 1 : 0.25 + 0.75 * (Math.log(f / 300) / Math.log(4000 / 300));
    }
    const frameRed = new Float32Array(bins);
    for (let t = 0; t < frames; t++) {
      if (silent[t]) continue;
      const prev = Math.max(0, t - 1) * bins, cur = t * bins, next = Math.min(frames - 1, t + 1) * bins;
      for (let k = 0; k < bins; k++) {
        const psm = (P[prev + k] + 2 * P[cur + k] + P[next + k]) / 4;
        const g = psm / (psm + alpha * wf[k] * analysis.noiseFloor[k] + 1e-20);
        frameRed[k] = Math.min(maxRed, -20 * Math.log10(Math.max(g, 1e-6)));
      }
      // Frequency smoothing reduces "musical noise" from isolated bin decisions.
      for (let k = 0; k < bins; k++) {
        const a = frameRed[Math.max(0, k - 1)], b = frameRed[k], c = frameRed[Math.min(bins - 1, k + 1)];
        add("hiss", cur + k, (a + 2 * b + c) / 4);
      }
    }
  }

  // ---- Fixed tones & metallic ringing ----
  const sTone = strengthOf(fixes, "fixed_tones");
  if (sTone > 0) {
    // (a) Global persistent tonal peaks: remove only the excess above the local spectral envelope.
    const binHz = freqs[1];
    const halfWidth = Math.max(1, Math.round(Math.max(50, 1.5 * binHz) / binHz));
    const maxRedTone = 6 + 18 * sTone;
    const excessScale = 0.5 + 0.5 * sTone;
    for (const peak of analysis.tonalPeaks) {
      const kc = Math.round(peak.freq / binHz);
      const k0 = Math.max(1, kc - halfWidth), k1 = Math.min(bins - 2, kc + halfWidth);
      for (let t = 0; t < frames; t++) {
        if (silent[t]) continue;
        const o = t * bins;
        let env = 0, cnt = 0;
        for (let d = 1; d <= 8; d++) {
          const a = k0 - d, b = k1 + d;
          if (a >= 0) { env += P[o + a]; cnt++; }
          if (b < bins) { env += P[o + b]; cnt++; }
        }
        env = cnt ? env / cnt : 0;
        for (let k = k0; k <= k1; k++) {
          const excess = toDb(P[o + k]) - toDb(env * 1.4);
          if (excess > 0) add("fixed_tones", o + k, Math.min(maxRedTone, excess * excessScale));
        }
      }
    }

    // (b) Dynamic resonance suppression: narrow peaks that stay well above the local
    // spectral envelope for several consecutive frames (slowly-decaying ringing).
    const [lo, hi] = mp.ringRange;
    const threshold = 10 - 4 * sTone;
    const ratio = 0.4 + 0.4 * sTone;
    const maxRed = 3 + 9 * sTone;
    const half = 8;
    const weight = new Float32Array(bins);
    for (let k = 0; k < bins; k++) weight[k] = bandWeight(freqs[k], lo, hi, 500);
    const hist = [new Float32Array(bins), new Float32Array(bins), new Float32Array(bins)];
    const dbFrame = new Float64Array(bins);
    const prefix = new Float64Array(bins + 1);
    for (let t = 0; t < frames; t++) {
      const o = t * bins;
      const excess = hist[t % 3];
      for (let k = 0; k < bins; k++) { dbFrame[k] = toDb(P[o + k]); prefix[k + 1] = prefix[k] + dbFrame[k]; }
      for (let k = 0; k < bins; k++) {
        if (weight[k] === 0) { excess[k] = 0; continue; }
        const a = Math.max(0, k - half), b = Math.min(bins, k + half + 1);
        const env = (prefix[b] - prefix[a]) / (b - a);
        excess[k] = P[o + k] > 4 * analysis.noiseFloor[k] ? dbFrame[k] - env : 0;
      }
      if (t < 2 || silent[t]) continue;
      for (let k = 0; k < bins; k++) {
        if (weight[k] === 0) continue;
        const sustained = Math.min(hist[0][k], hist[1][k], hist[2][k]);
        if (sustained > threshold) add("resonance", o + k, Math.min(maxRed, (sustained - threshold) * ratio) * weight[k]);
      }
    }
  }

  // ---- Sibilance (de-essing): frame-level detection on the band/full energy ratio ----
  const sSib = strengthOf(fixes, "sibilance");
  let sibilanceDb: Float32Array = new Float32Array(frames);
  let sibilantFrames = 0;
  if (sSib > 0) {
    if (ctx.sharedSibilanceDb && ctx.sharedSibilanceDb.length === frames) {
      sibilanceDb = ctx.sharedSibilanceDb;
    } else {
      const { sibMean, sibStd } = analysis;
      const thr = sibMean + (2 - 0.8 * sSib) * sibStd;
      const maxRed = 4 + 10 * sSib;
      const target = new Float32Array(frames);
      for (let t = 0; t < frames; t++) {
        if (silent[t] || sibStd <= 0) continue;
        const o = t * bins;
        let band = 0;
        for (let k = 0; k < bins; k++) if (freqs[k] >= mp.sibBand[0] && freqs[k] <= mp.sibBand[1]) band += P[o + k];
        const r = band / (frameEnergy[t] + 1e-20);
        if (r > thr) target[t] = Math.min(maxRed, (3 + (3 * (r - thr)) / sibStd) * (0.4 + 0.6 * sSib));
      }
      // Fast attack with one-frame look-ahead, smooth release to avoid zipper noise.
      let prev = 0;
      for (let t = 0; t < frames; t++) {
        const look = t + 1 < frames ? 0.5 * target[t + 1] : 0;
        prev = Math.max(target[t], look, prev * 0.65);
        sibilanceDb[t] = prev;
      }
    }
    const w = new Float32Array(bins);
    for (let k = 0; k < bins; k++) w[k] = bandWeight(freqs[k], mp.sibBand[0], mp.sibBand[1], 700);
    for (let t = 0; t < frames; t++) {
      if (sibilanceDb[t] <= 0.05) continue;
      if (sibilanceDb[t] >= 1) sibilantFrames++;
      const o = t * bins;
      for (let k = 0; k < bins; k++) if (w[k] > 0) add("sibilance", o + k, sibilanceDb[t] * w[k]);
    }
  }

  // ---- Vocal grain: pull rough, spiky time-frequency fluctuations toward a smoothed envelope ----
  const sGrain = strengthOf(fixes, "vocal_grain");
  if (sGrain > 0) {
    const [lo, hi] = mp.grainBand;
    const w = new Float32Array(bins);
    for (let k = 0; k < bins; k++) w[k] = bandWeight(freqs[k], lo, hi, 500);
    const maxRed = 3 + 6 * sGrain;
    for (let t = 0; t < frames; t++) {
      if (silent[t]) continue;
      // Protect transients: an onset is a >6 dB broadband jump from the previous frame.
      const onset = (t > 0 && frameEnergy[t] > 4 * frameEnergy[t - 1]) || (t > 1 && frameEnergy[t - 1] > 4 * frameEnergy[t - 2]);
      const protect = onset ? 0.2 : 1;
      const t0 = Math.max(0, t - 2), t1 = Math.min(frames - 1, t + 2);
      const o = t * bins;
      for (let k = 1; k < bins - 1; k++) {
        if (w[k] === 0) continue;
        let sm = 0, cnt = 0;
        for (let tt = t0; tt <= t1; tt++) {
          const oo = tt * bins;
          sm += P[oo + k - 1] + P[oo + k] + P[oo + k + 1];
          cnt += 3;
        }
        sm /= cnt;
        if (P[o + k] <= sm) continue;
        const a = 0.8 * sGrain * w[k] * protect;
        add("vocal_grain", o + k, Math.min(maxRed, a * (toDb(P[o + k]) - toDb(sm))));
      }
    }
  }

  // ---- Harsh highs: dynamic high-shelf driven by HF/mid balance vs the track median ----
  const sHarsh = strengthOf(fixes, "harshness");
  if (sHarsh > 0) {
    const cutoff = mp.harshCutoff;
    const w = new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      const f = freqs[k];
      w[k] = f >= cutoff ? 1 : f <= cutoff / 1.5 ? 0 : 0.5 - 0.5 * Math.cos((Math.PI * (f - cutoff / 1.5)) / (cutoff - cutoff / 1.5));
    }
    const margin = 4 - 3 * sHarsh;
    const maxRed = 3 + 9 * sHarsh;
    const staticDb = mp.staticShelfDb * sHarsh;
    let prev = 0;
    for (let t = 0; t < frames; t++) {
      const o = t * bins;
      let high = 0, mid = 0;
      for (let k = 0; k < bins; k++) {
        const f = freqs[k];
        if (f >= cutoff && f <= 16000) high += P[o + k];
        else if (f >= 1000 && f <= 4000) mid += P[o + k];
      }
      const excess = silent[t] ? 0 : toDb(high) - toDb(mid) - (analysis.harshMedianDb + margin);
      const target = Math.min(maxRed, Math.max(0, excess * 0.7 * (0.5 + 0.5 * sHarsh)));
      prev = Math.max(target, prev * 0.8);
      const total = prev + staticDb;
      if (total <= 0) continue;
      for (let k = 0; k < bins; k++) if (w[k] > 0) add("harshness", o + k, total * w[k]);
    }
  }

  const gain = new Float32Array(n);
  for (let i = 0; i < n; i++) gain[i] = Math.pow(10, -Math.min(MAX_TOTAL_REDUCTION_DB, red[i]) / 20);

  const denom = Math.max(1, activeFrames * bins);
  const moduleMeanReductionDb: Record<string, number> = {};
  for (const [k, v] of Object.entries(moduleSums)) moduleMeanReductionDb[k] = v / denom;

  return { gain, sibilanceDb, stats: { sibilantFrames, activeFrames, moduleMeanReductionDb } };
}

/** Mean 2–16 kHz energy over active frames — used for section-adaptive intensity. */
export function segmentHfEnergy(spec: Spectrogram, freqs: Float64Array): number {
  const { frames, bins, nFft } = spec;
  let sum = 0, cnt = 0;
  const p = new Float32Array(bins);
  for (let t = 0; t < frames; t++) {
    const o = t * bins;
    let hf = 0;
    for (let k = 0; k < bins; k++) {
      p[k] = spec.re[o + k] ** 2 + spec.im[o + k] ** 2;
      if (freqs[k] >= 2000 && freqs[k] <= 16000) hf += p[k];
    }
    if (isSilentFrame(frameRmsFromPower(p, 0, bins, nFft))) continue;
    sum += hf; cnt++;
  }
  return cnt ? sum / cnt : 0;
}
