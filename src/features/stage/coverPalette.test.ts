import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearPaletteCache,
  contrastRatio,
  coverToneFromLuminance,
  DEFAULT_PALETTE,
  derivePaletteFromAccent,
  deriveSurfaceTokens,
  extractPaletteFromImageUrl,
  extractPaletteFromPixels,
  formatRgb,
  getCachedPalette,
  getCoverPaletteStyle,
  GLOW_INTENSITY_LABELS,
  GLOW_INTENSITY_VALUES,
  hexToRgb,
  hslToRgb,
  rgbToHsl,
  relativeLuminance,
  setCachedPalette,
  useCoverPalette,
} from "./coverPalette";

const { acquireCoverObjectUrlMock } = vi.hoisted(() => ({ acquireCoverObjectUrlMock: vi.fn() }));
vi.mock("../../backend/coverAdapter", () => ({ acquireCoverObjectUrl: acquireCoverObjectUrlMock }));

describe("coverPalette 调色与代表色提取", () => {
  beforeEach(() => {
    clearPaletteCache();
    acquireCoverObjectUrlMock.mockReset();
  });

  it("RGB 与 HSL 色彩空间互转保持一致", () => {
    const [h, s, l] = rgbToHsl(120, 149, 117);
    expect(h).toBeGreaterThanOrEqual(100);
    expect(h).toBeLessThanOrEqual(130);
    expect(s).toBeGreaterThan(0.1);
    expect(l).toBeGreaterThan(0.4);

    const rgb = hslToRgb(h, s, l);
    expect(Math.abs(rgb[0] - 120)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgb[1] - 149)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgb[2] - 117)).toBeLessThanOrEqual(2);
  });

  it("hexToRgb 解析3位、6位与异常 hex", () => {
    expect(hexToRgb("#f00")).toEqual([255, 0, 0]);
    expect(hexToRgb("#789575")).toEqual([120, 149, 117]);
    expect(hexToRgb("789575")).toEqual([120, 149, 117]);
    expect(hexToRgb("invalid")).toBeNull();
  });

  it("formatRgb 格式化为 CSS rgb 字符串", () => {
    expect(formatRgb([120, 149, 117])).toBe("rgb(120 149 117)");
  });

  it("使用线性 sRGB 相对亮度，并按 0.8/0.2 得分切换 tone", () => {
    expect(relativeLuminance(0, 0, 0)).toBe(0);
    expect(relativeLuminance(255, 255, 255)).toBe(1);
    expect(relativeLuminance(128, 128, 128)).toBeCloseTo(0.21586, 4);
    expect(coverToneFromLuminance(0.48, 0.54)).toBe("dark");
    expect(coverToneFromLuminance(0.5, 0.5)).toBe("light");
    expect(coverToneFromLuminance(0.8, 0.1)).toBe("light");
  });

  it("derivePaletteFromAccent 从单色衍生出 primary、vibrant、ambient 和 top 四色", () => {
    const palette = derivePaletteFromAccent("#789575");
    expect(palette.primary.startsWith("rgb(")).toBe(true);
    expect(palette.vibrant.startsWith("rgb(")).toBe(true);
    expect(palette.ambient.startsWith("rgb(")).toBe(true);
    expect(palette.top.startsWith("rgb(")).toBe(true);

    expect(derivePaletteFromAccent("not-a-color")).toEqual(DEFAULT_PALETTE);
  });

  it("extractPaletteFromPixels 提取主色、鲜明点缀色、背景微晕色与顶部氛围色", () => {
    const pixels = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      if (i < 32) {
        pixels[i] = 30;
        pixels[i + 1] = 80;
        pixels[i + 2] = 50;
        pixels[i + 3] = 255;
      } else {
        pixels[i] = 184;
        pixels[i + 1] = 199;
        pixels[i + 2] = 122;
        pixels[i + 3] = 255;
      }
    }

    const palette = extractPaletteFromPixels(pixels, pixels.length, 4, 4);
    expect(palette.primary).toBeTruthy();
    expect(palette.vibrant).toBeTruthy();
    expect(palette.ambient).toBeTruthy();
    expect(palette.top).toBeTruthy();
    expect(palette.tone).toBe("dark");
    expect(palette.surface.surfaceBase).toBeTruthy();
  });

  it("主题亮度使用全部不透明像素平均值，暗底中的少量白块不会触发 light", () => {
    const pixels = new Uint8ClampedArray(16 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      const white = i === pixels.length - 4;
      pixels[i] = white ? 245 : 28;
      pixels[i + 1] = white ? 245 : 46;
      pixels[i + 2] = white ? 245 : 34;
      pixels[i + 3] = 255;
    }
    expect(extractPaletteFromPixels(pixels, pixels.length, 16, 1).tone).toBe("dark");

    const critical = new Uint8ClampedArray(8 * 4);
    for (let i = 0; i < critical.length; i += 4) {
      critical[i] = 188;
      critical[i + 1] = 188;
      critical[i + 2] = 188;
      critical[i + 3] = 255;
    }
    expect(extractPaletteFromPixels(critical, critical.length, 8, 1).tone).toBe("light");
  });

  it("接近纯白的封面即使不参与颜色桶，也会通过不透明像素平均值触发 light", () => {
    const whitePixels = new Uint8ClampedArray(8 * 4);
    for (let i = 0; i < whitePixels.length; i += 4) {
      whitePixels[i] = 250;
      whitePixels[i + 1] = 248;
      whitePixels[i + 2] = 244;
      whitePixels[i + 3] = 255;
    }

    const palette = extractPaletteFromPixels(whitePixels, whitePixels.length, 8, 1);
    expect(palette.tone).toBe("light");
    expect(palette.surface.surfaceBase).toMatch(/^hsl\(/);
    expect(palette.primary).toBe(DEFAULT_PALETTE.primary);
  });

  it("浅色 surface 从 primary hue 派生固定层级，并满足文字对比度", () => {
    const surface = deriveSurfaceTokens("rgb(92 156 148)", "rgb(130 205 183)");
    expect(surface.surfaceBase).toMatch(/^hsl\(\d+ (8|9|10|11|12|13|14|15|16)% 84%\)$/);
    expect(surface.surfaceRaised).toMatch(/^hsl\(\d+ (8|9|10|11|12|13|14|15|16)% 89%\)$/);
    expect(surface.surfaceLowered).toMatch(/^hsl\(\d+ (8|9|10|11|12|13|14|15|16)% 78%\)$/);
    expect(surface.onSurface).toBe("#18211f");
    expect(surface.onSurfaceMuted).toBe("#4e5d58");
    expect(contrastRatio(surface.onSurface, surface.surfaceBase)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(surface.onSurfaceMuted, surface.surfaceBase)).toBeGreaterThanOrEqual(3);
  });

  it("全透明或全黑白像素时回退到默认调色板", () => {
    const emptyPixels = new Uint8ClampedArray(16);
    expect(extractPaletteFromPixels(emptyPixels, emptyPixels.length)).toEqual(DEFAULT_PALETTE);

    const blackPixels = new Uint8ClampedArray([0, 0, 0, 255, 2, 2, 2, 255]);
    expect(extractPaletteFromPixels(blackPixels, blackPixels.length)).toEqual(DEFAULT_PALETTE);
    expect(DEFAULT_PALETTE.tone).toBe("dark");
    expect(DEFAULT_PALETTE.surface.surfaceRaised).toBeTruthy();
  });

  it("extractPaletteFromImageUrl 在图片加载失败或无 canvas 支持时回退到 fallbackAccent", async () => {
    const palette = await extractPaletteFromImageUrl("blob:invalid-image-url", "#9f9878");
    expect(palette.primary).toBeTruthy();
    expect(palette.vibrant).toBeTruthy();
    expect(palette.ambient).toBeTruthy();
    expect(palette.top).toBeTruthy();
  });

  it("强度等级字典与标签完整", () => {
    expect(GLOW_INTENSITY_VALUES.off).toBe(0);
    expect(GLOW_INTENSITY_VALUES.subtle).toBe(0.55);
    expect(GLOW_INTENSITY_VALUES.standard).toBe(1.0);
    expect(GLOW_INTENSITY_VALUES.enhanced).toBe(1.45);
    expect(GLOW_INTENSITY_LABELS.standard).toBe("光晕：标准");
    expect(GLOW_INTENSITY_LABELS.subtle).toBe("光晕：柔和");
    expect(GLOW_INTENSITY_LABELS.off).toBe("光晕：关闭");
    expect(GLOW_INTENSITY_LABELS.enhanced).toBe("光晕：增强");
  });

  it("缓存写入、读取与清空", () => {
    const sample = derivePaletteFromAccent("#61858b");
    setCachedPalette("key-1", sample);
    expect(getCachedPalette("key-1")).toEqual(sample);
    clearPaletteCache();
    expect(getCachedPalette("key-1")).toBeUndefined();
  });

  it("getCoverPaletteStyle 生成合规的 CSS custom properties", () => {
    const sample = derivePaletteFromAccent("#8c765e");
    const style = getCoverPaletteStyle(sample, 1.0) as Record<string, string>;
    expect(style["--cover-primary"]).toBe(sample.primary);
    expect(style["--cover-vibrant"]).toBe(sample.vibrant);
    expect(style["--cover-ambient"]).toBe(sample.ambient);
    expect(style["--cover-top"]).toBe(sample.top);
    expect(style["--cover-surface-base"]).toBe(sample.surface.surfaceBase);
    expect(style["--cover-surface-raised"]).toBe(sample.surface.surfaceRaised);
    expect(style["--cover-surface-lowered"]).toBe(sample.surface.surfaceLowered);
    expect(style["--cover-on-surface"]).toBe(sample.surface.onSurface);
    expect(style["--cover-on-surface-muted"]).toBe(sample.surface.onSurfaceMuted);
    expect(style["--cover-glow-intensity"]).toBe("1");
  });

  it("useCoverPalette 在无 track 时返回默认调色板与 0 强度", () => {
    const { result } = renderHook(() => useCoverPalette(null, "off"));
    expect(result.current.palette).toEqual(DEFAULT_PALETTE);
    expect(result.current.intensityValue).toBe(0);
  });
  it("退出游戏模式不打断正在取色的请求，迟到的失败只补读一次，不缓存备用色", async () => {
    let fail!: (reason: Error) => void;
    acquireCoverObjectUrlMock
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockRejectedValue(new Error("unavailable"));
    const track = { id: "slow", coverCacheKey: "slow-cover", accent: "#61858b" };
    const view = renderHook(
      ({ gameModeActive }) => useCoverPalette(track, "standard", { gameModeActive }),
      { initialProps: { gameModeActive: true } },
    );
    view.rerender({ gameModeActive: false });
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error("timeout")); });
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(2);
    expect(view.result.current.analysisState).toMatchObject({ kind: "fallback", reason: "error" });
    expect(getCachedPalette(track.coverCacheKey)).toBeUndefined();
    view.unmount();
  });

  it("封面异步解码结束前不释放租约，切歌/卸载时取消且只释放一次", async () => {
    const images: Array<{ onload?: (() => void) | null; onerror?: (() => void) | null; src: string }> = [];
    const OriginalImage = globalThis.Image;
    const releaseMock = vi.fn();
    vi.stubGlobal("Image", class {
      constructor() { images.push(this); }
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      crossOrigin = "";
    });
    acquireCoverObjectUrlMock.mockImplementation(async (cacheKey: string) => ({
      url: "blob:delayed-palette",
      mimeType: "image/png" as const,
      cacheKey,
      release: releaseMock,
    }));
    try {
      const track = { id: "delayed", accent: "#61858b", coverCacheKey: "delayed-cover" };
      const view = renderHook(({ track }) => useCoverPalette(track), { initialProps: { track } });
      await act(async () => { await Promise.resolve(); });
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledWith("delayed-cover", {
        signal: expect.any(AbortSignal),
      });
      expect(images).toHaveLength(1);
      expect(releaseMock).not.toHaveBeenCalled();
      const style = view.result.current.style;
      view.rerender({ track: { ...track } });
      expect(view.result.current.style).toBe(style);
      await act(async () => images[0]!.onerror?.());
      expect(releaseMock).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(releaseMock).toHaveBeenCalledTimes(1);

      clearPaletteCache(); releaseMock.mockClear(); images.length = 0;
      const cancelled = renderHook(() => useCoverPalette(track));
      await act(async () => { await Promise.resolve(); });
      const signal = acquireCoverObjectUrlMock.mock.calls[1]?.[1]?.signal as AbortSignal;
      expect(signal.aborted).toBe(false);
      cancelled.unmount();
      expect(signal.aborted).toBe(true);
      expect(images[0]!.src).toBe("");
      expect(images[0]!.onload).toBeNull();
      expect(images[0]!.onerror).toBeNull();
      await act(async () => { await Promise.resolve(); });
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(getCachedPalette("delayed-cover")).toBeUndefined();
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("extractPaletteFromImageUrl 在已中止或加载中途 abort 时跳过画布像素提取并清理 Image", async () => {
    const images: Array<{ onload?: (() => void) | null; onerror?: (() => void) | null; src: string }> = [];
    const OriginalImage = globalThis.Image;
    const drawImage = vi.fn();
    const getImageData = vi.fn();
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
    } as unknown as ReturnType<HTMLCanvasElement["getContext"]>);
    vi.stubGlobal("Image", class {
      constructor() { images.push(this); }
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      crossOrigin = "";
    });

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(extractPaletteFromImageUrl("blob:pre-aborted", "#789575", preAborted.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(images).toHaveLength(0);

      const midController = new AbortController();
      const promise = extractPaletteFromImageUrl("blob:mid-abort", "#789575", midController.signal);
      expect(images).toHaveLength(1);
      midController.abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      expect(images[0]!.src).toBe("");
      expect(images[0]!.onload).toBeNull();
      expect(images[0]!.onerror).toBeNull();
      expect(getContextSpy).not.toHaveBeenCalled();
      expect(drawImage).not.toHaveBeenCalled();
      expect(getImageData).not.toHaveBeenCalled();
    } finally {
      getContextSpy.mockRestore();
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("useCoverPalette 在 enabled=false 隐藏期间跳过 B/C 取色与状态提交，恢复时仅处理当前曲目 C 并命中缓存", async () => {
    const OriginalImage = globalThis.Image;
    const releaseCalls: string[] = [];
    const colorByUrl = new Map<string, [number, number, number]>([
      ["blob:cover-a", [180, 70, 60]],
      ["blob:cover-b", [60, 120, 200]],
      ["blob:cover-c", [70, 175, 115]],
    ]);
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      let drawnUrl = "";
      return {
        drawImage: vi.fn((img: { src: string }) => { drawnUrl = img.src; }),
        getImageData: vi.fn(() => {
          const rgb = colorByUrl.get(drawnUrl) ?? [100, 100, 100];
          const data = new Uint8ClampedArray(32 * 32 * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = rgb[0];
            data[i + 1] = rgb[1];
            data[i + 2] = rgb[2];
            data[i + 3] = 255;
          }
          return { width: 32, height: 32, data };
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
      release: () => releaseCalls.push(cacheKey),
    }));

    try {
      const trackA = { id: "a", accent: "#111111", coverCacheKey: "cover-a" };
      const trackB = { id: "b", accent: "#222222", coverCacheKey: "cover-b" };
      const trackC = { id: "c", accent: "#333333", coverCacheKey: "cover-c" };

      const view = renderHook(
        ({ track, enabled }) => useCoverPalette(track, "standard", { enabled }),
        { initialProps: { track: trackA, enabled: true } },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.result.current.palette.primary).toBe("rgb(180 70 60)");
      expect(releaseCalls).toEqual(["cover-a"]);
      acquireCoverObjectUrlMock.mockClear();

      // Hide -> switch B -> switch C: zero cover URL acquisitions or extractions while hidden
      view.rerender({ track: trackA, enabled: false });
      view.rerender({ track: trackB, enabled: false });
      view.rerender({ track: trackC, enabled: false });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(acquireCoverObjectUrlMock).not.toHaveBeenCalled();
      expect(getCachedPalette("cover-b")).toBeUndefined();
      expect(getCachedPalette("cover-c")).toBeUndefined();
      // Palette state must not churn while disabled
      expect(view.result.current.palette.primary).toBe("rgb(180 70 60)");

      // Restore on C: extracts only cover-c
      view.rerender({ track: trackC, enabled: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledWith("cover-c", { signal: expect.any(AbortSignal) });
      expect(view.result.current.palette.primary).toBe("rgb(70 175 115)");
      expect(getCachedPalette("cover-c")?.primary).toBe("rgb(70 175 115)");

      // Hide on C -> switch to cached A while hidden -> restore on A: hits paletteCache with 0 IPC/URL
      acquireCoverObjectUrlMock.mockClear();
      view.rerender({ track: trackC, enabled: false });
      view.rerender({ track: trackA, enabled: false });
      view.rerender({ track: trackA, enabled: true });
      expect(acquireCoverObjectUrlMock).not.toHaveBeenCalled();
      expect(view.result.current.palette.primary).toBe("rgb(180 70 60)");
    } finally {
      getContextSpy.mockRestore();
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("useCoverPalette 在隐藏前发起的在途任务被中止后不会提交过期结果或污染缓存", async () => {
    const OriginalImage = globalThis.Image;
    let resolveLateLease!: (lease: { url: string; mimeType: "image/png"; cacheKey: string; release: () => void }) => void;
    const lateRelease = vi.fn();
    const imageInstances: number[] = [];
    vi.stubGlobal("Image", class {
      constructor() { imageInstances.push(1); }
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      crossOrigin = "";
    });
    acquireCoverObjectUrlMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateLease = resolve; }),
    );

    try {
      const trackA = { id: "inflight-a", accent: "#61858b", coverCacheKey: "inflight-cover-a" };
      const view = renderHook(
        ({ enabled }) => useCoverPalette(trackA, "standard", { enabled }),
        { initialProps: { enabled: true } },
      );
      const signal = acquireCoverObjectUrlMock.mock.calls[0]?.[1]?.signal as AbortSignal;
      expect(signal.aborted).toBe(false);

      // Hide before acquireCoverObjectUrl resolves
      view.rerender({ enabled: false });
      expect(signal.aborted).toBe(true);

      // Even if a mock resolves late after abort, lease is released immediately and Image is never created
      resolveLateLease({
        url: "blob:late-a",
        mimeType: "image/png",
        cacheKey: "inflight-cover-a",
        release: lateRelease,
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(lateRelease).toHaveBeenCalledTimes(1);
      expect(imageInstances).toHaveLength(0);
      expect(getCachedPalette("inflight-cover-a")).toBeUndefined();
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("useCoverPalette 响应 track 变化并优先使用缓存", async () => {
    const track = {
      id: "fixture-1",
      title: "纸月光",
      artist: "方格岛",
      album: "夜航",
      durationMs: 200_000,
      actualQuality: "FLAC" as const,
      expectedQuality: "无损" as const,
      accent: "#9f9878",
      artworkVariant: "moon" as const,
      lyrics: [],
    };

    const { result, rerender } = renderHook(({ t }) => useCoverPalette(t, "standard"), {
      initialProps: { t: track },
    });

    expect(result.current.palette.primary).toBeTruthy();
    expect(result.current.palette.top).toBeTruthy();
    expect(result.current.intensityValue).toBe(1.0);

    const nextTrack = { ...track, id: "fixture-2", accent: "#61858b" };
    rerender({ t: nextTrack });
    expect(result.current.palette.primary).toBeTruthy();
  });
});
