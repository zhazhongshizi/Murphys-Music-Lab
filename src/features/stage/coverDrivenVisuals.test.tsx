import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { testHooks } = vi.hoisted(() => ({
  testHooks: {
    invoke: null as ((command: string, payload?: Record<string, unknown>) => Promise<unknown>) | null,
    listenRenderable: null as ((
      listener: (renderable: boolean | null) => void,
      options?: { readonly onNativeUnavailable?: () => void },
    ) => Promise<() => void>) | null,
    listenFocused: null as ((listener: (focused: boolean) => void) => Promise<() => void>) | null,
    tauriEventListen: null as ((event: string, handler: (payload: unknown) => void) => Promise<() => void>) | null,
    tauriGetCurrentWindow: null as (() => Record<string, unknown>) | null,
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, payload?: Record<string, unknown>) => {
    if (testHooks.invoke) {
      return testHooks.invoke(command, payload);
    }
    return Promise.reject(new Error(`tauri-unavailable:${command}`));
  },
}));

vi.mock("@tauri-apps/api/event", async () => {
  const actual = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
  return {
    ...actual,
    listen: (event: string, handler: (payload: unknown) => void) =>
      testHooks.tauriEventListen ? testHooks.tauriEventListen(event, handler) : actual.listen(event, handler),
  };
});

vi.mock("@tauri-apps/api/window", async () => {
  const actual = await vi.importActual<typeof import("@tauri-apps/api/window")>("@tauri-apps/api/window");
  return {
    ...actual,
    getCurrentWindow: () =>
      testHooks.tauriGetCurrentWindow
        ? (testHooks.tauriGetCurrentWindow() as unknown as ReturnType<typeof actual.getCurrentWindow>)
        : actual.getCurrentWindow(),
  };
});

vi.mock("../../backend/windowAdapter", async () => {
  const actual = await vi.importActual<typeof import("../../backend/windowAdapter")>("../../backend/windowAdapter");
  return {
    ...actual,
    listenWindowRenderable: (
      listener: (renderable: boolean | null) => void,
      options?: { readonly onNativeUnavailable?: () => void },
    ) =>
      testHooks.listenRenderable
        ? testHooks.listenRenderable(listener, options)
        : actual.listenWindowRenderable(listener, options),
    listenWindowFocused: (listener: (focused: boolean) => void) =>
      testHooks.listenFocused ? testHooks.listenFocused(listener) : actual.listenWindowFocused(listener),
  };
});

import { App } from "../../app/App";
import { beginPlaybackSession } from "../../backend/playbackTransport";
import { APPEARANCE_STORAGE_KEY } from "../appearance/appearancePreferences";
import type { PlaybackSessionSnapshot } from "../../contracts/queue";
import { publishGameModeEnabled } from "../player/gameModeState";
import { playerActions, resetPlayerFixture } from "../player/playerStore";
import { CORE_SIZE, FIELD_HEIGHT, FIELD_WIDTH } from "./CachedGlow";
import {
  clearPaletteCache,
  extractPaletteFromPixels,
  setCachedPalette,
} from "./coverPalette";

function seedLightPalette() {
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 220;
    pixels[i + 1] = 232;
    pixels[i + 2] = 220;
    pixels[i + 3] = 255;
  }
  setCachedPalette(
    "fixture-dusk-greenhouse",
    extractPaletteFromPixels(pixels, pixels.length, 32, 32),
  );
}

