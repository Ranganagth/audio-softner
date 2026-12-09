"use client";

import { useState } from "react";
import { withParams, type ResultsResponse } from "@/lib/client/api";

const KINDS = [
  { id: "cleaned", label: "Cleaned" },
  { id: "difference", label: "Difference (removed)" },
  { id: "original", label: "Original" },
] as const;

export default function ExportPanel({ results }: { results: ResultsResponse }) {
  const [kind, setKind] = useState<(typeof KINDS)[number]["id"]>("cleaned");
  const [bitDepth, setBitDepth] = useState(24);
  const [sampleRate, setSampleRate] = useState(44100);
  const base = { cleaned: results.cleaned_url, difference: results.difference_url, original: results.original_url }[kind];
  const href = withParams(base, { bitDepth, sampleRate, download: 1 });

  return (
    <div className="panel">
      <h2>Export</h2>
      {results.is_preview && <p className="warn small">This is a preview clip. Run “Process full track” to export the whole file.</p>}
      <div className="export-grid">
        <label>File
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </label>
        <label>Bit depth
          <select value={bitDepth} onChange={(e) => setBitDepth(Number(e.target.value))}>
            <option value={16}>16-bit PCM (dithered)</option>
            <option value={24}>24-bit PCM</option>
            <option value={32}>32-bit float</option>
          </select>
        </label>
        <label>Sample rate
          <select value={sampleRate} onChange={(e) => setSampleRate(Number(e.target.value))}>
            {[22050, 32000, 44100, 48000, 88200, 96000].map((sr) => <option key={sr} value={sr}>{(sr / 1000).toFixed(sr % 1000 ? 2 : 0)} kHz</option>)}
          </select>
        </label>
        <a className="button primary" href={href} download>Download WAV</a>
      </div>
    </div>
  );
}
