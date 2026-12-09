export type Mode = "bright" | "deep";
export type Preset = "standard" | "intensive" | "gentle" | "ring_control" | "vocals_only";
export type FixKey = "fixed_tones" | "sibilance" | "vocal_grain" | "hiss" | "harshness";

export interface FixSetting {
  enabled: boolean;
  strength: number;
}

export type TargetedFixes = Record<FixKey, FixSetting>;

export interface ProcessSettings {
  mode: Mode;
  preset: Preset;
  targeted_fixes: TargetedFixes;
  /** Global blend between original (0) and fully processed (1). */
  strength: number;
  /** Per-segment (intro/verse/chorus) adaptive intensity. */
  section_adaptive: boolean;
}

export const MODES: { id: Mode; label: string; description: string }[] = [
  { id: "bright", label: "Bright", description: "Preserves air and top-end sparkle; targets narrower high bands." },
  { id: "deep", label: "Deep", description: "Smoother, warmer result; wider bands and gentle high-shelf taming." },
];

export const FIXES: { id: FixKey; label: string; description: string }[] = [
  { id: "fixed_tones", label: "De-ring / Tones", description: "Metallic ringing, resonances and fixed-frequency whistles (2–10 kHz)." },
  { id: "sibilance", label: "De-ess", description: "Harsh S / SH / T consonant bursts (4–10 kHz)." },
  { id: "vocal_grain", label: "De-grain", description: "Synthetic grainy texture riding on the voice (1–8 kHz)." },
  { id: "hiss", label: "De-hiss", description: "Broadband hiss / noise floor via smoothed Wiener filtering." },
  { id: "harshness", label: "Tame highs", description: "Excessive harsh energy concentration (6–16 kHz)." },
];

const p = (t: number, s: number, g: number, h: number, x: number): TargetedFixes => ({
  fixed_tones: { enabled: t > 0, strength: t },
  sibilance: { enabled: s > 0, strength: s },
  vocal_grain: { enabled: g > 0, strength: g },
  hiss: { enabled: h > 0, strength: h },
  harshness: { enabled: x > 0, strength: x },
});

export const PRESETS: Record<Preset, { label: string; description: string; fixes: TargetedFixes }> = {
  standard: { label: "Standard", description: "Balanced cleanup for most AI-generated tracks.", fixes: p(0.5, 0.5, 0.4, 0.4, 0.4) },
  intensive: { label: "Intensive", description: "Aggressive cleanup for heavily artifacted audio.", fixes: p(0.8, 0.75, 0.7, 0.7, 0.7) },
  gentle: { label: "Gentle", description: "Light touch, maximum transparency.", fixes: p(0.3, 0.3, 0.2, 0.25, 0.2) },
  ring_control: { label: "Ring Control", description: "Focus on metallic ringing and whistles.", fixes: p(0.9, 0.2, 0.3, 0.2, 0.3) },
  vocals_only: { label: "Vocals Only", description: "Processes the centre (mid) channel only, where vocals live.", fixes: p(0.5, 0.7, 0.6, 0.3, 0.4) },
};

export const FIX_KEYS = FIXES.map((f) => f.id);
export const PRESET_KEYS = Object.keys(PRESETS) as Preset[];

const clamp01 = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : d);

export class SettingsError extends Error {}

/** Validates an untrusted request body and resolves preset defaults + targeted overrides. */
export function resolveSettings(body: Record<string, unknown>): ProcessSettings {
  const mode = body.mode ?? "bright";
  if (mode !== "bright" && mode !== "deep") throw new SettingsError(`Invalid mode "${String(mode)}"`);
  const preset = (body.preset ?? "standard") as Preset;
  if (!PRESET_KEYS.includes(preset)) throw new SettingsError(`Invalid preset "${String(preset)}"`);

  const fixes = structuredClone(PRESETS[preset].fixes);
  const overrides = body.targeted_fixes;
  if (overrides !== undefined && overrides !== null) {
    if (typeof overrides !== "object") throw new SettingsError("targeted_fixes must be an object");
    for (const [key, val] of Object.entries(overrides as Record<string, unknown>)) {
      if (!FIX_KEYS.includes(key as FixKey)) throw new SettingsError(`Unknown targeted fix "${key}"`);
      if (!val || typeof val !== "object") throw new SettingsError(`targeted_fixes.${key} must be an object`);
      const v = val as Record<string, unknown>;
      const cur = fixes[key as FixKey];
      fixes[key as FixKey] = {
        enabled: typeof v.enabled === "boolean" ? v.enabled : cur.enabled,
        strength: clamp01(v.strength, cur.strength),
      };
    }
  }
  return {
    mode,
    preset,
    targeted_fixes: fixes,
    strength: clamp01(body.strength, 1),
    section_adaptive: typeof body.section_adaptive === "boolean" ? body.section_adaptive : true,
  };
}
