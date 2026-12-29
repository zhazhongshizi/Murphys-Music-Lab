import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatioHex } from "./colorMath";
import { APPEARANCE_PRESETS } from "./presets";
import { matchPresetFromFeatures } from "./matchPreset";
import { resolveAppearance } from "./resolveAppearance";
import { DEFAULT_APPEARANCE_PREFERENCES } from "./appearancePreferences";
import {
  DEFAULT_PALETTE,
  extractPaletteBundleFromPixels,
  deriveImmersiveLyricTokens,
} from "../stage/coverPalette";
import {
  deriveCardImmersiveTokens,
  deriveCardRhineTokens,
  deriveLyricInkTokens,
  deriveStageSurfaceRoles,
} from "./surfaceTokens";
import { mixHex } from "./colorMath";

describe("A7 全 20 张色卡多场景对比度与防碰撞核验", () => {
  it.each([
    [129, 188, 61],
    [90, 177, 201],
    [224, 224, 224],
  ])("原生保留封面色，智能与手选原卡完全一致 (%i,%i,%i)", (r, g, b) => {
    const pixels = new Uint8ClampedArray(32 * 32 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([r, g, b, 255], i);
    const { analysis, palette } = extractPaletteBundleFromPixels(pixels, pixels.length);
    const input = {
      nativePalette: palette,
      coverAnalysis: { kind: "image", analysis },
      view: "stage", uiMode: "normal", immersiveTheme: "auto", hasTrack: true,
      glowIntensity: "standard", lyricMotionEnabled: true, stageWordSweepEnabled: true,
      gameModeActive: false, reducedMotion: false, forcedColors: false,
    } as const;
    const preferences = DEFAULT_APPEARANCE_PREFERENCES;
    const native = resolveAppearance({ ...input, preferences });
    const expected = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors, "native",
    );
    expect(native.resolvedStops).toEqual(expected.adjustedStops);
    expect(native.resolvedPreset).toBeNull();
    expect(native.stageTone).toBe(analysis.tone);
    expect(native.canPinMatch).toBe(false);
    const smart = resolveAppearance({ ...input, preferences: { ...preferences, mode: "smart" } });
    const card = smart.resolvedPreset!;
    expect(APPEARANCE_PRESETS).toContain(card);
    expect(smart.resolvedStops).toBe(card.stops);
    expect(smart.stageTone).toBe(card.recommendedTone);
    expect(smart.materialId).toBe(card.defaultMaterialId);
    const fixed = resolveAppearance({
      ...input, preferences: { ...preferences, mode: "fixed", fixedId: card.id },
    });
    for (const key of ["shellStyle", "stageLyricStyle", "immersiveStyle", "rhineStyle", "rhineLyricStyle"] as const) {
      expect(smart[key]).toEqual(fixed[key]);
    }
    const held = resolveAppearance({ ...input, preferences, coverAnalysis: { kind: "holding", heldAnalysis: analysis } });
    expect(held.shellStyle).toEqual(native.shellStyle);
  });

  it("20 张色卡在深/浅标准舞台下均满足文本 >= 4.5:1、关键控制 >= 3:1", () => {
    for (const preset of APPEARANCE_PRESETS) {
      for (const tone of ["dark", "light"] as const) {
        const roles = deriveStageSurfaceRoles(preset.stops, tone, "standard");
        expect(contrastRatioHex(roles.ink, roles.base)).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatioHex(roles.muted, roles.base)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(roles.accent, roles.base)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(roles.focus, roles.base)).toBeGreaterThanOrEqual(3.0);

        const lyricTokens = deriveLyricInkTokens(preset.stops, roles.base, "line", [roles.compositedBackdrop, roles.raised]);
        expect(contrastRatioHex(lyricTokens.ink, roles.base)).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatioHex(lyricTokens.past, roles.base)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(lyricTokens.past, roles.compositedBackdrop)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(lyricTokens.unsung, roles.base)).toBeGreaterThanOrEqual(4.8);
        expect(contrastRatioHex(lyricTokens.unsung, roles.compositedBackdrop)).toBeGreaterThanOrEqual(4.8);
        expect(contrastRatioHex(lyricTokens.subActive, roles.base)).toBeGreaterThanOrEqual(5.5);
        expect(contrastRatioHex(lyricTokens.subMuted, roles.base)).toBeGreaterThanOrEqual(4.6);
        expect(contrastRatioHex(lyricTokens.lineStart, roles.base)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(lyricTokens.lineEnd, roles.base)).toBeGreaterThanOrEqual(4.5);
        expect(lyricTokens.lineStart).not.toBe(lyricTokens.lineEnd);
        expect(contrastRatioHex(mixHex(lyricTokens.lineStart, lyricTokens.lineEnd, 0.5), roles.base)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("20 张色卡在沉浸浅/深与莱茵纸面下均达标", () => {
    for (const preset of APPEARANCE_PRESETS) {
      for (const tone of ["light", "dark"] as const) {
        const imm = deriveCardImmersiveTokens(preset.stops, preset.stops, tone, "wash", "standard");
        expect(contrastRatioHex(imm.headerInk, imm.bg)).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatioHex(imm.headerMuted, imm.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(imm.lyric.ink, imm.bg)).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatioHex(imm.lyric.crest, imm.bg)).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatioHex(imm.lyric.subActive, imm.bg)).toBeGreaterThanOrEqual(4.5);
      }

      const rhine = deriveCardRhineTokens(preset.stops, preset.stops, "line");
      expect(contrastRatioHex(rhine.accent, "#ECEBE7")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatioHex(rhine.accentStrong, "#ECEBE7")).toBeGreaterThanOrEqual(5.5);
      expect(contrastRatioHex(rhine.lyric.ink, rhine.lyricBg)).toBeGreaterThanOrEqual(7.0);
    }
  });

  it("高对比模式 forcedColors=true 关闭材质，新主题沉浸页允许 glowIntensity=off 真正归零", () => {
    const forced = resolveAppearance({
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "04", strength: "strong" },
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" },
      view: "stage",
      uiMode: "normal",
      immersiveTheme: "light",
      hasTrack: true,
      glowIntensity: "off",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: true,
    });
    expect(forced.materialId).toBeNull();
    expect(forced.materialStrength).toBe("off");
    expect(forced.immersiveGlowIntensity).toBe("off");

    const nativeOff = resolveAppearance({
      preferences: DEFAULT_APPEARANCE_PREFERENCES,
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" },
      view: "lyrics",
      uiMode: "normal",
      immersiveTheme: "light",
      hasTrack: true,
      glowIntensity: "off",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
    expect(nativeOff.immersiveGlowIntensity).toBe("subtle");
    expect(nativeOff.themeActive).toBe(false);
    expect(nativeOff.materialId).toBeNull();
  });

  it("Remote 与标准模式保持打包边界隔离（不引入外观上下文或莱茵重依赖）", () => {
    const remoteApp = readFileSync(resolve(process.cwd(), "src/remote/RemoteApp.tsx"), "utf8");
    const remoteMain = readFileSync(resolve(process.cwd(), "src/remote/main.tsx"), "utf8");
    const normalMode = readFileSync(resolve(process.cwd(), "src/app/NormalMode.tsx"), "utf8");
    const appShell = readFileSync(resolve(process.cwd(), "src/app/App.tsx"), "utf8");
    const colorLab = readFileSync(resolve(process.cwd(), "src/features/appearance/ColorLab.tsx"), "utf8");
    const colorLabPreview = readFileSync(resolve(process.cwd(), "src/features/appearance/ColorLabPreviewStage.tsx"), "utf8");
    const coverPaletteSrc = readFileSync(resolve(process.cwd(), "src/features/stage/coverPalette.ts"), "utf8");
    const sharedLyrics = readFileSync(resolve(process.cwd(), "src/features/stage/ScrollingLyrics.tsx"), "utf8");

    expect(remoteApp).not.toMatch(/AppearanceContext|MaterialLayer|appearance\.css|color-lab|ColorLab|rhine|monet|material-color-utilities/i);
    expect(remoteMain).not.toMatch(/AppearanceContext|MaterialLayer|appearance\.css|color-lab|ColorLab|rhine|monet|material-color-utilities/i);
    // coverPalette.ts is imported by RemoteApp; it must never statically import MCU or monetEngine runtime modules.
    expect(coverPaletteSrc).not.toMatch(/material-color-utilities|monetEngine|monetSeedRunner|monetWorker/);
    expect(sharedLyrics).not.toMatch(/from ["'].*appearance\/(resolveAppearance|monetEngine)["']/);
    expect(normalMode).not.toMatch(/RhineMode|ArchiveCanvas|three/i);
    expect(colorLab).not.toMatch(/RhineMode|ArchiveCanvas|from\s+["']three["']/);
    expect(colorLabPreview).not.toMatch(/RhineMode|ArchiveCanvas|from\s+["']three["']/);
    expect(appShell).not.toMatch(/^\s*import\s+.*from\s+["']\.\.\/features\/rhine\/RhineMode["']/m);
  });

  it("原生模式+随界面仅改笔触时构造独立渐变与流光/水彩差异，原生默认路径保持不变", () => {
    const baseInput = {
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" as const },
      view: "stage" as const,
      uiMode: "normal" as const,
      immersiveTheme: "light" as const,
      hasTrack: true,
      glowIntensity: "standard" as const,
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    };

    // Native default (existing) stays completely untouched
    const nativeDefault = resolveAppearance({
      ...baseInput,
      preferences: DEFAULT_APPEARANCE_PREFERENCES,
    });
    expect(nativeDefault.stageLyricStyle).toEqual({});
    expect(nativeDefault.rhineLyricStyle).toEqual({});
    expect(nativeDefault.immersiveStyle).toEqual(deriveImmersiveLyricTokens(DEFAULT_PALETTE, "light").style);

    // Native + theme + line stroke constructs distinct start/end stops
    const nativeLine = resolveAppearance({
      ...baseInput,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        stageStroke: "line",
        immersiveStroke: "line",
      },
    });
    const stageLineVars = nativeLine.stageLyricStyle as Record<string, string>;
    const immLineVars = nativeLine.immersiveStyle as Record<string, string>;
    const rhineLineVars = nativeLine.rhineLyricStyle as Record<string, string>;
    expect(stageLineVars["--lyric-stroke-line-start"]).toBeTruthy();
    expect(stageLineVars["--lyric-stroke-line-end"]).toBeTruthy();
    expect(stageLineVars["--lyric-stroke-line-start"]).not.toBe(stageLineVars["--lyric-stroke-line-end"]);
    expect(immLineVars["--lyric-stroke-line-start"]).toBeTruthy();
    expect(immLineVars["--lyric-stroke-line-end"]).toBeTruthy();
    expect(immLineVars["--lyric-stroke-line-start"]).not.toBe(immLineVars["--lyric-stroke-line-end"]);
    expect(rhineLineVars["--lyric-stroke-line-start"]).not.toBe(rhineLineVars["--lyric-stroke-line-end"]);

    // Native + theme + sweep vs wash yields distinct token signatures
    const nativeSweep = resolveAppearance({
      ...baseInput,
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, stageStroke: "sweep", immersiveStroke: "sweep" },
    });
    const nativeWash = resolveAppearance({
      ...baseInput,
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, stageStroke: "wash", immersiveStroke: "wash" },
    });
    const sweepStage = nativeSweep.stageLyricStyle as Record<string, string>;
    const washStage = nativeWash.stageLyricStyle as Record<string, string>;
    expect(sweepStage["--lyric-stroke-crest"]).toBeTruthy();
    expect(washStage["--lyric-stroke-crest"]).toBeTruthy();
    expect(
      sweepStage["--lyric-stroke-crest"] !== washStage["--lyric-stroke-crest"] ||
        sweepStage["--lyric-stroke-mid"] !== washStage["--lyric-stroke-mid"] ||
        sweepStage["--lyric-stroke-mist"] !== washStage["--lyric-stroke-mist"],
    ).toBe(true);
  });

  it.each([
    { mode: "smart", stageTone: "auto", fixedId: "01" },
    { mode: "fixed", stageTone: "auto", fixedId: "02" },
    { mode: "native", stageTone: "light", fixedId: "01" },
    { mode: "monet", stageTone: "light", fixedId: "01" },
  ] as const)("沉浸自动继承 $mode 舞台底色、光晕、材质和歌词，手动明暗仍可覆盖", (selection) => {
    const pixels = new Uint8ClampedArray(32 * 32 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([148, 137, 133, 255], i);
    const { analysis, palette } = extractPaletteBundleFromPixels(pixels, pixels.length);
    expect(analysis.tone).toBe("dark");
    const input = {
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, ...selection },
      nativePalette: palette, coverAnalysis: { kind: "image", analysis },
      uiMode: "normal", immersiveTheme: "auto", hasTrack: true,
      glowIntensity: "standard", lyricMotionEnabled: true, stageWordSweepEnabled: true,
      gameModeActive: false, reducedMotion: false, forcedColors: false,
    } as const;
    const stage = resolveAppearance({ ...input, view: "stage" });
    const lyrics = resolveAppearance({ ...input, view: "lyrics" });
    expect(lyrics.immersiveResolvedTone).toBe(stage.stageTone);
    expect(lyrics.stageTone).toBe(stage.stageTone);
    expect(lyrics.shellStyle).toEqual(stage.shellStyle);
    expect(lyrics.glowColors).toEqual(stage.glowColors);
    expect(lyrics.materialId).toBe(stage.materialId);
    const flow = lyrics.immersiveStyle as Record<string, string>;
    const wipe = stage.stageLyricStyle as Record<string, string>;
    expect(flow["--lyric-flow-bg"]).toBe((stage.shellStyle as Record<string, string>)["--album-base"]);
    for (const key of ["ink", "crest", "unsung", "sub-active", "sub-muted"]) {
      expect(flow[`--lyric-flow-${key}`]).toBe(wipe[`--lyric-stroke-${key}`]);
    }
    const opposite = stage.stageTone === "light" ? "dark" : "light";
    const manual = resolveAppearance({ ...input, view: "lyrics", immersiveTheme: opposite });
    expect(manual.immersiveResolvedTone).toBe(opposite);
    expect(manual.shellStyle).toEqual(stage.shellStyle);
    expect((manual.immersiveStyle as Record<string, string>)["--lyric-flow-bg"]).not.toBe(flow["--lyric-flow-bg"]);
  });

  it("沉浸自动明暗在无封面图时跟随自选舞台调性，且不破坏曲库深色基座", () => {
    const snowImmersiveAuto = resolveAppearance({
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "13", stageTone: "auto" },
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" },
      view: "lyrics",
      uiMode: "normal",
      immersiveTheme: "auto",
      hasTrack: true,
      glowIntensity: "standard",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
    expect(snowImmersiveAuto.immersiveResolvedTone).toBe("light");

    const kyotoLightOverride = resolveAppearance({
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "04", stageTone: "light" },
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "fallback", reason: "no-cover" },
      view: "lyrics",
      uiMode: "normal",
      immersiveTheme: "auto",
      hasTrack: true,
      glowIntensity: "standard",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
    expect(kyotoLightOverride.immersiveResolvedTone).toBe("light");

    const snowLibrary = resolveAppearance({
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "13", stageTone: "auto" },
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" },
      view: "library",
      uiMode: "normal",
      immersiveTheme: "auto",
      hasTrack: true,
      glowIntensity: "standard",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
    expect(snowLibrary.stageTone).toBe("dark");
  });

  it("样式契约防退化：色彩实验室三行全屏布局、中性参数区单滚动、10 列色卡与相邻歌词修正仅限自定义主题", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/appearance/appearance.css"), "utf8");
    const labCss = readFileSync(resolve(process.cwd(), "src/features/appearance/color-lab.css"), "utf8");
    const lyricsCss = readFileSync(resolve(process.cwd(), "src/features/stage/scrolling-lyrics.css"), "utf8");

    expect(labCss).toMatch(/\.color-lab__inspector-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/s);
    expect(labCss).toMatch(/\.color-lab__shelf-grid\s*\{[^}]*grid-template-columns:\s*repeat\(10,/s);
    expect(labCss).toMatch(/\.color-lab\[data-full-preview="true"\]\s*\{[^}]*grid-template-rows:\s*0px\s+minmax\(0,\s*1fr\)\s+0px/s);
    expect(labCss).toMatch(/@media\s*\(forced-colors:\s*active\)/s);
    expect(labCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/s);

    // Adjacent lyrics opacity override strictly scoped to custom album theme
    expect(css).toMatch(/\[data-desktop-shell="true"\]\[data-album-theme="custom"\]\s+\.lyrics-scroll:not\(\.lyrics-scroll--immersive\)\s+\.lyrics-scroll__line--past[\s\S]*?opacity:\s*1/);
    // Preview material mask stays left of the lyrics column
    expect(css).toMatch(/\.album-material-layer--preview\s*\{[^}]*transparent\s+28%/s);

    // Sweep / wash word gradients MUST ONLY match [data-word-state="singing"], keep JS [-78px, +22px] bounds, and add ZERO per-word filter
    const sweepRuleMatch = lyricsCss.match(/\.lyrics-scroll\s+\.lyrics-scroll__line\[data-line-stroke="sweep"\]\s+\.lyrics-word\[data-word-state="singing"\]\s*\{([^}]*)\}/s);
    const washRuleMatch = lyricsCss.match(/\.lyrics-scroll\s+\.lyrics-scroll__line\[data-line-stroke="wash"\]\s+\.lyrics-word\[data-word-state="singing"\]\s*\{([^}]*)\}/s);
    expect(sweepRuleMatch).not.toBeNull();
    expect(washRuleMatch).not.toBeNull();
    expect(lyricsCss).not.toMatch(/\[data-line-stroke="(?:sweep|wash)"\]\s+\.lyrics-word(?!\[data-word-state="singing"\])/);
    for (const body of [sweepRuleMatch![1]!, washRuleMatch![1]!]) {
      expect(body).toContain("calc(var(--wipe-x) - 78px)");
      expect(body).toContain("calc(var(--wipe-x) + 22px)");
      expect(body).not.toContain("filter:");
    }
    expect(sweepRuleMatch![1]).not.toBe(washRuleMatch![1]);
  });
});
