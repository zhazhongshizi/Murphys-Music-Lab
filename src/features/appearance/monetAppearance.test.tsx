import {
  Hct,
  hexFromArgb,
  SchemeExpressive,
  SchemeMonochrome,
  SchemeTonalSpot,
  SchemeVibrant,
} from "@material/material-color-utilities";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { beginPlaybackSession } from "../../backend/playbackTransport";
import { resetPlayerFixture } from "../player/playerStore";
import {
  clearPaletteCache,
  DEFAULT_PALETTE,
  extractPaletteBundleFromPixels,
  getCachedCoverAnalysis,
  getCachedPalette,
  MONET_CANVAS_SIZE,
  SMART_COVER_PENDING_GRACE_MS,
  useCoverPalette,
  type CoverAnalysisState,
} from "../stage/coverPalette";
import { TerminalMiniMode } from "../terminal/TerminalMiniMode";
import { AppearanceContext, type AppearanceContextValue } from "./AppearanceContext";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  getMonetStyle,
  parseAppearancePreferences,
  readAppearancePreferences,
  writeAppearancePreferences,
} from "./appearancePreferences";
import { ColorLab } from "./ColorLab";
import { COLOR_LAB_SAMPLE_ALBUMS } from "./colorLabSamples";
import { contrastRatioHex, mixHex, parseHex } from "./colorMath";
import { matchPresetFromFeatures } from "./matchPreset";
import {
  extractMonetCoverSeed,
  resolveMonetImmersiveTokens,
  resolveMonetRhineTokens,
  resolveMonetStageTokens,
} from "./monetEngine";
import { extractMonetSeedAsync, resetMonetWorkerStateForTests } from "./monetSeedRunner";
import { resolveAppearance } from "./resolveAppearance";
import type { AppearanceV1, MonetStyle } from "./types";

const { acquireCoverObjectUrlMock } = vi.hoisted(() => ({
  acquireCoverObjectUrlMock: vi.fn(),
}));
vi.mock("../../backend/coverAdapter", () => ({
  acquireCoverObjectUrl: acquireCoverObjectUrlMock,
}));
vi.mock("../rhine/ArchiveCanvas", () => ({
  ArchiveCanvas: () => <div data-testid="mock-rhine-canvas" />,
}));
vi.mock("../rhine/RhineBoot", () => ({
  RhineBoot: () => null,
}));

function makeRgbaGrid(
  size: number,
  colorAt: (x: number, y: number) => readonly [number, number, number, number?],
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a = 255] = colorAt(x, y);
      const off = (y * size + x) * 4;
      data[off] = r;
      data[off + 1] = g;
      data[off + 2] = b;
      data[off + 3] = a;
    }
  }
  return data;
}

function makeDualCover(
  size: number,
  left: readonly [number, number, number],
  right: readonly [number, number, number],
  splitRatio = 0.65,
): Uint8ClampedArray {
  const splitX = Math.round(size * splitRatio);
  return makeRgbaGrid(size, (x) => (x < splitX ? left : right));
}

function maxChannelSpread(hex: string): number {
  const rgb = parseHex(hex)!;
  return Math.max(
    Math.abs(rgb[0] - rgb[1]),
    Math.abs(rgb[1] - rgb[2]),
    Math.abs(rgb[0] - rgb[2]),
  );
}

function buildContext(overrides: Partial<AppearanceContextValue> = {}): AppearanceContextValue {
  const committed: AppearanceV1 = overrides.committed ?? DEFAULT_APPEARANCE_PREFERENCES;
  const nativePalette = overrides.nativePalette ?? DEFAULT_PALETTE;
  const coverAnalysis: CoverAnalysisState = overrides.coverAnalysis ?? { kind: "empty" };
  const resolved =
    overrides.resolved ??
    resolveAppearance({
      preferences: committed,
      nativePalette,
      coverAnalysis,
      view: "stage",
      uiMode: "normal",
      immersiveTheme: overrides.immersiveTheme ?? "light",
      hasTrack: true,
      glowIntensity: overrides.glowIntensity ?? "standard",
      lyricMotionEnabled: overrides.lyricMotionEnabled ?? true,
      stageWordSweepEnabled: overrides.stageWordSweepEnabled ?? true,
      gameModeActive: overrides.gameModeActive ?? false,
      reducedMotion: overrides.reducedMotion ?? false,
      forcedColors: overrides.forcedColors ?? false,
    });
  return {
    committed,
    resolved,
    nativePalette,
    coverAnalysis,
    glowIntensity: "standard",
    immersiveTheme: "light",
    lyricMotionEnabled: true,
    stageWordSweepEnabled: true,
    gameModeActive: false,
    reducedMotion: false,
    forcedColors: false,
    commitAppearance: vi.fn(() => ({ ok: true })),
    retryPersistAppearance: vi.fn(() => ({ ok: true })),
    ...overrides,
  };
}

