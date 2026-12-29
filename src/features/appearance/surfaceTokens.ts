import {
  compositeOverRgb,
  contrastRatioHex,
  ensureContrastHex,
  formatRgbSpace,
  hexToOklab,
  mixHex,
  oklabChroma,
  oklabDistance,
  oklabToRgbGamutMapped,
  parseHex,
  parseRgbString,
  relativeLuminanceRgb,
  rgbToHex,
  sortStopsByChroma,
  sortStopsByLuminance,
} from "./colorMath";
import { GLOW_INTENSITY_VALUES, type CoverTone, type GlowIntensityLevel } from "../stage/coverPalette";
import type { Five, Hex, Stroke } from "./types";

export interface StageSurfaceRoleTokens {
  readonly base: Hex;
  readonly raised: Hex;
  readonly lowered: Hex;
  readonly compositedBackdrop: Hex;
  readonly ink: Hex;
  readonly muted: Hex;
  readonly accent: Hex;
  readonly focus: Hex;
  readonly edge: Hex;
  readonly glowPrimary: Hex;
  readonly glowVibrant: Hex;
  readonly glowAmbient: Hex;
  readonly glowTop: Hex;
  readonly spectrumAccent: Hex;
  readonly spectrumSpine: Hex;
}

export interface LyricInkTokens {
  readonly ink: Hex;
  readonly mid: Hex;
  readonly crest: Hex;
  readonly mist: Hex;
  readonly unsung: Hex;
  readonly past: Hex;
  readonly subActive: Hex;
  readonly subMuted: Hex;
  readonly lineStart: Hex;
  readonly lineEnd: Hex;
}

export interface ImmersiveSurfaceTokens {
  readonly bg: Hex;
  readonly headerInk: Hex;
  readonly headerMuted: Hex;
  readonly capsuleBg: string;
  readonly capsuleBorder: string;
  readonly capsuleShadow: string;
  readonly pillBg: string;
  readonly pillActiveBg: string;
  readonly inkShadow: string;
  readonly lyric: LyricInkTokens;
}

export interface RhineSurfaceTokens {
  readonly accent: Hex;
  readonly accentRgb: string;
  readonly accentStrong: Hex;
  readonly paperTint: Hex;
  readonly lyricBg: Hex;
  readonly lyric: LyricInkTokens;
}

export const NEUTRAL_PAPER_STOPS: Five = ["#16191D", "#2B313A", "#5B6470", "#B5BCC5", "#ECEEF1"];

export function buildNeutralFallbackStops(fallbackAccent?: string): Five {
  if (!fallbackAccent) return NEUTRAL_PAPER_STOPS;
  const rgb = parseRgbString(fallbackAccent);
  if (!rgb) return NEUTRAL_PAPER_STOPS;
  const accentHex = rgbToHex(rgb);
  return [
    mixHex("#16191D", accentHex, 0.14),
    mixHex("#2B313A", accentHex, 0.18),
    mixHex("#5B6470", accentHex, 0.22),
    mixHex("#B5BCC5", accentHex, 0.12),
    mixHex("#ECEEF1", accentHex, 0.08),
  ];
}

