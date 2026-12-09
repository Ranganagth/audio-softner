import type { FixKey, ProcessSettings, TargetedFixes } from "../settings";
import { type ChannelAnalysis, HOP, N_FFT, analyzeChannel, spectralFlatness, type TonalPeak } from "./analysis";
import { type AudioData, clippedSampleCount, fromMidSide, peakOf, rms, toMidSide } from "./audio";
import { computeMask, segmentHfEnergy } from "./modules";
import { resample } from "./resample";
import { applyGain, blendMask, fftFrequencies, istft, stft } from "./stft";

export const MODEL_VERSION = "dsp-rules-1.0.0";
export const TARGET_SR = 44100;
const NORMALIZE_PEAK = 0.95;
const SEGMENT_SEC = 8;
const OVERLAP_SEC = 1;

export type ProgressFn = (progress: number, stage: string) => void;

export interface SegmentInfo {
  start_sec: number;
  end_sec: number;
  intensity: number;
}

export interface QaReport {
  difference_flatness: number;
  original_flatness: number;
  removed_energy_db: number;
  likely_overprocessed: boolean;
  warnings: string[];
}

export interface ProcessingMetadata {
  model_version: string;
  duration_sec: number;
  sample_rate: number;
  channels: number;
  processing_time_ms: number;
  settings_used: ProcessSettings;
  detections: {
    tonal_peaks: { freq_hz: number; prominence_db: number; persistence: number }[];
    sibilant_frame_percent: number;
    mean_reduction_db: Record<string, number>;
    side_channel_processed: boolean;
  };
  segments: SegmentInfo[];
  qa: QaReport;
}

export interface PipelineResult {
  original: AudioData;
  cleaned: AudioData;
  difference: AudioData;
  metadata: ProcessingMetadata;
}

const yieldToEventLoop = () => new Promise<void>((r) => setTimeout(r, 0));

/** Splits [0, n) into overlapping segments; the final segment absorbs the remainder. */
export function computeSegments(n: number, segLen: number, overlap: number): { start: number; end: number }[] {
  if (n <= segLen) return [{ start: 0, end: n }];
  const hop = segLen - overlap;
  const segs: { start: number; end: number }[] = [];
  let start = 0;
  while (start + segLen < n) {
    segs.push({ start, end: start + segLen });
    start += hop;
  }
  segs.push({ start, end: n });
  return segs;
}

/**
 * Processes `x` segment-by-segment and recombines with complementary linear crossfades
 * so the overlapping regions sum to unity gain (no clicks at boundaries).
 */
export async function processSegmented(
  x: Float32Array,
  sr: number,
  processSegment: (seg: Float32Array, index: number) => Float32Array,
  onSegmentDone?: (index: number, total: number) => void,
): Promise<Float32Array> {
  const segs = computeSegments(x.length, Math.round(SEGMENT_SEC * sr), Math.round(OVERLAP_SEC * sr));
  const out = new Float32Array(x.length);
  for (let i = 0; i < segs.length; i++) {
    const { start, end } = segs[i];
    const y = processSegment(x.subarray(start, end), i);
    const fadeIn = i > 0 ? segs[i - 1].end - start : 0;
    const fadeOut = i < segs.length - 1 ? end - segs[i + 1].start : 0;
    const len = end - start;
    for (let j = 0; j < len; j++) {
      let w = 1;
      if (j < fadeIn) w = Math.min(w, (j + 0.5) / fadeIn);
      if (j >= len - fadeOut) w = Math.min(w, (len - j - 0.5) / fadeOut);
      out[start + j] += y[j] * w;
    }
    onSegmentDone?.(i, segs.length);
    await yieldToEventLoop();
  }
  return out;
}

function scaleFixes(fixes: TargetedFixes, factor: number): TargetedFixes {
  const out = {} as TargetedFixes;
  for (const [k, v] of Object.entries(fixes) as [FixKey, TargetedFixes[FixKey]][]) {
    out[k] = { enabled: v.enabled, strength: Math.min(1, Math.max(0, v.strength * factor)) };
  }
  return out;
}

/** Brings any input to the processing format: TARGET_SR, 1–2 channels. */
export function preprocess(input: AudioData): AudioData {
  let channels = input.channels;
  if (channels.length > 2) {
    // Downmix surround/multichannel to stereo: odd-indexed channels → right, even → left.
    const n = channels[0].length;
    const l = new Float32Array(n), r = new Float32Array(n);
    channels.forEach((c, i) => { const dst = i % 2 === 0 ? l : r; for (let j = 0; j < n; j++) dst[j] += c[j]; });
    const g = 2 / channels.length;
    for (let j = 0; j < n; j++) { l[j] *= g; r[j] *= g; }
    channels = [l, r];
  }
  if (input.sampleRate !== TARGET_SR) channels = channels.map((c) => resample(c, input.sampleRate, TARGET_SR));
  return { sampleRate: TARGET_SR, channels };
}

