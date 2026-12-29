export type Hex = `#${string}`;

export type Five = readonly [Hex, Hex, Hex, Hex, Hex];

export type PresetId =
  | "01"
  | "02"
  | "03"
  | "04"
  | "05"
  | "06"
  | "07"
  | "08"
  | "09"
  | "10"
  | "11"
  | "12"
  | "13"
  | "14"
  | "15"
  | "16"
  | "17"
  | "18"
  | "19"
  | "20";

export type MaterialId =
  | "hatching"
  | "flow-lines"
  | "film-grain"
  | "digits"
  | "ring-halftone"
  | "engraving"
  | "triangle-dots"
  | "led-matrix"
  | "hex-dots"
  | "fluted-glass"
  | "wave-lines"
  | "contour-bands"
  | "ascii"
  | "braille"
  | "mezzotint"
  | "diamond-dots"
  | "bayer-dither"
  | "pixel-dither"
  | "crt-scanlines"
  | "halftone";

export type Stroke = "existing" | "solid" | "line" | "sweep" | "wash";
export type AppearanceMode = "native" | "fixed" | "smart" | "monet";
export type MonetStyle = "tonal-spot" | "vibrant" | "expressive";
export type MonetGrayGuardMode = "none" | "neutral" | "monochrome";
export type StageTonePreference = "auto" | "light" | "dark";
export type MaterialStrength = "off" | "subtle" | "standard" | "strong";
export type MaterialMotionMode = "static" | "flow" | "reactive";
export type LyricColorSource = "theme" | "cover" | "fixed";

export interface MaterialDynamicPalette {
  readonly ink: Hex;
  readonly backdrop: Hex;
  readonly glowPrimary: Hex;
  readonly glowVibrant: Hex;
  readonly glowAmbient: Hex;
  readonly glowTop: Hex;
}

export interface HctTriple {
  readonly h: number;
  readonly c: number;
  readonly t: number;
}

export interface MonetSeedCandidate {
  readonly argb: number;
  readonly hex: Hex;
  readonly hct: HctTriple;
}

export interface MonetCoverSeed {
  readonly seedArgb: number;
  readonly seedHex: Hex;
  readonly seedHct: HctTriple;
  readonly rawScoreHex: Hex | null;
  readonly rawScoreHitFallback: boolean;
  readonly candidates: readonly MonetSeedCandidate[];
  readonly averageHex: Hex;
  readonly averageHct: HctTriple;
  readonly meanChroma: number;
  readonly peakChroma: number;
  readonly colorfulRatio12: number;
  readonly colorfulRatio18: number;
  readonly grayGuard: MonetGrayGuardMode;
  readonly grayReason: string | null;
}

export interface AppearancePreset {
  readonly id: PresetId;
  readonly slug: string;
  readonly name: string;
  readonly stops: Five;
  readonly defaultMaterialId: MaterialId;
  readonly recommendedTone: "light" | "dark";
}

export interface MaterialSpec {
  readonly id: MaterialId;
  readonly seed: number;
  readonly name: string;
  readonly englishName: string;
  readonly paramText: string;
  readonly tileSize: number;
  readonly category: "lines" | "screen" | "grain" | "glyph" | "glass";
  readonly densityFactor: number;
  readonly reactiveTip: string;
}

export type LyricFontValue = string | null;
export type LyricSubFontMode = "default" | "follow" | "custom";

export interface LyricSubFontSelection {
  readonly mode: LyricSubFontMode;
  readonly family?: string;
}

export interface LyricFontPreferences {
  readonly original: LyricFontValue;
  readonly translation: LyricSubFontSelection;
  readonly romanized: LyricSubFontSelection;
}

export interface AppearanceV1 {
  readonly version: 1;
  readonly mode: AppearanceMode;
  readonly monetStyle?: MonetStyle;
  readonly fixedId: PresetId;
  readonly frozenStops?: Five;
  readonly stageTone: StageTonePreference;
  readonly material: "preset" | MaterialId;
  readonly strength: MaterialStrength;
  readonly materialMotion?: MaterialMotionMode;
  readonly materialSpeed?: number;
  readonly materialEnergy?: number;
  readonly materialOpacity?: number;
  readonly lyricSource: LyricColorSource;
  readonly lyricId: PresetId;
  readonly stageStroke: Stroke;
  readonly immersiveStroke: Stroke;
  readonly lyricFonts?: LyricFontPreferences;
}

export type RgbTuple = readonly [number, number, number];
