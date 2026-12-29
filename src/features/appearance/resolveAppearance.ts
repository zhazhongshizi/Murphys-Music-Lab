import type { CSSProperties } from "react";
import { resolveEffectiveStroke } from "./effectiveStroke";
export { resolveEffectiveStroke } from "./effectiveStroke";
import type {
  CoverAnalysisState,
  CoverPalette,
  CoverTone,
  GlowIntensityLevel,
  ImmersiveLyricTheme,
} from "../stage/coverPalette";
import {
  deriveImmersiveLyricTokens,
  getCoverPaletteStyle,
  GLOW_INTENSITY_VALUES,
} from "../stage/coverPalette";
import {
  getMaterialEnergy,
  getMaterialMotion,
  getMaterialOpacityPercent,
  getMaterialSpeed,
  getMonetStyle,
} from "./appearancePreferences";
import {
  ensureContrastHex,
  formatRgbSpace,
  mixHex,
  parseHex,
  parseRgbString,
  relativeLuminanceRgb,
  rgbToHex,
} from "./colorMath";
import { getMaterialById } from "./materials";
import { matchPresetFromFeatures } from "./matchPreset";
import {
  deriveFallbackMonetSeedFromAnalysis,
  getMonetStyleMeta,
  resolveMonetImmersiveTokens,
  resolveMonetRhineTokens,
  resolveMonetStageTokens,
} from "./monetEngine";
import { getPresetById } from "./presets";
import {
  buildImmersiveSurfaceTokens,
  buildNeutralFallbackStops,
  deriveCardImmersiveTokens,
  deriveCardRhineTokens,
  deriveLyricInkTokens,
  deriveStageSurfaceRoles,
  hexStopsFromColors,
  NEUTRAL_PAPER_STOPS,
  type LyricInkTokens,
} from "./surfaceTokens";
import type {
  AppearancePreset,
  AppearanceV1,
  Five,
  HctTriple,
  Hex,
  MaterialDynamicPalette,
  MaterialId,
  MaterialMotionMode,
  MaterialStrength,
  MonetCoverSeed,
  MonetGrayGuardMode,
  MonetStyle,
  Stroke,
} from "./types";

export const APPEARANCE_ALGORITHM_VERSION = 3;

export type PaletteResolutionSource =
  | "native"
  | "fixed"
  | "frozen"
  | "smart-hit"
  | "smart-gray"
  | "smart-holding"
  | "smart-pending"
  | "smart-fallback"
  | "monet-hit"
  | "monet-gray"
  | "monet-holding"
  | "monet-pending"
  | "monet-fallback";

export interface ResolvedMonetInfo {
  readonly style: MonetStyle;
  readonly styleLabel: string;
  readonly shortLabel: string;
  readonly englishLabel: string;
  readonly schemeClassName: string;
  readonly seedHex: Hex;
  readonly seedHct: HctTriple;
  readonly grayGuard: MonetGrayGuardMode;
  readonly grayReason: string | null;
  readonly smartMaterialPreset: AppearancePreset | null;
}

export interface ResolveAppearanceInput {
  readonly preferences: AppearanceV1;
  readonly nativePalette: CoverPalette;
  readonly coverAnalysis: CoverAnalysisState;
  readonly view: "stage" | "lyrics" | "library";
  readonly uiMode: "normal" | "terminal" | "rhine";
  readonly immersiveTheme: ImmersiveLyricTheme;
  readonly hasTrack: boolean;
  readonly glowIntensity: GlowIntensityLevel;
  readonly lyricMotionEnabled: boolean;
  readonly stageWordSweepEnabled: boolean;
  readonly gameModeActive: boolean;
  readonly reducedMotion: boolean;
  readonly forcedColors: boolean;
}

export interface ResolvedGlowColors {
  readonly primary: string;
  readonly vibrant: string;
  readonly ambient: string;
  readonly top: string;
}

