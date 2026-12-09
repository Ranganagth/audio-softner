"use client";

import { FIXES, MODES, PRESETS, PRESET_KEYS, type FixKey, type Mode, type Preset, type TargetedFixes } from "@/lib/settings";

export type SettingsTab = "preset" | "targeted";

export interface UiSettings {
  tab: SettingsTab;
  mode: Mode;
  preset: Preset;
  fixes: TargetedFixes;
  strength: number;
  sectionAdaptive: boolean;
}

interface Props {
  value: UiSettings;
  onChange: (v: UiSettings) => void;
  disabled?: boolean;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;

export default function SettingsPanel({ value, onChange, disabled }: Props) {
  const set = (patch: Partial<UiSettings>) => onChange({ ...value, ...patch });
  const setFix = (key: FixKey, patch: Partial<TargetedFixes[FixKey]>) =>
    set({ fixes: { ...value.fixes, [key]: { ...value.fixes[key], ...patch } } });

  return (
    <fieldset className="panel settings" disabled={disabled}>
      <div className="row space">
        <h2>Processing</h2>
        <div className="segmented" role="tablist">
          {MODES.map((m) => (
            <button key={m.id} type="button" title={m.description} className={value.mode === m.id ? "on" : ""} onClick={() => set({ mode: m.id })}>
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <p className="muted small">{MODES.find((m) => m.id === value.mode)?.description}</p>

      <div className="tabs">
        <button type="button" className={value.tab === "preset" ? "on" : ""} onClick={() => set({ tab: "preset" })}>Preset</button>
        <button
          type="button"
          className={value.tab === "targeted" ? "on" : ""}
          onClick={() => set({ tab: "targeted", fixes: value.tab === "preset" ? structuredClone(PRESETS[value.preset].fixes) : value.fixes })}
        >
          Targeted
        </button>
      </div>

      {value.tab === "preset" ? (
        <div className="preset-grid">
          {PRESET_KEYS.map((k) => (
            <button key={k} type="button" className={`preset ${value.preset === k ? "on" : ""}`} onClick={() => set({ preset: k })}>
              <strong>{PRESETS[k].label}</strong>
              <span className="muted small">{PRESETS[k].description}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="fixes">
          {FIXES.map((f) => (
            <div key={f.id} className={`fix ${value.fixes[f.id].enabled ? "" : "off"}`}>
              <label className="row">
                <input type="checkbox" checked={value.fixes[f.id].enabled} onChange={(e) => setFix(f.id, { enabled: e.target.checked })} />
                <strong>{f.label}</strong>
                <span className="grow" />
                <span className="value">{pct(value.fixes[f.id].strength)}</span>
              </label>
              <input
                type="range" min={0} max={1} step={0.05}
                value={value.fixes[f.id].strength}
                disabled={!value.fixes[f.id].enabled}
                onChange={(e) => setFix(f.id, { strength: Number(e.target.value) })}
                aria-label={`${f.label} strength`}
              />
              <div className="muted small">{f.description}</div>
            </div>
          ))}
        </div>
      )}

      <div className="fix">
        <label className="row">
          <strong>Overall strength (blend)</strong>
          <span className="grow" />
          <span className="value">{pct(value.strength)}</span>
        </label>
        <input type="range" min={0} max={1} step={0.05} value={value.strength} onChange={(e) => set({ strength: Number(e.target.value) })} aria-label="Overall strength" />
        <div className="muted small">0% = original, 100% = full suppression.</div>
      </div>
      <label className="row small">
        <input type="checkbox" checked={value.sectionAdaptive} onChange={(e) => set({ sectionAdaptive: e.target.checked })} />
        Section-adaptive processing (busier sections get stronger cleanup)
      </label>
    </fieldset>
  );
}