describe("莫奈引擎：官方 MCU 0.4.0 确定性、三种方案、灰阶保护与多场景对比度", () => {
  it("128px 像素种子提取完全确定，并生成三种真实区分的官方 Material 3 方案", () => {
    const cover128 = makeDualCover(128, [34, 118, 132], [236, 134, 62], 0.6);
    const seed1 = extractMonetCoverSeed(cover128);
    const seed2 = extractMonetCoverSeed(cover128);
    expect(seed1).toEqual(seed2);
    expect(seed1.grayGuard).toBe("none");
    expect(seed1.rawScoreHitFallback).toBe(false);

    const seedHct = Hct.fromInt(seed1.seedArgb);
    const tonal = resolveMonetStageTokens(seed1, "tonal-spot", "dark", "standard", "wash");
    const vibrant = resolveMonetStageTokens(seed1, "vibrant", "dark", "standard", "wash");
    const expressive = resolveMonetStageTokens(seed1, "expressive", "dark", "standard", "wash");

    // Verify genuine official MCU DynamicScheme alignment (not hand-rolled approximation)
    const officialTonal = new SchemeTonalSpot(seedHct, true, 0.0);
    const officialVibrant = new SchemeVibrant(seedHct, true, 0.0);
    const officialExpressive = new SchemeExpressive(seedHct, true, 0.0);

    expect(tonal.schemeClassName).toBe("SchemeTonalSpot");
    expect(vibrant.schemeClassName).toBe("SchemeVibrant");
    expect(expressive.schemeClassName).toBe("SchemeExpressive");

    expect(tonal.m3Roles.primary).toBe(hexFromArgb(officialTonal.primary).toUpperCase());
    expect(vibrant.m3Roles.primary).toBe(hexFromArgb(officialVibrant.primary).toUpperCase());
    expect(expressive.m3Roles.primary).toBe(hexFromArgb(officialExpressive.primary).toUpperCase());
    expect(tonal.roles.base).toBe(hexFromArgb(officialTonal.surface).toUpperCase());
    expect(vibrant.roles.base).toBe(hexFromArgb(officialVibrant.surface).toUpperCase());
    expect(expressive.roles.base).toBe(hexFromArgb(officialExpressive.surface).toUpperCase());

    // All three Monet styles must produce distinct visual swatches / tertiary roles
    expect(tonal.paletteSwatches).not.toEqual(vibrant.paletteSwatches);
    expect(vibrant.paletteSwatches).not.toEqual(expressive.paletteSwatches);
    expect(tonal.paletteSwatches).not.toEqual(expressive.paletteSwatches);
  });

  it("灰阶与极低彩封面触发灰阶/低彩保护，绝不落入默认 Google Blue (#4285F4)", () => {
    const bwSamples: readonly [string, Uint8ClampedArray][] = [
      ["纯黑", makeRgbaGrid(128, () => [12, 12, 12])],
      ["中灰", makeRgbaGrid(128, () => [126, 126, 126])],
      ["纯白", makeRgbaGrid(128, () => [242, 242, 242])],
      [
        "灰底微噪点",
        makeRgbaGrid(128, (x, y) => (x < 4 && y < 4 ? [150, 120, 118] : [110, 112, 114])),
      ],
    ];

    for (const [, pixels] of bwSamples) {
      const seed = extractMonetCoverSeed(pixels);
      expect(seed.grayGuard).toBe("monochrome");
      expect(seed.seedHex).not.toBe("#4285F4");
      expect(maxChannelSpread(seed.seedHex)).toBeLessThanOrEqual(3);

      for (const style of ["tonal-spot", "vibrant", "expressive"] as const) {
        for (const tone of ["dark", "light"] as const) {
          const res = resolveMonetStageTokens(seed, style, tone, "standard", "existing");
          expect(res.schemeClassName).toBe("SchemeMonochrome");
          const officialMono = new SchemeMonochrome(Hct.fromInt(seed.seedArgb), tone === "dark", 0.0);
          expect(res.m3Roles.primary).toBe(hexFromArgb(officialMono.primary).toUpperCase());
          // Strictly achromatic surface, glow, and accent (never blue-tinted!)
          expect(maxChannelSpread(res.roles.base)).toBeLessThanOrEqual(4);
          expect(maxChannelSpread(res.roles.glowPrimary)).toBeLessThanOrEqual(4);
          expect(maxChannelSpread(res.roles.glowVibrant)).toBeLessThanOrEqual(4);
          expect(maxChannelSpread(res.roles.accent)).toBeLessThanOrEqual(4);
        }
      }
    }

    // Subtle warm paper / near-gray cover triggers SchemeNeutral (not vivid explosion, not Google Blue)
    const warmPaper = makeRgbaGrid(128, () => [206, 198, 189]);
    const neutralSeed = extractMonetCoverSeed(warmPaper);
    expect(["neutral", "monochrome"]).toContain(neutralSeed.grayGuard);
    expect(neutralSeed.seedHex).not.toBe("#4285F4");
    const neutralStage = resolveMonetStageTokens(neutralSeed, "vibrant", "light", "standard", "existing");
    expect(["SchemeNeutral", "SchemeMonochrome"]).toContain(neutralStage.schemeClassName);
  });

  it("三种风格在标准舞台、沉浸歌词与莱茵纸面下均满足 WCAG 对比度基线", () => {
    const testCovers = [
      makeDualCover(128, [32, 108, 128], [158, 212, 198], 0.65),
      makeDualCover(128, [186, 42, 62], [244, 194, 112], 0.55),
      makeRgbaGrid(128, () => [236, 224, 152]),
      makeRgbaGrid(128, () => [128, 128, 128]),
    ];

    for (const pixels of testCovers) {
      const seed = extractMonetCoverSeed(pixels);
      for (const style of ["tonal-spot", "vibrant", "expressive"] as const) {
        for (const tone of ["dark", "light"] as const) {
          const stage = resolveMonetStageTokens(seed, style, tone, "enhanced", "line");
          expect(contrastRatioHex(stage.roles.ink, stage.roles.base)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatioHex(stage.roles.muted, stage.roles.base)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatioHex(stage.roles.accent, stage.roles.base)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatioHex(stage.roles.focus, stage.roles.base)).toBeGreaterThanOrEqual(3.0);
          expect(contrastRatioHex(stage.lyricTokens.ink, stage.roles.base)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatioHex(stage.lyricTokens.past, stage.roles.base)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatioHex(stage.lyricTokens.unsung, stage.roles.base)).toBeGreaterThanOrEqual(4.8);
          expect(contrastRatioHex(stage.lyricTokens.lineStart, stage.roles.base)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatioHex(stage.lyricTokens.lineEnd, stage.roles.base)).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatioHex(mixHex(stage.lyricTokens.lineStart, stage.lyricTokens.lineEnd, 0.5), stage.roles.base),
          ).toBeGreaterThanOrEqual(4.5);

          const imm = resolveMonetImmersiveTokens(seed, style, tone, "standard", "wash", null);
          expect(contrastRatioHex(imm.tokens.headerInk, imm.tokens.bg)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatioHex(imm.tokens.headerMuted, imm.tokens.bg)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatioHex(imm.tokens.lyric.ink, imm.tokens.bg)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatioHex(imm.tokens.lyric.crest, imm.tokens.bg)).toBeGreaterThanOrEqual(7.0);
          expect(contrastRatioHex(imm.tokens.lyric.subActive, imm.tokens.bg)).toBeGreaterThanOrEqual(4.5);
        }

        const rhine = resolveMonetRhineTokens(seed, style, "line", null);
        expect(contrastRatioHex(rhine.accent, "#ECEBE7")).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(rhine.accentStrong, "#ECEBE7")).toBeGreaterThanOrEqual(5.5);
        expect(contrastRatioHex(rhine.lyric.ink, rhine.lyricBg)).toBeGreaterThanOrEqual(7.0);
      }
    }
  });
});

