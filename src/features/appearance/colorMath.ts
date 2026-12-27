import type { Five, Hex, RgbTuple } from "./types";

export interface Oklab {
  readonly L: number;
  readonly a: number;
  readonly b: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function parseHex(hex: string): RgbTuple | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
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

export function parseRgbString(color: string): RgbTuple | null {
  const hex = parseHex(color);
  if (hex) return hex;
  const match = color.trim().match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  if (![r, g, b].every(Number.isFinite)) return null;
  return [
    clamp(Math.round(r), 0, 255),
    clamp(Math.round(g), 0, 255),
    clamp(Math.round(b), 0, 255),
  ];
}

export function rgbToHex(rgb: RgbTuple): Hex {
  const toByte = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${toByte(rgb[0])}${toByte(rgb[1])}${toByte(rgb[2])}`;
}

export function formatRgbSpace(rgb: RgbTuple): string {
  return `${clamp(Math.round(rgb[0]), 0, 255)} ${clamp(Math.round(rgb[1]), 0, 255)} ${clamp(Math.round(rgb[2]), 0, 255)}`;
}

export function srgbChannelToLinear(channel255: number): number {
  const c = clamp(channel255, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgbChannel(linear: number): number {
  const c = clamp(linear, 0, 1);
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055;
  return clamp(Math.round(srgb * 255), 0, 255);
}

export function relativeLuminanceRgb(rgb: RgbTuple): number {
  return (
    0.2126 * srgbChannelToLinear(rgb[0]) +
    0.7152 * srgbChannelToLinear(rgb[1]) +
    0.0722 * srgbChannelToLinear(rgb[2])
  );
}

export function contrastRatioRgb(fg: RgbTuple, bg: RgbTuple): number {
  const l1 = relativeLuminanceRgb(fg);
  const l2 = relativeLuminanceRgb(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function contrastRatioHex(fg: Hex, bg: Hex): number {
  const fgRgb = parseHex(fg) ?? [255, 255, 255];
  const bgRgb = parseHex(bg) ?? [0, 0, 0];
  return contrastRatioRgb(fgRgb, bgRgb);
}

export function compositeOverRgb(fg: RgbTuple, alpha: number, bg: RgbTuple): RgbTuple {
  const a = clamp(alpha, 0, 1);
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

export function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const k = clamp(t, 0, 1);
  return [
    Math.round(a[0] * (1 - k) + b[0] * k),
    Math.round(a[1] * (1 - k) + b[1] * k),
    Math.round(a[2] * (1 - k) + b[2] * k),
  ];
}

export function mixHex(a: string, b: string, t: number): Hex {
  const rgbA = parseRgbString(a) ?? [0, 0, 0];
  const rgbB = parseRgbString(b) ?? [255, 255, 255];
  return rgbToHex(mixRgb(rgbA, rgbB, t));
}

export function rgbToOklab(rgb: RgbTuple): Oklab {
  const r = srgbChannelToLinear(rgb[0]);
  const g = srgbChannelToLinear(rgb[1]);
  const b = srgbChannelToLinear(rgb[2]);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function hexToOklab(hex: string): Oklab {
  return rgbToOklab(parseRgbString(hex) ?? [128, 128, 128]);
}

function oklabToLinearSrgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function inSrgbGamut(lr: number, lg: number, lb: number): boolean {
  const eps = 1e-4;
  return lr >= -eps && lr <= 1 + eps && lg >= -eps && lg <= 1 + eps && lb >= -eps && lb <= 1 + eps;
}

/**
 * Converts OKLab to sRGB using OKLCH chroma bisection so out-of-gamut colors never hue-shift via channel clipping.
 */
export function oklabToRgbGamutMapped(lab: Oklab): RgbTuple {
  const L = clamp(lab.L, 0, 1);
  if (L <= 0) return [0, 0, 0];
  if (L >= 1) return [255, 255, 255];

  const direct = oklabToLinearSrgb(L, lab.a, lab.b);
  if (inSrgbGamut(direct[0], direct[1], direct[2])) {
    return [
      linearToSrgbChannel(direct[0]),
      linearToSrgbChannel(direct[1]),
      linearToSrgbChannel(direct[2]),
    ];
  }

  let lo = 0;
  let hi = 1;
  let best = oklabToLinearSrgb(L, 0, 0);
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) * 0.5;
    const candidate = oklabToLinearSrgb(L, lab.a * mid, lab.b * mid);
    if (inSrgbGamut(candidate[0], candidate[1], candidate[2])) {
      lo = mid;
      best = candidate;
    } else {
      hi = mid;
    }
  }

  return [
    linearToSrgbChannel(best[0]),
    linearToSrgbChannel(best[1]),
    linearToSrgbChannel(best[2]),
  ];
}

export function oklabChroma(lab: Oklab): number {
  return Math.hypot(lab.a, lab.b);
}

export function oklabDistance(x: Oklab, y: Oklab): number {
  return Math.hypot((x.L - y.L) * 0.65, x.a - y.a, x.b - y.b);
}

/**
 * Ensures foreground meets `minRatio` contrast against `background` (and optional extra check backgrounds)
 * by binary-searching OKLab L toward light or dark while preserving hue and mapping chroma into sRGB gamut.
 */
export function ensureContrastHex(
  foregroundHex: string,
  backgroundHex: string,
  minRatio: number,
  extraBackgrounds: readonly string[] = [],
): Hex {
  const bgRgb = parseRgbString(backgroundHex) ?? [17, 20, 16];
  const extraBgs = extraBackgrounds.map((c) => parseRgbString(c) ?? bgRgb);
  const allBgs = [bgRgb, ...extraBgs];

  const minContrast = (fg: RgbTuple) =>
    allBgs.reduce((acc, bg) => Math.min(acc, contrastRatioRgb(fg, bg)), Number.POSITIVE_INFINITY);

  const fgRgb = parseRgbString(foregroundHex) ?? [240, 240, 240];
  if (minContrast(fgRgb) >= minRatio) {
    return rgbToHex(fgRgb);
  }

  const fgLab = rgbToOklab(fgRgb);
  const bgLum = relativeLuminanceRgb(bgRgb);
  const goDark = bgLum > 0.22;
  const extremeRgb: RgbTuple = goDark ? [8, 9, 11] : [255, 255, 255];

  let lo = fgLab.L;
  let hi = goDark ? 0 : 1;
  let bestRgb: RgbTuple | null = null;

  for (let i = 0; i < 18; i += 1) {
    const midL = (lo + hi) * 0.5;
    const candidate = oklabToRgbGamutMapped({ L: midL, a: fgLab.a, b: fgLab.b });
    if (minContrast(candidate) >= minRatio) {
      bestRgb = candidate;
      hi = midL;
    } else {
      lo = midL;
    }
  }

  if (bestRgb && minContrast(bestRgb) >= minRatio) {
    return rgbToHex(bestRgb);
  }

  // Fallback: blend toward pure neutral ink/paper if chroma-preserved L reaches boundary
  for (let i = 1; i <= 24; i += 1) {
    const candidate = mixRgb(fgRgb, extremeRgb, i / 24);
    if (minContrast(candidate) >= minRatio) {
      return rgbToHex(candidate);
    }
  }

  return rgbToHex(extremeRgb);
}

/**
 * Caps OKLCH chroma for near-gray / neutral presets (e.g. max C <= 0.025).
 */
export function capStopsChroma(stops: Five, maxChroma: number): Five {
  return stops.map((hex) => {
    const lab = hexToOklab(hex);
    const c = oklabChroma(lab);
    if (c <= maxChroma || c === 0) return hex;
    const scale = maxChroma / c;
    return rgbToHex(oklabToRgbGamutMapped({ L: lab.L, a: lab.a * scale, b: lab.b * scale }));
  }) as unknown as Five;
}

/**
 * Gently shifts a matched preset's 5 stops toward the real cover's primary color in OKLab,
 * preserving stop order, local luminance structure, and sRGB gamut.
 */
export function shiftPresetTowardsPrimary(stops: Five, primaryRgb: RgbTuple): Five {
  const primaryLab = rgbToOklab(primaryRgb);
  const stopLabs = stops.map(hexToOklab);

  let closest = stopLabs[0]!;
  let minDist = Number.POSITIVE_INFINITY;
  for (const stop of stopLabs) {
    const dist = oklabDistance(primaryLab, stop);
    if (dist < minDist) {
      minDist = dist;
      closest = stop;
    }
  }

  let dL = 0.15 * (primaryLab.L - closest.L);
  let da = 0.15 * (primaryLab.a - closest.a);
  let db = 0.15 * (primaryLab.b - closest.b);

  dL = clamp(dL, -0.035, 0.035);
  const chromaLen = Math.hypot(da, db);
  if (chromaLen > 0.02) {
    const scale = 0.02 / chromaLen;
    da *= scale;
    db *= scale;
  }

  return stopLabs.map((stop) =>
    rgbToHex(
      oklabToRgbGamutMapped({
        L: clamp(stop.L + dL, 0.01, 0.99),
        a: stop.a + da,
        b: stop.b + db,
      }),
    ),
  ) as unknown as Five;
}

export function sortStopsByChroma(stops: readonly Hex[]): readonly Hex[] {
  return stops.slice().sort((a, b) => oklabChroma(hexToOklab(b)) - oklabChroma(hexToOklab(a)));
}

export function sortStopsByLuminance(stops: readonly Hex[]): readonly Hex[] {
  return stops.slice().sort((a, b) => {
    const rgbA = parseHex(a) ?? [0, 0, 0];
    const rgbB = parseHex(b) ?? [0, 0, 0];
    return relativeLuminanceRgb(rgbA) - relativeLuminanceRgb(rgbB);
  });
}
