import {
  Hct,
  hexFromArgb,
  SchemeExpressive,
  SchemeMonochrome,
  SchemeNeutral,
  SchemeTonalSpot,
  SchemeVibrant,
  type DynamicScheme,
} from "@material/material-color-utilities";
import {
  GLOW_INTENSITY_VALUES,
  type CoverAnalysis,
  type CoverTone,
  type GlowIntensityLevel,
} from "../stage/coverPalette";
import {
  compositeOverRgb,
  contrastRatioHex,
  ensureContrastHex,
  formatRgbSpace,
  mixHex,
  parseHex,
  rgbToHex,
} from "./colorMath";
import { extractMonetCoverSeed } from "./monetSeed";
import {
  deriveLyricInkTokens,
  type ImmersiveSurfaceTokens,
  type LyricInkTokens,
  type RhineSurfaceTokens,
  type StageSurfaceRoleTokens,
} from "./surfaceTokens";
import type {
  Five,
  HctTriple,
  Hex,
  MonetCoverSeed,
  MonetGrayGuardMode,
  MonetStyle,
  RgbTuple,
  Stroke,
} from "./types";

export { extractMonetCoverSeed };

export const MONET_MCU_VERSION = "0.4.0";
export const MONET_MCU_LICENSE = "Apache-2.0";
export const MONET_SPEC_VERSION = "2021";
export const MONET_SAMPLE_SIZE = 128;
export const DEFAULT_MONET_STYLE: MonetStyle = "tonal-spot";

export interface MonetStyleMeta {
  readonly id: MonetStyle;
  readonly shortLabel: string;
  readonly englishLabel: string;
  readonly label: string;
}

export const MONET_STYLE_OPTIONS: readonly MonetStyleMeta[] = Object.freeze([
  {
    id: "tonal-spot",
    shortLabel: "柔和",
    englishLabel: "Tonal Spot",
    label: "柔和 Tonal Spot",
  },
  {
    id: "vibrant",
    shortLabel: "鲜活",
    englishLabel: "Vibrant",
    label: "鲜活 Vibrant",
  },
  {
    id: "expressive",
    shortLabel: "表现",
    englishLabel: "Expressive",
    label: "表现 Expressive",
  },
]);

const VALID_MONET_STYLES = new Set<MonetStyle>(MONET_STYLE_OPTIONS.map((item) => item.id));

export function isValidMonetStyle(value: unknown): value is MonetStyle {
  return typeof value === "string" && VALID_MONET_STYLES.has(value as MonetStyle);
}

export function getMonetStyleMeta(style: MonetStyle | undefined): MonetStyleMeta {
  const target = style && VALID_MONET_STYLES.has(style) ? style : DEFAULT_MONET_STYLE;
  return MONET_STYLE_OPTIONS.find((item) => item.id === target) ?? MONET_STYLE_OPTIONS[0]!;
}

export interface MonetSchemeRoles {
  readonly surface: Hex;
  readonly surfaceContainerLow: Hex;
  readonly surfaceContainer: Hex;
  readonly surfaceContainerHigh: Hex;
  readonly surfaceContainerHighest: Hex;
  readonly onSurface: Hex;
  readonly onSurfaceVariant: Hex;
  readonly primary: Hex;
  readonly primaryContainer: Hex;
  readonly secondary: Hex;
  readonly secondaryContainer: Hex;
  readonly tertiary: Hex;
  readonly tertiaryContainer: Hex;
  readonly outline: Hex;
  readonly outlineVariant: Hex;
}

export interface MonetStageResolution {
  readonly style: MonetStyle;
  readonly schemeClassName: string;
  readonly grayGuard: MonetGrayGuardMode;
  readonly grayReason: string | null;
  readonly stageTone: CoverTone;
  readonly seedHex: Hex;
  readonly seedHct: HctTriple;
  readonly paletteSwatches: Five;
  readonly m3Roles: MonetSchemeRoles;
  readonly roles: StageSurfaceRoleTokens;
  readonly lyricTokens: LyricInkTokens;
}