export async function runPipeline(input: AudioData, settings: ProcessSettings, onProgress: ProgressFn = () => {}): Promise<PipelineResult> {
  const t0 = Date.now();
  onProgress(2, "preprocessing");
  const original = preprocess(input);
  const sr = original.sampleRate;
  const isMono = original.channels.length === 1;
  const left = original.channels[0];
  const right = isMono ? original.channels[0] : original.channels[1];
  const n = left.length;
  const warnings: string[] = [];

  const peak = peakOf(original.channels);
  const clipped = clippedSampleCount(original.channels);
  if (clipped > 0) warnings.push(`Input contains ${clipped} clipped samples; clipping distortion cannot be fully removed.`);
  if (n < sr) warnings.push("Very short clip (< 1 s): statistics-based detection is less reliable.");

  const baseMeta = {
    model_version: MODEL_VERSION,
    duration_sec: n / sr,
    sample_rate: sr,
    channels: original.channels.length,
    settings_used: settings,
  };

  if (peak === 0) {
    warnings.push("Input is digital silence; nothing to process.");
    const zeros = original.channels.map((c) => new Float32Array(c.length));
    return {
      original,
      cleaned: { sampleRate: sr, channels: original.channels.map((c) => c.slice()) },
      difference: { sampleRate: sr, channels: zeros },
      metadata: {
        ...baseMeta,
        processing_time_ms: Date.now() - t0,
        detections: { tonal_peaks: [], sibilant_frame_percent: 0, mean_reduction_db: {}, side_channel_processed: false },
        segments: [],
        qa: { difference_flatness: 1, original_flatness: 0, removed_energy_db: -999, likely_overprocessed: false, warnings },
      },
    };
  }

  // Peak-normalize for processing (thresholds assume a consistent level), restore afterwards.
  const g = NORMALIZE_PEAK / peak;
  const normL = left.map((v) => v * g);
  const normR = isMono ? normL : right.map((v) => v * g);
  const [mid, side] = toMidSide(normL, normR);

  const vocalsOnly = settings.preset === "vocals_only";
  const sideRms = rms(side), midRms = rms(mid);
  const processSide = !isMono && !vocalsOnly && sideRms > 1e-4 * Math.max(midRms, 1e-9);

  onProgress(5, "analyzing");
  const toneStrength = settings.targeted_fixes.fixed_tones.enabled ? settings.targeted_fixes.fixed_tones.strength : 0;
  const midAnalysis = await analyzeChannel(mid, sr, settings.mode, toneStrength);
  await yieldToEventLoop();
  onProgress(12, "analyzing");
  const sideAnalysis: ChannelAnalysis | null = processSide ? await analyzeChannel(side, sr, settings.mode, toneStrength) : null;
  await yieldToEventLoop();
  onProgress(20, "processing");

  const freqs = fftFrequencies(sr, N_FFT);
  const segments: SegmentInfo[] = [];
  const reductionSums: Record<string, number> = {};
  let sibilant = 0, active = 0;
  const sibilanceBySegment = new Map<number, Float32Array>();
  const segLen = Math.round(SEGMENT_SEC * sr);
  const segBounds = computeSegments(n, segLen, Math.round(OVERLAP_SEC * sr));
  const totalPasses = processSide ? 2 : 1;
  let pass = 0;

  const makeProcessor = (analysis: ChannelAnalysis, isMid: boolean) => (seg: Float32Array, index: number) => {
    const spec = stft(seg, N_FFT, HOP);
    let factor = 1;
    if (settings.section_adaptive && analysis.hfMeanEnergy > 0) {
      const ratio = segmentHfEnergy(spec, freqs) / analysis.hfMeanEnergy;
      factor = ratio > 0 ? Math.min(1.25, Math.max(0.75, Math.pow(ratio, 0.25))) : 0.75;
    }
    const { gain, sibilanceDb, stats } = computeMask(spec, {
      freqs,
      analysis,
      fixes: scaleFixes(settings.targeted_fixes, factor),
      mode: settings.mode,
      sharedSibilanceDb: isMid ? undefined : sibilanceBySegment.get(index),
    });
    if (isMid) {
      sibilanceBySegment.set(index, sibilanceDb);
      segments.push({ start_sec: segBounds[index].start / sr, end_sec: segBounds[index].end / sr, intensity: factor });
      sibilant += stats.sibilantFrames;
      active += stats.activeFrames;
      for (const [k, v] of Object.entries(stats.moduleMeanReductionDb)) {
        reductionSums[k] = (reductionSums[k] ?? 0) + v * stats.activeFrames;
      }
    }
    applyGain(spec, blendMask(gain, settings.strength));
    return istft(spec, seg.length);
  };

  const progressCb = (i: number, total: number) =>
    onProgress(20 + Math.round((70 * (pass * total + i + 1)) / (total * totalPasses)), "processing");

  const cleanMid = await processSegmented(mid, sr, makeProcessor(midAnalysis, true), progressCb);
  pass++;
  const cleanSide = processSide && sideAnalysis
    ? await processSegmented(side, sr, makeProcessor(sideAnalysis, false), progressCb)
    : side;

  onProgress(92, "reconstructing");
  const [cl, cr] = fromMidSide(cleanMid, cleanSide);
  const inv = 1 / g;
  for (let i = 0; i < n; i++) { cl[i] *= inv; cr[i] *= inv; }
  const cleanedChannels = isMono ? [cl] : [cl, cr];
  const diffChannels = original.channels.map((o, c) => {
    const d = new Float32Array(n);
    const cc = cleanedChannels[c];
    for (let i = 0; i < n; i++) d[i] = o[i] - cc[i];
    return d;
  });

  onProgress(95, "quality-check");
  const tonalFreqs = [...midAnalysis.tonalPeaks, ...(sideAnalysis?.tonalPeaks ?? [])].map((p) => p.freq);
  const qa = await qualityCheck(original, diffChannels, warnings, tonalFreqs);

  const tonal: TonalPeak[] = [...midAnalysis.tonalPeaks];
  const meanReduction: Record<string, number> = {};
  for (const [k, v] of Object.entries(reductionSums)) meanReduction[k] = Number((v / Math.max(1, active)).toFixed(3));

  return {
    original,
    cleaned: { sampleRate: sr, channels: cleanedChannels },
    difference: { sampleRate: sr, channels: diffChannels },
    metadata: {
      ...baseMeta,
      processing_time_ms: Date.now() - t0,
      detections: {
        tonal_peaks: tonal.map((p) => ({
          freq_hz: Math.round(p.freq),
          prominence_db: Number(p.prominenceDb.toFixed(1)),
          persistence: Number(p.persistence.toFixed(2)),
        })),
        sibilant_frame_percent: active ? Number(((100 * sibilant) / active).toFixed(2)) : 0,
        mean_reduction_db: meanReduction,
        side_channel_processed: processSide,
      },
      segments,
      qa,
    },
  };
}