describe("封面驱动动态视觉集成", () => {
  beforeEach(() => {
    resetPlayerFixture();
    clearPaletteCache();
    if (typeof localStorage !== "undefined") {
      localStorage.clear();
    }
  });

  afterEach(() => {
    cleanup();
    testHooks.invoke = null;
    testHooks.listenRenderable = null;
    testHooks.listenFocused = null;
    publishGameModeEnabled(false);
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    beginPlaybackSession();
  });

  it("app-shell 默认挂载当前曲目的代表色与标准光晕强度 CSS 变量", () => {
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");
    expect(appShell).toBeInTheDocument();
    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(appShell).toHaveAttribute("data-glow-intensity", "standard");

    expect(appShell?.style.getPropertyValue("--cover-primary")).toBeTruthy();
    expect(appShell?.style.getPropertyValue("--cover-vibrant")).toBeTruthy();
    expect(appShell?.style.getPropertyValue("--cover-ambient")).toBeTruthy();
    expect(appShell?.style.getPropertyValue("--cover-glow-intensity")).toBe("1");
    expect(appShell).toHaveAttribute("data-cover-tone", "dark");
  });

  it("仅在 Normal 舞台且有曲目时输出 light tone，进入曲库后强制 dark", async () => {
    seedLightPalette();
    const user = userEvent.setup();
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");
    expect(appShell).toHaveAttribute("data-cover-tone", "light");

    await user.click(screen.getByRole("button", { name: "曲库" }));
    await screen.findByRole("heading", { name: "发现音乐" }, { timeout: 3000 });
    expect(appShell).toHaveAttribute("data-cover-tone", "dark");

    await user.click(screen.getByRole("button", { name: "返回舞台" }));
    await waitFor(() => expect(appShell).toHaveAttribute("data-cover-tone", "light"));
  });

  it("Terminal 始终强制 dark，退出后恢复 Normal 舞台 tone", async () => {
    seedLightPalette();
    const user = userEvent.setup();
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");

    await user.click(screen.getByRole("button", { name: "进入终端模式" }));
    await screen.findByTestId("terminal-mini");
    expect(appShell).toHaveAttribute("data-cover-tone", "dark");

    await user.click(screen.getAllByRole("button", { name: "G GUI" })[0]!);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "进入终端模式" })).toBeInTheDocument();
      expect(appShell).toHaveAttribute("data-cover-tone", "light");
    });
  });

  it("无曲目与 dark palette 保持 dark，tone 变化不改变四档光晕和 playing/still 语义", async () => {
    seedLightPalette();
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");
    expect(appShell).toHaveAttribute("data-cover-tone", "light");
    expect(appShell).toHaveAttribute("data-glow-intensity", "standard");
    expect(appShell).toHaveAttribute("data-glow-motion", "still");

    playerActions.clearQueue();
    await waitFor(() => {
      expect(container.querySelector(".stage--empty")).toBeInTheDocument();
      expect(appShell).toHaveAttribute("data-cover-tone", "dark");
      expect(appShell).toHaveAttribute("data-glow-intensity", "standard");
      expect(appShell).toHaveAttribute("data-glow-motion", "still");
    });
  });

  it("轻量动态微光开关控制 0 帧静态与动态切换、持久化并保持播放", async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");
    expect(appShell).toHaveAttribute("data-glow-renderer", "cached");
    expect(appShell).toHaveAttribute("data-glow-motion", "still");

    playerActions.toggle();
    expect(appShell).toHaveAttribute("data-glow-renderer", "cached");
    await waitFor(() => expect(appShell).toHaveAttribute("data-glow-motion", "playing"));

    await user.click(screen.getByRole("button", { name: "设置" }));
    const glowMotionSwitch = screen.getByRole("menuitemcheckbox", { name: "轻量动态微光" });
    expect(glowMotionSwitch).toHaveAttribute("aria-checked", "true");

    await user.click(glowMotionSwitch);
    expect(glowMotionSwitch).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("qqmusic_glow_motion_enabled")).toBe("off");
    expect(appShell).toHaveAttribute("data-glow-renderer", "cached");
    await waitFor(() => expect(appShell).toHaveAttribute("data-glow-motion", "still"));
    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();

    playerActions.seekBy(1_000);
    expect(appShell).toHaveAttribute("data-glow-motion", "still");

    await user.click(glowMotionSwitch);
    expect(glowMotionSwitch).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("qqmusic_glow_motion_enabled")).toBe("on");
    expect(appShell).toHaveAttribute("data-glow-renderer", "cached");
    await waitFor(() => expect(appShell).toHaveAttribute("data-glow-motion", "playing"));

    playerActions.toggle();
    await waitFor(() => expect(appShell).toHaveAttribute("data-glow-motion", "still"));
  });

  it("可从更多菜单调节封面光晕强度并更新 CSS 变量与 localStorage", async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");

    // 打开更多菜单
    await user.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // 切换到 柔和 强度
    await user.click(screen.getByRole("menuitemradio", { name: "柔和" }));
    expect(appShell?.style.getPropertyValue("--cover-glow-intensity")).toBe("0.55");
    expect(localStorage.getItem("qqmusic_glow_intensity")).toBe("subtle");

    // 光晕调整后菜单保持打开，可连续切换强度。
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.click(screen.getByRole("menuitemradio", { name: "关闭" }));
    expect(appShell?.style.getPropertyValue("--cover-glow-intensity")).toBe("0");
    expect(localStorage.getItem("qqmusic_glow_intensity")).toBe("off");
  });

  it("切歌时调色板平滑更新对应的代表色", async () => {
    const { container } = render(<App />);
    const appShell = container.querySelector<HTMLElement>(".app-shell");
    const initialPrimary = appShell?.style.getPropertyValue("--cover-primary");

    // 切到下一首《纸月光》(accent: #9f9878)
    playerActions.next();

    await waitFor(() => {
      const nextPrimary = appShell?.style.getPropertyValue("--cover-primary");
      expect(nextPrimary).toBeTruthy();
      expect(nextPrimary).not.toBe(initialPrimary);
    });
  });

  it("ListeningStage 输出固定的纯装饰分层光场，空队列不伪造封面光核", async () => {
    const { container } = render(<App />);
    const ambient = container.querySelector(".stage__ambient");
    const artwork = container.querySelector(".stage .album-artwork");
    const playerBar = container.querySelector(".player-bar");
    const timeline = container.querySelector(".player-bar__timeline");

    expect(ambient).toBeInTheDocument();
    expect(artwork).toBeInTheDocument();
    expect(playerBar).toBeInTheDocument();
    expect(timeline).toBeInTheDocument();

    const glowLayers = container.querySelectorAll(".app-shell .stage__glow");
    expect(glowLayers).toHaveLength(2);
    expect(container.querySelector(".app-shell > .app-shell__ambient > .stage__glow--field")).toBeInTheDocument();
    expect(container.querySelector(".stage__glow--field")).toBeInTheDocument();
    expect(container.querySelector(".stage__glow--artwork-core")).toBeInTheDocument();
    expect(container.querySelector(".stage__glow--sky")).toBeNull();
    expect(container.querySelector(".stage__glow--side-left")).toBeNull();
    expect(container.querySelector(".stage__glow--side-right")).toBeNull();
    glowLayers.forEach((layer) => {
      expect(layer).toHaveAttribute("aria-hidden", "true");
      expect(layer.querySelector("button, a, [tabindex]")).toBeNull();
    });

    playerActions.clearQueue();
    await waitFor(() => {
      expect(container.querySelector(".stage--empty")).toBeInTheDocument();
      expect(container.querySelector(".stage__glow--artwork-core")).toBeNull();
    });
  });

  it("CSS 契约只让标准/增强播放态呼吸，并在 reduced-motion 下完全禁用", () => {
    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .map((rule) => rule.cssText)
      .join("\n");

    expect(css).toContain('[data-glow-motion="playing"]');
    expect(css).toContain('[data-glow-intensity="standard"]');
    expect(css).toContain('[data-glow-intensity="enhanced"]');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain(".stage__glow--field");
    expect(css).toContain("cover-glow-field-drift");
    expect(css).not.toContain(".stage__glow--sky");
    expect(css).not.toContain(".stage__glow--side-left");
    expect(css).not.toContain(".stage__glow--side-right");
    expect(css).toContain("animation: none");
    expect(css).toContain("transform");
    expect(css).toContain("opacity");
  });

  it("浅色表面 CSS 只在 cover tone 作用域覆盖播放页关键区域", () => {
    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .map((rule) => rule.cssText)
      .join("\n");

    expect(css).toContain('.app-shell[data-cover-tone="light"]');
    expect(css).toContain("--cover-surface-base");
    expect(css).toContain("--cover-surface-raised");
    expect(css).toContain("--cover-surface-lowered");
    expect(css).toContain("--cover-on-surface");
    expect(css).toContain("--cover-on-surface-muted");
    expect(css).toContain(".top-bar");
    expect(css).toContain(".stage");
    expect(css).toContain(".player-bar");
    expect(css).toContain(".lyrics-scroll");
    expect(css).toContain(".player-bar__timeline");
    expect(css).toContain(".stage__quality-menu");
  });

  it("在 stage 暗色、浅色封面与 library 视图下保持底栏喜欢红心类与 CSS 契约", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(<App />);
    const darkShell = container.querySelector<HTMLElement>(".app-shell");
    expect(darkShell).toHaveAttribute("data-cover-tone", "dark");

    await user.click(screen.getByRole("button", { name: "喜欢《暮色温室》" }));
    const darkLiked = screen.getByRole("button", { name: "取消喜欢《暮色温室》" });
    expect(darkLiked).toHaveClass("player-bar__liked");
    expect(darkLiked).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "曲库" }));
    await screen.findByRole("heading", { name: "发现音乐" });
    expect(darkShell).toHaveAttribute("data-cover-tone", "dark");
    expect(screen.getByRole("button", { name: "取消喜欢《暮色温室》" })).toHaveClass("player-bar__liked");

    unmount();
    seedLightPalette();
    const { container: lightContainer } = render(<App />);
    const lightShell = lightContainer.querySelector<HTMLElement>(".app-shell");
    expect(lightShell).toHaveAttribute("data-cover-tone", "light");
    const lightLiked = screen.getByRole("button", { name: "取消喜欢《暮色温室》" });
    expect(lightLiked).toHaveClass("player-bar__liked");
    expect(lightLiked).toHaveAttribute("aria-pressed", "true");

    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .map((rule) => rule.cssText)
      .join("\n");

    expect(css).toContain(".app-shell.app-shell--normal .icon-button.player-bar__liked");
    expect(css).toContain(".app-shell.app-shell--normal .icon-button.player-bar__liked:hover:not(:disabled)");
    expect(css).toContain('.app-shell.app-shell--normal[data-cover-tone="light"] .icon-button.player-bar__liked');
    expect(css).toContain('.app-shell.app-shell--normal[data-cover-tone="light"] .icon-button.player-bar__liked:hover:not(:disabled)');
    expect(css).toContain(".app-shell.app-shell--normal .icon-button.player-bar__liked .icon");
    expect(css).toContain('.app-shell.app-shell--normal[data-cover-tone="light"] .icon-button.player-bar__liked .icon');
    expect(css).toMatch(/#ef657a|rgb\(239,\s*101,\s*122\)/i);
    expect(css).toMatch(/fill:\s*currentcolor/i);
  });
});