export interface MonetImmersiveResolution {
  readonly tokens: ImmersiveSurfaceTokens;
  readonly glowPrimary: Hex;
  readonly glowVibrant: Hex;
  readonly glowAmbient: Hex;
  readonly glowTop: Hex;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function argbToHexUpper(argb: number): Hex {
  return hexFromArgb(argb).toUpperCase() as Hex;
}

function compositeGlowBackdrop(
  base: Hex,
  glowPrimary: Hex,
  glowVibrant: Hex,
  glowIntensity: GlowIntensityLevel,
): Hex {
  const intensity = GLOW_INTENSITY_VALUES[glowIntensity];
  if (intensity <= 0) return base;
  const baseRgb = parseHex(base) ?? [17, 20, 16];
  const primaryRgb = parseHex(glowPrimary) ?? baseRgb;
  const vibrantRgb = parseHex(glowVibrant) ?? baseRgb;
  const cap = Math.min(0.28, intensity * 0.18);
  const step1 = compositeOverRgb(primaryRgb, cap, baseRgb);
  const step2 = compositeOverRgb(vibrantRgb, cap * 0.75, step1);
  return rgbToHex(step2);
}

const fallbackSeedCache = new Map<string, MonetCoverSeed>();

/**
 * Synchronous deterministic fallback when a valid 32×32 CoverAnalysis is present without
 * a 128×128 monetSeed yet (e.g. during one-time lazy upgrade after switching from native to monet,
 * or synthetic unit test fixtures).
 */
export function deriveFallbackMonetSeedFromAnalysis(analysis: CoverAnalysis): MonetCoverSeed {
  const cacheKey = [
    analysis.key,
    analysis.primaryRaw?.join(",") ?? "",
    analysis.accentRaw?.join(",") ?? "",
    analysis.averageRgb?.join(",") ?? "",
    analysis.smartColors?.map((c) => `${c.rgb.join(",")}:${c.coverage.toFixed(3)}`).join(";") ?? "",
  ].join("|");
  const cached = fallbackSeedCache.get(cacheKey);
  if (cached) return cached;

  const totalPixels = 64;
  const rgba = new Uint8ClampedArray(totalPixels * 4);
  let cursor = 0;
  const pushRgb = (rgb: RgbTuple, count: number) => {
    for (let i = 0; i < count && cursor < totalPixels; i += 1) {
      const off = cursor * 4;
      rgba[off] = rgb[0];
      rgba[off + 1] = rgb[1];
      rgba[off + 2] = rgb[2];
      rgba[off + 3] = 255;
      cursor += 1;
    }
  };

  const smart = analysis.smartColors ?? [];
  if (smart.length > 0) {
    for (const entry of smart) {
      const n = Math.max(1, Math.round(entry.coverage * totalPixels));
      pushRgb(entry.rgb, n);
    }
    const fill = analysis.averageRgb ?? analysis.primaryRaw ?? [128, 128, 128];
    if (cursor < totalPixels) pushRgb(fill, totalPixels - cursor);
  } else if (analysis.primaryRaw && analysis.accentRaw && analysis.averageRgb) {
    const primaryCount = clamp(Math.round((analysis.primaryCoverage || 0.55) * totalPixels), 8, 44);
    const accentCount = clamp(Math.round((analysis.accentCoverage || 0.25) * totalPixels), 4, totalPixels - primaryCount);
    pushRgb(analysis.primaryRaw, primaryCount);
    pushRgb(analysis.accentRaw, accentCount);
    pushRgb(analysis.averageRgb, totalPixels - cursor);
  } else {
    const fill = analysis.averageRgb ?? analysis.primaryRaw ?? [128, 128, 128];
    pushRgb(fill, totalPixels);
  }

  const seed = extractMonetCoverSeed(rgba);
  if (fallbackSeedCache.size >= 64) {
    fallbackSeedCache.delete(fallbackSeedCache.keys().next().value!);
  }
  fallbackSeedCache.set(cacheKey, seed);
  return seed;
}

function buildOfficialDynamicScheme(
  seed: MonetCoverSeed,
  style: MonetStyle,
  isDark: boolean,
): { readonly scheme: DynamicScheme; readonly className: string } {
  const seedHct = Hct.fromInt(seed.seedArgb);
  if (seed.grayGuard === "monochrome") {
    return {
      scheme: new SchemeMonochrome(seedHct, isDark, 0.0),
      className: "SchemeMonochrome",
    };
  }
  if (seed.grayGuard === "neutral") {
    return {
      scheme: new SchemeNeutral(seedHct, isDark, 0.0),
      className: "SchemeNeutral",
    };
  }
  switch (style) {
    case "tonal-spot":
      return {
        scheme: new SchemeTonalSpot(seedHct, isDark, 0.0),
        className: "SchemeTonalSpot",
      };
    case "vibrant":
      return {
        scheme: new SchemeVibrant(seedHct, isDark, 0.0),
        className: "SchemeVibrant",
      };
    case "expressive":
      return {
        scheme: new SchemeExpressive(seedHct, isDark, 0.0),
        className: "SchemeExpressive",
      };
  }
}

function readSchemeRoles(scheme: DynamicScheme): MonetSchemeRoles {
  return {
    surface: argbToHexUpper(scheme.surface),
    surfaceContainerLow: argbToHexUpper(scheme.surfaceContainerLow),
    surfaceContainer: argbToHexUpper(scheme.surfaceContainer),
    surfaceContainerHigh: argbToHexUpper(scheme.surfaceContainerHigh),
    surfaceContainerHighest: argbToHexUpper(scheme.surfaceContainerHighest),
    onSurface: argbToHexUpper(scheme.onSurface),
    onSurfaceVariant: argbToHexUpper(scheme.onSurfaceVariant),
    primary: argbToHexUpper(scheme.primary),
    primaryContainer: argbToHexUpper(scheme.primaryContainer),
    secondary: argbToHexUpper(scheme.secondary),
    secondaryContainer: argbToHexUpper(scheme.secondaryContainer),
    tertiary: argbToHexUpper(scheme.tertiary),
    tertiaryContainer: argbToHexUpper(scheme.tertiaryContainer),
    outline: argbToHexUpper(scheme.outline),
    outlineVariant: argbToHexUpper(scheme.outlineVariant),
  };
}

function deriveMonetLyricTokens(
  scheme: DynamicScheme,
  m3Roles: MonetSchemeRoles,
  baseHex: Hex,
  isDark: boolean,
  stroke: Stroke,
  checkBgs: readonly Hex[],
): LyricInkTokens {
  const rawLyricInk: Hex = isDark
    ? argbToHexUpper(scheme.primaryFixed)
    : argbToHexUpper(scheme.onPrimaryContainer);
  const ink = ensureContrastHex(rawLyricInk, baseHex, 7.5, checkBgs);

  const rawLyricMid: Hex = stroke === "wash" ? m3Roles.tertiary : m3Roles.primary;
  const mid = ensureContrastHex(rawLyricMid, baseHex, 5.2, checkBgs);

  const rawLyricCrest: Hex = isDark
    ? (stroke === "wash" ? argbToHexUpper(scheme.tertiaryFixed) : argbToHexUpper(scheme.primaryPalette.tone(96)))
    : (stroke === "wash" ? argbToHexUpper(scheme.onTertiaryContainer) : argbToHexUpper(scheme.primaryPalette.tone(22)));
  const crest = ensureContrastHex(rawLyricCrest, baseHex, 7.2, checkBgs);

  const rawLyricMist: Hex = stroke === "wash"
    ? m3Roles.secondary
    : mixHex(crest, baseHex, 0.25);
  const mist = ensureContrastHex(rawLyricMist, baseHex, 4.6, checkBgs);

  const rawLyricUnsung: Hex = isDark
    ? argbToHexUpper(scheme.neutralVariantPalette.tone(66))
    : argbToHexUpper(scheme.neutralVariantPalette.tone(44));
  const unsung = ensureContrastHex(rawLyricUnsung, baseHex, 4.8, checkBgs);

  const rawLyricPast: Hex = isDark
    ? argbToHexUpper(scheme.neutralVariantPalette.tone(60))
    : argbToHexUpper(scheme.neutralVariantPalette.tone(48));
  const past = ensureContrastHex(rawLyricPast, baseHex, 4.5, checkBgs);

  const subActive = ensureContrastHex(
    isDark ? argbToHexUpper(scheme.secondaryPalette.tone(86)) : argbToHexUpper(scheme.secondaryPalette.tone(26)),
    baseHex,
    5.5,
    checkBgs,
  );
  const subMuted = ensureContrastHex(m3Roles.onSurfaceVariant, baseHex, 4.6, checkBgs);

  let lineStart = ensureContrastHex(m3Roles.primary, baseHex, 5.2, checkBgs);
  let lineEnd = ensureContrastHex(m3Roles.tertiary, baseHex, 5.2, checkBgs);
  for (let i = 0; i < 6; i += 1) {
    const midStop = mixHex(lineStart, lineEnd, 0.5);
    const minMid = Math.min(
      contrastRatioHex(midStop, baseHex),
      ...checkBgs.map((bg) => contrastRatioHex(midStop, bg)),
    );
    if (minMid >= 4.8) break;
    lineStart = mixHex(lineStart, ink, 0.25);
    lineEnd = mixHex(lineEnd, ink, 0.25);
  }

  return {
    ink,
    mid,
    crest,
    mist,
    unsung,
    past,
    subActive,
    subMuted,
    lineStart,
    lineEnd,
  };
}

/**
 * Resolves a genuine Google Material Color Utilities DynamicScheme into
 * Murphy's Music Lab standard stage tokens, glow roles, swatches, and lyric tokens.
 */
export function resolveMonetStageTokens(
  seed: MonetCoverSeed,
  style: MonetStyle,
  stageTone: CoverTone,
  glowIntensity: GlowIntensityLevel,
  stroke: Stroke,
): MonetStageResolution {
  const isDark = stageTone === "dark";
  const { scheme, className } = buildOfficialDynamicScheme(seed, style, isDark);
  const m3Roles = readSchemeRoles(scheme);

  const base: Hex = isDark ? m3Roles.surface : m3Roles.surfaceContainerLow;
  const raised: Hex = isDark
    ? m3Roles.surfaceContainerHigh
    : argbToHexUpper(scheme.surfaceContainerLowest);
  const lowered: Hex = isDark
    ? argbToHexUpper(scheme.surfaceContainerLowest)
    : argbToHexUpper(scheme.surfaceDim);

  const glowPrimary: Hex = isDark
    ? argbToHexUpper(scheme.primaryPalette.tone(42))
    : argbToHexUpper(scheme.primaryFixedDim);
  const glowVibrant: Hex = isDark
    ? argbToHexUpper(scheme.tertiaryPalette.tone(52))
    : argbToHexUpper(scheme.tertiaryFixedDim);
  const glowAmbient: Hex = m3Roles.secondaryContainer;
  const glowTop: Hex = m3Roles.primaryContainer;

  const compositedBackdrop = compositeGlowBackdrop(base, glowPrimary, glowVibrant, glowIntensity);
  const checkBgs: readonly Hex[] = [compositedBackdrop, raised];

  const ink = ensureContrastHex(m3Roles.onSurface, base, 7.0, checkBgs);
  const muted = ensureContrastHex(m3Roles.onSurfaceVariant, base, 4.6, checkBgs);
  const accent = ensureContrastHex(m3Roles.primary, base, 4.5, [...checkBgs, lowered]);
  const focus = ensureContrastHex(m3Roles.tertiary, base, 3.2, [compositedBackdrop]);
  const edge = ensureContrastHex(
    isDark ? m3Roles.outline : m3Roles.outlineVariant,
    base,
    2.2,
  );
  const spectrumAccent = ensureContrastHex(m3Roles.tertiary, base, 3.6, [compositedBackdrop]);
  const spectrumSpine = ensureContrastHex(m3Roles.onSurfaceVariant, base, 3.1, [compositedBackdrop]);

  const lyricTokens = deriveMonetLyricTokens(scheme, m3Roles, base, isDark, stroke, checkBgs);

  const paletteSwatches: Five = [
    base,
    m3Roles.primaryContainer,
    m3Roles.primary,
    m3Roles.secondary,
    m3Roles.tertiary,
  ];

  return {
    style,
    schemeClassName: className,
    grayGuard: seed.grayGuard,
    grayReason: seed.grayReason,
    stageTone,
    seedHex: seed.seedHex,
    seedHct: seed.seedHct,
    paletteSwatches,
    m3Roles,
    roles: {
      base,
      raised,
      lowered,
      compositedBackdrop,
      ink,
      muted,
      accent,
      focus,
      edge,
      glowPrimary,
      glowVibrant,
      glowAmbient,
      glowTop,
      spectrumAccent,
      spectrumSpine,
    },
    lyricTokens,
  };
}

/**
 * Resolves Monet immersive-lyrics surface & lyric tokens (light or dark).
 */
export function resolveMonetImmersiveTokens(
  seed: MonetCoverSeed,
  style: MonetStyle,
  tone: CoverTone,
  glowIntensity: GlowIntensityLevel,
  stroke: Stroke,
  customLyricStops: Five | null,
): MonetImmersiveResolution {
  const isDark = tone === "dark";
  const { scheme } = buildOfficialDynamicScheme(seed, style, isDark);
  const m3Roles = readSchemeRoles(scheme);

  const bg: Hex = isDark ? m3Roles.surface : m3Roles.surfaceContainerLow;
  const glowPrimary: Hex = isDark
    ? argbToHexUpper(scheme.primaryPalette.tone(42))
    : argbToHexUpper(scheme.primaryFixedDim);
  const glowVibrant: Hex = isDark
    ? argbToHexUpper(scheme.tertiaryPalette.tone(52))
    : argbToHexUpper(scheme.tertiaryFixedDim);
  const glowAmbient: Hex = m3Roles.secondaryContainer;
  const glowTop: Hex = m3Roles.primaryContainer;

  const composited = compositeGlowBackdrop(bg, glowPrimary, glowVibrant, glowIntensity);
  const headerInk = ensureContrastHex(m3Roles.onSurface, bg, 7.0, [composited]);
  const headerMuted = ensureContrastHex(m3Roles.onSurfaceVariant, bg, 4.6, [composited]);
  const lyric = customLyricStops
    ? deriveLyricInkTokens(customLyricStops, bg, stroke, [composited])
    : deriveMonetLyricTokens(scheme, m3Roles, bg, isDark, stroke, [composited]);

  const inkRgb = parseHex(lyric.ink) ?? [24, 33, 45];
  const crestRgb = parseHex(lyric.crest) ?? inkRgb;

  const tokens: ImmersiveSurfaceTokens = isDark
    ? {
        bg,
        headerInk,
        headerMuted,
        capsuleBg: "rgb(18 24 34 / 76%)",
        capsuleBorder: "rgb(255 255 255 / 15%)",
        capsuleShadow: "0 22px 56px -12px rgb(0 0 0 / 52%)",
        pillBg: "rgb(255 255 255 / 9%)",
        pillActiveBg: `rgb(${formatRgbSpace(inkRgb)} / 22%)`,
        inkShadow: `rgb(${formatRgbSpace(crestRgb)} / 18%)`,
        lyric,
      }
    : {
        bg,
        headerInk,
        headerMuted,
        capsuleBg: "rgb(255 255 255 / 82%)",
        capsuleBorder: "rgb(24 33 45 / 14%)",
        capsuleShadow: "0 18px 48px -12px rgb(18 34 58 / 12%), 0 2px 10px rgb(18 34 58 / 6%)",
        pillBg: `rgb(${formatRgbSpace(inkRgb)} / 9%)`,
        pillActiveBg: `rgb(${formatRgbSpace(inkRgb)} / 16%)`,
        inkShadow: `rgb(${formatRgbSpace(inkRgb)} / 16%)`,
        lyric,
      };

  return {
    tokens,
    glowPrimary,
    glowVibrant,
    glowAmbient,
    glowTop,
  };
}

/**
 * Resolves Monet accents & lyrics on Rhine mode's warm archival paper (#ECEBE7 / #F3F2EE).
 */
export function resolveMonetRhineTokens(
  seed: MonetCoverSeed,
  style: MonetStyle,
  rhineStroke: Stroke,
  customLyricStops: Five | null,
): RhineSurfaceTokens {
  const paperBase: Hex = "#ECEBE7";
  const lyricBg: Hex = "#F3F2EE";
  const { scheme } = buildOfficialDynamicScheme(seed, style, false);
  const m3Roles = readSchemeRoles(scheme);

  const accent = ensureContrastHex(m3Roles.primary, paperBase, 4.5, [lyricBg]);
  const accentStrong = ensureContrastHex(mixHex(accent, "#161614", 0.24), paperBase, 5.5, [lyricBg]);
  const accentRgb = formatRgbSpace(parseHex(accent) ?? [185, 110, 45]);
  const paperTint = mixHex(m3Roles.surfaceContainerLow, paperBase, 0.84);
  const lyric = customLyricStops
    ? deriveLyricInkTokens(customLyricStops, lyricBg, rhineStroke)
    : deriveMonetLyricTokens(scheme, m3Roles, lyricBg, false, rhineStroke, []);

  return {
    accent,
    accentRgb,
    accentStrong,
    paperTint,
    lyricBg,
    lyric,
  };
}