/**
 * Over-processing heuristic: the removed (difference) signal should be noise-like (high
 * spectral flatness). If it is as tonal as the music itself, or removes a large share of the
 * energy, musical content is likely being damaged.
 */
export async function qualityCheck(original: AudioData, diff: Float32Array[], warnings: string[] = [], tonalFreqs: number[] = []): Promise<QaReport> {
  const sr = original.sampleRate;
  const monoOf = (chs: Float32Array[]) => {
    if (chs.length === 1) return chs[0];
    const m = new Float32Array(chs[0].length);
    for (let i = 0; i < m.length; i++) m[i] = (chs[0][i] + chs[1][i]) / 2;
    return m;
  };
  const o = monoOf(original.channels);
  const d = monoOf(diff);
  const eO = rms(o) ** 2, eD = rms(d) ** 2;
  const removedDb = eO > 0 && eD > 0 ? 10 * Math.log10(eD / eO) : -Infinity;
  const diffFlat = eD > 0 ? await spectralFlatness(d, sr, undefined, tonalFreqs) : 1;
  const origFlat = await spectralFlatness(o, sr, undefined, tonalFreqs);
  const tonalRemoval = diffFlat < 0.3 && diffFlat < 1.5 * origFlat;
  const heavyRemoval = removedDb > -6;
  const likely = tonalRemoval || heavyRemoval;
  if (tonalRemoval) warnings.push("Removed signal looks tonal/musical rather than noise-like — consider lowering strength.");
  if (heavyRemoval) warnings.push("More than 25% of the signal energy was removed — consider a gentler preset.");
  return {
    difference_flatness: Number(diffFlat.toFixed(4)),
    original_flatness: Number(origFlat.toFixed(4)),
    removed_energy_db: Number.isFinite(removedDb) ? Number(removedDb.toFixed(2)) : -999,
    likely_overprocessed: likely,
    warnings,
  };
}