describe("莫奈与智能材质跟随、偏好兼容及无回归验证", () => {
  it("莫奈默认 preset 材质借用同一封面智能匹配色卡的 defaultMaterialId，但不覆盖莫奈五色", () => {
    const tide32 = makeDualCover(32, [50, 109, 121], [147, 191, 180], 0.65);
    const tide128 = makeDualCover(128, [50, 109, 121], [147, 191, 180], 0.65);
    const { palette, analysis } = extractPaletteBundleFromPixels(tide32, tide32.length, 32, 32, "tide-test");
    const monetSeed = extractMonetCoverSeed(tide128);
    const fullAnalysis = { ...analysis, monetSeed };

    const smartMatch = matchPresetFromFeatures(
      analysis.primaryRaw!,
      analysis.accentRaw!,
      analysis.averageRgb!,
      analysis.smartColors,
      "smart",
    );

    const baseInput = {
      nativePalette: palette,
      coverAnalysis: { kind: "image" as const, analysis: fullAnalysis },
      view: "stage" as const,
      uiMode: "normal" as const,
      immersiveTheme: "auto" as const,
      hasTrack: true,
      glowIntensity: "standard" as const,
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    };

    const smartResolved = resolveAppearance({
      ...baseInput,
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "smart", material: "preset", strength: "standard" },
    });
    const monetResolved = resolveAppearance({
      ...baseInput,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        monetStyle: "vibrant",
        material: "preset",
        strength: "standard",
      },
    });

    // Smart mode still returns unmodified original card stops
    expect(smartResolved.resolvedPreset?.id).toBe(smartMatch.preset.id);
    expect(smartResolved.resolvedStops).toBe(smartMatch.preset.stops);

    // Monet borrows ONLY defaultMaterialId from the exact same smart-matched card
    expect(monetResolved.resolvedPreset).toBeNull();
    expect(monetResolved.monetInfo?.smartMaterialPreset?.id).toBe(smartMatch.preset.id);
    expect(monetResolved.materialId).toBe(smartMatch.preset.defaultMaterialId);
    expect(monetResolved.materialOpacityStage).toBeGreaterThan(0);

    // Monet colors MUST NOT be overwritten by smart card's 5 stops
    expect(monetResolved.resolvedStops).not.toEqual(smartMatch.preset.stops);
    expect(monetResolved.shellStyle).not.toEqual(smartResolved.shellStyle);

    // Manual material override works while keeping Monet colors
    const manualMat = resolveAppearance({
      ...baseInput,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        monetStyle: "vibrant",
        material: "fluted-glass",
        strength: "strong",
      },
    });
    expect(manualMat.materialId).toBe("fluted-glass");
    expect(manualMat.resolvedStops).toEqual(monetResolved.resolvedStops);

    // Strength=off and forcedColors=true disable material layer cleanly
    const offMat = resolveAppearance({
      ...baseInput,
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "monet", material: "preset", strength: "off" },
    });
    expect(offMat.materialId).toBeNull();
    expect(offMat.materialOpacityStage).toBe(0);

    const forced = resolveAppearance({
      ...baseInput,
      forcedColors: true,
      preferences: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "monet", material: "preset", strength: "strong" },
    });
    expect(forced.materialId).toBeNull();
    expect(forced.materialStrength).toBe("off");

    // Independent lyric color source overrides ONLY lyrics while keeping Monet stage shell
    const monetFixedLyric = resolveAppearance({
      ...baseInput,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        monetStyle: "tonal-spot",
        lyricSource: "fixed",
        lyricId: "04",
      },
    });
    const monetThemeLyric = resolveAppearance({
      ...baseInput,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        monetStyle: "tonal-spot",
        lyricSource: "theme",
      },
    });
    expect(monetFixedLyric.shellStyle).toEqual(monetThemeLyric.shellStyle);
    expect(monetFixedLyric.stageLyricStyle).not.toEqual(monetThemeLyric.stageLyricStyle);

    // Reduced motion downgrades sweep -> solid and wash -> line in Monet mode too
    const reduced = resolveAppearance({
      ...baseInput,
      reducedMotion: true,
      preferences: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        stageStroke: "wash",
        immersiveStroke: "sweep",
      },
    });
    expect(reduced.effectiveStageStroke).toBe("line");
    expect(reduced.effectiveImmersiveStroke).toBe("solid");
    expect(reduced.effectiveRhineStroke).toBe("line");
  });

  it("偏好解析兼容旧数据、缺省 monetStyle、非法 monetStyle 与完整持久化", () => {
    localStorage.clear();

    // Legacy v1 without monetStyle keeps exact shape without spurious monetStyle
    const legacy = parseAppearancePreferences({
      version: 1,
      mode: "smart",
      fixedId: "04",
      stageTone: "dark",
      material: "preset",
      strength: "standard",
      lyricSource: "theme",
      lyricId: "11",
      stageStroke: "existing",
      immersiveStroke: "existing",
    });
    expect(legacy.mode).toBe("smart");
    expect(legacy.monetStyle).toBeUndefined();
    expect(getMonetStyle(legacy)).toBe("tonal-spot");

    // Monet with missing/invalid monetStyle recovers locally to tonal-spot
    const recovered = parseAppearancePreferences({
      version: 1,
      mode: "monet",
      monetStyle: "not-a-style",
      fixedId: "04",
      stageTone: "light",
      material: "preset",
      strength: "strong",
      lyricSource: "fixed",
      lyricId: "18",
      stageStroke: "wash",
      immersiveStroke: "line",
    });
    expect(recovered.mode).toBe("monet");
    expect(recovered.monetStyle).toBe("tonal-spot");
    expect(recovered.stageTone).toBe("light");
    expect(recovered.strength).toBe("strong");
    expect(recovered.lyricId).toBe("18");

    // Valid Monet style persists and reads back verbatim
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "monet",
      monetStyle: "expressive",
      material: "preset",
      strength: "standard",
    });
    const loaded = readAppearancePreferences();
    expect(loaded.mode).toBe("monet");
    expect(loaded.monetStyle).toBe("expressive");
    localStorage.clear();
  });
});

