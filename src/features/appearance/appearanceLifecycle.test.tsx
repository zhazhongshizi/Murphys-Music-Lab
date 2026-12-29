import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginPlaybackSession } from "../../backend/playbackTransport";
import { resetPlayerFixture } from "../player/playerStore";
import {
  clearPaletteCache,
  extractPaletteBundleFromPixels,
  SMART_COVER_PENDING_GRACE_MS,
  useCoverPalette,
} from "../stage/coverPalette";
import { DEFAULT_APPEARANCE_PREFERENCES } from "./appearancePreferences";
import { parseHex } from "./colorMath";
import { matchPresetFromFeatures } from "./matchPreset";
import { resolveAppearance } from "./resolveAppearance";
import { deriveStageSurfaceRoles } from "./surfaceTokens";

const { acquireCoverObjectUrlMock } = vi.hoisted(() => ({
  acquireCoverObjectUrlMock: vi.fn(),
}));
vi.mock("../../backend/coverAdapter", () => ({
  acquireCoverObjectUrl: acquireCoverObjectUrlMock,
}));

function makeTrack(id: string, coverCacheKey?: string, accent = "#556677") {
  return { id, accent, coverCacheKey };
}

describe("A3 智能取色竞态、350ms 待定、快切取消与同封面稳定", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearPaletteCache();
    resetPlayerFixture();
    beginPlaybackSession();
    acquireCoverObjectUrlMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("A -> B(慢) 超过 350ms 转入中性待定背景；B -> C 快切取消 B 并提交 C；同封面切换不重置 resultKey", async () => {
    const OriginalImage = globalThis.Image;
    const releaseCalls: string[] = [];
    const pendingImages = new Map<string, { onload: (() => void) | null; onerror: (() => void) | null }>();
    const colorMap: Record<string, [number, number, number]> = {
      "blob:cover-a": [50, 109, 121], // 11 low-tide
      "blob:cover-b": [190, 60, 40],  // warm
      "blob:cover-c": [27, 57, 104],  // solid blue, no orange accent
    };

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      let currentSrc = "";
      return {
        drawImage: vi.fn((img: { src: string }) => {
          currentSrc = img.src;
        }),
        getImageData: vi.fn(() => {
          const rgb = colorMap[currentSrc] ?? [100, 100, 100];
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
        if (val) {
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
      const smartPrefs = { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "smart" as const };
      let latestResolved!: ReturnType<typeof resolveAppearance>;

      function Probe({ track, enabled, gameModeActive = false }: {
        track: ReturnType<typeof makeTrack> | null;
        enabled: boolean;
        gameModeActive?: boolean;
      }) {
        const { palette, analysisState } = useCoverPalette(track, "standard", {
          enabled,
          trackPending: true,
          gameModeActive,
        });
        latestResolved = resolveAppearance({
          preferences: smartPrefs,
          nativePalette: palette,
          coverAnalysis: analysisState,
          view: "stage",
          uiMode: "normal",
          immersiveTheme: "light",
          hasTrack: Boolean(track),
          glowIntensity: "standard",
          lyricMotionEnabled: true,
          stageWordSweepEnabled: true,
          gameModeActive,
          reducedMotion: false,
          forcedColors: false,
        });
        return <div data-testid="probe" data-source={latestResolved.paletteSource} />;
      }

      // 1. Track A resolves to real image
      const view = render(<Probe track={makeTrack("t-a", "cover-a")} enabled />);
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        pendingImages.get("blob:cover-a")?.onload?.();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(latestResolved.paletteSource).toBe("smart-hit");
      const keyA = latestResolved.resultKey;
      const presetA = latestResolved.resolvedPreset?.id;

      // Same coverKey on different track ID produces identical resultKey
      view.rerender(<Probe track={makeTrack("t-a-2", "cover-a")} enabled />);
      expect(latestResolved.resultKey).toBe(keyA);
      expect(latestResolved.resolvedPreset?.id).toBe(presetA);

      // 2. Switch to slow Track B -> holds briefly (<350ms), then transitions to neutral pending (>=350ms)
      view.rerender(<Probe track={makeTrack("t-b", "cover-b")} enabled />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(latestResolved.paletteSource).toBe("smart-holding");
      expect(latestResolved.resolvedStops).toBe(latestResolved.resolvedPreset?.stops);
      expect(latestResolved.canPinMatch).toBe(false);

      // A bandwidth-limited cover can take longer than the neutral placeholder delay.
      const waiting = makeTrack("t-b", "cover-b");
      const attempts = acquireCoverObjectUrlMock.mock.calls.length;
      view.rerender(<Probe track={waiting} enabled gameModeActive />);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(latestResolved.paletteSource).toBe("smart-holding");
      expect(latestResolved.resolvedPreset?.id).toBe(presetA);
      view.rerender(<Probe track={waiting} enabled />);
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(attempts);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SMART_COVER_PENDING_GRACE_MS + 10);
      });
      expect(latestResolved.paletteSource).toBe("smart-pending");
      expect(latestResolved.canPinMatch).toBe(false);

      // 3. Rapidly switch to C before B finishes: B is aborted and C commits
      const imgB = pendingImages.get("blob:cover-b");
      view.rerender(<Probe track={makeTrack("t-c", "cover-c")} enabled />);
      await act(async () => {
        await Promise.resolve();
      });
      // Even if B's old onload triggers late, it was cleared and ignored
      expect(imgB?.onload).toBeNull();
      expect(releaseCalls).toContain("cover-b");

      act(() => {
        pendingImages.get("blob:cover-c")?.onload?.();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(latestResolved.paletteSource).toBe("smart-hit");
      const blue = colorMap["blob:cover-c"]!;
      const bluePixels = new Uint8ClampedArray(32 * 32 * 4);
      for (let index = 0; index < bluePixels.length; index += 4) {
        bluePixels[index] = blue[0];
        bluePixels[index + 1] = blue[1];
        bluePixels[index + 2] = blue[2];
        bluePixels[index + 3] = 255;
      }
      const blueAnalysis = extractPaletteBundleFromPixels(bluePixels, bluePixels.length).analysis;
      expect(latestResolved.resolvedStops).toEqual(
        matchPresetFromFeatures(blue, blue, blue, blueAnalysis.smartColors, "smart").preset.stops,
      );
      const roles = deriveStageSurfaceRoles(latestResolved.resolvedStops!, "dark", "standard");
      for (const color of [roles.glowPrimary, roles.compositedBackdrop]) {
        const [r, g, b] = parseHex(color)!;
        expect(b).toBeGreaterThan(Math.max(r, g));
      }

      // 4. Switch to track with NO cover -> immediate fallback (never keeps C's identity)
      view.rerender(<Probe track={makeTrack("t-nocover", undefined, "#789575")} enabled />);
      expect(latestResolved.paletteSource).toBe("smart-fallback");
      expect(latestResolved.statusLabel).toBe("使用备用配色");
      expect(latestResolved.canPinMatch).toBe(false);

      // 5. Switch to track with failed cover load -> fallback (never keeps previous identity)
      const failed = makeTrack("t-err", "cover-err", "#789575");
      view.rerender(<Probe track={failed} enabled gameModeActive />);
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        pendingImages.get("blob:cover-err")?.onerror?.();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(latestResolved.paletteSource).toBe("smart-fallback");
      expect(latestResolved.canPinMatch).toBe(false);
      const calls = acquireCoverObjectUrlMock.mock.calls.length;
      view.rerender(<Probe track={failed} enabled />);
      await act(async () => { await Promise.resolve(); });
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(calls + 1);
      await act(async () => { pendingImages.get("blob:cover-err")?.onload?.(); });
      expect(latestResolved.paletteSource).toMatch(/^smart-(hit|gray)$/);
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });
});
