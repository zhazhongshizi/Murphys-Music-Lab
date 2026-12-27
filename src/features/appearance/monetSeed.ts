import {
  argbFromRgb,
  Hct,
  hexFromArgb,
  QuantizerCelebi,
  Score,
} from "@material/material-color-utilities";
import type {
  HctTriple,
  Hex,
  MonetCoverSeed,
  MonetGrayGuardMode,
  MonetSeedCandidate,
  RgbTuple,
} from "./types";

// Impossible opaque ARGB (alpha = 0) so we can detect when Score.score rejected every
// quantized color instead of silently falling back to Google Blue (#4285F4).
const SCORE_FALLBACK_SENTINEL = 0x00000001;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function argbToHexUpper(argb: number): Hex {
  return hexFromArgb(argb).toUpperCase() as Hex;
}

function hctToTriple(hct: Hct): HctTriple {
  return {
    h: round1(hct.hue),
    c: round1(hct.chroma),
    t: round1(hct.tone),
  };
}

function hashRgbaContent(rgba: Uint8Array | Uint8ClampedArray): number {
  let hash = 2166136261;
  const step = rgba.length > 8192 ? 16 : 4;
  for (let i = 0; i < rgba.length; i += step) {
    hash ^= rgba[i] ?? 0;
    hash = Math.imul(hash, 16777619);
    hash ^= rgba[i + 1] ?? 0;
    hash = Math.imul(hash, 16777619);
    hash ^= rgba[i + 2] ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  hash ^= rgba.length;
  return (hash >>> 0) || 1;
}

/**
 * QuantizerWsmeans calls Math.random() for initial cluster index assignment.
 * Scoped deterministic PRNG guarantees identical pixels always produce identical Monet seeds.
 */
function withDeterministicRandom<T>(seedInit: number, fn: () => T): T {
  const origRandom = Math.random;
  let state = (seedInit >>> 0) || 1;
  Math.random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  try {
    return fn();
  } finally {
    Math.random = origRandom;
  }
}

/**
 * Extracts official Material Color Utilities QuantizerCelebi + Score seed from RGBA pixels
 * (128×128 in normal cover pipeline), with explicit grayscale/low-chroma protection so B&W
 * covers never turn into default Google Blue (#4285F4).
 *
 * Kept free of UI/React/scheme imports so the dedicated Monet Web Worker stays minimal.
 */
export function extractMonetCoverSeed(rgba: Uint8Array | Uint8ClampedArray): MonetCoverSeed {
  const pixels: number[] = [];
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;

  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] ?? 255;
    if (a < 128) continue;
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    pixels.push(argbFromRgb(r, g, b));
    rSum += r;
    gSum += g;
    bSum += b;
  }

  if (pixels.length === 0) {
    const neutral = Hct.from(0, 0, 50);
    const argb = neutral.toInt();
    const hex = argbToHexUpper(argb);
    return {
      seedArgb: argb,
      seedHex: hex,
      seedHct: hctToTriple(neutral),
      rawScoreHex: null,
      rawScoreHitFallback: true,
      candidates: [],
      averageHex: hex,
      averageHct: hctToTriple(neutral),
      meanChroma: 0,
      peakChroma: 0,
      colorfulRatio12: 0,
      colorfulRatio18: 0,
      grayGuard: "monochrome",
      grayReason: "无有效像素 · 使用中性灰阶方案",
    };
  }

  const avgRgb: RgbTuple = [
    Math.round(rSum / pixels.length),
    Math.round(gSum / pixels.length),
    Math.round(bSum / pixels.length),
  ];
  const avgArgb = argbFromRgb(avgRgb[0], avgRgb[1], avgRgb[2]);
  const averageHct = Hct.fromInt(avgArgb);
  const averageHex = argbToHexUpper(avgArgb);

  const quantized = withDeterministicRandom(hashRgbaContent(rgba), () =>
    QuantizerCelebi.quantize(pixels, 128),
  );

  let totalPop = 0;
  let chromaWeightedSum = 0;
  let colorfulPop12 = 0;
  let colorfulPop18 = 0;
  let peakChroma = 0;

  for (const [argb, pop] of quantized.entries()) {
    totalPop += pop;
    const hct = Hct.fromInt(argb);
    chromaWeightedSum += hct.chroma * pop;
    if (hct.chroma >= 12) colorfulPop12 += pop;
    if (hct.chroma >= 18) colorfulPop18 += pop;
  }
  const minPeakPop = Math.max(1, totalPop * 0.01);
  for (const [argb, pop] of quantized.entries()) {
    if (pop >= minPeakPop) {
      const hct = Hct.fromInt(argb);
      if (hct.chroma > peakChroma) peakChroma = hct.chroma;
    }
  }

  const meanChroma = totalPop > 0 ? chromaWeightedSum / totalPop : 0;
  const colorfulRatio12 = totalPop > 0 ? colorfulPop12 / totalPop : 0;
  const colorfulRatio18 = totalPop > 0 ? colorfulPop18 / totalPop : 0;

  const scored = Score.score(quantized, {
    desired: 4,
    fallbackColorARGB: SCORE_FALLBACK_SENTINEL,
    filter: true,
  });

  const hitFallback = scored.length === 0 || scored[0] === SCORE_FALLBACK_SENTINEL;
  const validScored = hitFallback ? [] : scored.filter((c) => c !== SCORE_FALLBACK_SENTINEL);
  const candidates: MonetSeedCandidate[] = validScored.map((argb) => ({
    argb,
    hex: argbToHexUpper(argb),
    hct: hctToTriple(Hct.fromInt(argb)),
  }));

  const rawTop = candidates[0] ?? null;

  let grayGuard: MonetGrayGuardMode = "none";
  let grayReason: string | null = null;
  let finalSeedHct: Hct;

  if (hitFallback) {
    grayGuard = "monochrome";
    grayReason = "灰阶保护 · 无显著彩色簇，改用中性灰阶方案";
    finalSeedHct = Hct.from(averageHct.hue, 0, clamp(averageHct.tone, 20, 80));
  } else if (meanChroma < 5.0 && colorfulRatio12 < 0.02 && (rawTop?.hct.c ?? 0) < 12) {
    grayGuard = "monochrome";
    grayReason = `灰阶保护 · 全图彩度极低（均值 C=${round1(meanChroma)}），改用中性灰阶方案`;
    finalSeedHct = Hct.from(averageHct.hue, 0, clamp(averageHct.tone, 20, 80));
  } else if (meanChroma < 7.0 && colorfulRatio12 < 0.04 && (rawTop?.hct.c ?? 0) < 11) {
    grayGuard = "neutral";
    grayReason = `低彩保护 · 极淡纸面/灰调封面（均值 C=${round1(meanChroma)}），改用轻染中性方案`;
    finalSeedHct = Hct.fromInt(rawTop!.argb);
  } else {
    finalSeedHct = Hct.fromInt(rawTop!.argb);
  }

  const seedArgb = finalSeedHct.toInt();

  return {
    seedArgb,
    seedHex: argbToHexUpper(seedArgb),
    seedHct: hctToTriple(finalSeedHct),
    rawScoreHex: rawTop?.hex ?? null,
    rawScoreHitFallback: hitFallback,
    candidates,
    averageHex,
    averageHct: hctToTriple(averageHct),
    meanChroma: round1(meanChroma),
    peakChroma: round1(peakChroma),
    colorfulRatio12: Math.round(colorfulRatio12 * 1000) / 1000,
    colorfulRatio18: Math.round(colorfulRatio18 * 1000) / 1000,
    grayGuard,
    grayReason,
  };
}
