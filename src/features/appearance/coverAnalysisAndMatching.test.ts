import { describe, expect, it } from "vitest";
import {
  DEFAULT_PALETTE,
  extractPaletteBundleFromPixels,
  extractPaletteFromPixels,
} from "../stage/coverPalette";
import { deriveStageSurfaceRoles, deriveCardImmersiveTokens } from "./surfaceTokens";
import { contrastRatioHex, hexToOklab, oklabChroma, oklabDistance, parseHex, rgbToOklab } from "./colorMath";
import { matchPresetFromFeatures, NEAR_GRAY_MAX_CHROMA } from "./matchPreset";
import { getPresetById } from "./presets";

function makeSolidPixels(r: number, g: number, b: number, a = 255, count = 32 * 32): Uint8ClampedArray {
  const data = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return data;
}

function makeColumnPattern(colors: readonly { rgb: readonly [number, number, number]; columns: number }[]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(32 * 32 * 4);
  const normalized = [...colors];
  let lastColumn = 0;
  for (const item of normalized) {
    const endColumn = Math.min(32, lastColumn + item.columns);
    for (let y = 0; y < 32; y += 1) {
      for (let x = lastColumn; x < endColumn; x += 1) {
        const offset = (y * 32 + x) * 4;
        data[offset] = item.rgb[0];
        data[offset + 1] = item.rgb[1];
        data[offset + 2] = item.rgb[2];
        data[offset + 3] = 255;
      }
    }
    lastColumn = endColumn;
  }
  return data;
}

function hueGap(a: { a: number; b: number }, b: { a: number; b: number }): number {
  const angleA = Math.atan2(a.b, a.a) * 180 / Math.PI;
  const angleB = Math.atan2(b.b, b.a) * 180 / Math.PI;
  return Math.abs((angleA - angleB + 540) % 360 - 180);
}

function bestHueGap(color: { a: number; b: number }, roleColors: readonly string[]): number {
  return Math.min(...roleColors.map((hex) => hueGap(color, hexToOklab(hex))));
}