describe("莫奈 128px 管线、Worker 并发去重、快切取消与无封面防串色", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearPaletteCache();
    resetMonetWorkerStateForTests();
    resetPlayerFixture();
    beginPlaybackSession();
    acquireCoverObjectUrlMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetMonetWorkerStateForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("单次载图同时完成 32px 原生/智能提取与 128px 莫奈提取，不改原色值、缓存复用且支持快切中止与无封面防串色", async () => {
    const OriginalImage = globalThis.Image;
    let imageLoads = 0;
    const drawSizes: number[] = [];
    const releaseCalls: string[] = [];
    const pendingImages = new Map<string, { onload: (() => void) | null; onerror: (() => void) | null }>();

    const coverColors: Record<string, [number, number, number]> = {
      "blob:monet-a": [42, 124, 138],
      "blob:monet-b": [214, 72, 48],
      "blob:monet-c": [126, 126, 126], // Grayscale -> must trigger monochrome guard!
    };

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      let currentSrc = "";
      return {
        drawImage: vi.fn((img: { src: string }, _x: number, _y: number, w: number) => {
          currentSrc = img.src;
          drawSizes.push(w);
        }),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
          const rgb = coverColors[currentSrc] ?? [100, 100, 100];
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = rgb[0];
            data[i + 1] = rgb[1];
            data[i + 2] = rgb[2];
            data[i + 3] = 255;
          }
          return { width: w, height: h, data };
        }),
      } as unknown as ReturnType<HTMLCanvasElement["getContext"]>;
    });

    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      crossOrigin = "";
      private _src = "";
      get src() { return this._src; }
      set src(val: string) {
        this._src = val;
        if (val) {
          imageLoads += 1;
          pendingImages.set(val, this);
        }
      }
    });

    acquireCoverObjectUrlMock.mockImplementation(async (cacheKey: string) => ({
      url: `blob:${cacheKey}`,
      mimeType: "image/png" as const,
      cacheKey,
      release: () => releaseCalls.push(cacheKey),
    }));

    try {
      const monetPrefs: AppearanceV1 = {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        mode: "monet",
        monetStyle: "tonal-spot",
        material: "preset",
        strength: "standard",
      };

      // 1. Track A in Monet mode: 1 IPC, 1 Image load, draws 32px + 128px, exact same 32px palette as baseline
      const hook = renderHook(
        ({ track, useMonet }) =>
          useCoverPalette(track, "standard", {
            enabled: true,
            trackPending: true,
            monetExtractor: useMonet ? extractMonetSeedAsync : undefined,
          }),
        { initialProps: { track: { id: "m-a", accent: "#445566", coverCacheKey: "monet-a" as string | undefined }, useMonet: true } },
      );

      await act(async () => { await Promise.resolve(); });
      act(() => { pendingImages.get("blob:monet-a")?.onload?.(); });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
      expect(imageLoads).toBe(1);
      expect(drawSizes).toEqual([32, MONET_CANVAS_SIZE]);
      expect(releaseCalls).toEqual(["monet-a"]);
      expect(hook.result.current.analysisState.kind).toBe("image");
      if (hook.result.current.analysisState.kind === "image") {
        expect(hook.result.current.analysisState.analysis.monetSeed).toBeDefined();
        expect(hook.result.current.analysisState.analysis.primaryRaw).toEqual([42, 124, 138]);
      }

      const resolvedA = resolveAppearance({
        preferences: monetPrefs,
        nativePalette: hook.result.current.palette,
        coverAnalysis: hook.result.current.analysisState,
        view: "stage",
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
      expect(resolvedA.paletteSource).toBe("monet-hit");
      expect(resolvedA.materialId).toBe(resolvedA.monetInfo?.smartMaterialPreset?.defaultMaterialId);

      // 2. Same coverCacheKey on a different track ID hits cache with 0 extra loads/draws
      hook.rerender({ track: { id: "m-a-2", accent: "#445566", coverCacheKey: "monet-a" }, useMonet: true });
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
      expect(imageLoads).toBe(1);

      // 3. Slow track B holds A briefly, enters pending after 350ms, rapid skip to grayscale C aborts B
      hook.rerender({ track: { id: "m-b", accent: "#994433", coverCacheKey: "monet-b" }, useMonet: true });
      await act(async () => { await Promise.resolve(); });
      expect(hook.result.current.analysisState.kind).toBe("holding");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SMART_COVER_PENDING_GRACE_MS + 10);
      });
      expect(hook.result.current.analysisState.kind).toBe("pending");

      const imgB = pendingImages.get("blob:monet-b");
      hook.rerender({ track: { id: "m-c", accent: "#777777", coverCacheKey: "monet-c" }, useMonet: true });
      await act(async () => { await Promise.resolve(); });
      expect(imgB?.onload).toBeNull();
      expect(getCachedCoverAnalysis("monet-b")).toBeUndefined();

      act(() => { pendingImages.get("blob:monet-c")?.onload?.(); });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const resolvedC = resolveAppearance({
        preferences: monetPrefs,
        nativePalette: hook.result.current.palette,
        coverAnalysis: hook.result.current.analysisState,
        view: "stage",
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
      expect(resolvedC.paletteSource).toBe("monet-gray");
      expect(resolvedC.monetInfo?.grayGuard).toBe("monochrome");
      expect(resolvedC.monetInfo?.schemeClassName).toBe("SchemeMonochrome");

      // 4. Switch to track with NO cover -> immediate monet-fallback & null preset material (never bleeds C!)
      hook.rerender({ track: { id: "m-nocover", accent: "#667788", coverCacheKey: undefined }, useMonet: true });
      const resolvedNoCover = resolveAppearance({
        preferences: monetPrefs,
        nativePalette: hook.result.current.palette,
        coverAnalysis: hook.result.current.analysisState,
        view: "stage",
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
      expect(resolvedNoCover.paletteSource).toBe("monet-fallback");
      expect(resolvedNoCover.monetInfo).toBeNull();
      expect(resolvedNoCover.materialId).toBeNull();

      // 5. Switch to broken cover -> error -> monet-fallback (never bleeds previous cover)
      hook.rerender({ track: { id: "m-err", accent: "#667788", coverCacheKey: "monet-err" }, useMonet: true });
      await act(async () => { await Promise.resolve(); });
      act(() => { pendingImages.get("blob:monet-err")?.onerror?.(); });
      await act(async () => { await Promise.resolve(); });
      const resolvedErr = resolveAppearance({
        preferences: monetPrefs,
        nativePalette: hook.result.current.palette,
        coverAnalysis: hook.result.current.analysisState,
        view: "stage",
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
      expect(resolvedErr.paletteSource).toBe("monet-fallback");
      expect(resolvedErr.materialId).toBeNull();
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("非莫奈模式缓存的 32px 封面在切换到莫奈时按需升级 128px 种子且不改原 32px 色值", async () => {
    const OriginalImage = globalThis.Image;
    const drawSizes: number[] = [];

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      return {
        drawImage: vi.fn((_img: unknown, _x: number, _y: number, w: number) => {
          drawSizes.push(w);
        }),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = 38;
            data[i + 1] = 102;
            data[i + 2] = 168;
            data[i + 3] = 255;
          }
          return { width: w, height: h, data };
        }),
      } as unknown as ReturnType<HTMLCanvasElement["getContext"]>;
    });

    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      crossOrigin = "";
      private _src = "";
      get src() { return this._src; }
      set src(val: string) {
        this._src = val;
        if (val) queueMicrotask(() => this.onload?.());
      }
    });

    acquireCoverObjectUrlMock.mockImplementation(async (cacheKey: string) => ({
      url: `blob:${cacheKey}`,
      mimeType: "image/png" as const,
      cacheKey,
      release: vi.fn(),
    }));

    try {
      const track = { id: "upgrade-1", accent: "#335577", coverCacheKey: "upgrade-cover" };
      const hook = renderHook(
        ({ useMonet }) =>
          useCoverPalette(track, "standard", {
            enabled: true,
            trackPending: true,
            monetExtractor: useMonet ? extractMonetSeedAsync : undefined,
          }),
        { initialProps: { useMonet: false } },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // Native mode: strictly 32px only, zero 128px draw
      expect(drawSizes).toEqual([32]);
      const paletteBefore = getCachedPalette("upgrade-cover");
      const analysisBefore = getCachedCoverAnalysis("upgrade-cover");
      expect(analysisBefore?.monetSeed).toBeUndefined();

      // Enable Monet: upgrades cached cover once with 128px without altering 32px palette/features
      hook.rerender({ useMonet: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(drawSizes).toEqual([32, MONET_CANVAS_SIZE]);
      expect(getCachedPalette("upgrade-cover")).toBe(paletteBefore);
      const analysisAfter = getCachedCoverAnalysis("upgrade-cover");
      expect(analysisAfter?.primaryRaw).toEqual(analysisBefore?.primaryRaw);
      expect(analysisAfter?.monetSeed).toBeDefined();
      expect(analysisAfter?.monetSeed?.grayGuard).toBe("none");
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("Worker 调度支持最新任务合并、Abort 丢弃过期结果及 Worker 故障回退", async () => {
    const posted: Array<{ id: number; buffer: ArrayBuffer }> = [];
    let workerInstance: {
      onmessage: ((e: { data: unknown }) => void) | null;
      onerror: (() => void) | null;
      postMessage: (msg: { id: number; buffer: ArrayBuffer }, transfer?: Transferable[]) => void;
      terminate: ReturnType<typeof vi.fn>;
    } | null = null;

    vi.stubGlobal(
      "Worker",
      class MockWorker {
        onmessage: ((e: { data: unknown }) => void) | null = null;
        onerror: (() => void) | null = null;
        terminate = vi.fn();
        constructor() {
          workerInstance = this;
        }
        postMessage(msg: { id: number; buffer: ArrayBuffer }) {
          posted.push(msg);
        }
      },
    );

    const pixelsA = makeRgbaGrid(16, () => [200, 50, 50]);
    const pixelsB = makeRgbaGrid(16, () => [50, 200, 50]);
    const pixelsC = makeRgbaGrid(16, () => [50, 80, 220]);

    const abortA = new AbortController();
    const pA = extractMonetSeedAsync(pixelsA, abortA.signal);
    const pB = extractMonetSeedAsync(pixelsB);
    const pC = extractMonetSeedAsync(pixelsC);

    // B was superseded in the 1-slot queue by C
    await expect(pB).rejects.toMatchObject({ name: "AbortError" });
    expect(posted).toHaveLength(1);

    // Abort A while in-flight; when worker responds for A, C dispatches immediately
    abortA.abort();
    await expect(pA).rejects.toMatchObject({ name: "AbortError" });

    const seedA = extractMonetCoverSeed(pixelsA);
    const seedC = extractMonetCoverSeed(pixelsC);
    workerInstance!.onmessage?.({ data: { id: posted[0]!.id, seed: seedA } });
    expect(posted).toHaveLength(2);
    workerInstance!.onmessage?.({ data: { id: posted[1]!.id, seed: seedC } });
    await expect(pC).resolves.toEqual(seedC);

    // Simulate Worker error -> falls back cleanly to main-thread extraction
    const pD = extractMonetSeedAsync(pixelsB);
    workerInstance!.onerror?.();
    await vi.advanceTimersByTimeAsync(10);
    await expect(pD).resolves.toEqual(extractMonetCoverSeed(pixelsB));
    expect(workerInstance!.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("色彩实验室与主播放器集成：莫奈模式全流程交互与模式隔离", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    clearPaletteCache();
    resetMonetWorkerStateForTests();
    resetPlayerFixture();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("色彩实验室展示四种配色来源、三种莫奈风格、灰阶保护与智能材质跟随，并完整打通悬停/对比/切景/样本/切歌/应用/重启", async () => {
    const user = userEvent.setup();
    const tideSample = COLOR_LAB_SAMPLE_ALBUMS[0]!;
    const duskSample = COLOR_LAB_SAMPLE_ALBUMS[1]!;
    const snowSample = COLOR_LAB_SAMPLE_ALBUMS[3]!;

    const onClose = vi.fn();
    const ctx = buildContext({
      coverAnalysis: tideSample.coverAnalysis,
      nativePalette: tideSample.coverPalette,
    });

    const view = render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={onClose} />
      </AppearanceContext.Provider>,
    );

    // 4 palette source modes visible
    for (const label of ["原生", "自选", "智能", "莫奈"]) {
      expect(screen.getByRole("radio", { name: label })).toBeInTheDocument();
    }

    // Switch to 莫奈 -> defaults to 柔和 Tonal Spot & material option reads 跟随智能色卡
    await user.click(screen.getByRole("radio", { name: "莫奈" }));
    const tonalRadio = screen.getByRole("radio", { name: /柔和.*Tonal Spot/ });
    const vibrantRadio = screen.getByRole("radio", { name: /鲜活.*Vibrant/ });
    const expressiveRadio = screen.getByRole("radio", { name: /表现.*Expressive/ });
    expect(tonalRadio).toBeChecked();

    const materialSelect = screen.getByLabelText("材质") as HTMLSelectElement;
    expect(materialSelect.value).toBe("preset");
    expect(materialSelect.selectedOptions[0]?.textContent).toContain("跟随智能色卡");

    const specimen = screen.getByLabelText("当前主题信息");
    expect(specimen).toHaveTextContent("MONET");
    expect(specimen).toHaveTextContent("莫奈 · 柔和");
    expect(specimen).toHaveTextContent("跟随智能色卡 11 低潮");

    // Switch to 鲜活 Vibrant & 表现 Expressive -> swatches change genuinely
    const tonalSwatches = screen.getByLabelText("五阶色标").textContent;
    await user.click(vibrantRadio);
    expect(specimen).toHaveTextContent("莫奈 · 鲜活");
    const vibrantSwatches = screen.getByLabelText("五阶色标").textContent;
    expect(vibrantSwatches).not.toBe(tonalSwatches);

    await user.click(expressiveRadio);
    expect(specimen).toHaveTextContent("莫奈 · 表现");
    const expressiveSwatches = screen.getByLabelText("五阶色标").textContent;
    expect(expressiveSwatches).not.toBe(vibrantSwatches);

    // Hovering a 20-card swatch previews temporarily and leaves cleanly back to Monet draft
    const card04 = view.container.querySelector<HTMLButtonElement>('[data-preset-id="04"]')!;
    fireEvent.pointerEnter(card04);
    expect(specimen).toHaveTextContent("京都暮色");
    expect(specimen).toHaveTextContent("悬停预览");
    fireEvent.pointerLeave(card04);
    expect(specimen).toHaveTextContent("莫奈 · 表现");
    expect(specimen).not.toHaveTextContent("悬停预览");

    // Hold-to-compare shows committed native theme and releases back to Monet draft
    const compareBtn = screen.getByRole("button", { name: "按住对比原效果" });
    fireEvent.pointerDown(compareBtn, { button: 0 });
    expect(specimen).toHaveTextContent("对比原效果");
    expect(specimen).not.toHaveTextContent("莫奈 · 表现");
    fireEvent.pointerUp(compareBtn);
    expect(specimen).toHaveTextContent("莫奈 · 表现");

    // Scene switching (stage / immersive / rhine) keeps Monet draft & renders material
    await user.click(screen.getByRole("button", { name: "沉浸歌词" }));
    expect(view.container.querySelector('.color-lab-scene[data-scene="immersive"]')).toBeInTheDocument();
    expect(view.container.querySelector(".album-material-layer--immersive")).toHaveAttribute(
      "data-material-id",
      "wave-lines",
    );

    await user.click(screen.getByRole("button", { name: "莱茵模式" }));
    expect(view.container.querySelector('.color-lab-scene[data-scene="rhine"]')).toBeInTheDocument();
    expect(view.container.querySelector(".album-material-layer--rhine")).toHaveAttribute(
      "data-material-id",
      "wave-lines",
    );

    await user.click(screen.getByRole("button", { name: "标准舞台" }));

    // Real track cover change while Color Lab is open updates Monet & smart material source while keeping draft style
    view.rerender(
      <AppearanceContext.Provider
        value={buildContext({
          coverAnalysis: duskSample.coverAnalysis,
          nativePalette: duskSample.coverPalette,
        })}
      >
        <ColorLab windowRenderable windowFocused onClose={onClose} />
      </AppearanceContext.Provider>,
    );
    expect(expressiveRadio).toBeChecked();
    expect(specimen).toHaveTextContent("跟随智能色卡 04 京都暮色");
    // CrossfadeMaterialLayer keeps the outgoing plate for 280ms while mounting the incoming plate.
    expect(
      view.container.querySelector(".color-lab-material-plate--entering .album-material-layer--stage"),
    ).toHaveAttribute("data-material-id", "digits");

    // Low-chroma cool slate sample (雪线以外) shows 低彩保护 (SchemeNeutral) + smart material 13 雪国
    view.rerender(
      <AppearanceContext.Provider
        value={buildContext({
          coverAnalysis: snowSample.coverAnalysis,
          nativePalette: snowSample.coverPalette,
        })}
      >
        <ColorLab windowRenderable windowFocused onClose={onClose} />
      </AppearanceContext.Provider>,
    );
    expect(specimen).toHaveTextContent("低彩保护");
    expect(specimen).toHaveTextContent("NEUTRAL");
    expect(specimen).toHaveTextContent("跟随智能色卡 13 雪国");

    // Pure B&W cover shows 灰阶保护 (SchemeMonochrome)
    const pureBwPixels = makeRgbaGrid(128, () => [120, 120, 120]);
    const pureBwBundle = extractPaletteBundleFromPixels(
      makeRgbaGrid(32, () => [120, 120, 120]),
      32 * 32 * 4,
      32,
      32,
      "pure-bw",
    );
    view.rerender(
      <AppearanceContext.Provider
        value={buildContext({
          coverAnalysis: {
            kind: "image",
            analysis: { ...pureBwBundle.analysis, monetSeed: extractMonetCoverSeed(pureBwPixels) },
          },
          nativePalette: pureBwBundle.palette,
        })}
      >
        <ColorLab windowRenderable windowFocused onClose={onClose} />
      </AppearanceContext.Provider>,
    );
    expect(specimen).toHaveTextContent("灰阶保护");
    expect(specimen).toHaveTextContent("MONOCHROME");

    // Reset defaults returns cleanly to 原生
    await user.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(screen.getByRole("radio", { name: "原生" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: /柔和.*Tonal Spot/ })).not.toBeInTheDocument();
  });

  it("主应用中莫奈模式应用后持久化、重启恢复、切莱茵生效且迷你模式保持隔离", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell")!;

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const lab = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab).getByRole("radio", { name: "莫奈" }));
    await user.click(within(lab).getByRole("radio", { name: /鲜活.*Vibrant/ }));
    await user.click(within(lab).getByRole("radio", { name: "标准" }));

    // Draft does not leak to localStorage before Apply
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();

    await user.click(within(lab).getByRole("button", { name: "应用" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());

    const saved = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!) as {
      mode: string;
      monetStyle: MonetStyle;
      material: string;
      strength: string;
    };
    expect(saved).toMatchObject({
      mode: "monet",
      monetStyle: "vibrant",
      material: "preset",
      strength: "standard",
    });
    expect(shell).toHaveAttribute("data-album-theme", "custom");

    // Remount restores Monet mode and style cleanly
    unmount();
    const remounted = render(<App />);
    expect(remounted.container.querySelector<HTMLElement>(".app-shell")).toHaveAttribute(
      "data-album-theme",
      "custom",
    );

    // Settings menu shows Monet status
    await user.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("menuitem", { name: /色彩与材质/ })).toHaveTextContent(/莫奈/);

    // Rhine mode receives Monet rhineStyle cleanly
    await user.click(screen.getByRole("menuitemradio", { name: "莱茵" }));
    await waitFor(() => expect(remounted.container.querySelector(".rhine-mode")).toBeInTheDocument(), {
      timeout: 5_000,
    });
    const rhineRoot = remounted.container.querySelector<HTMLElement>(".rhine-mode")!;
    expect(rhineRoot.style.getPropertyValue("--rh-accent")).toBeTruthy();

    // Terminal Mini Mode remains completely isolated from Monet
    cleanup();
    const mini = render(<TerminalMiniMode onExit={vi.fn()} />);
    expect(mini.container.querySelector(".album-material-layer")).toBeNull();
    expect(mini.container.querySelector("[data-album-theme]")).toBeNull();
  }, 35_000);
});
