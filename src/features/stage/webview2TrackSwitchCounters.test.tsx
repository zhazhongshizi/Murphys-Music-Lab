/// <reference types="node" />
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { beginPlaybackSession } from "../../backend/playbackTransport";
import type { PlaybackSessionSnapshot } from "../../contracts/queue";
import { publishGameModeEnabled } from "../player/MediaCacheSettings";
import { playerActions, resetPlayerFixture } from "../player/playerStore";
import type { Track } from "../player/fixtures";
import { AlbumArtwork } from "./AlbumArtwork";
import { CORE_SIZE, FIELD_HEIGHT, FIELD_WIDTH } from "./CachedGlow";
import { clearPaletteCache, useCoverPalette } from "./coverPalette";

const { invokeMock, windowLifecycle } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  windowLifecycle: {
    listenRenderable: vi.fn(),
    listenFocused: vi.fn(),
    unlistenRenderable: vi.fn(),
    unlistenFocused: vi.fn(),
    publishRenderable: undefined as ((renderable: boolean | null) => void) | undefined,
    publishFocused: undefined as ((focused: boolean) => void) | undefined,
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("../../backend/windowAdapter", async () => {
  const actual = await vi.importActual<typeof import("../../backend/windowAdapter")>("../../backend/windowAdapter");
  return {
    ...actual,
    listenWindowRenderable: windowLifecycle.listenRenderable,
    listenWindowFocused: windowLifecycle.listenFocused,
  };
});

import { App } from "../../app/App";

interface CoverFixtureSpec {
  readonly key: string;
  readonly byteLength: number;
  readonly rgba: readonly [number, number, number, number];
  readonly expectedPrimaryRgb: string;
}

const COVER_FIXTURES: Record<string, CoverFixtureSpec> = {
  "track-shared-cover-a": {
    key: "track-shared-cover-a",
    byteLength: 101,
    rgba: [190, 95, 75, 255],
    expectedPrimaryRgb: "rgb(190 95 75)",
  },
  "cover-track-a": {
    key: "cover-track-a",
    byteLength: 102,
    rgba: [190, 80, 60, 255],
    expectedPrimaryRgb: "rgb(190 80 60)",
  },
  "cover-track-b": {
    key: "cover-track-b",
    byteLength: 103,
    rgba: [55, 115, 195, 255],
    expectedPrimaryRgb: "rgb(55 115 195)",
  },
  "cover-track-c": {
    key: "cover-track-c",
    byteLength: 104,
    rgba: [85, 170, 120, 255],
    expectedPrimaryRgb: "rgb(85 170 120)",
  },
};

const BY_BYTE_LENGTH = new Map<number, CoverFixtureSpec>(
  Object.values(COVER_FIXTURES).map((spec) => [spec.byteLength, spec]),
);

function makePngBytes(byteLength: number, fillByte: number): number[] {
  const bytes = new Array<number>(byteLength).fill(fillByte);
  bytes[0] = 137;
  bytes[1] = 80;
  bytes[2] = 78;
  bytes[3] = 71;
  return bytes;
}

function makePixelBuffer(rgba: readonly [number, number, number, number], width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return data;
}

interface PhaseCounters {
  coverIpcCalls: number;
  createObjectUrlCalls: number;
  revokeObjectUrlCalls: number;
  paletteExtractions: number;
  paletteImageDecodes: number;
  glowPutImageDataTotal: number;
  glowPutImageDataField: number;
  glowPutImageDataCore: number;
}

function createZeroCounters(): PhaseCounters {
  return {
    coverIpcCalls: 0,
    createObjectUrlCalls: 0,
    revokeObjectUrlCalls: 0,
    paletteExtractions: 0,
    paletteImageDecodes: 0,
    glowPutImageDataTotal: 0,
    glowPutImageDataField: 0,
    glowPutImageDataCore: 0,
  };
}

interface Scenario1Counts {
  coverIpcCalls: number;
  createObjectUrlCalls: number;
  revokeObjectUrlCallsBeforeUnmount: number;
  revokeObjectUrlCallsAfterUnmount: number;
  revokeObjectUrlCallsDuringUnmount: number;
  paletteExtractions: number;
  paletteImageDecodes: number;
}

interface Scenario2Report {
  visibleA: PhaseCounters;
  hiddenBC: PhaseCounters;
  restoreC: PhaseCounters;
  finalState: {
    coverPrimary: string;
    artworkSrc: string | null;
    artworkCoverKey: string | null;
    windowRenderable: string | null;
    glowMotion: string | null;
  };
}

interface ComponentCountsReport {
  generatedAt: string;
  fixtures: {
    scenario1: {
      targetCoverCacheKey: string;
      expectedPrimaryRgb: string;
    };
    scenario2: {
      tracks: ReadonlyArray<{
        id: string;
        title: string;
        coverCacheKey: string;
        expectedPrimaryRgb: string;
      }>;
      glowIntensity: "standard";
      glowMotionEnabled: boolean;
      view: "stage";
      timingsMs: {
        visibleA: number;
        hiddenB: number;
        hiddenC: number;
        restoreC: number;
      };
    };
  };
  scenario1?: Scenario1Counts;
  scenario2?: Scenario2Report;
}

const report: ComponentCountsReport = {
  generatedAt: new Date().toISOString(),
  fixtures: {
    scenario1: {
      targetCoverCacheKey: "track-shared-cover-a",
      expectedPrimaryRgb: COVER_FIXTURES["track-shared-cover-a"]!.expectedPrimaryRgb,
    },
    scenario2: {
      tracks: [
        {
          id: "track-a",
          title: "Track A",
          coverCacheKey: "cover-track-a",
          expectedPrimaryRgb: COVER_FIXTURES["cover-track-a"]!.expectedPrimaryRgb,
        },
        {
          id: "track-b",
          title: "Track B",
          coverCacheKey: "cover-track-b",
          expectedPrimaryRgb: COVER_FIXTURES["cover-track-b"]!.expectedPrimaryRgb,
        },
        {
          id: "track-c",
          title: "Track C",
          coverCacheKey: "cover-track-c",
          expectedPrimaryRgb: COVER_FIXTURES["cover-track-c"]!.expectedPrimaryRgb,
        },
      ],
      glowIntensity: "standard",
      glowMotionEnabled: true,
      view: "stage",
      timingsMs: {
        visibleA: 150,
        hiddenB: 300,
        hiddenC: 300,
        restoreC: 300,
      },
    },
  },
};

function installInstrumentation(allowedKeys?: ReadonlySet<string>) {
  let counters = createZeroCounters();
  let urlSeq = 0;
  const urlToCoverKey = new Map<string, string>();
  let active = true;

  const isCountedKey = (key: string | undefined): key is string =>
    Boolean(key && (!allowedKeys || allowedKeys.has(key)));

  invokeMock.mockImplementation(async (command: string, payload?: Record<string, unknown>) => {
    if (command === "cover_get") {
      const cacheKey = typeof payload?.cacheKey === "string" ? payload.cacheKey : undefined;
      const spec = cacheKey ? COVER_FIXTURES[cacheKey] : undefined;
      if (spec && !payload?.kind) {
        if (isCountedKey(spec.key)) {
          counters.coverIpcCalls += 1;
        }
        return {
          mimeType: "image/png",
          bytes: makePngBytes(spec.byteLength, spec.rgba[0]),
        };
      }
    }
    throw new Error(`mocked-ipc-unavailable:${command}`);
  });

  const OriginalURLCreate = URL.createObjectURL;
  const OriginalURLRevoke = URL.revokeObjectURL;

  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      const spec = BY_BYTE_LENGTH.get(blob.size);
      const url = `blob:mock-${++urlSeq}-${spec?.key ?? "other"}`;
      if (spec) {
        urlToCoverKey.set(url, spec.key);
      }
      if (isCountedKey(spec?.key)) {
        counters.createObjectUrlCalls += 1;
      }
      return url;
    }),
  });

  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((url: string) => {
      const key = urlToCoverKey.get(url);
      if (isCountedKey(key)) {
        counters.revokeObjectUrlCalls += 1;
      }
    }),
  });

  const OriginalImage = globalThis.Image;
  class ControlledImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    crossOrigin = "";
    private _src = "";

    get src(): string {
      return this._src;
    }

    set src(value: string) {
      this._src = value;
      const key = urlToCoverKey.get(value);
      if (isCountedKey(key)) {
        counters.paletteImageDecodes += 1;
      }
      queueMicrotask(() => {
        if (!active) return;
        this.onload?.();
      });
    }
  }
  vi.stubGlobal("Image", ControlledImage);

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId !== "2d") return null;
    let lastDrawnSrc: string | null = null;
    const canvas = this;
    return {
      clearRect: vi.fn(),
      createImageData: vi.fn((width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      })),
      putImageData: vi.fn((image: ImageData) => {
        counters.glowPutImageDataTotal += 1;
        if (image.width === FIELD_WIDTH && image.height === FIELD_HEIGHT) {
          counters.glowPutImageDataField += 1;
        } else if (image.width === CORE_SIZE && image.height === CORE_SIZE) {
          counters.glowPutImageDataCore += 1;
        }
      }),
      drawImage: vi.fn((img: { src?: string }) => {
        lastDrawnSrc = typeof img?.src === "string" ? img.src : null;
      }),
      getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
        const key = lastDrawnSrc ? urlToCoverKey.get(lastDrawnSrc) : undefined;
        if (width === 32 && height === 32 && canvas.width === 32 && canvas.height === 32) {
          if (isCountedKey(key)) {
            counters.paletteExtractions += 1;
          }
        }
        const spec = key ? COVER_FIXTURES[key] : undefined;
        return {
          width,
          height,
          data: spec ? makePixelBuffer(spec.rgba, width, height) : new Uint8ClampedArray(width * height * 4),
        };
      }),
    } as unknown as ReturnType<HTMLCanvasElement["getContext"]>;
  });

  return {
    snapshotAndReset(): PhaseCounters {
      const copy = { ...counters };
      counters = createZeroCounters();
      return copy;
    },
    getCounts(): PhaseCounters {
      return { ...counters };
    },
    getCoverKeyForUrl(url: string | null): string | null {
      return url ? urlToCoverKey.get(url) ?? null : null;
    },
    cleanup() {
      active = false;
      vi.stubGlobal("Image", OriginalImage);
      Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: OriginalURLCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: OriginalURLRevoke });
    },
  };
}

