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
  MaterialStrength,
  MonetStyle,
  PresetId,
  StageTonePreference,
  Stroke,
} from "./types";

export const APPEARANCE_STORAGE_KEY = "qqmusic_appearance_v1";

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

const VALID_MODES = new Set<AppearanceMode>(["native", "fixed", "smart", "monet"]);

export function getMonetStyle(prefs: Pick<AppearanceV1, "monetStyle">): MonetStyle {
  return isValidMonetStyle(prefs.monetStyle) ? prefs.monetStyle : DEFAULT_MONET_STYLE;
}
const VALID_STAGE_TONES = new Set<StageTonePreference>(["auto", "light", "dark"]);
const VALID_STRENGTHS = new Set<MaterialStrength>(["off", "subtle", "standard", "strong"]);
const VALID_LYRIC_SOURCES = new Set<LyricColorSource>(["theme", "cover", "fixed"]);
const VALID_STROKES = new Set<Stroke>(["existing", "solid", "line", "sweep", "wash"]);
const HEX_6_RE = /^#[0-9A-Fa-f]{6}$/;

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

  const strength: MaterialStrength =
    typeof record.strength === "string" && VALID_STRENGTHS.has(record.strength as MaterialStrength)
      ? (record.strength as MaterialStrength)
      : DEFAULT_APPEARANCE_PREFERENCES.strength;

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