export interface ResolvedAppearance {
  readonly resultKey: string;
  readonly themeActive: boolean;
  readonly paletteSource: PaletteResolutionSource;
  readonly statusLabel: string;
  readonly detailReason: string;
  readonly canPinMatch: boolean;
  readonly resolvedPreset: AppearancePreset | null;
  readonly runnerUpPreset: AppearancePreset | null;
  readonly monetInfo: ResolvedMonetInfo | null;
  readonly resolvedStops: Five | null;
  readonly stageTone: CoverTone;
  readonly shellStyle: CSSProperties;
  readonly glowColors: ResolvedGlowColors;
  readonly glowPaletteKey: string;
  readonly spectrumPaletteKey: string;
  readonly immersiveResolvedTone: CoverTone;
  readonly immersiveGlowIntensity: GlowIntensityLevel;
  readonly immersiveStyle: CSSProperties;
  readonly rhineStyle: CSSProperties;
  readonly rhineLyricStyle: CSSProperties;
  readonly stageLyricStyle: CSSProperties;
  readonly effectiveStageStroke: Stroke;
  readonly effectiveImmersiveStroke: Stroke;
  readonly effectiveRhineStroke: Stroke;
  readonly materialId: MaterialId | null;
  readonly materialStrength: MaterialStrength;
  readonly materialMotion: MaterialMotionMode;
  readonly effectiveMaterialMotion: MaterialMotionMode;
  readonly materialSpeed: number;
  readonly materialEnergy: number;
  readonly materialOpacityPercent: number;
  readonly materialTone: CoverTone;
  readonly materialOpacityStage: number;
  readonly materialOpacityImmersive: number;
  readonly materialOpacityRhine: number;
  readonly dynamicMaterialOpacityStage: number;
  readonly dynamicMaterialOpacityImmersive: number;
  readonly dynamicMaterialOpacityRhine: number;
  readonly materialPaletteStage: MaterialDynamicPalette;
  readonly materialPaletteImmersive: MaterialDynamicPalette;
  readonly materialPaletteRhine: MaterialDynamicPalette;
}

function cssColorToHex(value: string | undefined, fallback: Hex): Hex {
  if (!value) return fallback;
  const rgb = parseRgbString(value);
  return rgb ? rgbToHex(rgb) : fallback;
}

function deriveDynamicMaterialPalette(
  tone: CoverTone,
  backdrop: Hex,
  accentCandidate: Hex,
  glowColors: ResolvedGlowColors,
): MaterialDynamicPalette {
  const glowPrimary = cssColorToHex(glowColors.primary, accentCandidate);
  const glowVibrant = cssColorToHex(glowColors.vibrant, accentCandidate);
  const glowAmbient = cssColorToHex(glowColors.ambient, backdrop);
  const glowTop = cssColorToHex(glowColors.top, glowPrimary);
  const tintedInk =
    tone === "dark"
      ? mixHex(accentCandidate, "#F4FCFE", 0.34)
      : mixHex(accentCandidate, "#1C1A18", 0.26);
  const ink = ensureContrastHex(tintedInk, backdrop, 4.5);
  return {
    ink,
    backdrop,
    glowPrimary,
    glowVibrant,
    glowAmbient,
    glowTop,
  };
}

function toRgbaString(hex: Hex, alpha = 1): string {
  const rgb = parseHex(hex) ?? [24, 33, 31];
  if (alpha >= 1) return `rgb(${formatRgbSpace(rgb)})`;
  return `rgb(${formatRgbSpace(rgb)} / ${Math.round(alpha * 100)}%)`;
}

function buildLyricCssVars(tokens: LyricInkTokens, stroke: Stroke, prefix: "wipe" | "flow"): CSSProperties {
  const vars: Record<string, string> = {
    "--lyric-stroke-ink": tokens.ink,
    "--lyric-stroke-mid": tokens.mid,
    "--lyric-stroke-crest": tokens.crest,
    "--lyric-stroke-mist": tokens.mist,
    "--lyric-stroke-unsung": tokens.unsung,
    "--lyric-stroke-past": tokens.past,
    "--lyric-stroke-sub-active": tokens.subActive,
    "--lyric-stroke-sub-muted": tokens.subMuted,
    "--lyric-stroke-line-start": tokens.lineStart,
    "--lyric-stroke-line-end": tokens.lineEnd,
  };
  if (prefix === "wipe") {
    vars["--lyric-wipe-ink"] = tokens.ink;
    vars["--lyric-wipe-mid"] = tokens.mid;
    vars["--lyric-wipe-crest"] = tokens.crest;
    vars["--lyric-wipe-mist"] = tokens.mist;
    vars["--lyric-wipe-unsung"] = tokens.unsung;
  } else {
    vars["--lyric-flow-ink"] = tokens.ink;
    vars["--lyric-flow-mid"] = tokens.mid;
    vars["--lyric-flow-crest"] = tokens.crest;
    vars["--lyric-flow-mist"] = tokens.mist;
    vars["--lyric-flow-unsung"] = tokens.unsung;
    vars["--lyric-flow-past"] = tokens.past;
    vars["--lyric-flow-sub-active"] = tokens.subActive;
    vars["--lyric-flow-sub-muted"] = tokens.subMuted;
  }
  if (stroke === "solid") {
    vars["--lyric-stroke-mode"] = "solid";
  } else if (stroke === "line") {
    vars["--lyric-stroke-mode"] = "line";
  }
  return vars as CSSProperties;
}

