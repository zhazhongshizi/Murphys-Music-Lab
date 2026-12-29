import { APPEARANCE_MODE_OPTIONS } from "./appearanceModes";
import { parseLyricFontPreferences } from "./lyricFonts";
import { isValidMaterialId } from "./materials";
import { DEFAULT_MONET_STYLE, isValidMonetStyle } from "./monetEngine";
import { DEFAULT_PRESET_ID, isValidPresetId } from "./presets";
import type {
  AppearanceMode,
  AppearanceV1,
  Five,
  Hex,
  LyricColorSource,
  MaterialMotionMode,
  MaterialStrength,
  MonetStyle,
  PresetId,
  StageTonePreference,
  Stroke,
} from "./types";

export const APPEARANCE_STORAGE_KEY = "qqmusic_appearance_v1";

export const DEFAULT_MATERIAL_MOTION: MaterialMotionMode = "static";
export const DEFAULT_MATERIAL_SPEED = 1;
export const MIN_MATERIAL_SPEED = 0.25;
export const MAX_MATERIAL_SPEED = 2;
export const DEFAULT_MATERIAL_ENERGY = 0.62;

/**
 * Maps legacy discrete strength presets to continuous material density percent (0..100).
 * Chosen so `percent * 0.0025` reproduces exact historical static SVG opacities
 * (`subtle = 0.065`, `standard = 0.125`, `strong = 0.195`).
 */
export const STRENGTH_TO_OPACITY_PERCENT: Record<MaterialStrength, number> = Object.freeze({
  off: 0,
  subtle: 26,
  standard: 50,
  strong: 78,
});

export const DEFAULT_APPEARANCE_PREFERENCES: AppearanceV1 = Object.freeze({
  version: 1,
  mode: "native",
  fixedId: DEFAULT_PRESET_ID,
  stageTone: "auto",
  material: "preset",
  strength: "subtle",
  lyricSource: "theme",
  lyricId: DEFAULT_PRESET_ID,
  stageStroke: "existing",
  immersiveStroke: "existing",
});

const VALID_MODES = new Set(APPEARANCE_MODE_OPTIONS.map(({ id }) => id));

export function getMonetStyle(prefs: Pick<AppearanceV1, "monetStyle">): MonetStyle {
  return isValidMonetStyle(prefs.monetStyle) ? prefs.monetStyle : DEFAULT_MONET_STYLE;
}
const VALID_STAGE_TONES = new Set<StageTonePreference>(["auto", "light", "dark"]);
const VALID_STRENGTHS = new Set<MaterialStrength>(["off", "subtle", "standard", "strong"]);
const VALID_MATERIAL_MOTIONS = new Set<MaterialMotionMode>(["static", "flow", "reactive"]);
const VALID_LYRIC_SOURCES = new Set<LyricColorSource>(["theme", "cover", "fixed"]);
const VALID_STROKES = new Set<Stroke>(["existing", "solid", "line", "sweep", "wash"]);
const HEX_6_RE = /^#[0-9A-Fa-f]{6}$/;

function clampNumber(value: number, minVal: number, maxVal: number): number {
  return Math.max(minVal, Math.min(maxVal, value));
}

export function strengthFromOpacityPercent(percent: number): MaterialStrength {
  const clamped = clampNumber(Math.round(percent), 0, 100);
  if (clamped <= 0) return "off";
  if (clamped <= 36) return "subtle";
  if (clamped <= 64) return "standard";
  return "strong";
}

export function getMaterialMotion(prefs: Pick<AppearanceV1, "materialMotion">): MaterialMotionMode {
  return typeof prefs.materialMotion === "string" &&
    VALID_MATERIAL_MOTIONS.has(prefs.materialMotion as MaterialMotionMode)
    ? prefs.materialMotion
    : DEFAULT_MATERIAL_MOTION;
}

export function getMaterialSpeed(prefs: Pick<AppearanceV1, "materialSpeed">): number {
  if (typeof prefs.materialSpeed !== "number" || !Number.isFinite(prefs.materialSpeed)) {
    return DEFAULT_MATERIAL_SPEED;
  }
  return Math.round(clampNumber(prefs.materialSpeed, MIN_MATERIAL_SPEED, MAX_MATERIAL_SPEED) * 100) / 100;
}

export function getMaterialEnergy(prefs: Pick<AppearanceV1, "materialEnergy">): number {
  if (typeof prefs.materialEnergy !== "number" || !Number.isFinite(prefs.materialEnergy)) {
    return DEFAULT_MATERIAL_ENERGY;
  }
  return Math.round(clampNumber(prefs.materialEnergy, 0, 1) * 100) / 100;
}

export function getMaterialOpacityPercent(
  prefs: Pick<AppearanceV1, "strength" | "materialOpacity">,
): number {
  if (prefs.strength === "off") return 0;
  if (typeof prefs.materialOpacity === "number" && Number.isFinite(prefs.materialOpacity)) {
    return Math.round(clampNumber(prefs.materialOpacity, 0, 100));
  }
  return STRENGTH_TO_OPACITY_PERCENT[prefs.strength] ?? STRENGTH_TO_OPACITY_PERCENT.subtle;
}

function parseFrozenStops(value: unknown, fixedIdValid: boolean): Five | undefined {
  if (!fixedIdValid || !Array.isArray(value) || value.length !== 5) {
    return undefined;
  }
  const normalized: Hex[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !HEX_6_RE.test(item)) {
      return undefined;
    }
    normalized.push(item.toUpperCase() as Hex);
  }
  return normalized as unknown as Five;
}

