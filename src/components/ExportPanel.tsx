"use client";

import { useState } from "react";
import type { BitDepth } from "@/lib/dsp/wav";

const KINDS = [
  { id: "cleaned", label: "Cleaned" },
  { id: "difference", label: "Difference (removed)" },
  { id: "original", label: "Original" },
] as const;

interface Props {
  isPreview: boolean;
  disabled?: boolean;
  onExport: (kind: typeof KINDS[number]["id"], bitDepth: BitDepth, sampleRate: number) => Promise<void>;
}

export default function ExportPanel({ isPreview, disabled, onExport }: Props) {
  const [kind, setKind] = useState<(typeof KINDS)[number]["id"]>("cleaned");
  const [bitDepth, setBitDepth] = useState<BitDepth>(24);
  const [sampleRate, setSampleRate] = useState(44100);
  const [exporting, setExporting] = useState(false);

  const download = async () => {
    setExporting(true);
    try { await onExport(kind, bitDepth, sampleRate); }
    finally { setExporting(false); }
  };

  return (
    <div className="panel">
      <h2>Export</h2>
      {isPreview && <p className="warn small">This is a preview clip. Run “Process full track” to export the whole file.</p>}
      <div className="export-grid">
        <label>File
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </label>
        <label>Bit depth
          <select value={bitDepth} onChange={(e) => setBitDepth(Number(e.target.value) as BitDepth)}>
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
        <button className="button primary" disabled={disabled || exporting} onClick={() => void download()}>{exporting ? "Preparing WAV…" : "Download WAV"}</button>
      </div>
    </div>
  );
}