interface NativeCoverSpec {
  readonly key: string;
  readonly byteLength: number;
  readonly rgba: readonly [number, number, number, number];
  // 原生模式的舞台主光取自封面生成的五阶色带，和输入像素分开校验。
  readonly primaryRgb: string;
}

const NATIVE_COVER_SPECS: Record<string, NativeCoverSpec> = {
  "vis-cover-a": {
    key: "vis-cover-a",
    byteLength: 201,
    rgba: [185, 75, 65, 255],
    primaryRgb: "rgb(207 127 117)",
  },
  "vis-cover-b": {
    key: "vis-cover-b",
    byteLength: 202,
    rgba: [50, 110, 195, 255],
    primaryRgb: "rgb(9 57 119)",
  },
  "vis-cover-c": {
    key: "vis-cover-c",
    byteLength: 203,
    rgba: [75, 175, 115, 255],
    primaryRgb: "rgb(76 142 99)",
  },
};

const NATIVE_SPECS_BY_LENGTH = new Map<number, NativeCoverSpec>(
  Object.values(NATIVE_COVER_SPECS).map((spec) => [spec.byteLength, spec]),
);

const NATIVE_QUEUE_ITEMS = [
  {
    id: "vis-track-a",
    title: "Visual Track A",
    artist: "Artist A",
    album: "Album A",
    durationMs: 240_000,
    coverCacheKey: "vis-cover-a",
  },
  {
    id: "vis-track-b",
    title: "Visual Track B",
    artist: "Artist B",
    album: "Album B",
    durationMs: 220_000,
    coverCacheKey: "vis-cover-b",
  },
  {
    id: "vis-track-c",
    title: "Visual Track C",
    artist: "Artist C",
    album: "Album C",
    durationMs: 260_000,
    coverCacheKey: "vis-cover-c",
  },
] as const;

