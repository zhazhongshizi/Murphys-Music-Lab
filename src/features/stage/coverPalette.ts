import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { acquireCoverObjectUrl, type CoverObjectUrlLease } from "../../backend/coverAdapter";
import { SmartCoverColorAccumulator, type SmartCoverColor } from "../appearance/smartCoverColors";
import type { MonetCoverSeed, RgbTuple } from "../appearance/types";

export type CoverTone = "dark" | "light";
export type ImmersiveLyricTheme = "light" | "dark" | "auto";
export type CoverAnalysisSource =
  | "image"
  | "transparent"
  | "error"
  | "none"
  | "empty"
  | "legacy-cache";

export interface CoverAnalysis {
  readonly source: CoverAnalysisSource;
  readonly key: string;
  readonly primaryRaw: RgbTuple | null;
  readonly accentRaw: RgbTuple | null;
  readonly averageRgb: RgbTuple | null;
  readonly tone: CoverTone;
  readonly primaryCoverage: number;
  readonly accentCoverage: number;
  /** Perceptual color families used only by the smart appearance matcher. */
  readonly smartColors?: readonly SmartCoverColor[];
  /** Official Material Color Utilities 128px seed cached when Monet mode is active. */
  readonly monetSeed?: MonetCoverSeed;
}

export const MONET_CANVAS_SIZE = 128;

export type MonetSeedExtractor = (
  rgba: Uint8ClampedArray,
  signal?: AbortSignal,
) => Promise<MonetCoverSeed>;

export interface CoverPaletteBundle {
  readonly palette: CoverPalette;
  readonly analysis: CoverAnalysis;
}

export type CoverAnalysisState =
  | { readonly kind: "empty" }
  | { readonly kind: "holding"; readonly heldAnalysis: CoverAnalysis }
  | { readonly kind: "pending" }
  | { readonly kind: "image"; readonly analysis: CoverAnalysis }
  | {
      readonly kind: "fallback";
      readonly reason: "no-cover" | "transparent" | "error" | "legacy-cache";
      readonly fallbackAccent?: string;
    };

export interface SurfaceTokens {
  readonly surfaceBase: string;
  readonly surfaceRaised: string;
  readonly surfaceLowered: string;
  readonly onSurface: string;
  readonly onSurfaceMuted: string;
  readonly lineLight: string;
  readonly accentLight: string;
}

export interface CoverPalette {
  readonly primary: string;
  readonly vibrant: string;
  readonly ambient: string;
  readonly top: string;
  readonly tone: CoverTone;
  readonly surface: SurfaceTokens;
}

export type GlowIntensityLevel = "off" | "subtle" | "standard" | "enhanced";

export const GLOW_INTENSITY_VALUES: Record<GlowIntensityLevel, number> = {
  off: 0,
  subtle: 0.55,
  standard: 1.0,
  enhanced: 1.45,
};

export const GLOW_INTENSITY_LABELS: Record<GlowIntensityLevel, string> = {
  off: "光晕：关闭",
  subtle: "光晕：柔和",
  standard: "光晕：标准",
  enhanced: "光晕：增强",
};

export const COVER_TONE_THRESHOLD = 0.5;
export const COVER_TONE_AVERAGE_WEIGHT = 0.8;
export const COVER_TONE_PRIMARY_WEIGHT = 0.2;

const LIGHT_SURFACE_ON = "#18211f";
const LIGHT_SURFACE_MUTED = "#4e5d58";

export const DEFAULT_PALETTE: CoverPalette = {
  primary: "rgb(120 149 117)",
  vibrant: "rgb(184 199 122)",
  ambient: "rgb(25 54 43)",
  top: "rgb(33 62 51)",
  tone: "dark",
  surface: {
    surfaceBase: "hsl(114 8% 84%)",
    surfaceRaised: "hsl(114 8% 89%)",
    surfaceLowered: "hsl(114 8% 78%)",
    onSurface: LIGHT_SURFACE_ON,
    onSurfaceMuted: LIGHT_SURFACE_MUTED,
    lineLight: "rgb(24 33 31 / 24%)",
    accentLight: "rgb(47 87 72)",
  },
};

export interface PaletteTrack {
  id: string;
  accent: string;
  coverCacheKey?: string;
}

const paletteCache = new Map<string, CoverPalette>();
const analysisCache = new Map<string, CoverAnalysis>();

export function getCachedPalette(key: string): CoverPalette | undefined {
  return paletteCache.get(key);
}

export function getCachedCoverAnalysis(key: string): CoverAnalysis | undefined {
  return analysisCache.get(key);
}

export function setCachedPalette(key: string, palette: CoverPalette): void {
  paletteCache.set(key, palette);
  // Legacy test injection must never fabricate real-image analysis features.
  analysisCache.delete(key);
}

export function clearPaletteCache(): void {
  paletteCache.clear();
  analysisCache.clear();
}

/**
 * Converts 0-255 RGB components into HSL [0-360, 0-1, 0-1].
 */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (delta !== 0) {
    s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    switch (max) {
      case rn:
        h = ((gn - bn) / delta + (gn < bn ? 6 : 0)) * 60;
        break;
      case gn:
        h = ((bn - rn) / delta + 2) * 60;
        break;
      case bn:
        h = ((rn - gn) / delta + 4) * 60;
        break;
    }
  }

  return [Math.round(h), s, l];
}