describe("A2 真实封面特征提取与确定性评分", () => {
  it("区分纯黑、纯白、透明、小面积噪点与双色封面，且不改变原生输出", () => {
    // 1. Transparent image
    const transparent = makeSolidPixels(200, 100, 50, 0);
    const transBundle = extractPaletteBundleFromPixels(transparent, transparent.length, 32, 32, "trans");
    expect(transBundle.palette).toEqual(DEFAULT_PALETTE);
    expect(transBundle.analysis.source).toBe("transparent");
    expect(transBundle.analysis.primaryRaw).toBeNull();

    // 2. Pure black image (valid opaque pixels, no mid-luminance buckets)
    const pureBlack = makeSolidPixels(4, 4, 4, 255);
    const blackBundle = extractPaletteBundleFromPixels(pureBlack, pureBlack.length, 32, 32, "black");
    expect(blackBundle.palette).toEqual(extractPaletteFromPixels(pureBlack, pureBlack.length, 32, 32));
    expect(blackBundle.analysis.source).toBe("image");
    expect(blackBundle.analysis.tone).toBe("dark");
    expect(blackBundle.analysis.averageRgb).toEqual([4, 4, 4]);
    expect(blackBundle.analysis.primaryRaw).toEqual([4, 4, 4]);

    // 3. Pure white image
    const pureWhite = makeSolidPixels(250, 248, 244, 255);
    const whiteBundle = extractPaletteBundleFromPixels(pureWhite, pureWhite.length, 32, 32, "white");
    expect(whiteBundle.palette).toEqual(extractPaletteFromPixels(pureWhite, pureWhite.length, 32, 32));
    expect(whiteBundle.analysis.source).toBe("image");
    expect(whiteBundle.analysis.tone).toBe("light");
    expect(whiteBundle.analysis.averageRgb).toEqual([250, 248, 244]);

    // 4. Gray base (1014 px) + tiny < 2% bright red logo (10 px out of 1024 = 0.98%)
    const grayWithTinyRed = makeSolidPixels(120, 122, 124, 255, 1024);
    for (let i = 0; i < 10; i += 1) {
      const off = i * 4;
      grayWithTinyRed[off] = 225;
      grayWithTinyRed[off + 1] = 28;
      grayWithTinyRed[off + 2] = 28;
    }
    const tinyBundle = extractPaletteBundleFromPixels(grayWithTinyRed, grayWithTinyRed.length, 32, 32, "tiny-logo");
    expect(tinyBundle.analysis.source).toBe("image");
    expect(tinyBundle.analysis.accentCoverage).toBeLessThan(0.02);
    // Tiny accent < 2% must fall back to primaryRaw instead of turning the whole record red
    expect(tinyBundle.analysis.accentRaw).toEqual(tinyBundle.analysis.primaryRaw);
    const tiny = tinyBundle.analysis;
    expect(matchPresetFromFeatures(tiny.primaryRaw!, tiny.accentRaw!, tiny.averageRgb!).isGrayBranch).toBe(true);
    expect(tinyBundle.palette).toEqual(extractPaletteFromPixels(grayWithTinyRed, grayWithTinyRed.length, 32, 32));

    // 5. Blue base + significant orange accent (> 2%, e.g. 32% sunset sky)
    const blueOrange = makeSolidPixels(27, 57, 104, 255, 1024);
    for (let i = 0; i < 328; i += 1) {
      const off = i * 4;
      blueOrange[off] = 239;
      blueOrange[off + 1] = 152;
      blueOrange[off + 2] = 91;
    }
    const boBundle = extractPaletteBundleFromPixels(blueOrange, blueOrange.length, 32, 32, "bo");
    expect(boBundle.analysis.source).toBe("image");
    expect(boBundle.analysis.accentCoverage).toBeGreaterThanOrEqual(0.02);
    expect(boBundle.analysis.accentRaw![0]).toBeGreaterThan(200);
    expect(boBundle.analysis.primaryRaw![2]).toBeGreaterThan(80);
  });

  it("五个设计样本可复算并命中对应色卡与次选对照", () => {
    const samples = [
      { name: "潮汐以北", p: "326D79", v: "93BFB4", avg: "487F85", expected: "11", runnerUp: "09" },
      { name: "电车向晚", p: "1B3968", v: "EF985B", avg: "756F7B", expected: "04", runnerUp: "05" },
      { name: "松间来信", p: "537258", v: "B1BB9D", avg: "647963", expected: "06", runnerUp: "08" },
      { name: "雪线以外", p: "C8CBCD", v: "626569", avg: "C1C4C7", expected: "13", runnerUp: null },
      { name: "山门入夜", p: "772D3B", v: "C68379", avg: "704647", expected: "18", runnerUp: "20" },
    ] as const;

    for (const s of samples) {
      const res = matchPresetFromFeatures(
        parseHex(s.p)!,
        parseHex(s.v)!,
        parseHex(s.avg)!,
      );
      expect(res.preset.id).toBe(s.expected);
      expect(res.runnerUp?.id ?? null).toBe(s.runnerUp);

      if (s.expected === "13") {
        expect(res.isGrayBranch).toBe(true);
        for (const stop of res.adjustedStops) {
          expect(oklabChroma(hexToOklab(stop))).toBeLessThanOrEqual(NEAR_GRAY_MAX_CHROMA + 0.002);
        }
      } else {
        expect(res.isGrayBranch).toBe(false);
        // Check bounded finite shift against original stops
        const orig = getPresetById(s.expected).stops;
        const pLab = rgbToOklab(parseHex(s.p)!);
        const origLabs = orig.map(hexToOklab);
        let closestIdx = 0;
        let bestDist = Infinity;
        origLabs.forEach((lab, i) => {
          const d = oklabDistance(pLab, lab);
          if (d < bestDist) {
            bestDist = d;
            closestIdx = i;
          }
        });
        const origStop = origLabs[closestIdx]!;
        const shiftedStop = hexToOklab(res.adjustedStops[closestIdx]!);
        expect(Math.abs(shiftedStop.L - origStop.L)).toBeLessThanOrEqual(0.038);
      }
    }

    // Dark neutral gray selects 03 月雾
    const darkGray = matchPresetFromFeatures([38, 40, 42], [44, 46, 48], [40, 42, 44]);
    expect(darkGray.isGrayBranch).toBe(true);
    expect(darkGray.preset.id).toBe("03");
  });
});

