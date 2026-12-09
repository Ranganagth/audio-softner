import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { detectTonalPeaks } from "@/lib/dsp/analysis";
import { decodeAudio } from "@/lib/dsp/decode";
import { FFT } from "@/lib/dsp/fft";
import { computeSegments, processSegmented, runPipeline } from "@/lib/dsp/pipeline";
import { resample } from "@/lib/dsp/resample";
import { blendMask, istft, stft } from "@/lib/dsp/stft";
import { decodeWav, encodeWav } from "@/lib/dsp/wav";
import { resolveSettings } from "@/lib/settings";

const SR = 44100;

function rand(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
}

/** Amplitude of a sinusoid at `freq` via correlation (single-bin DFT). */
function toneAmp(x: Float32Array, freq: number, sr = SR): number {
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) {
    re += x[i] * Math.cos((2 * Math.PI * freq * i) / sr);
    im -= x[i] * Math.sin((2 * Math.PI * freq * i) / sr);
  }
  return (2 * Math.hypot(re, im)) / x.length;
}

/** Harmonic "music" with changing notes so nothing is perfectly stationary. */
function music(sec: number): Float32Array {
  const n = Math.round(sec * SR);
  const x = new Float32Array(n);
  const notes = [220, 247, 262, 294];
  for (let i = 0; i < n; i++) {
    const f0 = notes[Math.floor(i / (SR / 2)) % notes.length];
    const env = 0.6 + 0.4 * Math.sin((2 * Math.PI * i) / (SR / 2));
    let v = 0;
    for (let h = 1; h <= 4; h++) v += Math.sin((2 * Math.PI * f0 * h * i) / SR) / h;
    x[i] = 0.25 * env * v;
  }
  return x;
}

describe("FFT / STFT", () => {
  it("matches a naive DFT", () => {
    const n = 64;
    const r = rand(1);
    const xr = Float64Array.from({ length: n }, r);
    const re = xr.slice(), im = new Float64Array(n);
    new FFT(n).transform(re, im);
    for (let k = 0; k < n; k++) {
      let er = 0, ei = 0;
      for (let t = 0; t < n; t++) { er += xr[t] * Math.cos((2 * Math.PI * k * t) / n); ei -= xr[t] * Math.sin((2 * Math.PI * k * t) / n); }
      expect(re[k]).toBeCloseTo(er, 9);
      expect(im[k]).toBeCloseTo(ei, 9);
    }
  });

  it("round-trips STFT → iSTFT with negligible error (incl. odd lengths)", () => {
    for (const len of [1, 700, 44100 + 123]) {
      const r = rand(len);
      const x = Float32Array.from({ length: len }, r);
      const y = istft(stft(x, 2048, 512), len);
      let maxErr = 0;
      for (let i = 0; i < len; i++) maxErr = Math.max(maxErr, Math.abs(x[i] - y[i]));
      expect(maxErr).toBeLessThan(1e-5);
    }
  });

  it("blends masks toward unity with strength", () => {
    const m = Float32Array.from([0, 0.5, 1]);
    expect(Array.from(blendMask(m, 1))).toEqual([0, 0.5, 1]);
    expect(Array.from(blendMask(m, 0))).toEqual([1, 1, 1]);
    expect(Array.from(blendMask(m, 0.5))).toEqual([0.5, 0.75, 1]);
  });
});

describe("segmentation", () => {
  it("covers the whole signal and reconstructs it exactly with identity processing", async () => {
    const segs = computeSegments(20 * SR + 5, 8 * SR, SR);
    expect(segs[0].start).toBe(0);
    expect(segs.at(-1)!.end).toBe(20 * SR + 5);
    const x = Float32Array.from({ length: 20 * SR + 5 }, rand(3));
    const y = await processSegmented(x, SR, (s) => s.slice());
    let maxErr = 0;
    for (let i = 0; i < x.length; i++) maxErr = Math.max(maxErr, Math.abs(x[i] - y[i]));
    expect(maxErr).toBeLessThan(1e-6);
  });
});

describe("WAV codec & resampling", () => {
  it("round-trips float32 exactly and 16-bit within quantization error", () => {
    const ch = Float32Array.from({ length: 1000 }, rand(5));
    const f = decodeWav(encodeWav({ sampleRate: SR, channels: [ch, ch] }, 32));
    expect(f.channels.length).toBe(2);
    expect(Array.from(f.channels[1])).toEqual(Array.from(ch));
    const s = decodeWav(encodeWav({ sampleRate: SR, channels: [ch] }, 16));
    for (let i = 0; i < ch.length; i++) expect(Math.abs(s.channels[0][i] - ch[i])).toBeLessThan(3 / 32768);
    const p24 = decodeWav(encodeWav({ sampleRate: SR, channels: [ch] }, 24));
    for (let i = 0; i < ch.length; i++) expect(Math.abs(p24.channels[0][i] - ch[i])).toBeLessThan(1e-6);
  });

  it("rejects corrupted input", async () => {
    await expect(decodeAudio(new Uint8Array([1, 2, 3, 4, 5]))).rejects.toThrow(/Unsupported or corrupted/);
  });

  it("resamples a tone preserving its frequency and amplitude", () => {
    const x = Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48000));
    const y = resample(x, 48000, SR);
    expect(y.length).toBe(SR);
    expect(toneAmp(y.subarray(1000, SR - 1000), 1000)).toBeCloseTo(0.5, 2);
  });
});