/**
 * Converts HSL [0-360, 0-1, 0-1] back to RGB [0-255, 0-255, 0-255].
 */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;

  let rn = 0;
  let gn = 0;
  let bn = 0;

  if (h >= 0 && h < 60) {
    rn = c; gn = x; bn = 0;
  } else if (h >= 60 && h < 120) {
    rn = x; gn = c; bn = 0;
  } else if (h >= 120 && h < 180) {
    rn = 0; gn = c; bn = x;
  } else if (h >= 180 && h < 240) {
    rn = 0; gn = x; bn = c;
  } else if (h >= 240 && h < 300) {
    rn = x; gn = 0; bn = c;
  } else if (h >= 300 && h < 360) {
    rn = c; gn = 0; bn = x;
  }

  return [
    Math.round((rn + m) * 255),
    Math.round((gn + m) * 255),
    Math.round((bn + m) * 255),
  ];
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const c0 = clean[0];
    const c1 = clean[1];
    const c2 = clean[2];
    if (!c0 || !c1 || !c2) return null;
    const r = Number.parseInt(c0 + c0, 16);
    const g = Number.parseInt(c1 + c1, 16);
    const b = Number.parseInt(c2 + c2, 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  return null;
}

export function formatRgb(rgb: [number, number, number]): string {
  return "rgb(" + rgb[0] + " " + rgb[1] + " " + rgb[2] + ")";
}