function SharedCoverStageConsumer({ track }: { readonly track: Track }) {
  const { palette } = useCoverPalette(track, "standard");
  return (
    <div data-primary={palette.primary} data-testid="shared-cover-consumer">
      <AlbumArtwork track={track} />
    </div>
  );
}

const SCENARIO_2_QUEUE_ITEMS = [
  {
    id: "track-a",
    title: "Track A",
    artist: "Artist A",
    album: "Album A",
    durationMs: 240_000,
    coverCacheKey: "cover-track-a",
  },
  {
    id: "track-b",
    title: "Track B",
    artist: "Artist B",
    album: "Album B",
    durationMs: 220_000,
    coverCacheKey: "cover-track-b",
  },
  {
    id: "track-c",
    title: "Track C",
    artist: "Artist C",
    album: "Album C",
    durationMs: 260_000,
    coverCacheKey: "cover-track-c",
  },
] as const;

function makeSessionForIndex(selectedIndex: 0 | 1 | 2, generation: number): PlaybackSessionSnapshot {
  const current = SCENARIO_2_QUEUE_ITEMS[selectedIndex]!;
  return {
    actualQuality: "flac",
    requestedQuality: "flac",
    mode: "sequence",
    queue: {
      generation: 1,
      selectedIndex,
      items: [...SCENARIO_2_QUEUE_ITEMS],
    },
    player: {
      state: "playing",
      generation,
      positionMs: 10_000,
      durationMs: current.durationMs,
      volume: 0.72,
      muted: false,
      currentTrack: {
        id: current.id,
        title: current.title,
        artist: current.artist,
      },
      failure: null,
    },
  };
}