describe("M4A decoding", () => {
  it.each(["aac", "alac"])("decodes a real %s M4A audio track", async (codec) => {
    const bytes = await readFile(path.join(process.cwd(), "tests", "fixtures", `tone-${codec}.m4a`));
    const { audio, format } = await decodeAudio(bytes);
    expect(format).toBe("m4a");
    expect(audio.sampleRate).toBe(48000);
    expect(audio.channels).toHaveLength(2);
    expect(audio.channels[0].length).toBeGreaterThanOrEqual(11000);
    expect(audio.channels[0].length).toBeLessThan(14000);
    expect(toneAmp(audio.channels[0], 1000, 48000)).toBeGreaterThan(0.08);
    expect(toneAmp(audio.channels[1], 2000, 48000)).toBeGreaterThan(0.08);
  });

  it("rejects a corrupt M4A container", async () => {
    const bytes = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    await expect(decodeAudio(bytes)).rejects.toThrow();
  });
});

describe("artifact suppression pipeline", () => {
  it("runs without Node's setImmediate in browser workers", async () => {
    vi.stubGlobal("setImmediate", undefined);
    try {
      const input = music(0.1);
      const result = await runPipeline({ sampleRate: SR, channels: [input] }, resolveSettings({ strength: 0 }));
      expect(result.cleaned.channels[0]).toHaveLength(input.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("detects and suppresses a fixed-frequency whistle while preserving the music", async () => {
    const m = music(6);
    const x = m.map((v, i) => v + 0.03 * Math.sin((2 * Math.PI * 6000 * i) / SR));
    expect((await detectTonalPeaks(x, SR)).some((p) => Math.abs(p.freq - 6000) < 20)).toBe(true);

    const settings = resolveSettings({ preset: "ring_control" });
    const { cleaned, metadata } = await runPipeline({ sampleRate: SR, channels: [x] }, settings);
    const y = cleaned.channels[0];
    expect(y.length).toBe(x.length);
    const whistleDrop = 20 * Math.log10(toneAmp(y, 6000) / toneAmp(x, 6000));
    expect(whistleDrop).toBeLessThan(-10);
    const fundamentalChange = 20 * Math.log10(toneAmp(y, 220) / toneAmp(x, 220));
    expect(Math.abs(fundamentalChange)).toBeLessThan(1);
    expect(metadata.detections.tonal_peaks.some((p) => Math.abs(p.freq_hz - 6000) < 20)).toBe(true);
    // Removing a detected whistle is intentional and must not be flagged as over-processing.
    expect(metadata.qa.likely_overprocessed).toBe(false);
  });

  it("reduces broadband hiss", async () => {
    const r = rand(9);
    const noise = Float32Array.from({ length: 4 * SR }, () => 0.02 * r());
    const x = music(4).map((v, i) => v + noise[i]);
    const settings = resolveSettings({ preset: "standard", targeted_fixes: { hiss: { enabled: true, strength: 0.8 } } });
    const { cleaned } = await runPipeline({ sampleRate: SR, channels: [x] }, settings);
    // Residual noise measured as energy outside the music's harmonic content (>5 kHz).
    const hfEnergy = (s: Float32Array) => {
      const spec = stft(s, 2048, 512);
      let e = 0;
      for (let t = 0; t < spec.frames; t++) for (let k = 233; k < spec.bins; k++) {
        const i = t * spec.bins + k; e += spec.re[i] ** 2 + spec.im[i] ** 2;
      }
      return e;
    };
    expect(10 * Math.log10(hfEnergy(cleaned.channels[0]) / hfEnergy(x))).toBeLessThan(-4);
    expect(Math.abs(20 * Math.log10(toneAmp(cleaned.channels[0], 220) / toneAmp(x, 220)))).toBeLessThan(1.5);
  });

  it("is transparent at strength 0", async () => {
    const x = music(2);
    const { cleaned } = await runPipeline({ sampleRate: SR, channels: [x, x] }, resolveSettings({ strength: 0 }));
    let maxErr = 0;
    for (let i = 0; i < x.length; i++) maxErr = Math.max(maxErr, Math.abs(cleaned.channels[0][i] - x[i]));
    expect(maxErr).toBeLessThan(1e-4);
  });

  it("handles silence, very short mono clips and other sample rates", async () => {
    const silent = await runPipeline({ sampleRate: SR, channels: [new Float32Array(SR)] }, resolveSettings({}));
    expect(silent.metadata.qa.warnings.join(" ")).toMatch(/silence/);
    expect(silent.cleaned.channels[0].every((v) => v === 0)).toBe(true);

    const short = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000));
    const res = await runPipeline({ sampleRate: 48000, channels: [short] }, resolveSettings({ preset: "intensive" }));
    expect(res.cleaned.channels.length).toBe(1);
    expect(res.cleaned.sampleRate).toBe(SR);
    expect(res.cleaned.channels[0].length).toBe(4410);
    expect(res.cleaned.channels[0].every(Number.isFinite)).toBe(true);
  });
});
