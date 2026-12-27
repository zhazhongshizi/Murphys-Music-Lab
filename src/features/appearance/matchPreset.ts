import {
  capStopsChroma,
  type Oklab,
  hexToOklab,
  oklabChroma,
  oklabDistance,
  oklabToRgbGamutMapped,
  rgbToHex,
  rgbToOklab,
  shiftPresetTowardsPrimary,
} from "./colorMath";
import type { SmartCoverColor } from "./smartCoverColors";
import { APPEARANCE_PRESETS, getPresetById } from "./presets";
import { deriveStageSurfaceRoles } from "./surfaceTokens";
import type { AppearancePreset, Five, PresetId, RgbTuple } from "./types";

export interface PresetScoreEntry {
  readonly preset: AppearancePreset;
  readonly score: number;
}

export interface PresetMatchResult {
  readonly preset: AppearancePreset;
  readonly runnerUp: AppearancePreset | null;
  readonly score: number;
  readonly isGrayBranch: boolean;
  readonly reason: string;
  readonly adjustedStops: Five;
  readonly scores: readonly PresetScoreEntry[];
}

export const NEAR_GRAY_CHROMA_THRESHOLD = 0.035;
export const NEAR_GRAY_LIGHT_THRESHOLD = 0.68;
export const NEAR_GRAY_MAX_CHROMA = 0.025;
export const SMART_COLOR_MIN_PRIMARY_COVERAGE = 0.05;

