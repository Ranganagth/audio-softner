"use client";

import { useEffect, useMemo, useRef, useState } from "react";

interface Props {
  buffer: AudioBuffer | null;
  label: string;
  color: string;
  /** Playhead position 0..1, or null to hide. */
  position?: number | null;
  active?: boolean;
  autoScale?: boolean;
  height?: number;
  /** Optional highlighted region (fractions 0..1), e.g. preview window. */
  region?: [number, number] | null;
  onSeek?: (fraction: number) => void;
  onSelect?: () => void;
}

function computePeaks(buffer: AudioBuffer, columns: number) {
  const n = buffer.length;
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const mins = new Float32Array(columns), maxs = new Float32Array(columns);
  const per = n / columns;
  let peak = 0;
  for (let x = 0; x < columns; x++) {
    const s = Math.floor(x * per), e = Math.max(s + 1, Math.floor((x + 1) * per));
    let lo = 1, hi = -1;
    const step = Math.max(1, Math.floor((e - s) / 400));
    for (let i = s; i < e && i < n; i += step) {
      for (const ch of chans) { const v = ch[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (lo > hi) { lo = 0; hi = 0; }
    mins[x] = lo; maxs[x] = hi;
    peak = Math.max(peak, Math.abs(lo), Math.abs(hi));
  }
  return { mins, maxs, peak };
}

export default function Waveform({ buffer, label, color, position = null, active, autoScale, height = 96, region, onSeek, onSelect }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const peaks = useMemo(() => (buffer && width > 0 ? computePeaks(buffer, width) : null), [buffer, width]);
  const scale = autoScale && peaks && peaks.peak > 0 ? Math.min(50, 0.95 / peaks.peak) : 1;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !width) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const g = canvas.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = "rgba(255,255,255,0.06)";
    g.fillRect(0, height / 2, width, 1);
    if (!peaks) return;
    const mid = height / 2;
    g.fillStyle = color;
    for (let x = 0; x < width; x++) {
      const top = mid - Math.min(1, peaks.maxs[x] * scale) * mid;
      const bot = mid - Math.max(-1, peaks.mins[x] * scale) * mid;
      g.fillRect(x, top, 1, Math.max(1, bot - top));
    }
  }, [peaks, width, height, color, scale]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    onSelect?.();
    onSeek?.(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
  };

  return (
    <div className={`waveform ${active ? "active" : ""}`}>
      <div className="waveform-label">
        <span className="dot" style={{ background: color }} />
        {label}
        {autoScale && scale > 1.05 && <span className="muted"> · display ×{scale.toFixed(1)}</span>}
      </div>
      <div ref={wrapRef} className="waveform-canvas" style={{ height }} onClick={handleClick}>
        <canvas ref={canvasRef} style={{ width: "100%", height }} />
        {region && (
          <div className="waveform-region" style={{ left: `${region[0] * 100}%`, width: `${(region[1] - region[0]) * 100}%` }} />
        )}
        {position !== null && <div className="playhead" style={{ left: `${position * 100}%` }} />}
        {!buffer && <div className="waveform-empty">No audio</div>}
      </div>
    </div>
  );
}
