const HALF_TAPS = 16;
const TABLE_RES = 512;

let kernelTable: Float64Array | null = null;
/** Blackman-windowed sinc sampled on a fine grid: index = |x| * TABLE_RES for x in [0, HALF_TAPS]. */
function kernel(): Float64Array {
  if (kernelTable) return kernelTable;
  const n = HALF_TAPS * TABLE_RES + 2;
  kernelTable = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = i / TABLE_RES;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const r = x / HALF_TAPS;
    const win = r >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * r) + 0.08 * Math.cos(2 * Math.PI * r);
    kernelTable[i] = sinc * win;
  }
  return kernelTable;
}

/** Band-limited windowed-sinc resampler (anti-aliased when downsampling). */
export function resample(input: Float32Array, fromSr: number, toSr: number): Float32Array {
  if (fromSr === toSr) return input.slice();
  const ratio = toSr / fromSr;
  const cutoff = Math.min(1, ratio) * 0.97;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLen);
  const k = kernel();
  const span = HALF_TAPS / cutoff;
  const n = input.length;
  for (let i = 0; i < outLen; i++) {
    const t = i / ratio;
    const lo = Math.max(0, Math.ceil(t - span));
    const hi = Math.min(n - 1, Math.floor(t + span));
    let acc = 0;
    for (let j = lo; j <= hi; j++) {
      const x = Math.abs(t - j) * cutoff * TABLE_RES;
      const xi = x | 0;
      if (xi >= k.length - 1) continue;
      const frac = x - xi;
      acc += input[j] * (k[xi] + (k[xi + 1] - k[xi]) * frac);
    }
    out[i] = acc * cutoff;
  }
  return out;
}