function makeNativeSession(selectedIndex: 0 | 1 | 2, generation: number): PlaybackSessionSnapshot {
  const current = NATIVE_QUEUE_ITEMS[selectedIndex]!;
  return {
    actualQuality: "flac",
    requestedQuality: "flac",
    mode: "sequence",
    queue: {
      generation: 1,
      selectedIndex,
      items: [...NATIVE_QUEUE_ITEMS],
    },
    player: {
      state: "playing",
      generation,
      positionMs: 5_000,
      durationMs: current.durationMs,
      volume: 0.75,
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

function setupNativeVisualHarness(options: {
  initialRenderable: boolean | null;
  initialFocused: boolean;
}) {
  vi.useFakeTimers();
  beginPlaybackSession();

  let publishRenderable: ((value: boolean | null) => void) | undefined;
  let publishFocused: ((value: boolean) => void) | undefined;
  let urlSeq = 0;
  const urlToKey = new Map<string, string>();
  let active = true;

  const counts = {
    coverIpcKeys: [] as string[],
    createUrlCount: 0,
    revokeUrlCount: 0,
    paletteExtractions: 0,
    glowPutImageDataTotal: 0,
    glowPutImageDataField: 0,
    glowPutImageDataCore: 0,
  };

  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {
      invoke: (command: string, payload?: Record<string, unknown>) =>
        testHooks.invoke
          ? testHooks.invoke(command, payload)
          : Promise.reject(new Error(`mocked-ipc-unavailable:${command}`)),
    },
  });

  testHooks.listenRenderable = async (listener) => {
    publishRenderable = listener;
    listener(options.initialRenderable);
    return () => undefined;
  };
  testHooks.listenFocused = async (listener) => {
    publishFocused = listener;
    listener(options.initialFocused);
    return () => undefined;
  };
  testHooks.invoke = async (command, payload) => {
    if (command === "cover_get") {
      const cacheKey = typeof payload?.cacheKey === "string" ? payload.cacheKey : "";
      const spec = NATIVE_COVER_SPECS[cacheKey];
      if (spec && !payload?.kind) {
        counts.coverIpcKeys.push(cacheKey);
        const bytes = new Array<number>(spec.byteLength).fill(spec.rgba[0]);
        bytes[0] = 137; bytes[1] = 80; bytes[2] = 78; bytes[3] = 71;
        return { mimeType: "image/png", bytes };
      }
    }
    if (command === "lyrics_get") {
      const trackId = typeof payload?.trackId === "string" ? payload.trackId : "";
      const generation = typeof payload?.generation === "number" ? payload.generation : 1;
      if (trackId === "vis-track-a") {
        return {
          generation,
          trackId,
          lines: [
            { atMs: 0, original: "副屏曲目 A 第一行" },
            { atMs: 4_000, original: "副屏曲目 A 第二行" },
          ],
        };
      }
      if (trackId === "vis-track-b") {
        return {
          generation,
          trackId,
          lines: [
            { atMs: 0, original: "副屏曲目 B 同步歌词" },
          ],
        };
      }
    }
    throw new Error(`mocked-ipc-unavailable:${command}`);
  };

  const OriginalCreate = URL.createObjectURL;
  const OriginalRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      const spec = NATIVE_SPECS_BY_LENGTH.get(blob.size);
      const url = `blob:vis-${++urlSeq}-${spec?.key ?? "other"}`;
      if (spec) {
        urlToKey.set(url, spec.key);
        counts.createUrlCount += 1;
      }
      return url;
    }),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((url: string) => {
      if (urlToKey.has(url)) counts.revokeUrlCount += 1;
    }),
  });

  const OriginalImage = globalThis.Image;
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    crossOrigin = "";
    private _src = "";
    get src() { return this._src; }
    set src(val: string) {
      this._src = val;
      if (val) {
        queueMicrotask(() => {
          if (active) this.onload?.();
        });
      }
    }
  });

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId !== "2d") return null;
    const canvas = this;
    let drawnUrl = "";
    return {
      clearRect: vi.fn(),
      createImageData: vi.fn((width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      })),
      putImageData: vi.fn((image: ImageData) => {
        counts.glowPutImageDataTotal += 1;
        if (image.width === FIELD_WIDTH && image.height === FIELD_HEIGHT) {
          counts.glowPutImageDataField += 1;
        } else if (image.width === CORE_SIZE && image.height === CORE_SIZE) {
          counts.glowPutImageDataCore += 1;
        }
      }),
      drawImage: vi.fn((img: { src?: string }) => {
        drawnUrl = typeof img?.src === "string" ? img.src : "";
      }),
      getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
        const key = urlToKey.get(drawnUrl);
        if (width === 32 && height === 32 && canvas.width === 32 && canvas.height === 32 && key) {
          counts.paletteExtractions += 1;
        }
        const spec = key ? NATIVE_COVER_SPECS[key] : undefined;
        const data = new Uint8ClampedArray(width * height * 4);
        if (spec) {
          for (let i = 0; i < data.length; i += 4) {
            data[i] = spec.rgba[0];
            data[i + 1] = spec.rgba[1];
            data[i + 2] = spec.rgba[2];
            data[i + 3] = spec.rgba[3];
          }
        }
        return { width, height, data };
      }),
    } as unknown as ReturnType<HTMLCanvasElement["getContext"]>;
  });

  return {
    counts,
    resetCounts() {
      counts.coverIpcKeys.length = 0;
      counts.createUrlCount = 0;
      counts.revokeUrlCount = 0;
      counts.paletteExtractions = 0;
      counts.glowPutImageDataTotal = 0;
      counts.glowPutImageDataField = 0;
      counts.glowPutImageDataCore = 0;
    },
    setRenderable(value: boolean | null) {
      act(() => { publishRenderable?.(value); });
    },
    setFocused(value: boolean) {
      act(() => { publishFocused?.(value); });
    },
    getCoverKeyForUrl(url: string | null) {
      return url ? urlToKey.get(url) ?? null : null;
    },
    cleanup() {
      active = false;
      vi.stubGlobal("Image", OriginalImage);
      Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: OriginalCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: OriginalRevoke });
    },
  };
}