export function resolveAppearance(input: ResolveAppearanceInput): ResolvedAppearance {
  const {
    preferences,
    nativePalette,
    coverAnalysis,
    view,
    uiMode,
    immersiveTheme,
    hasTrack,
    glowIntensity,
    lyricMotionEnabled,
    stageWordSweepEnabled,
    gameModeActive,
    reducedMotion,
    forcedColors,
  } = input;

  const intensityValue = GLOW_INTENSITY_VALUES[glowIntensity];
  const monetStyle = getMonetStyle(preferences);
  const monetStyleMeta = getMonetStyleMeta(monetStyle);

  // 1. Resolve interface palette source (native / fixed / smart / monet)
  let paletteSource: PaletteResolutionSource = "native";
  let resolvedPreset: AppearancePreset | null = null;
  let runnerUpPreset: AppearancePreset | null = null;
  let resolvedStops: Five | null = null;
  let monetSeed: MonetCoverSeed | null = null;
  let smartMaterialPreset: AppearancePreset | null = null;
  let statusLabel = "原生默认";
  let detailReason = "保留音乐温室默认视觉";
  let canPinMatch = false;
  const analysis = coverAnalysis.kind === "image" ? coverAnalysis.analysis
    : coverAnalysis.kind === "holding" ? coverAnalysis.heldAnalysis : null;

  if (preferences.mode === "fixed") {
    resolvedPreset = getPresetById(preferences.fixedId);
    if (preferences.frozenStops) {
      paletteSource = "frozen";
      resolvedStops = preferences.frozenStops;
      statusLabel = `已固定 · ${resolvedPreset.id} ${resolvedPreset.name}`;
      detailReason = "固定了智能微调色带 · 换歌保持配色";
    } else {
      paletteSource = "fixed";
      resolvedStops = resolvedPreset.stops;
      statusLabel = `自选 · ${resolvedPreset.id} ${resolvedPreset.name}`;
      detailReason = `固定色卡 · 默认材质 ${getMaterialById(resolvedPreset.defaultMaterialId).name}`;
    }
  } else if (preferences.mode === "monet") {
    const hasUsableAnalysis = Boolean(
      analysis && (analysis.monetSeed || (analysis.primaryRaw && analysis.accentRaw && analysis.averageRgb)),
    );
    if (hasUsableAnalysis && analysis) {
      monetSeed = analysis.monetSeed ?? deriveFallbackMonetSeedFromAnalysis(analysis);
      // Borrow default material from the existing smart card matcher on the exact same cover
      // without letting smart card stops override Monet's dynamic color scheme.
      if (analysis.primaryRaw && analysis.accentRaw && analysis.averageRgb) {
        smartMaterialPreset = matchPresetFromFeatures(
          analysis.primaryRaw,
          analysis.accentRaw,
          analysis.averageRgb,
          analysis.smartColors,
          "smart",
        ).preset;
      }
      if (coverAnalysis.kind === "holding") {
        paletteSource = "monet-holding";
        statusLabel = "正在切换封面…";
        detailReason = "暂留上一张有效唱片莫奈配色";
      } else if (monetSeed.grayGuard === "monochrome") {
        paletteSource = "monet-gray";
        statusLabel = `莫奈 · ${monetStyleMeta.shortLabel}（灰阶）`;
        detailReason = monetSeed.grayReason ?? "灰阶保护 · 使用中性灰阶方案";
      } else if (monetSeed.grayGuard === "neutral") {
        paletteSource = "monet-gray";
        statusLabel = `莫奈 · ${monetStyleMeta.shortLabel}（低彩）`;
        detailReason = monetSeed.grayReason ?? "低彩保护 · 使用轻染中性方案";
      } else {
        paletteSource = "monet-hit";
        statusLabel = `莫奈 · ${monetStyleMeta.shortLabel}`;
        detailReason = `HCT ${Math.round(monetSeed.seedHct.h)}° C${Math.round(monetSeed.seedHct.c)} · 种子 ${monetSeed.seedHex}`;
      }
    } else if (coverAnalysis.kind === "pending" || coverAnalysis.kind === "empty") {
      paletteSource = "monet-pending";
      resolvedStops = NEUTRAL_PAPER_STOPS;
      statusLabel = coverAnalysis.kind === "empty" ? "等待曲目" : "等待封面";
      detailReason = coverAnalysis.kind === "empty" ? "空队列使用中性纸面" : "超过 350ms 解码，暂用中性待定背景";
    } else {
      paletteSource = "monet-fallback";
      const accentFallback = coverAnalysis.kind === "fallback" ? coverAnalysis.fallbackAccent : undefined;
      resolvedStops = buildNeutralFallbackStops(accentFallback);
      statusLabel = "莫奈 · 备用配色";
      detailReason = "无封面或读取失败，使用中性安全配色";
    }
  } else if (analysis?.primaryRaw && analysis.accentRaw && analysis.averageRgb) {
    const match = matchPresetFromFeatures(
      analysis.primaryRaw, analysis.accentRaw, analysis.averageRgb, analysis.smartColors, preferences.mode,
    );
    if (preferences.mode === "native") {
      resolvedStops = match.adjustedStops;
      statusLabel = "原生 · 封面取色";
      detailReason = "根据封面色群生成五色，随歌曲变化";
    } else {
      resolvedPreset = match.preset;
      runnerUpPreset = match.runnerUp;
      resolvedStops = match.preset.stops;
      paletteSource = match.isGrayBranch ? "smart-gray" : "smart-hit";
      statusLabel = `智能匹配 · ${match.preset.id} ${match.preset.name}`;
      detailReason = match.reason;
      canPinMatch = coverAnalysis.kind === "image";
    }
    if (coverAnalysis.kind === "holding") {
      if (preferences.mode === "smart") paletteSource = "smart-holding";
      statusLabel = "正在切换封面…";
      detailReason = "暂留上一张有效唱片底色";
    }
  } else if (preferences.mode === "smart") {
    if (coverAnalysis.kind === "pending" || coverAnalysis.kind === "empty") {
      paletteSource = "smart-pending";
      resolvedStops = NEUTRAL_PAPER_STOPS;
      statusLabel = coverAnalysis.kind === "empty" ? "等待曲目" : "等待封面";
      detailReason = coverAnalysis.kind === "empty" ? "空队列使用中性纸面" : "超过 350ms 解码，暂用中性待定背景";
    } else {
      paletteSource = "smart-fallback";
      const accentFallback = coverAnalysis.kind === "fallback" ? coverAnalysis.fallbackAccent : undefined;
      resolvedStops = buildNeutralFallbackStops(accentFallback);
      statusLabel = "使用备用配色";
      detailReason = "无封面或读取失败，使用中性安全配色";
    }
  }

  // 2. Resolve Stage tone, effective strokes, and immersive tone
  const hasActiveTheme = Boolean(monetSeed || resolvedStops);
  const autoTone = preferences.mode === "native" || preferences.mode === "monet"
    ? (analysis?.tone ?? nativePalette.tone)
    : (resolvedPreset?.recommendedTone ?? "dark");
  const resolvedCustomStageTone = !hasActiveTheme || preferences.stageTone === "auto"
    ? autoTone : preferences.stageTone;
  // The stage remains visible behind the fading lyrics sheet. Only the library needs a dark shell.
  const stageTone = hasActiveTheme || hasTrack ? resolvedCustomStageTone : "dark";
  const computedStageTone = uiMode === "normal" && view !== "library" ? stageTone : "dark";

  const stageMotionAllowed = lyricMotionEnabled && stageWordSweepEnabled && !gameModeActive && !reducedMotion;
  const immersiveMotionAllowed = lyricMotionEnabled && !gameModeActive && !reducedMotion;

  const effectiveStageStroke = resolveEffectiveStroke(preferences.stageStroke, {
    motionAllowed: stageMotionAllowed,
  });
  const effectiveImmersiveStroke = resolveEffectiveStroke(preferences.immersiveStroke, {
    motionAllowed: immersiveMotionAllowed,
  });
  const effectiveRhineStroke = resolveEffectiveStroke(preferences.stageStroke, {
    motionAllowed: false,
    staticOnly: true,
  });

  const immersiveResolvedTone: CoverTone = immersiveTheme === "auto" ? stageTone : immersiveTheme;
  const followStage = immersiveTheme === "auto" && computedStageTone === stageTone;
  const immersiveGlowIntensity: GlowIntensityLevel =
    !hasActiveTheme && glowIntensity === "off" ? "subtle" : glowIntensity;

  // 3. Resolve Lyric Color Source Stops (used for non-Monet themes or Monet with independent lyric source)
  const nativeStops = hexStopsFromColors([
    nativePalette.primary,
    nativePalette.vibrant,
    nativePalette.ambient,
    nativePalette.top,
    nativePalette.surface.accentLight,
  ]);
  const coverSourceStops: Five =
    coverAnalysis.kind === "image" && coverAnalysis.analysis.primaryRaw && coverAnalysis.analysis.accentRaw
      ? hexStopsFromColors([
          `rgb(${coverAnalysis.analysis.primaryRaw.join(" ")})`,
          `rgb(${coverAnalysis.analysis.accentRaw.join(" ")})`,
          coverAnalysis.analysis.averageRgb
            ? `rgb(${coverAnalysis.analysis.averageRgb.join(" ")})`
            : nativePalette.ambient,
          nativePalette.top,
          nativePalette.vibrant,
        ])
      : nativeStops;

  const explicitLyricStops: Five | null =
    preferences.lyricSource === "fixed"
      ? getPresetById(preferences.lyricId).stops
      : preferences.lyricSource === "cover"
        ? coverSourceStops
        : null;

  // 4. Resolve Stage Shell Style, Glow, Spectrum, Immersive, Stage Lyrics & Rhine
  let shellStyle: CSSProperties;
  let glowColors: ResolvedGlowColors;
  let stageBgHex: Hex;
  let stageCheckBackgrounds: Hex[] = [];
  let monetInfo: ResolvedMonetInfo | null = null;
  let immersiveStyle: CSSProperties;
  let stageLyricStyle: CSSProperties;
  let rhineStyle: CSSProperties = {};
  let rhineLyricStyle: CSSProperties = {};

  if (monetSeed) {
    const monetStage = resolveMonetStageTokens(
      monetSeed,
      monetStyle,
      computedStageTone,
      glowIntensity,
      effectiveStageStroke,
    );
    const roles = monetStage.roles;
    stageBgHex = roles.base;
    stageCheckBackgrounds = [roles.compositedBackdrop, roles.raised];
    const stageInk = explicitLyricStops
      ? deriveLyricInkTokens(explicitLyricStops, stageBgHex, effectiveStageStroke, stageCheckBackgrounds)
      : monetStage.lyricTokens;
    const monetImmersive = followStage && effectiveStageStroke === effectiveImmersiveStroke
      ? null
      : resolveMonetImmersiveTokens(
          monetSeed,
          monetStyle,
          immersiveResolvedTone,
          immersiveGlowIntensity,
          effectiveImmersiveStroke,
          explicitLyricStops,
        );
    const monetRhine = resolveMonetRhineTokens(
      monetSeed,
      monetStyle,
      effectiveRhineStroke,
      explicitLyricStops,
    );

    resolvedStops = monetStage.paletteSwatches;
    monetInfo = {
      style: monetStyle,
      styleLabel: monetStyleMeta.label,
      shortLabel: monetStyleMeta.shortLabel,
      englishLabel: monetStyleMeta.englishLabel,
      schemeClassName: monetStage.schemeClassName,
      seedHex: monetStage.seedHex,
      seedHct: monetStage.seedHct,
      grayGuard: monetStage.grayGuard,
      grayReason: monetStage.grayReason,
      smartMaterialPreset,
    };

    glowColors =
      monetImmersive && view === "lyrics" && uiMode === "normal"
        ? {
            primary: toRgbaString(monetImmersive.glowPrimary),
            vibrant: toRgbaString(monetImmersive.glowVibrant),
            ambient: toRgbaString(monetImmersive.glowAmbient),
            top: toRgbaString(monetImmersive.glowTop),
          }
        : {
            primary: toRgbaString(roles.glowPrimary),
            vibrant: toRgbaString(roles.glowVibrant),
            ambient: toRgbaString(roles.glowAmbient),
            top: toRgbaString(roles.glowTop),
          };

    shellStyle = {
      "--cover-primary": toRgbaString(roles.glowPrimary),
      "--cover-vibrant": toRgbaString(roles.glowVibrant),
      "--cover-ambient": toRgbaString(roles.glowAmbient),
      "--cover-top": toRgbaString(roles.glowTop),
      "--cover-surface-base": toRgbaString(roles.base),
      "--cover-surface-raised": toRgbaString(roles.raised),
      "--cover-surface-lowered": toRgbaString(roles.lowered),
      "--cover-on-surface": toRgbaString(roles.ink),
      "--cover-on-surface-muted": toRgbaString(roles.muted),
      "--cover-line-light": toRgbaString(roles.edge, 0.34),
      "--cover-accent-light": toRgbaString(roles.accent),
      "--cover-glow-intensity": intensityValue.toString(),
      "--album-base": toRgbaString(roles.base),
      "--album-raised": toRgbaString(roles.raised),
      "--album-ink": toRgbaString(roles.ink),
      "--album-muted": toRgbaString(roles.muted),
      "--album-accent": toRgbaString(roles.accent),
      "--album-focus": toRgbaString(roles.focus),
      "--album-edge": toRgbaString(roles.edge, 0.45),
      "--album-spectrum-accent": toRgbaString(roles.spectrumAccent),
      "--album-spectrum-spine": toRgbaString(roles.spectrumSpine),
    } as CSSProperties;

    const immTokens = monetImmersive?.tokens
      ?? buildImmersiveSurfaceTokens(stageTone, roles.base, roles.ink, roles.muted, stageInk);
    immersiveStyle = {
      "--lyric-flow-bg": toRgbaString(immTokens.bg),
      "--lyric-flow-header-ink": toRgbaString(immTokens.headerInk),
      "--lyric-flow-header-muted": toRgbaString(immTokens.headerMuted),
      "--lyric-flow-capsule-bg": immTokens.capsuleBg,
      "--lyric-flow-capsule-border": immTokens.capsuleBorder,
      "--lyric-flow-capsule-shadow": immTokens.capsuleShadow,
      "--lyric-flow-pill-bg": immTokens.pillBg,
      "--lyric-flow-pill-active-bg": immTokens.pillActiveBg,
      "--lyric-flow-ink-shadow": immTokens.inkShadow,
      ...buildLyricCssVars(immTokens.lyric, effectiveImmersiveStroke, "flow"),
    } as CSSProperties;

    stageLyricStyle = buildLyricCssVars(stageInk, effectiveStageStroke, "wipe");

    rhineStyle = {
      "--rh-accent": toRgbaString(monetRhine.accent),
      "--rh-accent-rgb": monetRhine.accentRgb,
      "--rh-accent-strong": toRgbaString(monetRhine.accentStrong),
      "--rh-paper-tint": toRgbaString(monetRhine.paperTint),
    } as CSSProperties;
    rhineLyricStyle = buildLyricCssVars(monetRhine.lyric, effectiveRhineStroke, "wipe");
  } else {
    const roles = resolvedStops ? deriveStageSurfaceRoles(resolvedStops, computedStageTone, glowIntensity) : null;
    if (!roles) {
      shellStyle = getCoverPaletteStyle(nativePalette, intensityValue);
      glowColors = {
        primary: nativePalette.primary,
        vibrant: nativePalette.vibrant,
        ambient: nativePalette.ambient,
        top: nativePalette.top,
      };
      stageBgHex = computedStageTone === "light" ? "#E8ECEA" : "#141A22";
    } else {
      stageBgHex = roles.base;
      stageCheckBackgrounds = [roles.compositedBackdrop, roles.raised];
      glowColors = {
        primary: toRgbaString(roles.glowPrimary),
        vibrant: toRgbaString(roles.glowVibrant),
        ambient: toRgbaString(roles.glowAmbient),
        top: toRgbaString(roles.glowTop),
      };
      shellStyle = {
        "--cover-primary": toRgbaString(roles.glowPrimary),
        "--cover-vibrant": toRgbaString(roles.glowVibrant),
        "--cover-ambient": toRgbaString(roles.glowAmbient),
        "--cover-top": toRgbaString(roles.glowTop),
        "--cover-surface-base": toRgbaString(roles.base),
        "--cover-surface-raised": toRgbaString(roles.raised),
        "--cover-surface-lowered": toRgbaString(roles.lowered),
        "--cover-on-surface": toRgbaString(roles.ink),
        "--cover-on-surface-muted": toRgbaString(roles.muted),
        "--cover-line-light": toRgbaString(roles.edge, 0.34),
        "--cover-accent-light": toRgbaString(roles.accent),
        "--cover-glow-intensity": intensityValue.toString(),
        "--album-base": toRgbaString(roles.base),
        "--album-raised": toRgbaString(roles.raised),
        "--album-ink": toRgbaString(roles.ink),
        "--album-muted": toRgbaString(roles.muted),
        "--album-accent": toRgbaString(roles.accent),
        "--album-focus": toRgbaString(roles.focus),
        "--album-edge": toRgbaString(roles.edge, 0.45),
        "--album-spectrum-accent": toRgbaString(roles.spectrumAccent),
        "--album-spectrum-spine": toRgbaString(roles.spectrumSpine),
      } as CSSProperties;
    }

    const lyricSourceStops: Five | null = explicitLyricStops ?? resolvedStops;
    const stageLyricStops = lyricSourceStops ?? (preferences.stageStroke !== "existing" ? nativeStops : null);
    const stageInk = stageLyricStops
      ? deriveLyricInkTokens(stageLyricStops, stageBgHex, effectiveStageStroke, stageCheckBackgrounds)
      : null;
    stageLyricStyle = stageInk ? buildLyricCssVars(stageInk, effectiveStageStroke, "wipe") : {};

    // Immersive Tokens & Style
    if (!resolvedStops && preferences.lyricSource === "theme") {
      const nativeImmersive = deriveImmersiveLyricTokens(nativePalette, immersiveResolvedTone);
      if (preferences.immersiveStroke === "existing") {
        immersiveStyle = nativeImmersive.style;
      } else {
        const bgRaw = (nativeImmersive.style as Record<string, string>)["--lyric-flow-bg"];
        const bgRgb = bgRaw ? parseRgbString(bgRaw) : null;
        const nativeImmBgHex: Hex = bgRgb
          ? rgbToHex(bgRgb)
          : (immersiveResolvedTone === "light" ? "#F5F8FC" : "#0D131C");
        const strokeTokens = deriveLyricInkTokens(nativeStops, nativeImmBgHex, effectiveImmersiveStroke);
        immersiveStyle = {
          ...nativeImmersive.style,
          ...buildLyricCssVars(strokeTokens, effectiveImmersiveStroke, "flow"),
        } as CSSProperties;
      }
    } else {
      const ifaceStops = resolvedStops ?? nativeStops;
      const effectiveLyricStops = lyricSourceStops ?? ifaceStops;
      const immersiveTokens = followStage && roles
        ? buildImmersiveSurfaceTokens(
            stageTone, roles.base, roles.ink, roles.muted,
            stageInk && effectiveStageStroke === effectiveImmersiveStroke
              ? stageInk
              : deriveLyricInkTokens(effectiveLyricStops, stageBgHex, effectiveImmersiveStroke, stageCheckBackgrounds),
          )
        : deriveCardImmersiveTokens(
            ifaceStops, effectiveLyricStops, immersiveResolvedTone, effectiveImmersiveStroke, immersiveGlowIntensity,
          );
      immersiveStyle = {
        "--lyric-flow-bg": toRgbaString(immersiveTokens.bg),
        "--lyric-flow-header-ink": toRgbaString(immersiveTokens.headerInk),
        "--lyric-flow-header-muted": toRgbaString(immersiveTokens.headerMuted),
        "--lyric-flow-capsule-bg": immersiveTokens.capsuleBg,
        "--lyric-flow-capsule-border": immersiveTokens.capsuleBorder,
        "--lyric-flow-capsule-shadow": immersiveTokens.capsuleShadow,
        "--lyric-flow-pill-bg": immersiveTokens.pillBg,
        "--lyric-flow-pill-active-bg": immersiveTokens.pillActiveBg,
        "--lyric-flow-ink-shadow": immersiveTokens.inkShadow,
        ...buildLyricCssVars(immersiveTokens.lyric, effectiveImmersiveStroke, "flow"),
      } as CSSProperties;
    }

    // Rhine Mode DOM Style & Lyric Style
    if (resolvedStops) {
      const rhineTokens = deriveCardRhineTokens(
        resolvedStops,
        lyricSourceStops ?? resolvedStops,
        effectiveRhineStroke,
      );
      rhineStyle = {
        "--rh-accent": toRgbaString(rhineTokens.accent),
        "--rh-accent-rgb": rhineTokens.accentRgb,
        "--rh-accent-strong": toRgbaString(rhineTokens.accentStrong),
        "--rh-paper-tint": toRgbaString(rhineTokens.paperTint),
      } as CSSProperties;
      rhineLyricStyle = buildLyricCssVars(rhineTokens.lyric, effectiveRhineStroke, "wipe");
    } else if (lyricSourceStops !== null || preferences.stageStroke !== "existing") {
      rhineLyricStyle = buildLyricCssVars(
        deriveLyricInkTokens(lyricSourceStops ?? nativeStops, "#F3F2EE", effectiveRhineStroke),
        effectiveRhineStroke,
        "wipe",
      );
    }
  }

  // 5. Resolve Material Layer (static SVG + dynamic Canvas parameters & palettes)
  const rawOpacityPercent = forcedColors ? 0 : getMaterialOpacityPercent(preferences);
  const effectiveStrength: MaterialStrength =
    forcedColors || rawOpacityPercent <= 0 ? "off" : preferences.strength;
  let materialId: MaterialId | null = null;
  if (!forcedColors && effectiveStrength !== "off") {
    if (preferences.material === "preset") {
      materialId =
        preferences.mode === "monet"
          ? (smartMaterialPreset?.defaultMaterialId ?? null)
          : (resolvedPreset?.defaultMaterialId ?? null);
    } else {
      materialId = preferences.material;
    }
  }
  const materialSpec = materialId ? getMaterialById(materialId) : null;
  const materialOpacityPercent = materialSpec ? rawOpacityPercent : 0;
  const densityUnit = materialOpacityPercent / 100;
  const baseStageOpacity =
    materialSpec && effectiveStrength !== "off"
      ? densityUnit * 0.25 * materialSpec.densityFactor
      : 0;

  const materialMotion = getMaterialMotion(preferences);
  const effectiveMaterialMotion: MaterialMotionMode =
    !materialId || forcedColors || gameModeActive || reducedMotion || materialOpacityPercent <= 0
      ? "static"
      : materialMotion;
  const materialSpeed = getMaterialSpeed(preferences);
  const materialEnergy = getMaterialEnergy(preferences);

  const stageMaterialTone: CoverTone =
    computedStageTone === "light" || relativeLuminanceRgb(parseHex(stageBgHex) ?? [20, 20, 20]) > 0.35
      ? "light"
      : "dark";

  const shellVars = shellStyle as Record<string, string | undefined>;
  const immVars = immersiveStyle as Record<string, string | undefined>;
  const rhineVars = rhineStyle as Record<string, string | undefined>;

  const stageAccentHex = cssColorToHex(
    shellVars["--album-accent"] ?? shellVars["--cover-accent-light"] ?? glowColors.vibrant,
    stageMaterialTone === "dark" ? "#91E9DB" : "#754B34",
  );
  const materialPaletteStage = deriveDynamicMaterialPalette(
    stageMaterialTone,
    stageBgHex,
    stageAccentHex,
    glowColors,
  );

  const immBgHex = cssColorToHex(
    immVars["--lyric-flow-bg"],
    immersiveResolvedTone === "light" ? "#F5F8FC" : "#0D131C",
  );
  const immAccentHex = cssColorToHex(
    immersiveResolvedTone === "dark"
      ? (immVars["--lyric-flow-crest"] ?? shellVars["--album-accent"] ?? glowColors.vibrant)
      : (immVars["--lyric-flow-ink"] ?? shellVars["--album-accent"] ?? glowColors.primary),
    immersiveResolvedTone === "dark" ? "#91E9DB" : "#38566E",
  );
  const materialPaletteImmersive = deriveDynamicMaterialPalette(
    immersiveResolvedTone,
    immBgHex,
    immAccentHex,
    glowColors,
  );

  const rhinePaperHex = cssColorToHex(rhineVars["--rh-paper-tint"], "#ECEBE7");
  const rhineAccentHex = cssColorToHex(rhineVars["--rh-accent"], "#B96E2D");
  const rhineAccentStrongHex = cssColorToHex(rhineVars["--rh-accent-strong"], "#94521F");
  const materialPaletteRhine: MaterialDynamicPalette = {
    ink: ensureContrastHex(rhineAccentHex, "#ECEBE7", 3.8),
    backdrop: rhinePaperHex,
    glowPrimary: rhineAccentHex,
    glowVibrant: rhineAccentStrongHex,
    glowAmbient: "#E2E0DB",
    glowTop: "#F4F3EE",
  };

  const dynamicMaterialOpacityStage = materialId
    ? densityUnit * (stageMaterialTone === "light" ? 0.85 : 1)
    : 0;
  const dynamicMaterialOpacityImmersive = materialId
    ? densityUnit * 0.57 * (immersiveResolvedTone === "light" ? 0.85 : 1)
    : 0;
  const dynamicMaterialOpacityRhine = materialId ? densityUnit * 0.42 : 0;

  const glowPaletteKey = JSON.stringify({
    mode: preferences.mode,
    monetStyle: preferences.mode === "monet" ? monetStyle : undefined,
    monetSeed: monetInfo?.seedHex,
    preset: resolvedPreset?.id ?? "native",
    stops: resolvedStops ?? "native",
    tone: computedStageTone,
    glowColors,
    intensity: glowIntensity,
  });

  const spectrumPaletteKey = !resolvedStops
    ? `${nativePalette.primary}:${nativePalette.surface.onSurface}`
    : `${glowColors.primary}:${stageToneKey(shellStyle)}`;

  const resultKey = JSON.stringify({
    v: APPEARANCE_ALGORITHM_VERSION,
    paletteSource,
    monetStyle: preferences.mode === "monet" ? monetStyle : null,
    monetSeed: monetInfo?.seedHex ?? null,
    monetGuard: monetInfo?.grayGuard ?? null,
    presetId: resolvedPreset?.id ?? null,
    smartMaterialPresetId: smartMaterialPreset?.id ?? null,
    stops: resolvedStops,
    stageTone: computedStageTone,
    immersiveTheme,
    immersiveTone: immersiveResolvedTone,
    materialId,
    strength: effectiveStrength,
    materialMotion,
    effectiveMaterialMotion,
    materialSpeed,
    materialEnergy,
    materialOpacityPercent,
    lyricSource: preferences.lyricSource,
    lyricId: preferences.lyricId,
    effectiveStageStroke,
    effectiveImmersiveStroke,
    glowIntensity,
    glowColors,
    lyricVars: stageLyricStyle,
  });

  return {
    resultKey,
    themeActive: resolvedStops !== null,
    paletteSource,
    statusLabel,
    detailReason,
    canPinMatch,
    resolvedPreset,
    runnerUpPreset,
    monetInfo,
    resolvedStops,
    stageTone: computedStageTone,
    shellStyle,
    glowColors,
    glowPaletteKey,
    spectrumPaletteKey,
    immersiveResolvedTone,
    immersiveGlowIntensity,
    immersiveStyle,
    rhineStyle,
    rhineLyricStyle,
    stageLyricStyle,
    effectiveStageStroke,
    effectiveImmersiveStroke,
    effectiveRhineStroke,
    materialId,
    materialStrength: effectiveStrength,
    materialMotion,
    effectiveMaterialMotion,
    materialSpeed,
    materialEnergy,
    materialOpacityPercent,
    materialTone: uiMode === "rhine" ? "light" : uiMode === "normal" && view === "lyrics" ? immersiveResolvedTone : stageMaterialTone,
    materialOpacityStage: baseStageOpacity,
    materialOpacityImmersive: baseStageOpacity * 0.4,
    materialOpacityRhine: baseStageOpacity * 0.25,
    dynamicMaterialOpacityStage,
    dynamicMaterialOpacityImmersive,
    dynamicMaterialOpacityRhine,
    materialPaletteStage,
    materialPaletteImmersive,
    materialPaletteRhine,
  };
}

function stageToneKey(style: CSSProperties): string {
  const rec = style as Record<string, unknown>;
  return String(rec["--cover-on-surface"] ?? "");
}