describe("WebView2 切歌组件级计数器基线", () => {
  let activeCleanup: (() => void) | undefined;

  beforeAll(() => {
    report.generatedAt = new Date().toISOString();
    delete report.scenario1;
    delete report.scenario2;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    beginPlaybackSession();
    resetPlayerFixture();
    clearPaletteCache();
    publishGameModeEnabled(false);
    if (typeof localStorage !== "undefined") {
      localStorage.clear();
    }
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        invoke: invokeMock,
      },
    });

    invokeMock.mockReset();
    windowLifecycle.publishRenderable = undefined;
    windowLifecycle.publishFocused = undefined;
    windowLifecycle.unlistenRenderable.mockReset();
    windowLifecycle.unlistenFocused.mockReset();
    windowLifecycle.listenRenderable.mockReset().mockImplementation(async (listener: (r: boolean | null) => void) => {
      windowLifecycle.publishRenderable = listener;
      listener(true);
      return windowLifecycle.unlistenRenderable;
    });
    windowLifecycle.listenFocused.mockReset().mockImplementation(async (listener: (f: boolean) => void) => {
      windowLifecycle.publishFocused = listener;
      listener(true);
      return windowLifecycle.unlistenFocused;
    });
  });

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = undefined;
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    clearPaletteCache();
    resetPlayerFixture();
    beginPlaybackSession();
  });

  afterAll(() => {
    const outPath = process.env.COMPONENT_COUNTS_OUT;
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  });

  it("Scenario 1: AlbumArtwork 与 useCoverPalette 并发消费同一新封面", async () => {
    const targetKey = "track-shared-cover-a";
    const env = installInstrumentation(new Set([targetKey]));
    activeCleanup = env.cleanup;

    const track: Track = {
      id: "shared-track-a",
      title: "Shared Cover A",
      artist: "Tester",
      album: "Test Album",
      durationMs: 200_000,
      actualQuality: "FLAC",
      expectedQuality: "无损",
      accent: "#789575",
      artworkVariant: "fern",
      coverCacheKey: targetKey,
      lyrics: [],
    };

    const view = render(<SharedCoverStageConsumer track={track} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    const consumer = screen.getByTestId("shared-cover-consumer");
    expect(consumer).toHaveAttribute("data-primary", COVER_FIXTURES[targetKey]!.expectedPrimaryRgb);
    const img = view.container.querySelector<HTMLImageElement>("img.album-artwork__image");
    expect(img).not.toBeNull();
    expect(env.getCoverKeyForUrl(img?.getAttribute("src") ?? null)).toBe(targetKey);

    const beforeUnmount = env.getCounts();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const afterUnmount = env.getCounts();

    const scenario1Counts: Scenario1Counts = {
      coverIpcCalls: afterUnmount.coverIpcCalls,
      createObjectUrlCalls: afterUnmount.createObjectUrlCalls,
      revokeObjectUrlCallsBeforeUnmount: beforeUnmount.revokeObjectUrlCalls,
      revokeObjectUrlCallsAfterUnmount: afterUnmount.revokeObjectUrlCalls,
      revokeObjectUrlCallsDuringUnmount: afterUnmount.revokeObjectUrlCalls - beforeUnmount.revokeObjectUrlCalls,
      paletteExtractions: afterUnmount.paletteExtractions,
      paletteImageDecodes: afterUnmount.paletteImageDecodes,
    };
    report.scenario1 = scenario1Counts;

    expect(scenario1Counts.coverIpcCalls).toBe(1);
    expect(scenario1Counts.createObjectUrlCalls).toBeGreaterThanOrEqual(1);
    expect(scenario1Counts.revokeObjectUrlCallsAfterUnmount).toBe(scenario1Counts.createObjectUrlCalls);
    expect(scenario1Counts.paletteExtractions).toBe(1);
  });

  it("Scenario 2: 主窗口 Visible A -> Hidden B -> Hidden C -> Restore C 阶段计数", async () => {
    const env = installInstrumentation(new Set(["cover-track-a", "cover-track-b", "cover-track-c"]));
    activeCleanup = env.cleanup;

    playerActions.applyAuthoritativeSession(makeSessionForIndex(0, 1));
    const { container } = render(<App />);

    // Phase 1: visibleA
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    const visibleA = env.snapshotAndReset();

    const appShell = container.querySelector<HTMLElement>(".app-shell");
    expect(appShell).toBeInTheDocument();
    expect(appShell).toHaveAttribute("data-view", "stage");
    expect(appShell).toHaveAttribute("data-glow-intensity", "standard");
    expect(appShell).toHaveAttribute("data-glow-motion", "playing");
    expect(appShell).toHaveAttribute("data-window-renderable", "true");
    expect(appShell?.style.getPropertyValue("--cover-primary")).toBe(
      COVER_FIXTURES["cover-track-a"]!.expectedPrimaryRgb,
    );

    // Phase 2: hiddenBC (window renderable false -> switch B 300ms -> switch C 300ms)
    act(() => {
      windowLifecycle.publishRenderable?.(false);
    });
    expect(appShell).toHaveAttribute("data-window-renderable", "false");

    act(() => {
      playerActions.applyAuthoritativeSession(makeSessionForIndex(1, 2));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    act(() => {
      playerActions.applyAuthoritativeSession(makeSessionForIndex(2, 3));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const hiddenBC = env.snapshotAndReset();

    // Phase 3: restoreC (window renderable true -> settle 300ms)
    act(() => {
      windowLifecycle.publishRenderable?.(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const restoreC = env.snapshotAndReset();

    const finalPrimary = appShell?.style.getPropertyValue("--cover-primary") ?? "";
    const stageArtworkImg = container.querySelector<HTMLImageElement>(
      ".stage__cover-column .album-artwork img.album-artwork__image",
    );
    const artworkSrc = stageArtworkImg?.getAttribute("src") ?? null;
    const artworkCoverKey = env.getCoverKeyForUrl(artworkSrc);

    expect(appShell).toHaveAttribute("data-window-renderable", "true");
    expect(appShell).toHaveAttribute("data-glow-motion", "playing");
    expect(finalPrimary).toBe(COVER_FIXTURES["cover-track-c"]!.expectedPrimaryRgb);
    expect(artworkCoverKey).toBe("cover-track-c");
    expect(visibleA.glowPutImageDataTotal).toBeGreaterThan(0);
    expect(visibleA.glowPutImageDataField).toBeGreaterThan(0);
    expect(visibleA.glowPutImageDataCore).toBeGreaterThan(0);
    expect(restoreC.glowPutImageDataField).toBeGreaterThan(0);

    report.scenario2 = {
      visibleA,
      hiddenBC,
      restoreC,
      finalState: {
        coverPrimary: finalPrimary,
        artworkSrc,
        artworkCoverKey,
        windowRenderable: appShell?.getAttribute("data-window-renderable") ?? null,
        glowMotion: appShell?.getAttribute("data-glow-motion") ?? null,
      },
    };
  });
});