describe("主窗口可见性调度与共享封面生命周期集成", () => {
  let harnessCleanup: (() => void) | undefined;

  beforeEach(() => {
    resetPlayerFixture();
    clearPaletteCache();
    publishGameModeEnabled(false);
    if (typeof localStorage !== "undefined") localStorage.clear();
  });

  afterEach(() => {
    harnessCleanup?.();
    harnessCleanup = undefined;
    cleanup();
    testHooks.invoke = null;
    testHooks.listenRenderable = null;
    testHooks.listenFocused = null;
    testHooks.tauriEventListen = null;
    testHooks.tauriGetCurrentWindow = null;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    publishGameModeEnabled(false);
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    beginPlaybackSession();
  });

  it("(a) 原生启动 windowRenderability null -> true 期间暂不取图/栅格化，收到 true 后正常首绘", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: null, initialFocused: true });
    harnessCleanup = harness.cleanup;

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(appShell).toHaveAttribute("data-window-renderable", "false");
    expect(harness.counts.coverIpcKeys).toEqual([]);
    expect(harness.counts.createUrlCount).toBe(0);
    expect(harness.counts.paletteExtractions).toBe(0);
    expect(harness.counts.glowPutImageDataTotal).toBe(0);

    harness.setRenderable(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(appShell).toHaveAttribute("data-window-renderable", "true");
    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-a"]);
    expect(harness.counts.createUrlCount).toBe(1);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThan(0);
    expect(harness.counts.glowPutImageDataCore).toBeGreaterThan(0);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-a"]!.primaryRgb);
    const stageImg = container.querySelector<HTMLImageElement>(".stage__cover-column .album-artwork img.album-artwork__image");
    expect(harness.getCoverKeyForUrl(stageImg?.getAttribute("src") ?? null)).toBe("vis-cover-a");
  });

  it("(b) 隐藏窗口期间 A -> B -> C 零取色与零背景栅格化，恢复后仅渲染 C", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: true, initialFocused: true });
    harnessCleanup = harness.cleanup;

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-a"]!.primaryRgb);
    harness.resetCounts();

    harness.setRenderable(false);
    expect(appShell).toHaveAttribute("data-window-renderable", "false");

    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(1, 2)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(2, 3)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });

    expect(harness.counts.coverIpcKeys).toEqual([]);
    expect(harness.counts.createUrlCount).toBe(0);
    expect(harness.counts.paletteExtractions).toBe(0);
    expect(harness.counts.glowPutImageDataTotal).toBe(0);

    harness.setRenderable(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-c"]);
    expect(harness.counts.createUrlCount).toBe(1);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThan(0);
    expect(harness.counts.glowPutImageDataCore).toBeGreaterThan(0);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-c"]!.primaryRgb);
    const stageImg = container.querySelector<HTMLImageElement>(".stage__cover-column .album-artwork img.album-artwork__image");
    expect(harness.getCoverKeyForUrl(stageImg?.getAttribute("src") ?? null)).toBe("vis-cover-c");
  });

  it("(c) 副屏可见但失焦 (renderable=true, focused=false) 时仍更新封面配色与歌词，同时保持动态微光静止", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: true, initialFocused: false });
    harnessCleanup = harness.cleanup;

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });

    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    const fieldGlow = container.querySelector<HTMLElement>(".stage__glow--field")!;
    expect(appShell).toHaveAttribute("data-window-renderable", "true");
    expect(appShell).toHaveAttribute("data-window-focused", "false");
    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-a"]!.primaryRgb);
    expect(screen.getByText("副屏曲目 A 第一行")).toBeInTheDocument();

    harness.resetCounts();
    act(() => {
      playerActions.applyAuthoritativeSession(makeNativeSession(1, 2));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });

    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-b"]);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThanOrEqual(1);
    expect(harness.counts.glowPutImageDataField).toBeLessThanOrEqual(2);
    expect(harness.counts.glowPutImageDataCore).toBeGreaterThanOrEqual(1);
    expect(harness.counts.glowPutImageDataCore).toBeLessThanOrEqual(2);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-b"]!.primaryRgb);
    expect(screen.getByText("副屏曲目 B 同步歌词")).toBeInTheDocument();
  });

  it("(d) 游戏模式开启且窗口可见时，切歌仍更新封面配色且微光保持静态", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: true, initialFocused: true });
    harnessCleanup = harness.cleanup;
    publishGameModeEnabled(true);

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });

    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    const fieldGlow = container.querySelector<HTMLElement>(".stage__glow--field")!;
    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-a"]!.primaryRgb);

    harness.resetCounts();
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(2, 2)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });

    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-c"]);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThanOrEqual(1);
    expect(harness.counts.glowPutImageDataField).toBeLessThanOrEqual(2);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-c"]!.primaryRgb);
  });

  it("设置中开关游戏模式只暂停动效，智能配色继续随封面变化，色彩实验室与存储保持智能", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: true, initialFocused: true });
    const invoke = testHooks.invoke!;
    const proto = HTMLDialogElement.prototype;
    const { showModal, close } = proto;
    proto.showModal = function () { this.setAttribute("open", ""); };
    proto.close = function () { this.removeAttribute("open"); };
    harnessCleanup = () => {
      Object.assign(proto, { showModal, close });
      harness.cleanup();
    };
    let gameModeEnabled = false;
    testHooks.invoke = async (command, payload) => {
      if (command !== "media_cache_control") return invoke(command, payload);
      const request = payload?.request as { action: string; enabled: boolean };
      if (request.action === "configureGameMode") gameModeEnabled = request.enabled;
      return { enabled: true, preloadEnabled: true, available: true, usedBytes: 0, limitMib: 512,
        gameModeEnabled, gameModeLimitKbPerSec: 64 };
    };
    const saved = JSON.stringify({ version: 1, mode: "smart", materialMotion: "reactive" });
    localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); };
    await settle();
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    const primary = () => shell.style.getPropertyValue("--cover-primary");
    const colorA = primary();
    const toggle = async (enabled: boolean) => {
      if (!screen.queryByRole("menuitem", { name: "游戏模式" })) {
        fireEvent.click(screen.getByRole("button", { name: "设置" }));
      }
      fireEvent.click(screen.getByRole("menuitem", { name: "游戏模式" }));
      await settle();
      const dialog = screen.getByRole("dialog", { name: "游戏模式" });
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "启用游戏模式" }));
      await settle();
      expect(gameModeEnabled).toBe(enabled);
      expect(dialog).toHaveTextContent("智能配色 · 随封面变化");
      if (enabled) expect(dialog).toHaveTextContent("游戏模式已暂停背景和歌词动效");
      fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
      expect(container.querySelector(".album-material-layer--stage")).toHaveAttribute(
        "data-material-motion", enabled ? "static" : "reactive",
      );
      fireEvent.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
      await settle();
      const lab = screen.getByRole("region", { name: "色彩实验室" });
      expect(within(lab).getByRole("radio", { name: "智能" })).toBeChecked();
      expect(within(lab).getByRole("radio", { name: "自选" })).not.toBeChecked();
      expect(within(lab).getByRole("radio", { name: "音乐律动" })).toBeChecked();
      fireEvent.click(within(lab).getByRole("button", { name: "取消" }));
      await settle();
      expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(saved);
    };
    await toggle(true);
    expect(primary()).toBe(colorA);
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(1, 2)); });
    await settle();
    const colorB = primary();
    expect(colorB).not.toBe(colorA);
    await toggle(false);
    expect(primary()).toBe(colorB);
  }, 30_000);

  it("(e) 在沉浸歌词视图中隐藏切歌后恢复，直接渲染最新曲目 C 的封面、配色与沉浸光场", async () => {
    const harness = setupNativeVisualHarness({ initialRenderable: true, initialFocused: true });
    harnessCleanup = harness.cleanup;

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });

    fireEvent.keyDown(window, { key: "l" });
    const immersive = screen.getByRole("main", { name: "沉浸流光歌词" });
    expect(immersive).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    harness.resetCounts();

    harness.setRenderable(false);
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(1, 2)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(2, 3)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });

    expect(harness.counts.coverIpcKeys).toEqual([]);
    expect(harness.counts.paletteExtractions).toBe(0);
    expect(harness.counts.glowPutImageDataTotal).toBe(0);

    harness.setRenderable(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-c"]);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThanOrEqual(2);
    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-c"]!.primaryRgb);
    expect(screen.getByRole("heading", { name: "Visual Track C" })).toBeInTheDocument();
    const immersiveImg = immersive.querySelector<HTMLImageElement>(".immersive-lyrics__cover-btn img.album-artwork__image");
    expect(harness.getCoverKeyForUrl(immersiveImg?.getAttribute("src") ?? null)).toBe("vis-cover-c");
  });

  it("(f) 原生显隐探测失败时仍按 document.visibilityState 恢复封面/配色/静态光场，并在 document 隐藏期间延后 B/C 直到恢复 C", async () => {
    await Promise.all([
      import("@tauri-apps/api/event"),
      import("@tauri-apps/api/window"),
      import("@tauri-apps/api/core"),
    ]);
    const harness = setupNativeVisualHarness({ initialRenderable: null, initialFocused: true });
    harnessCleanup = harness.cleanup;
    // Use REAL listenWindowRenderable while failing @tauri-apps/api/event listen so native never emits true
    testHooks.listenRenderable = null;
    testHooks.tauriEventListen = () => Promise.reject(new Error("native event listen unavailable"));
    testHooks.tauriGetCurrentWindow = () => ({
      isVisible: () => Promise.resolve(true),
      isMinimized: () => Promise.resolve(false),
      onResized: () => Promise.resolve(() => undefined),
      onFocusChanged: () => Promise.resolve(() => undefined),
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });

    playerActions.applyAuthoritativeSession(makeNativeSession(0, 1));
    const { container } = render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    const appShell = container.querySelector<HTMLElement>(".app-shell")!;
    const fieldGlow = container.querySelector<HTMLElement>(".stage__glow--field")!;
    const coreGlow = container.querySelector<HTMLElement>(".stage__glow--artwork-core")!;

    // 1. Document visible with native probe failed: static visuals recover for Track A, while windowRenderable & animations remain off
    expect(appShell).toHaveAttribute("data-window-renderable", "false");
    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(coreGlow).toHaveAttribute("data-animating", "false");
    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-a"]);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThan(0);
    expect(harness.counts.glowPutImageDataCore).toBeGreaterThan(0);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-a"]!.primaryRgb);
    const stageImgA = container.querySelector<HTMLImageElement>(".stage__cover-column .album-artwork img.album-artwork__image");
    expect(harness.getCoverKeyForUrl(stageImgA?.getAttribute("src") ?? null)).toBe("vis-cover-a");

    // 2. Document becomes hidden -> switch A -> B -> C: zero cover IPC, palette extraction, or glow putImageData
    harness.resetCounts();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(appShell).toHaveAttribute("data-window-renderable", "false");

    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(1, 2)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    act(() => { playerActions.applyAuthoritativeSession(makeNativeSession(2, 3)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });

    expect(harness.counts.coverIpcKeys).toEqual([]);
    expect(harness.counts.createUrlCount).toBe(0);
    expect(harness.counts.paletteExtractions).toBe(0);
    expect(harness.counts.glowPutImageDataTotal).toBe(0);

    // 3. Document becomes visible again (still without native true): only Track C is fetched, extracted, and statically rendered
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(appShell).toHaveAttribute("data-window-renderable", "false");
    expect(appShell).toHaveAttribute("data-glow-motion", "still");
    expect(fieldGlow).toHaveAttribute("data-animating", "false");
    expect(harness.counts.coverIpcKeys).toEqual(["vis-cover-c"]);
    expect(harness.counts.createUrlCount).toBe(1);
    expect(harness.counts.paletteExtractions).toBe(1);
    expect(harness.counts.glowPutImageDataField).toBeGreaterThan(0);
    expect(harness.counts.glowPutImageDataCore).toBeGreaterThan(0);
    expect(appShell.style.getPropertyValue("--cover-primary")).toBe(NATIVE_COVER_SPECS["vis-cover-c"]!.primaryRgb);
    const stageImgC = container.querySelector<HTMLImageElement>(".stage__cover-column .album-artwork img.album-artwork__image");
    expect(harness.getCoverKeyForUrl(stageImgC?.getAttribute("src") ?? null)).toBe("vis-cover-c");
  });
});