describe("智能配色的实际画面", () => {
  it("淡彩纸色与白底多色封面进入色群匹配，极小噪点仍走近灰兜底", () => {
    const cream = makeSolidPixels(232, 227, 202);
    const creamAnalysis = extractPaletteBundleFromPixels(cream, cream.length, 32, 32, "cream").analysis;
    expect(creamAnalysis.smartColors?.[0]?.coverage).toBeGreaterThan(0.95);
    const creamMatch = matchPresetFromFeatures(
      creamAnalysis.primaryRaw!, creamAnalysis.accentRaw!, creamAnalysis.averageRgb!, creamAnalysis.smartColors,
    );
    expect(creamMatch.isGrayBranch).toBe(false);
    const creamRoles = deriveStageSurfaceRoles(creamMatch.adjustedStops, "light", "standard");
    expect(bestHueGap(rgbToOklab(creamAnalysis.smartColors![0]!.rgb), [
      creamRoles.glowPrimary,
      creamRoles.glowVibrant,
      creamRoles.compositedBackdrop,
    ])).toBeLessThan(35);

    const whitePurple = makeColumnPattern([
      { rgb: [235, 235, 235], columns: 24 },
      { rgb: [153, 71, 243], columns: 8 },
    ]);
    const purpleAnalysis = extractPaletteBundleFromPixels(whitePurple, whitePurple.length, 32, 32, "white-purple").analysis;
    expect(purpleAnalysis.smartColors?.some((color) => color.coverage > 0.20 && color.chroma > 0.12)).toBe(true);
    const purpleMatch = matchPresetFromFeatures(
      purpleAnalysis.primaryRaw!, purpleAnalysis.accentRaw!, purpleAnalysis.averageRgb!, purpleAnalysis.smartColors,
    );
    expect(purpleMatch.isGrayBranch).toBe(false);
    const purpleRoleSets = (["light", "dark"] as const).map((tone) =>
      deriveStageSurfaceRoles(purpleMatch.adjustedStops, tone, "standard"),
    );
    const purpleColor = rgbToOklab([153, 71, 243]);
    expect(bestHueGap(purpleColor, purpleRoleSets.flatMap((roles) => [
      roles.glowPrimary, roles.glowVibrant, roles.glowTop, roles.compositedBackdrop,
    ]))).toBeLessThan(35);

    const grayNoise = makeSolidPixels(120, 122, 124);
    for (let index = 0; index < 10; index += 1) {
      grayNoise[index * 4] = 225;
      grayNoise[index * 4 + 1] = 28;
      grayNoise[index * 4 + 2] = 28;
    }
    const noiseAnalysis = extractPaletteBundleFromPixels(grayNoise, grayNoise.length, 32, 32, "gray-noise").analysis;
    const noiseMatch = matchPresetFromFeatures(
      noiseAnalysis.primaryRaw!, noiseAnalysis.accentRaw!, noiseAnalysis.averageRgb!, noiseAnalysis.smartColors,
    );
    expect(noiseMatch.isGrayBranch).toBe(true);

    const grayWithThreePercentRed = makeColumnPattern([
      { rgb: [124, 127, 130], columns: 31 },
      { rgb: [229, 31, 48], columns: 1 },
    ]);
    const smallAccentAnalysis = extractPaletteBundleFromPixels(
      grayWithThreePercentRed, grayWithThreePercentRed.length, 32, 32, "gray-with-small-accent",
    ).analysis;
    const smallAccentMatch = matchPresetFromFeatures(
      smallAccentAnalysis.primaryRaw!, smallAccentAnalysis.accentRaw!, smallAccentAnalysis.averageRgb!,
      smallAccentAnalysis.smartColors,
    );
    expect(smallAccentAnalysis.smartColors?.[0]?.coverage).toBeLessThan(0.04);
    expect(smallAccentMatch.isGrayBranch).toBe(true);
  });

  it("明显双色封面为两个色群保留可见主光", () => {
    const pixels = makeColumnPattern([
      { rgb: [42, 74, 173], columns: 12 },
      { rgb: [222, 84, 53], columns: 12 },
      { rgb: [245, 242, 232], columns: 8 },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "blue-red").analysis;
    expect(analysis.smartColors?.length).toBeGreaterThanOrEqual(2);
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stageRoles = deriveStageSurfaceRoles(match.adjustedStops, "dark", "standard");
    const immersive = deriveCardImmersiveTokens(match.adjustedStops, match.adjustedStops, "dark", "line", "standard");
    const observed = [
      stageRoles.glowPrimary,
      stageRoles.glowVibrant,
      stageRoles.glowTop,
      stageRoles.compositedBackdrop,
      immersive.bg,
      immersive.lyric.ink,
    ];
    for (const feature of analysis.smartColors!.slice(0, 2)) {
      expect(bestHueGap(rgbToOklab(feature.rgb), observed)).toBeLessThan(45);
    }
    expect(bestHueGap(rgbToOklab(analysis.smartColors![1]!.rgb), [
      stageRoles.glowVibrant,
      immersive.lyric.ink,
      immersive.lyric.mid,
    ])).toBeLessThan(45);
    expect(contrastRatioHex(immersive.lyric.ink, immersive.bg)).toBeGreaterThanOrEqual(7);
  });

  it.each([
    ["蓝黄", [30, 83, 190], 19, [244, 199, 48], 13],
    ["珊瑚青", [225, 103, 91], 17, [48, 143, 148], 15],
  ] as const)("色面积接近时同时保留%s两色", (_, first, firstColumns, second, secondColumns) => {
    const pixels = makeColumnPattern([
      { rgb: first, columns: firstColumns },
      { rgb: second, columns: secondColumns },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "balanced-colors").analysis;
    expect(analysis.smartColors?.length).toBeGreaterThanOrEqual(2);
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, analysis.tone, "standard");
    const immersive = deriveCardImmersiveTokens(
      match.adjustedStops, match.adjustedStops, analysis.tone, "line", "standard",
    );
    const visibleColors = [
      stage.glowPrimary,
      stage.glowVibrant,
      stage.glowTop,
      stage.compositedBackdrop,
      immersive.lyric.ink,
      immersive.lyric.mid,
    ];
    for (const feature of analysis.smartColors!.slice(0, 2)) {
      expect(bestHueGap(rgbToOklab(feature.rgb), visibleColors)).toBeLessThan(42);
    }
    expect(bestHueGap(rgbToOklab(analysis.smartColors![1]!.rgb), [
      stage.glowVibrant,
      immersive.lyric.ink,
      immersive.lyric.mid,
    ])).toBeLessThan(42);
    expect(contrastRatioHex(immersive.lyric.ink, immersive.bg)).toBeGreaterThanOrEqual(7);
  });

  it("浅色双色舞台用主色定背景，并把副色留在高亮层", () => {
    const blue = [65, 116, 191] as const;
    const coral = [223, 123, 104] as const;
    const pixels = makeColumnPattern([
      { rgb: blue, columns: 19 },
      { rgb: coral, columns: 13 },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "light-blue-coral").analysis;
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, "light", "standard");
    const blueLab = rgbToOklab(blue);
    const coralLab = rgbToOklab(coral);
    expect(bestHueGap(blueLab, [stage.base, stage.glowPrimary, stage.glowTop, stage.compositedBackdrop])).toBeLessThan(20);
    expect(bestHueGap(coralLab, [stage.glowVibrant, stage.compositedBackdrop])).toBeLessThan(25);
    expect(contrastRatioHex(stage.ink, stage.compositedBackdrop)).toBeGreaterThanOrEqual(7);
  });

  it("深色双色舞台用主色定暗底，并把低亮副色留在高亮层", () => {
    const moss = [47, 82, 54] as const;
    const coral = [231, 117, 104] as const;
    const pixels = makeColumnPattern([
      { rgb: moss, columns: 19 },
      { rgb: coral, columns: 13 },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "dark-moss-coral").analysis;
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, "dark", "standard");
    const mossLab = rgbToOklab(moss);
    const coralLab = rgbToOklab(coral);
    expect(bestHueGap(mossLab, [stage.base, stage.glowPrimary, stage.glowTop, stage.compositedBackdrop])).toBeLessThan(20);
    expect(bestHueGap(coralLab, [stage.glowVibrant, stage.compositedBackdrop])).toBeLessThan(25);
    expect(contrastRatioHex(stage.ink, stage.compositedBackdrop)).toBeGreaterThanOrEqual(7);
  });

  it("深红蓝封面保留红色暗底与蓝色高亮，不让红色占满光场", () => {
    const red = [250, 7, 25] as const;
    const blue = [35, 115, 182] as const;
    const pixels = makeColumnPattern([
      { rgb: red, columns: 16 },
      { rgb: blue, columns: 16 },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "red-blue-balanced").analysis;
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, "dark", "standard");
    const immersive = deriveCardImmersiveTokens(match.adjustedStops, match.adjustedStops, "dark", "line", "standard");
    expect(bestHueGap(rgbToOklab(red), [stage.base, stage.glowPrimary, stage.glowTop])).toBeLessThan(24);
    expect(bestHueGap(rgbToOklab(blue), [stage.glowVibrant, immersive.lyric.ink, immersive.lyric.mid])).toBeLessThan(24);
    expect(contrastRatioHex(immersive.lyric.ink, immersive.bg)).toBeGreaterThanOrEqual(7);
  });

  it("第三个大面积色群可进入另一光位，小色点不会触发同等放大", () => {
    const colors = [
      { rgb: [53, 90, 177] as const, columns: 15 },
      { rgb: [211, 91, 77] as const, columns: 11 },
      { rgb: [226, 185, 80] as const, columns: 6 },
    ];
    const pixels = makeColumnPattern(colors);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "three-color-balance").analysis;
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, "dark", "standard");
    const visible = [stage.base, stage.glowPrimary, stage.glowVibrant, stage.glowTop, stage.compositedBackdrop];
    for (const color of colors) {
      expect(bestHueGap(rgbToOklab(color.rgb), visible)).toBeLessThan(25);
    }
  });

  it("浅白底上的少量蓝黄图形保留白底并分配到不同光位", () => {
    const blue = [43, 108, 201] as const;
    const yellow = [228, 187, 60] as const;
    const white = [246, 244, 238] as const;
    const pixels = makeColumnPattern([
      { rgb: blue, columns: 5 },
      { rgb: yellow, columns: 4 },
      { rgb: white, columns: 23 },
    ]);
    const analysis = extractPaletteBundleFromPixels(pixels, pixels.length, 32, 32, "white-blue-yellow-marks").analysis;
    const match = matchPresetFromFeatures(
      analysis.primaryRaw!, analysis.accentRaw!, analysis.averageRgb!, analysis.smartColors,
    );
    const stage = deriveStageSurfaceRoles(match.adjustedStops, "light", "standard");
    expect(Math.min(...parseHex(stage.base)!)).toBeGreaterThan(235);
    expect(bestHueGap(rgbToOklab(blue), [stage.glowPrimary, stage.glowTop, stage.compositedBackdrop])).toBeLessThan(25);
    expect(bestHueGap(rgbToOklab(yellow), [stage.glowVibrant, stage.compositedBackdrop])).toBeLessThan(25);
  });

  it("Find Me 的重复青色不会被酒红卡的单个端点吸走，微扰后仍保持冷色", () => {
    const original = matchPresetFromFeatures([88, 177, 202], [88, 177, 202], [155, 190, 185]);
    for (const delta of [-2, -1, 0, 1, 2]) {
      const match = matchPresetFromFeatures(
        [88 + delta, 177 - delta, 202],
        [88, 177 + delta, 202 - delta],
        [155 - delta, 190, 185 + delta],
      );
      expect(match.preset.id).toBe(original.preset.id);
      expect(match.runnerUp?.id).toBe(original.runnerUp?.id);
      for (const tone of ["dark", "light"] as const) {
        const roles = deriveStageSurfaceRoles(match.adjustedStops, tone, "standard");
        const immersive = deriveCardImmersiveTokens(match.adjustedStops, match.adjustedStops, tone, "line", "standard");
        for (const color of [roles.glowPrimary, roles.glowVibrant, roles.compositedBackdrop]) {
          const [r, g, b] = parseHex(color)!;
          expect(Math.min(g, b) - r).toBeGreaterThan(3);
        }
        if (tone === "dark") {
          for (const color of [roles.base, immersive.bg]) {
            const [r, g, b] = parseHex(color)!;
            expect(Math.min(g, b)).toBeGreaterThan(r);
          }
        }
        expect(contrastRatioHex(roles.ink, roles.compositedBackdrop)).toBeGreaterThanOrEqual(7);
        expect(contrastRatioHex(roles.muted, roles.compositedBackdrop)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatioHex(immersive.lyric.ink, immersive.bg)).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it.each([
    ["酒红与黑", "7A1A26", "7A1A26", "401018", "dark", 0],
    ["暖红与珊瑚", "772D3B", "C68379", "704647", "dark", 0],
    ["浅薄荷", "B3D2BC", "B3D2BC", "B3D2BC", "light", 1],
    ["浓蓝与橙", "1B3968", "EF985B", "756F7B", "dark", 2],
  ] as const)("%s 的主光和合成底色保留主色倾向", (_, p, v, avg, tone, channel) => {
    const match = matchPresetFromFeatures(parseHex(p)!, parseHex(v)!, parseHex(avg)!);
    const roles = deriveStageSurfaceRoles(match.adjustedStops, tone, "standard");
    for (const color of [roles.glowPrimary, roles.compositedBackdrop]) {
      const rgb = parseHex(color)!;
      expect(rgb[channel]).toBeGreaterThan(Math.max(...rgb.filter((_, i) => i !== channel)));
    }
    expect(contrastRatioHex(roles.ink, roles.compositedBackdrop)).toBeGreaterThanOrEqual(7);
  });

  it("明亮青蓝在浅色舞台上保留青色，允许绿蓝通道等强", () => {
    const cyan = [196, 236, 245] as const;
    const match = matchPresetFromFeatures(cyan, cyan, cyan);
    const roles = deriveStageSurfaceRoles(match.adjustedStops, "light", "standard");
    for (const color of [roles.glowPrimary, roles.compositedBackdrop]) {
      const [r, g, b] = parseHex(color)!;
      expect(Math.min(g, b) - r).toBeGreaterThan(3);
      expect(Math.abs(g - b)).toBeLessThan(10);
    }
    expect(contrastRatioHex(roles.ink, roles.compositedBackdrop)).toBeGreaterThanOrEqual(7);
  });
});