function srgbToLinear(component: number): number {
  const normalized = Math.max(0, Math.min(255, component)) / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : Math.pow((normalized + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function coverToneFromLuminance(averageLuminance: number, primaryLuminance: number): CoverTone {
  const score =
    COVER_TONE_AVERAGE_WEIGHT * averageLuminance +
    COVER_TONE_PRIMARY_WEIGHT * primaryLuminance;
  return Number.isFinite(score) && score >= COVER_TONE_THRESHOLD ? "light" : "dark";
}

function parseRgbFunction(color: string): [number, number, number] | null {
  const match = color.trim().match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  return [r, g, b].every(Number.isFinite) ? [r, g, b] : null;
}

function parseHslFunction(color: string): [number, number, number] | null {
  const match = color.trim().match(/^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%/i);
  if (!match) return null;
  const h = Number(match[1]);
  const s = Number(match[2]) / 100;
  const l = Number(match[3]) / 100;
  if (![h, s, l].every(Number.isFinite)) return null;
  return hslToRgb((h % 360 + 360) % 360, s, l);
}

function parseColor(color: string): [number, number, number] | null {
  return hexToRgb(color) ?? parseRgbFunction(color) ?? parseHslFunction(color);
}

export function colorRelativeLuminance(color: string): number {
  const rgb = parseColor(color);
  return rgb ? relativeLuminance(...rgb) : 0;
}

export function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = colorRelativeLuminance(foreground);
  const backgroundLuminance = colorRelativeLuminance(background);
  return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
}

function formatHsl(h: number, s: number, l: number): string {
  return `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function deriveSurfaceTokens(primary: string, vibrant = primary): SurfaceTokens {
  const primaryRgb = parseColor(primary) ?? [120, 149, 117];
  const vibrantRgb = parseColor(vibrant) ?? primaryRgb;
  const sourceRgb = relativeLuminance(...vibrantRgb) > relativeLuminance(...primaryRgb)
    ? vibrantRgb
    : primaryRgb;
  const [h, sourceSaturation] = rgbToHsl(...primaryRgb);
  const [, accentSaturation] = rgbToHsl(...sourceRgb);
  const surfaceSaturation = clamp(sourceSaturation || 0.08, 0.08, 0.16);
  const accentRgb = hslToRgb(
    rgbToHsl(...sourceRgb)[0],
    clamp(Math.max(0.35, accentSaturation * 1.1), 0.35, 0.72),
    0.36,
  );

  return {
    surfaceBase: formatHsl(h, surfaceSaturation, 0.84),
    surfaceRaised: formatHsl(h, surfaceSaturation, 0.89),
    surfaceLowered: formatHsl(h, surfaceSaturation, 0.78),
    onSurface: LIGHT_SURFACE_ON,
    onSurfaceMuted: LIGHT_SURFACE_MUTED,
    lineLight: "rgb(24 33 31 / 24%)",
    accentLight: formatRgb(accentRgb),
  };
}

function buildPalette(
  primary: string,
  vibrant: string,
  ambient: string,
  top: string,
  averageLuminance: number,
): CoverPalette {
  const primaryLuminance = colorRelativeLuminance(primary);
  return {
    primary,
    vibrant,
    ambient,
    top,
    tone: coverToneFromLuminance(averageLuminance, primaryLuminance),
    surface: deriveSurfaceTokens(primary, vibrant),
  };
}

/**
 * Derives a harmonious 4-color palette from a single accent color (e.g. #789575).
 */
export function derivePaletteFromAccent(accentHex: string): CoverPalette {
  const rgb = hexToRgb(accentHex);
  if (!rgb) return DEFAULT_PALETTE;

  const [h, s, l] = rgbToHsl(...rgb);

  // Primary: calibrated accent
  const primaryRgb = hslToRgb(h, Math.min(1, s * 1.05), Math.max(0.25, Math.min(0.65, l)));

  // Vibrant: boosted saturation, comfortable luminance for highlights
  const vibrantRgb = hslToRgb(h, Math.min(1, Math.max(0.45, s * 1.35)), Math.max(0.42, Math.min(0.72, l * 1.15)));

  // Ambient: deeper tone suited for background radial glow (won't blow out dark bg)
  const ambientRgb = hslToRgb(h, Math.min(0.85, Math.max(0.3, s * 0.9)), Math.max(0.14, Math.min(0.32, l * 0.55)));

  // Top: smooth atmospheric ceiling tone
  const topRgb = hslToRgb((h + 12) % 360, Math.min(0.65, Math.max(0.2, s * 0.75)), Math.max(0.18, Math.min(0.35, l * 0.65)));

  const primary = formatRgb(primaryRgb);
  const vibrant = formatRgb(vibrantRgb);
  return buildPalette(
    primary,
    vibrant,
    formatRgb(ambientRgb),
    formatRgb(topRgb),
    colorRelativeLuminance(primary),
  );
}

interface ColorBucket {
  count: number;
  rSum: number;
  gSum: number;
  bSum: number;
  h: number;
  s: number;
  l: number;
}

export const SMART_COVER_PENDING_GRACE_MS = 350;
export const ACCENT_MIN_COVERAGE = 0.02;

/**
 * Extracts both native CoverPalette and raw pre-boost image analysis in a single pixel pass.
 */
export function extractPaletteBundleFromPixels(
  data: Uint8ClampedArray | Uint8Array,
  length: number,
  width = 32,
  height = 32,
  analysisKey = "pixels",
): CoverPaletteBundle {
  const buckets = new Map<string, ColorBucket>();
  const topBuckets = new Map<string, ColorBucket>();
  let validPixelCount = 0;
  let topPixelCount = 0;
  let tonePixelCount = 0;
  let toneRSum = 0;
  let toneGSum = 0;
  let toneBSum = 0;
  const smartColors = new SmartCoverColorAccumulator();

  const topThreshold = Math.floor(height * 0.38);

  for (let i = 0; i < length; i += 4) {
    const a = data[i + 3] ?? 255;
    if (a < 128) continue;

    const pixelIndex = i / 4;
    const y = Math.floor(pixelIndex / width);

    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    smartColors.add(r, g, b);

    tonePixelCount += 1;
    toneRSum += r;
    toneGSum += g;
    toneBSum += b;

    const [h, s, l] = rgbToHsl(r, g, b);

    if (l < 0.05 || l > 0.96) continue;

    validPixelCount += 1;

    const hBucket = Math.floor(h / 22.5);
    const sBucket = Math.floor(s * 3);
    const lBucket = Math.floor(l * 3);
    const key = hBucket + "_" + sBucket + "_" + lBucket;

    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
      existing.rSum += r;
      existing.gSum += g;
      existing.bSum += b;
    } else {
      buckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b, h, s, l });
    }

    if (y < topThreshold) {
      topPixelCount += 1;
      const topExisting = topBuckets.get(key);
      if (topExisting) {
        topExisting.count += 1;
        topExisting.rSum += r;
        topExisting.gSum += g;
        topExisting.bSum += b;
      } else {
        topBuckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b, h, s, l });
      }
    }
  }

  const smartColorFeatures = smartColors.finish();

  if (tonePixelCount === 0) {
    return {
      palette: DEFAULT_PALETTE,
      analysis: {
        source: "transparent",
        key: analysisKey,
        primaryRaw: null,
        accentRaw: null,
        averageRgb: null,
        tone: "dark",
        primaryCoverage: 0,
        accentCoverage: 0,
        smartColors: smartColorFeatures,
      },
    };
  }

  const averageRgb: [number, number, number] = [
    Math.round(toneRSum / tonePixelCount),
    Math.round(toneGSum / tonePixelCount),
    Math.round(toneBSum / tonePixelCount),
  ];
  const averageLuminance = relativeLuminance(...averageRgb);

  if (validPixelCount === 0 || buckets.size === 0) {
    const average = formatRgb(averageRgb);
    const tone = coverToneFromLuminance(averageLuminance, averageLuminance);
    const palette = tone === "light"
      ? {
          ...DEFAULT_PALETTE,
          tone,
          surface: deriveSurfaceTokens(average),
        }
      : DEFAULT_PALETTE;
    return {
      palette,
      analysis: {
        source: "image",
        key: analysisKey,
        primaryRaw: averageRgb,
        accentRaw: averageRgb,
        averageRgb,
        tone,
        primaryCoverage: 1,
        accentCoverage: 1,
        smartColors: smartColorFeatures,
      },
    };
  }

  const bucketList = Array.from(buckets.values());
  bucketList.sort((a, b) => b.count - a.count);
  const dominant = bucketList[0]!;
  const primaryRgb: [number, number, number] = [
    Math.round(dominant.rSum / dominant.count),
    Math.round(dominant.gSum / dominant.count),
    Math.round(dominant.bSum / dominant.count),
  ];

  const vibrantScored = [...bucketList].sort((a, b) => {
    const scoreA = a.s * (1 - Math.abs(a.l - 0.55)) * Math.sqrt(a.count);
    const scoreB = b.s * (1 - Math.abs(b.l - 0.55)) * Math.sqrt(b.count);
    return scoreB - scoreA;
  });

  const vibrantBucket = vibrantScored[0] ?? dominant;
  const preBoostAccentRgb: [number, number, number] = [
    Math.round(vibrantBucket.rSum / vibrantBucket.count),
    Math.round(vibrantBucket.gSum / vibrantBucket.count),
    Math.round(vibrantBucket.bSum / vibrantBucket.count),
  ];
  let vibrantRgb: [number, number, number] = [...preBoostAccentRgb];

  const [, vs, vl] = rgbToHsl(...vibrantRgb);
  if (vs < 0.18) {
    const [ph, ps] = rgbToHsl(...primaryRgb);
    vibrantRgb = hslToRgb(ph, Math.max(0.4, ps * 1.5), Math.max(0.48, Math.min(0.72, vl)));
  }

  const [ah, as] = rgbToHsl(...primaryRgb);
  const ambientRgb = hslToRgb(ah, Math.min(0.7, Math.max(0.25, as * 0.9)), 0.22);

  // Top color extraction: dominant top bucket or derived from top average
  let topRgb: [number, number, number];
  if (topBuckets.size > 0) {
    const topList = Array.from(topBuckets.values()).sort((a, b) => b.count - a.count);
    const topDominant = topList[0]!;
    topRgb = [
      Math.round(topDominant.rSum / topDominant.count),
      Math.round(topDominant.gSum / topDominant.count),
      Math.round(topDominant.bSum / topDominant.count),
    ];
  } else {
    topRgb = hslToRgb((ah + 15) % 360, Math.min(0.6, as * 0.8), 0.26);
  }

  const palette = buildPalette(
    formatRgb(primaryRgb),
    formatRgb(vibrantRgb),
    formatRgb(ambientRgb),
    formatRgb(topRgb),
    averageLuminance,
  );

  const primaryCoverage = dominant.count / tonePixelCount;
  const accentCoverage = vibrantBucket.count / tonePixelCount;
  const effectiveAccentRaw = accentCoverage < ACCENT_MIN_COVERAGE ? primaryRgb : preBoostAccentRgb;

  return {
    palette,
    analysis: {
      source: "image",
      key: analysisKey,
      primaryRaw: primaryRgb,
      accentRaw: effectiveAccentRaw,
      averageRgb,
      tone: palette.tone,
      primaryCoverage,
      accentCoverage,
      smartColors: smartColorFeatures,
    },
  };
}

/**
 * Extracts representative colors from pixel data (RGBA Array or ImageData).
 */
export function extractPaletteFromPixels(
  data: Uint8ClampedArray | Uint8Array,
  length: number,
  width = 32,
  height = 32,
): CoverPalette {
  return extractPaletteBundleFromPixels(data, length, width, height).palette;
}

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Palette extraction aborted", "AbortError");
  }
  const error = new Error("Palette extraction aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

function errorBundle(fallbackAccent: string | undefined, analysisKey: string): CoverPaletteBundle {
  const palette = fallbackAccent ? derivePaletteFromAccent(fallbackAccent) : DEFAULT_PALETTE;
  return {
    palette,
    analysis: {
      source: "error",
      key: analysisKey,
      primaryRaw: null,
      accentRaw: null,
      averageRgb: null,
      tone: palette.tone,
      primaryCoverage: 0,
      accentCoverage: 0,
      smartColors: [],
    },
  };
}

interface SampledCoverResult {
  readonly bundle: CoverPaletteBundle;
  readonly monetPixels?: Uint8ClampedArray;
}

function captureMonetCanvasPixels(img: HTMLImageElement): Uint8ClampedArray | undefined {
  try {
    const monetCanvas = document.createElement("canvas");
    monetCanvas.width = MONET_CANVAS_SIZE;
    monetCanvas.height = MONET_CANVAS_SIZE;
    const monetCtx = monetCanvas.getContext("2d", { willReadFrequently: true });
    if (!monetCtx) return undefined;
    if ("imageSmoothingEnabled" in monetCtx) {
      monetCtx.imageSmoothingEnabled = true;
    }
    if ("imageSmoothingQuality" in monetCtx) {
      monetCtx.imageSmoothingQuality = "high";
    }
    monetCtx.drawImage(img, 0, 0, MONET_CANVAS_SIZE, MONET_CANVAS_SIZE);
    return monetCtx.getImageData(0, 0, MONET_CANVAS_SIZE, MONET_CANVAS_SIZE).data;
  } catch {
    return undefined;
  }
}

async function sampleCoverFromImageUrl(
  url: string,
  fallbackAccent: string | undefined,
  signal: AbortSignal | undefined,
  analysisKey: string,
  captureMonetPixels: boolean,
): Promise<SampledCoverResult> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (typeof document === "undefined") {
    return { bundle: errorBundle(fallbackAccent, analysisKey) };
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      img.onload = null;
      img.onerror = null;
    };

    const finishAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = "";
      reject(createAbortError());
    };

    const onAbort = () => {
      finishAbort();
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = "";
      resolve({ bundle: errorBundle(fallbackAccent, analysisKey) });
    }, 2500);

    signal?.addEventListener("abort", onAbort, { once: true });

    img.onload = () => {
      if (settled) return;
      if (signal?.aborted) {
        finishAbort();
        return;
      }
      settled = true;
      cleanup();
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          resolve({ bundle: errorBundle(fallbackAccent, analysisKey) });
          return;
        }

        ctx.drawImage(img, 0, 0, 32, 32);
        const imageData = ctx.getImageData(0, 0, 32, 32);
        const bundle = extractPaletteBundleFromPixels(
          imageData.data,
          imageData.data.length,
          32,
          32,
          analysisKey,
        );
        const monetPixels =
          captureMonetPixels && bundle.analysis.source === "image"
            ? captureMonetCanvasPixels(img)
            : undefined;
        resolve({ bundle, monetPixels });
      } catch {
        resolve({ bundle: errorBundle(fallbackAccent, analysisKey) });
      }
    };

    img.onerror = () => {
      if (settled) return;
      if (signal?.aborted) {
        finishAbort();
        return;
      }
      settled = true;
      cleanup();
      resolve({ bundle: errorBundle(fallbackAccent, analysisKey) });
    };

    if (signal?.aborted) {
      finishAbort();
      return;
    }

    img.src = url;
  });
}

async function sampleMonetPixelsFromImageUrl(
  url: string,
  signal?: AbortSignal,
): Promise<Uint8ClampedArray | null> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (typeof document === "undefined") {
    return null;
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      img.onload = null;
      img.onerror = null;
    };

    const finishAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = "";
      reject(createAbortError());
    };

    const onAbort = () => {
      finishAbort();
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = "";
      resolve(null);
    }, 2500);

    signal?.addEventListener("abort", onAbort, { once: true });

    img.onload = () => {
      if (settled) return;
      if (signal?.aborted) {
        finishAbort();
        return;
      }
      settled = true;
      cleanup();
      resolve(captureMonetCanvasPixels(img) ?? null);
    };

    img.onerror = () => {
      if (settled) return;
      if (signal?.aborted) {
        finishAbort();
        return;
      }
      settled = true;
      cleanup();
      resolve(null);
    };

    if (signal?.aborted) {
      finishAbort();
      return;
    }

    img.src = url;
  });
}

/**
 * Extracts both native palette and raw analysis from an image URL.
 */
export async function extractPaletteBundleFromImageUrl(
  url: string,
  fallbackAccent?: string,
  signal?: AbortSignal,
  analysisKey = url,
): Promise<CoverPaletteBundle> {
  const sampled = await sampleCoverFromImageUrl(url, fallbackAccent, signal, analysisKey, false);
  return sampled.bundle;
}

/**
 * Extracts colors from an image element or Object URL.
 */
export async function extractPaletteFromImageUrl(
  url: string,
  fallbackAccent?: string,
  signal?: AbortSignal,
): Promise<CoverPalette> {
  const bundle = await extractPaletteBundleFromImageUrl(url, fallbackAccent, signal);
  return bundle.palette;
}

export function getCoverPaletteStyle(palette: CoverPalette, intensityValue: number): CSSProperties {
  return {
    "--cover-primary": palette.primary,
    "--cover-vibrant": palette.vibrant,
    "--cover-ambient": palette.ambient,
    "--cover-top": palette.top,
    "--cover-surface-base": palette.surface.surfaceBase,
    "--cover-surface-raised": palette.surface.surfaceRaised,
    "--cover-surface-lowered": palette.surface.surfaceLowered,
    "--cover-on-surface": palette.surface.onSurface,
    "--cover-on-surface-muted": palette.surface.onSurfaceMuted,
    "--cover-line-light": palette.surface.lineLight,
    "--cover-accent-light": palette.surface.accentLight,
    "--cover-glow-intensity": intensityValue.toString(),
  } as CSSProperties;
}

/**
 * Derives high-contrast, cover-harmonized CSS tokens for the Immersive Lyric Flow view.
 * Light tone reproduces the airy frosted-porcelain + saturated deep cover ink look;
 * dark tone produces an atmospheric midnight + luminous pastel cover ink look.
 */
export function deriveImmersiveLyricTokens(
  palette: CoverPalette,
  theme: ImmersiveLyricTheme = "light",
): { readonly resolvedTone: CoverTone; readonly style: CSSProperties } {
  const resolvedTone: CoverTone = theme === "auto" ? palette.tone : theme;
  const primaryRgb = parseColor(palette.primary) ?? [30, 96, 168];
  const vibrantRgb = parseColor(palette.vibrant) ?? primaryRgb;
  const [ph, ps] = rgbToHsl(...primaryRgb);
  const [vh, vs] = rgbToHsl(...vibrantRgb);
  // Follow the dominant cover hue whenever primary already has clear color identity (e.g. blue sky + small red branch);
  // fall back to vibrant when primary is near-achromatic (e.g. black background + vivid cyan logo).
  const hue = ps >= 0.22 ? ph : vs > ps ? vh : ph;
  const chroma = Math.max(ps, vs);

  if (resolvedTone === "light") {
    const inkSat = clamp(chroma < 0.10 ? 0.68 : Math.max(0.74, chroma * 1.24), 0.66, 0.90);
    const crestHue = (hue - 4 + 360) % 360;
    const inkRgb = hslToRgb(hue, inkSat, 0.41);
    const midRgb = hslToRgb((hue - 2 + 360) % 360, clamp(inkSat * 1.02, 0.70, 0.92), 0.49);
    const crestRgb = hslToRgb(crestHue, clamp(inkSat * 1.06, 0.76, 0.95), 0.57);
    const mistRgb = hslToRgb(crestHue, clamp(inkSat * 0.86, 0.56, 0.82), 0.74);
    const unsungRgb = hslToRgb(hue, clamp(inkSat * 0.74, 0.48, 0.68), 0.81);
    const pastRgb = hslToRgb(hue, clamp(inkSat * 0.68, 0.42, 0.64), 0.80);
    const subInkRgb = hslToRgb(hue, clamp(inkSat * 0.96, 0.62, 0.88), 0.40);
    const subMutedRgb = hslToRgb(hue, clamp(inkSat * 0.66, 0.42, 0.64), 0.76);
    const bgRgb = hslToRgb(hue, clamp(chroma * 0.55 + 0.20, 0.28, 0.72), 0.965);
    return {
      resolvedTone: "light",
      style: {
        "--lyric-flow-bg": formatRgb(bgRgb),
        "--lyric-flow-ink": formatRgb(inkRgb),
        "--lyric-flow-mid": formatRgb(midRgb),
        "--lyric-flow-crest": formatRgb(crestRgb),
        "--lyric-flow-mist": formatRgb(mistRgb),
        "--lyric-flow-ink-shadow": `rgb(${inkRgb[0]} ${inkRgb[1]} ${inkRgb[2]} / 16%)`,
        "--lyric-flow-sub-active": formatRgb(subInkRgb),
        "--lyric-flow-unsung": formatRgb(unsungRgb),
        "--lyric-flow-past": `rgb(${pastRgb[0]} ${pastRgb[1]} ${pastRgb[2]} / 88%)`,
        "--lyric-flow-sub-muted": `rgb(${subMutedRgb[0]} ${subMutedRgb[1]} ${subMutedRgb[2]} / 90%)`,
        "--lyric-flow-header-ink": "#15202e",
        "--lyric-flow-header-muted": "rgb(42 58 78 / 68%)",
        "--lyric-flow-capsule-bg": "rgb(255 255 255 / 78%)",
        "--lyric-flow-capsule-border": "rgb(255 255 255 / 92%)",
        "--lyric-flow-capsule-shadow": "0 18px 48px -12px rgb(18 34 58 / 12%), 0 2px 10px rgb(18 34 58 / 6%)",
        "--lyric-flow-pill-bg": `rgb(${inkRgb[0]} ${inkRgb[1]} ${inkRgb[2]} / 9%)`,
        "--lyric-flow-pill-active-bg": `rgb(${inkRgb[0]} ${inkRgb[1]} ${inkRgb[2]} / 16%)`,
      } as CSSProperties,
    };
  }

  const darkInkSat = clamp(chroma < 0.10 ? 0.54 : Math.max(0.64, chroma * 1.20), 0.52, 0.92);
  const darkCrestHue = (hue - 4 + 360) % 360;
  const darkInkRgb = hslToRgb(hue, darkInkSat, 0.80);
  const darkMidRgb = hslToRgb((hue - 2 + 360) % 360, clamp(darkInkSat * 1.04, 0.60, 0.94), 0.86);
  const darkCrestRgb = hslToRgb(darkCrestHue, clamp(darkInkSat * 1.08, 0.68, 0.96), 0.93);
  const darkMistRgb = hslToRgb(darkCrestHue, clamp(darkInkSat * 0.72, 0.42, 0.78), 0.62);
  const darkMutedRgb = hslToRgb(hue, clamp(darkInkSat * 0.56, 0.32, 0.62), 0.68);
  const darkSubRgb = hslToRgb(hue, clamp(darkInkSat * 0.84, 0.44, 0.82), 0.76);
  const darkBgRgb = hslToRgb(hue, clamp(chroma * 0.42 + 0.14, 0.18, 0.38), 0.10);
  return {
    resolvedTone: "dark",
    style: {
      "--lyric-flow-bg": formatRgb(darkBgRgb),
      "--lyric-flow-ink": formatRgb(darkInkRgb),
      "--lyric-flow-mid": formatRgb(darkMidRgb),
      "--lyric-flow-crest": formatRgb(darkCrestRgb),
      "--lyric-flow-mist": `rgb(${darkMistRgb[0]} ${darkMistRgb[1]} ${darkMistRgb[2]} / 68%)`,
      "--lyric-flow-ink-shadow": `rgb(${darkCrestRgb[0]} ${darkCrestRgb[1]} ${darkCrestRgb[2]} / 18%)`,
      "--lyric-flow-sub-active": formatRgb(darkSubRgb),
      "--lyric-flow-unsung": `rgb(${darkMutedRgb[0]} ${darkMutedRgb[1]} ${darkMutedRgb[2]} / 42%)`,
      "--lyric-flow-past": `rgb(${darkMutedRgb[0]} ${darkMutedRgb[1]} ${darkMutedRgb[2]} / 32%)`,
      "--lyric-flow-sub-muted": `rgb(${darkMutedRgb[0]} ${darkMutedRgb[1]} ${darkMutedRgb[2]} / 48%)`,
      "--lyric-flow-header-ink": "#f4f7fc",
      "--lyric-flow-header-muted": "rgb(212 222 238 / 68%)",
      "--lyric-flow-capsule-bg": "rgb(18 24 34 / 74%)",
      "--lyric-flow-capsule-border": "rgb(255 255 255 / 14%)",
      "--lyric-flow-capsule-shadow": "0 22px 56px -12px rgb(0 0 0 / 52%)",
      "--lyric-flow-pill-bg": "rgb(255 255 255 / 8%)",
      "--lyric-flow-pill-active-bg": `rgb(${darkInkRgb[0]} ${darkInkRgb[1]} ${darkInkRgb[2]} / 22%)`,
    } as CSSProperties,
  };
}

export interface UseCoverPaletteOptions {
  readonly enabled?: boolean;
  readonly gameModeActive?: boolean;
  readonly trackPending?: boolean;
  readonly monetExtractor?: MonetSeedExtractor;
}

function analysisStateFromCache(track: PaletteTrack | null): CoverAnalysisState {
  if (!track) return { kind: "empty" };
  if (!track.coverCacheKey) {
    return { kind: "fallback", reason: "no-cover", fallbackAccent: track.accent };
  }
  const cacheKey = track.coverCacheKey;
  const cachedAnalysis = analysisCache.get(cacheKey);
  if (cachedAnalysis) {
    if (cachedAnalysis.source === "image") {
      return { kind: "image", analysis: cachedAnalysis };
    }
    if (cachedAnalysis.source === "transparent") {
      return { kind: "fallback", reason: "transparent", fallbackAccent: track.accent };
    }
    return { kind: "fallback", reason: "error", fallbackAccent: track.accent };
  }
  if (paletteCache.has(cacheKey)) {
    return { kind: "fallback", reason: "legacy-cache", fallbackAccent: track.accent };
  }
  return { kind: "pending" };
}

/**
 * React hook to observe and resolve the cover palette and raw analysis for the active track.
 */
export function useCoverPalette(
  track: PaletteTrack | null,
  intensityLevel: GlowIntensityLevel = "standard",
  options?: UseCoverPaletteOptions,
) {
  const enabled = options?.enabled ?? true;
  const gameModeActive = options?.gameModeActive ?? false;
  const trackPending = options?.trackPending ?? false;
  const monetExtractor = options?.monetExtractor;
  const requestEpochRef = useRef(0);
  const heldAnalysisRef = useRef<CoverAnalysis | null>(null);
  const [recoveryEpoch, setRecoveryEpoch] = useState(0);
  const gameCoverRef = useRef<string | undefined>(undefined);

  const [palette, setPalette] = useState<CoverPalette>(() => {
    if (!track) return DEFAULT_PALETTE;
    const cacheKey = track.coverCacheKey || track.id;
    return paletteCache.get(cacheKey) || derivePaletteFromAccent(track.accent);
  });

  const [analysisState, setAnalysisState] = useState<CoverAnalysisState>(() => {
    const initial = analysisStateFromCache(track);
    if (initial.kind === "image") {
      heldAnalysisRef.current = initial.analysis;
    }
    return initial;
  });

  // Game mode shares bandwidth with audio. Keep the last good colors while waiting,
  // without cancelling or reissuing the cover request when the mode changes.
  useEffect(() => {
    if (!enabled || !trackPending || gameModeActive || analysisState.kind !== "holding") return;
    const timer = window.setTimeout(() => {
      if (heldAnalysisRef.current !== analysisState.heldAnalysis) return;
      heldAnalysisRef.current = null;
      setAnalysisState({ kind: "pending" });
    }, SMART_COVER_PENDING_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, trackPending, gameModeActive, analysisState]);

  // Only revisit a failed current cover once the shared limit has been lifted.
  useEffect(() => {
    const key = enabled ? track?.coverCacheKey : undefined;
    if (gameModeActive || !key || key !== gameCoverRef.current) {
      gameCoverRef.current = gameModeActive ? key : undefined;
      return;
    }
    if (analysisState.kind === "holding" || analysisState.kind === "pending") return;
    gameCoverRef.current = undefined;
    if (analysisState.kind === "fallback" && analysisState.reason === "error") {
      setRecoveryEpoch((epoch) => epoch + 1);
    }
  }, [enabled, gameModeActive, track?.coverCacheKey, analysisState]);

  useEffect(() => {
    if (!enabled) {
      heldAnalysisRef.current = null;
      return;
    }

    if (!track) {
      heldAnalysisRef.current = null;
      setPalette(DEFAULT_PALETTE);
      setAnalysisState({ kind: "empty" });
      return;
    }

    const cacheKey = track.coverCacheKey || track.id;
    const cachedPalette = paletteCache.get(cacheKey);
    const cachedAnalysis = track.coverCacheKey ? analysisCache.get(track.coverCacheKey) : undefined;

    if (cachedPalette) {
      setPalette(cachedPalette);
      if (cachedAnalysis) {
        if (cachedAnalysis.source === "image") {
          heldAnalysisRef.current = cachedAnalysis;
          setAnalysisState({ kind: "image", analysis: cachedAnalysis });
          if (!monetExtractor || cachedAnalysis.monetSeed || !track.coverCacheKey) {
            return;
          }
          // One-time lazy upgrade for covers previously sampled at 32×32 before Monet was active.
          const upgradeEpoch = ++requestEpochRef.current;
          const controller = new AbortController();
          let active = true;
          const coverKey = track.coverCacheKey;

          void (async () => {
            let lease: CoverObjectUrlLease | null = null;
            let pixels128: Uint8ClampedArray | null = null;
            try {
              lease = await acquireCoverObjectUrl(coverKey, {
                signal: controller.signal,
              });
              if (!active || controller.signal.aborted || upgradeEpoch !== requestEpochRef.current) {
                return;
              }
              pixels128 = await sampleMonetPixelsFromImageUrl(lease.url, controller.signal);
            } catch (error) {
              if (!active || controller.signal.aborted || isAbortError(error) || upgradeEpoch !== requestEpochRef.current) {
                return;
              }
              return;
            } finally {
              lease?.release();
              lease = null;
            }

            if (!pixels128 || !active || controller.signal.aborted || upgradeEpoch !== requestEpochRef.current) {
              return;
            }

            try {
              const monetSeed = await monetExtractor(pixels128, controller.signal);
              if (!active || controller.signal.aborted || upgradeEpoch !== requestEpochRef.current) {
                return;
              }
              const latestCached = analysisCache.get(coverKey);
              if (latestCached && latestCached.source === "image") {
                const upgraded: CoverAnalysis = { ...latestCached, monetSeed };
                analysisCache.set(coverKey, upgraded);
                heldAnalysisRef.current = upgraded;
                setAnalysisState({ kind: "image", analysis: upgraded });
              }
            } catch {
              // Ignore aborts or non-fatal Monet upgrade errors; existing 32×32 analysis remains intact.
            }
          })();

          return () => {
            active = false;
            controller.abort();
          };
        } else {
          heldAnalysisRef.current = null;
          setAnalysisState({
            kind: "fallback",
            reason: cachedAnalysis.source === "transparent" ? "transparent" : "error",
            fallbackAccent: track.accent,
          });
        }
      } else {
        heldAnalysisRef.current = null;
        setAnalysisState({
          kind: "fallback",
          reason: track.coverCacheKey ? "legacy-cache" : "no-cover",
          fallbackAccent: track.accent,
        });
      }
      return;
    }

    const fallback = derivePaletteFromAccent(track.accent);
    setPalette(fallback);

    if (!track.coverCacheKey) {
      paletteCache.set(cacheKey, fallback);
      heldAnalysisRef.current = null;
      setAnalysisState({
        kind: "fallback",
        reason: "no-cover",
        fallbackAccent: track.accent,
      });
      return;
    }

    const requestEpoch = ++requestEpochRef.current;
    const controller = new AbortController();
    let active = true;

    if (heldAnalysisRef.current) {
      setAnalysisState({ kind: "holding", heldAnalysis: heldAnalysisRef.current });
    } else {
      setAnalysisState({ kind: "pending" });
    }

    void (async () => {
      let lease: CoverObjectUrlLease | null = null;
      let sampled: SampledCoverResult;
      try {
        try {
          lease = await acquireCoverObjectUrl(track.coverCacheKey!, {
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted || requestEpoch !== requestEpochRef.current) {
            return;
          }
          sampled = await sampleCoverFromImageUrl(
            lease.url,
            track.accent,
            controller.signal,
            track.coverCacheKey!,
            Boolean(monetExtractor),
          );
        } finally {
          lease?.release();
          lease = null;
        }
        if (!active || controller.signal.aborted || requestEpoch !== requestEpochRef.current) {
          return;
        }

        let finalAnalysis = sampled.bundle.analysis;
        if (monetExtractor && sampled.monetPixels && finalAnalysis.source === "image") {
          try {
            const monetSeed = await monetExtractor(sampled.monetPixels, controller.signal);
            if (!active || controller.signal.aborted || requestEpoch !== requestEpochRef.current) {
              return;
            }
            finalAnalysis = { ...finalAnalysis, monetSeed };
          } catch (monetError) {
            if (!active || controller.signal.aborted || isAbortError(monetError) || requestEpoch !== requestEpochRef.current) {
              return;
            }
            // Non-abort Monet failure degrades cleanly without breaking 32×32 palette/analysis.
          }
        }

        if (finalAnalysis.source !== "error") {
          paletteCache.set(cacheKey, sampled.bundle.palette);
          analysisCache.set(track.coverCacheKey!, finalAnalysis);
        }
        setPalette(sampled.bundle.palette);
        if (finalAnalysis.source === "image") {
          heldAnalysisRef.current = finalAnalysis;
          setAnalysisState({ kind: "image", analysis: finalAnalysis });
        } else {
          heldAnalysisRef.current = null;
          setAnalysisState({
            kind: "fallback",
            reason: finalAnalysis.source === "transparent" ? "transparent" : "error",
            fallbackAccent: track.accent,
          });
        }
      } catch (error) {
        if (!active || controller.signal.aborted || isAbortError(error) || requestEpoch !== requestEpochRef.current) {
          return;
        }
        heldAnalysisRef.current = null;
        setAnalysisState({
          kind: "fallback",
          reason: "error",
          fallbackAccent: track.accent,
        });
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [track?.id, track?.coverCacheKey, track?.accent, enabled, recoveryEpoch, monetExtractor]);

  const intensityValue = GLOW_INTENSITY_VALUES[intensityLevel];
  const style = useMemo(() => getCoverPaletteStyle(palette, intensityValue), [palette, intensityValue]);

  return {
    palette,
    analysisState,
    intensityValue,
    intensityLevel,
    style,
  };
}