export function parseAppearancePreferences(raw: unknown): AppearanceV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_APPEARANCE_PREFERENCES;
  }

  const record = raw as Record<string, unknown>;
  // Unknown versions safely fall back to defaults without overwriting storage.
  if (record.version !== 1) {
    return DEFAULT_APPEARANCE_PREFERENCES;
  }

  const mode: AppearanceMode =
    typeof record.mode === "string" && VALID_MODES.has(record.mode as AppearanceMode)
      ? (record.mode as AppearanceMode)
      : DEFAULT_APPEARANCE_PREFERENCES.mode;

  const monetStyle: MonetStyle | undefined = isValidMonetStyle(record.monetStyle)
    ? record.monetStyle
    : mode === "monet"
      ? DEFAULT_MONET_STYLE
      : undefined;

  const fixedId: PresetId = isValidPresetId(record.fixedId)
    ? record.fixedId
    : DEFAULT_APPEARANCE_PREFERENCES.fixedId;
  const frozenStops = parseFrozenStops(record.frozenStops, isValidPresetId(record.fixedId));

  const stageTone: StageTonePreference =
    typeof record.stageTone === "string" && VALID_STAGE_TONES.has(record.stageTone as StageTonePreference)
      ? (record.stageTone as StageTonePreference)
      : DEFAULT_APPEARANCE_PREFERENCES.stageTone;

  const material: AppearanceV1["material"] =
    record.material === "preset" || isValidMaterialId(record.material)
      ? record.material
      : DEFAULT_APPEARANCE_PREFERENCES.material;

  let strength: MaterialStrength =
    typeof record.strength === "string" && VALID_STRENGTHS.has(record.strength as MaterialStrength)
      ? (record.strength as MaterialStrength)
      : DEFAULT_APPEARANCE_PREFERENCES.strength;

  const rawMotion =
    typeof record.materialMotion === "string" &&
    VALID_MATERIAL_MOTIONS.has(record.materialMotion as MaterialMotionMode)
      ? (record.materialMotion as MaterialMotionMode)
      : DEFAULT_MATERIAL_MOTION;
  const materialMotion: MaterialMotionMode | undefined =
    rawMotion !== DEFAULT_MATERIAL_MOTION ? rawMotion : undefined;

  const rawSpeed =
    typeof record.materialSpeed === "number" && Number.isFinite(record.materialSpeed)
      ? Math.round(clampNumber(record.materialSpeed, MIN_MATERIAL_SPEED, MAX_MATERIAL_SPEED) * 100) / 100
      : DEFAULT_MATERIAL_SPEED;
  const materialSpeed: number | undefined =
    rawSpeed !== DEFAULT_MATERIAL_SPEED ? rawSpeed : undefined;

  const rawEnergy =
    typeof record.materialEnergy === "number" && Number.isFinite(record.materialEnergy)
      ? Math.round(clampNumber(record.materialEnergy, 0, 1) * 100) / 100
      : DEFAULT_MATERIAL_ENERGY;
  const materialEnergy: number | undefined =
    rawEnergy !== DEFAULT_MATERIAL_ENERGY ? rawEnergy : undefined;

  let materialOpacity: number | undefined;
  if (typeof record.materialOpacity === "number" && Number.isFinite(record.materialOpacity)) {
    const rounded = Math.round(clampNumber(record.materialOpacity, 0, 100));
    if (rounded === 0 || strength === "off") {
      strength = "off";
      materialOpacity = undefined;
    } else if (rounded !== STRENGTH_TO_OPACITY_PERCENT[strength]) {
      materialOpacity = rounded;
    }
  }

  const lyricSource: LyricColorSource =
    typeof record.lyricSource === "string" && VALID_LYRIC_SOURCES.has(record.lyricSource as LyricColorSource)
      ? (record.lyricSource as LyricColorSource)
      : DEFAULT_APPEARANCE_PREFERENCES.lyricSource;

  const lyricId = isValidPresetId(record.lyricId) ? record.lyricId : DEFAULT_APPEARANCE_PREFERENCES.lyricId;

  const stageStroke: Stroke =
    typeof record.stageStroke === "string" && VALID_STROKES.has(record.stageStroke as Stroke)
      ? (record.stageStroke as Stroke)
      : DEFAULT_APPEARANCE_PREFERENCES.stageStroke;

  const immersiveStroke: Stroke =
    typeof record.immersiveStroke === "string" && VALID_STROKES.has(record.immersiveStroke as Stroke)
      ? (record.immersiveStroke as Stroke)
      : DEFAULT_APPEARANCE_PREFERENCES.immersiveStroke;

  const lyricFonts = parseLyricFontPreferences(record.lyricFonts);

  return {
    version: 1,
    mode,
    ...(monetStyle ? { monetStyle } : {}),
    fixedId,
    ...(frozenStops ? { frozenStops } : {}),
    stageTone,
    material,
    strength,
    ...(materialMotion ? { materialMotion } : {}),
    ...(materialSpeed !== undefined ? { materialSpeed } : {}),
    ...(materialEnergy !== undefined ? { materialEnergy } : {}),
    ...(materialOpacity !== undefined ? { materialOpacity } : {}),
    lyricSource,
    lyricId,
    stageStroke,
    immersiveStroke,
    ...(lyricFonts ? { lyricFonts } : {}),
  };
}

export function readAppearancePreferences(): AppearanceV1 {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_APPEARANCE_PREFERENCES;
    }
    const stored = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!stored) return DEFAULT_APPEARANCE_PREFERENCES;
    return parseAppearancePreferences(JSON.parse(stored) as unknown);
  } catch {
    return DEFAULT_APPEARANCE_PREFERENCES;
  }
}

export function writeAppearancePreferences(prefs: AppearanceV1): { readonly ok: boolean } {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ok: false };
    }
    const normalized = parseAppearancePreferences(prefs);
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