// A softened unit vector in OKLab's chromatic plane. Near-neutral surfaces
// carry little hue evidence, and a dark glow can match a bright cover.
function tint({ a, b }: Oklab) {
  const scale = Math.hypot(a, b, 0.04);
  return { a: a / scale, b: b / scale };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function vividTargetAtUsableLightness(
  target: Oklab,
  chroma: number,
  preferredL: number,
  minLightness = 0.46,
  maxLightness = 0.82,
): Oklab {
  const hue = Math.atan2(target.b, target.a);
  const lowerL = Math.max(0.46, Math.min(0.82, minLightness));
  const upperL = Math.max(lowerL, Math.max(0.46, Math.min(0.82, maxLightness)));
  let best = target;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let step = 0; lowerL + step * 0.02 <= upperL + 0.0001; step += 1) {
    const L = lowerL + step * 0.02;
    const rgb = oklabToRgbGamutMapped({
      L,
      a: chroma * Math.cos(hue),
      b: chroma * Math.sin(hue),
    });
    const candidate = rgbToOklab(rgb);
    const candidateHue = Math.atan2(candidate.b, candidate.a);
    const hueError = Math.abs(Math.atan2(Math.sin(candidateHue - hue), Math.cos(candidateHue - hue)));
    const score = oklabChroma(candidate) - 0.09 * Math.abs(candidate.L - preferredL) - 0.025 * hueError;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function hueDistance(a: Oklab, b: Oklab): number {
  const ta = tint(a);
  const tb = tint(b);
  return Math.hypot(ta.a - tb.a, ta.b - tb.b);
}

function featureCacheKey(colors: readonly SmartCoverColor[] | undefined): string {
  if (!colors) return "legacy";
  return colors.map((color) =>
    `${color.rgb.join(",")}:${color.coverage.toFixed(4)}:${color.chroma.toFixed(4)}`,
  ).join(";");
}

const recentMatches = new Map<string, PresetMatchResult>();

/**
 * Deterministically matches cover features to one of the 20 preset cards.
 * The optional color families are produced from the same 32x32 image sample
 * and allow both modes to account for pale and multi-hue covers. Native uses
 * a card as a lightness template. Smart ranks and returns unmodified cards.
 */
export function matchPresetFromFeatures(
  primaryRaw: RgbTuple,
  accentRaw: RgbTuple,
  averageRgb: RgbTuple,
  smartColors?: readonly SmartCoverColor[],
  mode: "native" | "smart" = "native",
): PresetMatchResult {
  const key = [mode, primaryRaw, accentRaw, averageRgb].join("|") + `|${featureCacheKey(smartColors)}`;
  const cached = recentMatches.get(key);
  if (cached) return cached;
  const result = rankPresets(primaryRaw, accentRaw, averageRgb, smartColors, mode);
  if (recentMatches.size >= 64) recentMatches.delete(recentMatches.keys().next().value!);
  recentMatches.set(key, result);
  return result;
}

function adaptStopsToSmartColors(
  stops: Five,
  primaryRaw: RgbTuple,
  averageRgb: RgbTuple,
  colors: readonly SmartCoverColor[],
): Five {
  if (colors.length === 0) return shiftPresetTowardsPrimary(stops, primaryRaw);

  const baseline = shiftPresetTowardsPrimary(stops, primaryRaw);
  const average = rgbToOklab(averageRgb);
  const averageChroma = oklabChroma(average);
  const colorCoverage = Math.min(1, colors.reduce((sum, color) => sum + color.coverage, 0));
  const preserveNeutralLightAnchor = colorCoverage <= 0.45 && average.L >= 0.78 && averageChroma <= 0.07;
  const neutralScale = averageChroma > 0.045 ? 0.045 / averageChroma : 1;
  const neutralAnchorTarget = { a: average.a * neutralScale, b: average.b * neutralScale };
  const main = rgbToOklab(colors[0]!.rgb);
  const mainChroma = clamp(Math.max(oklabChroma(main) * 1.18, 0.045), 0.045, 0.19);
  const mainScale = mainChroma / Math.max(0.0001, oklabChroma(main));
  const mainTarget = { a: main.a * mainScale, b: main.b * mainScale };

  const secondary = colors.slice(1).find((candidate) => {
    const lab = rgbToOklab(candidate.rgb);
    return candidate.coverage >= 0.025
      && candidate.chroma >= 0.04
      && candidate.salience >= colors[0]!.salience * 0.10
      && hueDistance(main, lab) >= 0.62;
  });
  const secondaryLab = secondary ? rgbToOklab(secondary.rgb) : null;
  const tertiary = secondary
    ? colors.slice(2).find((candidate) => {
        const lab = rgbToOklab(candidate.rgb);
        return candidate.coverage >= 0.10
          && candidate.chroma >= 0.04
          && candidate.salience >= colors[0]!.salience * 0.15
          && hueDistance(main, lab) >= 0.62
          && hueDistance(secondaryLab!, lab) >= 0.45;
      })
    : undefined;
  const tertiaryLab = tertiary ? rgbToOklab(tertiary.rgb) : null;
  const secondaryChroma = secondaryLab
    ? clamp(Math.max(oklabChroma(secondaryLab) * 1.12, 0.055), 0.055, 0.19)
    : 0;

  const baselineLabs = baseline.map(hexToOklab);
  const baselinePeakChroma = Math.max(...baselineLabs.map(oklabChroma));
  const accentTargetChroma = clamp(
    Math.max(secondaryChroma * 1.45, baselinePeakChroma * 1.05),
    0.055,
    0.30,
  );
  const balancedColorPair = Boolean(secondary && (
    secondary.coverage >= 0.12
    || secondary.salience >= colors[0]!.salience * 0.25
  ));
  const denseBalancedPair = Boolean(balancedColorPair && secondary
    && colors[0]!.coverage + secondary.coverage + (tertiary?.coverage ?? 0) >= 0.65);
  // Stop 3 feeds the vibrant glow. Dense two-color covers also use the light
  // and dark anchors for their dominant hue so a bright or dark secondary
  // cannot own the whole stage backdrop.
  const accentStopIndex = secondaryLab ? 3 : -1;
  const tertiaryStopIndex = tertiaryLab ? 1 : -1;
  const anchorLabs = baselineLabs.filter((_, index) => index !== accentStopIndex && index !== tertiaryStopIndex);
  const baselineMinL = Math.min(...anchorLabs.map((lab) => lab.L));
  const baselineMaxL = Math.max(...anchorLabs.map((lab) => lab.L));
  const accentMinLightness = denseBalancedPair ? Math.max(0.46, baselineMinL + 0.06) : 0.46;
  const accentMaxLightness = denseBalancedPair ? Math.max(accentMinLightness, Math.min(0.82, baselineMaxL - 0.035)) : 0.82;
  const accentTarget = secondaryLab
    ? vividTargetAtUsableLightness(
        secondaryLab,
        accentTargetChroma,
        baselineLabs[3]!.L,
        accentMinLightness,
        accentMaxLightness,
      )
    : null;
  const tertiaryTargetChroma = tertiaryLab
    ? clamp(Math.max(oklabChroma(tertiaryLab) * 1.12, 0.05), 0.05, 0.19)
    : 0;
  const tertiaryTarget = tertiaryLab
    ? vividTargetAtUsableLightness(tertiaryLab, tertiaryTargetChroma, baselineLabs[tertiaryStopIndex]!.L)
    : null;
  const tertiaryVisibleChroma = tertiaryTarget
    ? Math.min(oklabChroma(tertiaryTarget), Math.max(0.04, oklabChroma(accentTarget ?? tertiaryTarget) * 0.82))
    : 0;
  const tertiaryVisibleScale = tertiaryTarget
    ? tertiaryVisibleChroma / Math.max(0.0001, oklabChroma(tertiaryTarget))
    : 1;
  const anchorChroma = accentTarget
    ? Math.min(mainChroma, oklabChroma(accentTarget) * 0.86)
    : mainChroma;
  const mainAnchorScale = anchorChroma / Math.max(0.0001, oklabChroma(main));
  const mainAnchorTarget = { a: main.a * mainAnchorScale, b: main.b * mainAnchorScale };
  const shouldAnchorLightExtreme = denseBalancedPair || preserveNeutralLightAnchor;
  const darkestMainAnchorIndex = denseBalancedPair
    ? baselineLabs.map((lab, index) => ({ index, L: lab.L }))
      .filter(({ index }) => index !== accentStopIndex && index !== tertiaryStopIndex)
      .sort((a, b) => a.L - b.L)[0]!.index
    : -1;
  const brightestMainAnchorIndex = shouldAnchorLightExtreme
    ? baselineLabs.map((lab, index) => ({ index, L: lab.L }))
      .filter(({ index }) => index !== accentStopIndex && index !== tertiaryStopIndex)
      .sort((a, b) => b.L - a.L)[0]!.index
    : -1;
  const mainChromaCeiling = balancedColorPair && accentTarget
    ? oklabChroma(accentTarget) * 0.86
    : Number.POSITIVE_INFINITY;

  return baselineLabs.map((lab, index) => {
    if (index === brightestMainAnchorIndex && shouldAnchorLightExtreme) {
      const L = accentTarget ? Math.max(lab.L, accentTarget.L + 0.035) : lab.L;
      const target = preserveNeutralLightAnchor ? neutralAnchorTarget : mainAnchorTarget;
      return rgbToHex(oklabToRgbGamutMapped({ L: Math.min(0.90, L), a: target.a, b: target.b }));
    }
    if (index === darkestMainAnchorIndex && denseBalancedPair) {
      return rgbToHex(oklabToRgbGamutMapped({ L: lab.L, a: mainAnchorTarget.a, b: mainAnchorTarget.b }));
    }
    if (index === tertiaryStopIndex && tertiaryTarget) {
      return rgbToHex(oklabToRgbGamutMapped({
        L: lab.L,
        a: tertiaryTarget.a * tertiaryVisibleScale,
        b: tertiaryTarget.b * tertiaryVisibleScale,
      }));
    }
    const isAccentStop = index === accentStopIndex && secondaryLab !== null;
    if (isAccentStop && accentTarget) {
      return rgbToHex(oklabToRgbGamutMapped(accentTarget));
    }
    const targetLab = isAccentStop ? secondaryLab! : main;
    const targetChroma = isAccentStop ? accentTargetChroma : mainChroma;
    const targetScale = targetChroma / Math.max(0.0001, oklabChroma(targetLab));
    const target = { a: targetLab.a * targetScale, b: targetLab.b * targetScale };
    const currentChroma = oklabChroma(lab);
    const strength = isAccentStop
      ? 0.92
      : (index === 1 || index === 2)
        ? (currentChroma < 0.035 ? 0.78 : 0.64)
        : (currentChroma < 0.035 ? 0.60 : 0.43);
    let a = lab.a * (1 - strength) + target.a * strength;
    let b = lab.b * (1 - strength) + target.b * strength;
    // Preserve the preset's luminance progression and most of its chroma
    // contrast while ensuring the cover color remains perceptible after glow
    // mixing. This cap also prevents highly saturated covers from clipping.
    let resultingChroma = Math.hypot(a, b);
    if (!isAccentStop && resultingChroma > mainChromaCeiling) {
      const scale = mainChromaCeiling / resultingChroma;
      a *= scale;
      b *= scale;
      resultingChroma = mainChromaCeiling;
    }
    const maxChroma = Math.max(targetChroma * 1.55, currentChroma * 1.05, 0.055);
    const chromaScale = resultingChroma > maxChroma ? maxChroma / resultingChroma : 1;
    return rgbToHex(oklabToRgbGamutMapped({
      L: lab.L,
      a: a * chromaScale,
      b: b * chromaScale,
    }));
  }) as unknown as Five;
}

function rankPresets(
  primaryRaw: RgbTuple,
  accentRaw: RgbTuple,
  averageRgb: RgbTuple,
  smartColors: readonly SmartCoverColor[] | undefined,
  mode: "native" | "smart",
): PresetMatchResult {
  const pLab = rgbToOklab(primaryRaw);
  const vLab = rgbToOklab(accentRaw);
  const avgLab = rgbToOklab(averageRgb);
  const meanL = avgLab.L;
  const useDistribution = smartColors !== undefined;
  const colors = (smartColors ?? []).filter((color) => color.coverage >= SMART_COLOR_MIN_PRIMARY_COVERAGE);

  const pChroma = oklabChroma(pLab);
  const vChroma = oklabChroma(vLab);
  const maxInputChroma = Math.max(pChroma, vChroma);
  const grayByDistribution = useDistribution
    ? colors.length === 0
    : maxInputChroma < NEAR_GRAY_CHROMA_THRESHOLD;

  if (grayByDistribution) {
    const grayId: PresetId = meanL > NEAR_GRAY_LIGHT_THRESHOLD ? "13" : "03";
    const preset = getPresetById(grayId);
    return {
      preset,
      runnerUp: null,
      score: 0,
      isGrayBranch: true,
      reason: "近灰封面 · 低彩度优先",
      adjustedStops: mode === "smart" ? preset.stops : capStopsChroma(preset.stops, NEAR_GRAY_MAX_CHROMA),
      scores: [{ preset, score: 0 }],
    };
  }

  const primary = tint(pLab);
  const average = tint(avgLab);
  const distance = (color: string) => {
    const t = tint(hexToOklab(color));
    return 0.8 * Math.hypot(t.a - primary.a, t.b - primary.b)
      + 0.2 * Math.hypot(t.a - average.a, t.b - average.b);
  };
  const accentWeight = 0.20 * Math.min(1, oklabDistance(pLab, vLab) / 0.12);
  const featureLabs = colors.map((color) => ({
    lab: rgbToOklab(color.rgb),
    weight: color.salience,
  }));
  const totalFeatureWeight = featureLabs.reduce((sum, feature) => sum + feature.weight, 0);

  const scored: PresetScoreEntry[] = APPEARANCE_PRESETS.map((preset) => {
    const stops = mode === "smart" ? preset.stops : shiftPresetTowardsPrimary(preset.stops, primaryRaw);
    const stopLabs = stops.map(hexToOklab);
    const nearP = Math.min(...stopLabs.map((s) => oklabDistance(pLab, s)));
    const nearV = Math.min(...stopLabs.map((s) => oklabDistance(vLab, s)));
    const stopMeanL = stopLabs.reduce((sum, s) => sum + s.L, 0) / stopLabs.length;
    const stopPeakC = Math.max(...stopLabs.map(oklabChroma));

    const dark = deriveStageSurfaceRoles(stops, "dark", "standard");
    const light = deriveStageSurfaceRoles(stops, "light", "standard");
    const visible =
      0.35 * distance(dark.compositedBackdrop) +
      0.35 * distance(dark.glowPrimary) +
      0.10 * distance(dark.base) +
      0.15 * distance(light.glowPrimary) +
      0.05 * distance(light.compositedBackdrop);

    const featureDistance = useDistribution && totalFeatureWeight > 0
      ? featureLabs.reduce((sum, feature) => {
          const roles = [
            dark.glowPrimary,
            dark.glowVibrant,
            dark.glowTop,
            dark.compositedBackdrop,
            light.glowPrimary,
            light.glowVibrant,
            light.glowTop,
            light.compositedBackdrop,
          ];
          const nearest = Math.min(...roles.map((role) => {
            const roleLab = hexToOklab(role);
            return 0.78 * hueDistance(feature.lab, roleLab)
              + 1.3 * Math.abs(oklabChroma(feature.lab) - oklabChroma(roleLab));
          }));
          // Salience stays absolute instead of being normalized to the colorful
          // minority. This keeps a small logo from owning a mostly neutral cover.
          return sum + nearest * feature.weight;
        }, 0)
      : 0;

    const score = useDistribution
      ? 0.26 * featureDistance +
        0.06 * visible +
        0.13 * nearP +
        0.055 * accentWeight * nearV +
        0.025 * Math.abs(stopMeanL - meanL) +
        0.025 * Math.abs(stopPeakC - maxInputChroma)
      : 0.12 * visible +
        0.30 * nearP +
        accentWeight * nearV +
        0.04 * Math.abs(stopMeanL - meanL) +
        0.05 * Math.abs(stopPeakC - maxInputChroma);

    return { preset, score };
  }).sort((a, b) => a.score - b.score || a.preset.id.localeCompare(b.preset.id));

  const best = scored[0]!;
  const runnerUp = scored[1]?.preset ?? null;
  const adjustedStops = mode === "smart"
    ? best.preset.stops
    : useDistribution
      ? adaptStopsToSmartColors(best.preset.stops, primaryRaw, averageRgb, colors)
      : shiftPresetTowardsPrimary(best.preset.stops, primaryRaw);

  return {
    preset: best.preset,
    runnerUp,
    score: best.score,
    isGrayBranch: false,
    reason: runnerUp
      ? `按封面色群与舞台底色、主光匹配 · 次选 ${runnerUp.id} ${runnerUp.name}`
      : "按封面色群与舞台底色、主光匹配",
    adjustedStops,
    scores: scored,
  };
}
