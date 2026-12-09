"use client";

import type { ProcessingMetadata } from "@/lib/dsp/pipeline";
import { FIXES } from "@/lib/settings";

const MODULE_LABELS: Record<string, string> = {
  hiss: "De-hiss",
  fixed_tones: "Tonal peaks",
  resonance: "Resonance / ringing",
  sibilance: "De-ess",
  vocal_grain: "De-grain",
  harshness: "Tame highs",
};

export default function ResultsInfo({ meta }: { meta: ProcessingMetadata }) {
  const { detections, qa, segments, settings_used: s } = meta;
  const reductions = Object.entries(detections.mean_reduction_db).sort((a, b) => b[1] - a[1]);
  const maxRed = Math.max(0.01, ...reductions.map(([, v]) => v));

  return (
    <div className="panel info">
      <h2>Analysis &amp; quality check</h2>
      <div className={`qa ${qa.likely_overprocessed ? "bad" : "good"}`}>
        <strong>{qa.likely_overprocessed ? "⚠ Possible over-processing" : "✓ Removed signal is noise-like"}</strong>
        <div className="small">
          Difference flatness {qa.difference_flatness.toFixed(3)} (original {qa.original_flatness.toFixed(3)}) · removed energy{" "}
          {qa.removed_energy_db <= -998 ? "—" : `${qa.removed_energy_db.toFixed(1)} dB`}
        </div>
        {qa.warnings.map((w) => <div key={w} className="small">• {w}</div>)}
      </div>

      <div className="info-grid">
        <div>
          <h3>Average reduction by module</h3>
          {reductions.length === 0 && <div className="muted small">No reduction applied.</div>}
          {reductions.map(([k, v]) => (
            <div key={k} className="bar-row small">
              <span>{MODULE_LABELS[k] ?? k}</span>
              <div className="bar"><div style={{ width: `${(v / maxRed) * 100}%` }} /></div>
              <span className="value">{v.toFixed(2)} dB</span>
            </div>
          ))}
        </div>
        <div>
          <h3>Detections</h3>
          <div className="small">Sibilant frames: <strong>{detections.sibilant_frame_percent}%</strong></div>
          <div className="small">
            Fixed tones / whistles:{" "}
            {detections.tonal_peaks.length === 0 ? <span className="muted">none</span> : detections.tonal_peaks.map((p) => (
              <span key={p.freq_hz} className="chip" title={`prominence ${p.prominence_db} dB, persistence ${Math.round(p.persistence * 100)}%`}>
                {(p.freq_hz / 1000).toFixed(2)} kHz
              </span>
            ))}
          </div>
          <div className="small">Stereo side channel processed: {detections.side_channel_processed ? "yes" : "no"}</div>
          {segments.length > 1 && (
            <>
              <h3>Section intensity</h3>
              <div className="segments" title="Per-section adaptive intensity (taller = stronger cleanup)">
                {segments.map((g) => (
                  <div key={g.start_sec} style={{ height: `${((g.intensity - 0.7) / 0.6) * 100}%` }} title={`${g.start_sec.toFixed(0)}–${g.end_sec.toFixed(0)} s: ×${g.intensity.toFixed(2)}`} />
                ))}
              </div>
            </>
          )}
        </div>
        <div>
          <h3>Processing</h3>
          <div className="small">Model: {meta.model_version}</div>
          <div className="small">Time: {(meta.processing_time_ms / 1000).toFixed(2)} s for {meta.duration_sec.toFixed(1)} s audio</div>
          <div className="small">Format: {meta.sample_rate} Hz · {meta.channels === 1 ? "mono" : "stereo"}</div>
          <div className="small">Mode: {s.mode} · preset: {s.preset} · blend {Math.round(s.strength * 100)}%</div>
          <div className="small muted">
            {FIXES.map((f) => `${f.label} ${s.targeted_fixes[f.id].enabled ? Math.round(s.targeted_fixes[f.id].strength * 100) + "%" : "off"}`).join(" · ")}
          </div>
        </div>
      </div>
    </div>
  );
}