export function hexStopsFromColors(colors: readonly string[]): Five {
  const hexes = colors
    .map((c) => parseRgbString(c))
    .filter((rgb): rgb is NonNullable<typeof rgb> => rgb !== null)
    .map(rgbToHex);
  if (hexes.length >= 5) {
    return [hexes[0]!, hexes[1]!, hexes[2]!, hexes[3]!, hexes[4]!];
  }
  if (hexes.length >= 2) {
    const first = hexes[0]!;
    const second = hexes[1]!;
    return [
      mixHex(first, "#090B0E", 0.45),
      first,
      mixHex(first, second, 0.5),
      second,
      mixHex(second, "#F8F7F2", 0.45),
    ];
  }
  if (hexes.length === 1) {
    const only = hexes[0]!;
    return [
      mixHex(only, "#090B0E", 0.55),
      mixHex(only, "#090B0E", 0.2),
      only,
      mixHex(only, "#F8F7F2", 0.35),
      mixHex(only, "#F8F7F2", 0.65),
    ];
  }
  return NEUTRAL_PAPER_STOPS;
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

export function deriveStageSurfaceRoles(
  stops: Five,
  tone: CoverTone,
  glowIntensity: GlowIntensityLevel,
): StageSurfaceRoleTokens {
  const byLum = sortStopsByLuminance(stops);
  const byChroma = sortStopsByChroma(stops);
  const darkest = byLum[0]!;
  const darkMid = byLum[1]!;
  const lightest = byLum[4]!;
  const vivid0 = byChroma[0]!;
  const vivid1 = byChroma[1] ?? vivid0;

  if (tone === "light") {
    const base = mixHex(lightest, "#FFFEFA", 0.78);
    const raised = mixHex(base, "#FFFFFF", 0.52);
    const lowered = mixHex(lightest, "#EAE8E1", 0.68);
    const glowPrimary = mixHex(base, stops[2], 0.36);
    const glowVibrant = mixHex(base, vivid0, 0.39);
    const glowAmbient = mixHex(base, darkest, 0.16);
    const glowTop = mixHex(base, stops[1], 0.32);
    const composited = compositeGlowBackdrop(base, glowPrimary, glowVibrant, glowIntensity);

    const ink = ensureContrastHex(mixHex(darkest, "#0B0C0D", 0.72), base, 7.0, [composited, raised]);
    const muted = ensureContrastHex(mixHex(ink, base, 0.42), base, 4.6, [composited, raised]);
    const accent = ensureContrastHex(vivid0, base, 4.6, [composited, raised, lowered]);
    const focus = ensureContrastHex(vivid0, base, 3.2, [composited]);
    const edge = ensureContrastHex(mixHex(darkMid, base, 0.60), base, 2.2);
    const spectrumAccent = ensureContrastHex(vivid1, base, 3.6, [composited]);
    const spectrumSpine = ensureContrastHex(mixHex(ink, base, 0.45), base, 3.1, [composited]);

    return {
      base,
      raised,
      lowered,
      compositedBackdrop: composited,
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
    };
  }

  const base = mixHex(darkest, "#060B11", 0.51);
  const raised = mixHex(darkMid, base, 0.76);
  const lowered = mixHex(darkest, "#04070B", 0.65);
  const glowPrimary = mixHex(base, stops[1], 0.68);
  const glowVibrant = mixHex(base, vivid0, 0.74);
  const glowAmbient = mixHex(base, darkest, 0.80);
  const glowTop = mixHex(base, stops[2], 0.58);
  const composited = compositeGlowBackdrop(base, glowPrimary, glowVibrant, glowIntensity);

  const ink = ensureContrastHex(mixHex(lightest, "#FFFFFF", 0.90), base, 7.0, [composited, raised]);
  const muted = ensureContrastHex(mixHex(ink, base, 0.38), base, 4.6, [composited, raised]);
  const accent = ensureContrastHex(vivid0, base, 4.5, [composited, raised, lowered]);
  const focus = ensureContrastHex(vivid0, base, 3.2, [composited]);
  const edge = ensureContrastHex(mixHex(vivid0, ink, 0.35), base, 2.2);
  const spectrumAccent = ensureContrastHex(vivid0, base, 3.6, [composited]);
  const spectrumSpine = ensureContrastHex(mixHex(ink, base, 0.45), base, 3.1, [composited]);

  return {
    base,
    raised,
    lowered,
    compositedBackdrop: composited,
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
  };
}

export function deriveLyricInkTokens(
  lyricStops: Five,
  backgroundHex: Hex,
  stroke: Stroke,
  extraCheckBackgrounds: readonly Hex[] = [],
): LyricInkTokens {
  const byChroma = sortStopsByChroma(lyricStops);
  const byLum = sortStopsByLuminance(lyricStops);
  const vivid0 = byChroma[0]!;
  const vivid1 = byChroma[1] ?? byChroma[0]!;
  const bgRgb = parseHex(backgroundHex) ?? [17, 20, 16];
  const isLightBg = relativeLuminanceRgb(bgRgb) > 0.25;

  const darkest = byLum[0]!;
  const lightest = byLum[4]!;

  // Functional ink target: legible solid text that represents the active sung state.
  const rawInk = isLightBg
    ? mixHex(vivid0, mixHex(darkest, "#0B0C0D", 0.72), 0.56)
    : mixHex(vivid0, mixHex(lightest, "#FFFFFF", 0.86), 0.62);
  const ink = ensureContrastHex(rawInk, backgroundHex, 7.5, extraCheckBackgrounds);

  const rawMid =
    stroke === "wash"
      ? (isLightBg ? mixHex(vivid1, "#12161E", 0.34) : mixHex(vivid1, "#FFF7EC", 0.42))
      : (isLightBg ? mixHex(vivid0, "#10141A", 0.34) : mixHex(vivid0, "#FFFFFF", 0.52));
  const mid = ensureContrastHex(rawMid, backgroundHex, 5.6, extraCheckBackgrounds);

  const rawCrest =
    stroke === "wash"
      ? (isLightBg ? mixHex(vivid1, "#1C1422", 0.48) : mixHex(vivid1, "#FFF2DF", 0.68))
      : (isLightBg ? mixHex(vivid0, "#05070A", 0.78) : mixHex(vivid0, "#FFFFFF", 0.94));
  const crest = ensureContrastHex(rawCrest, backgroundHex, stroke === "wash" ? 7.2 : 8.2, extraCheckBackgrounds);

  const mist = ensureContrastHex(
    stroke === "wash"
      ? mixHex(vivid1, backgroundHex, 0.22)
      : mixHex(crest, backgroundHex, 0.28),
    backgroundHex,
    4.6,
    extraCheckBackgrounds,
  );

  // Adjacent lyrics & secondary lines: legible on their own without double opacity attenuation.
  const unsung = ensureContrastHex(
    mixHex(ink, backgroundHex, 0.36),
    backgroundHex,
    4.8,
    extraCheckBackgrounds,
  );
  const past = ensureContrastHex(
    mixHex(ink, backgroundHex, 0.42),
    backgroundHex,
    4.5,
    extraCheckBackgrounds,
  );
  const subActive = ensureContrastHex(
    mixHex(ink, backgroundHex, 0.14),
    backgroundHex,
    5.5,
    extraCheckBackgrounds,
  );
  const subMuted = ensureContrastHex(
    mixHex(ink, backgroundHex, 0.38),
    backgroundHex,
    4.6,
    extraCheckBackgrounds,
  );

  // Line-level gradient stops: guarantee distinct endpoints AND midpoint contrast >= 4.8:1
  let lineStart = ensureContrastHex(vivid0, backgroundHex, 5.2, extraCheckBackgrounds);
  let lineEnd = ensureContrastHex(vivid1, backgroundHex, 5.2, extraCheckBackgrounds);
  if (oklabDistance(hexToOklab(lineStart), hexToOklab(lineEnd)) < 0.08) {
    const startLab = hexToOklab(lineStart);
    const startC = oklabChroma(startLab);
    const startH = Math.atan2(startLab.b, startLab.a);
    const shiftedH = startH + (isLightBg ? 0.75 : -0.75);
    const companionC = Math.max(0.09, Math.min(0.16, startC + 0.04));
    const companionL = Math.max(0.18, Math.min(0.88, startLab.L + (isLightBg ? -0.06 : 0.08)));
    const companion = rgbToHex(
      oklabToRgbGamutMapped({
        L: companionL,
        a: companionC * Math.cos(shiftedH),
        b: companionC * Math.sin(shiftedH),
      }),
    );
    lineEnd = ensureContrastHex(companion, backgroundHex, 5.2, extraCheckBackgrounds);
  }
  for (let i = 0; i < 6; i += 1) {
    const midStop = mixHex(lineStart, lineEnd, 0.5);
    const minMid = Math.min(
      contrastRatioHex(midStop, backgroundHex),
      ...extraCheckBackgrounds.map((bg) => contrastRatioHex(midStop, bg)),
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

export function deriveCardImmersiveTokens(
  interfaceStops: Five,
  lyricStops: Five,
  tone: CoverTone,
  stroke: Stroke,
  glowIntensity: GlowIntensityLevel,
): ImmersiveSurfaceTokens {
  const byLum = sortStopsByLuminance(interfaceStops);
  const byChroma = sortStopsByChroma(interfaceStops);
  const bg =
    tone === "light"
      ? mixHex(byLum[4]!, "#F7F8FB", 0.84)
      : mixHex(byLum[0]!, "#0A0E14", 0.62);

  const glowPrimary = mixHex(bg, interfaceStops[1], tone === "light" ? 0.34 : 0.62);
  const glowVibrant = mixHex(bg, byChroma[0]!, tone === "light" ? 0.38 : 0.68);
  const composited = compositeGlowBackdrop(bg, glowPrimary, glowVibrant, glowIntensity);

  const headerInk = ensureContrastHex(tone === "light" ? "#15202E" : "#F4F7FC", bg, 7.0, [composited]);
  const headerMuted = ensureContrastHex(tone === "light" ? "#415266" : "#C4D0E2", bg, 4.6, [composited]);
  const lyric = deriveLyricInkTokens(lyricStops, bg, stroke, [composited]);
  return buildImmersiveSurfaceTokens(tone, bg, headerInk, headerMuted, lyric);
}

export function buildImmersiveSurfaceTokens(
  tone: CoverTone,
  bg: Hex,
  headerInk: Hex,
  headerMuted: Hex,
  lyric: LyricInkTokens,
): ImmersiveSurfaceTokens {
  const inkRgb = parseHex(lyric.ink) ?? [24, 33, 45];
  const crestRgb = parseHex(lyric.crest) ?? inkRgb;

  if (tone === "light") {
    return {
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
  }

  return {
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
  };
}

export function deriveCardRhineTokens(
  interfaceStops: Five,
  lyricStops: Five,
  rhineStroke: Stroke,
): RhineSurfaceTokens {
  const paperBase: Hex = "#ECEBE7";
  const lyricBg: Hex = "#F3F2EE";
  const byChroma = sortStopsByChroma(interfaceStops);
  const byLum = sortStopsByLuminance(interfaceStops);
  const vivid0 = byChroma[0]!;

  const accent = ensureContrastHex(vivid0, paperBase, 4.5, [lyricBg]);
  const accentStrong = ensureContrastHex(mixHex(accent, "#161614", 0.24), paperBase, 5.5, [lyricBg]);
  const accentRgb = formatRgbSpace(parseHex(accent) ?? [185, 110, 45]);
  const paperTint = mixHex(byLum[4]!, "#ECEBE7", 0.88);
  const lyric = deriveLyricInkTokens(lyricStops, lyricBg, rhineStroke);

  return {
    accent,
    accentRgb,
    accentStrong,
    paperTint,
    lyricBg,
    lyric,
  };
}
