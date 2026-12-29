import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settingsMock = vi.hoisted(() => ({
  snapshot: vi.fn(),
  setLiveSpectrum: vi.fn(),
  setPreferredQuality: vi.fn(),
}));
const windowLifecycleMock = vi.hoisted(() => ({
  listen: vi.fn(),
  publish: undefined as ((renderable: boolean | null) => void) | undefined,
  unlisten: vi.fn(),
}));
const spectrumBridgeMock = vi.hoisted(() => ({
  calls: [] as Array<{ active: boolean; reactiveMaterialActive?: boolean }>,
}));

vi.mock("../../backend/settingsAdapter", () => ({
  nativeSettingsSnapshot: settingsMock.snapshot,
  nativeSetLiveSpectrumEnabled: settingsMock.setLiveSpectrum,
  nativeSetPreferredQuality: settingsMock.setPreferredQuality,
}));

vi.mock("../../backend/windowAdapter", async () => {
  const actual = await vi.importActual<typeof import("../../backend/windowAdapter")>(
    "../../backend/windowAdapter",
  );
  return { ...actual, listenWindowRenderable: windowLifecycleMock.listen };
});

vi.mock("../spectrum/SpectrumBridge", () => ({
  SpectrumBridge: ({
    active,
    reactiveMaterialActive,
  }: {
    active: boolean;
    reactiveMaterialActive?: boolean;
  }) => {
    spectrumBridgeMock.calls.push({ active, reactiveMaterialActive });
    return null;
  },
}));

vi.mock("../rhine/ArchiveCanvas", () => ({
  ArchiveCanvas: () => <div data-testid="mock-rhine-canvas" />,
}));
vi.mock("../rhine/RhineBoot", async () => {
  const React = await import("react");
  return {
    RhineBoot: ({ onComplete }: { onComplete: () => void }) => {
      React.useEffect(() => {
        onComplete();
      }, [onComplete]);
      return null;
    },
  };
});

import { App } from "../../app/App";
import { SPECTRUM_BAND_COUNT } from "../../contracts/spectrum";
import { publishGameModeEnabled } from "../player/gameModeState";
import { playerActions, resetPlayerFixture } from "../player/playerStore";
import { acceptSpectrumFrame, resetSpectrumStore } from "../spectrum/spectrumStore";
import { TerminalMiniMode } from "../terminal/TerminalMiniMode";
import { DEFAULT_PALETTE } from "../stage/coverPalette";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  getMaterialEnergy,
  getMaterialMotion,
  getMaterialOpacityPercent,
  getMaterialSpeed,
  parseAppearancePreferences,
  readAppearancePreferences,
  writeAppearancePreferences,
} from "./appearancePreferences";
import {
  clearFlutedGlassCache,
  drawDynamicMaterialFrame,
} from "./dynamicMaterialRenderer";
import {
  advanceMaterialMotion,
  extractReactiveBandsFromSpectrum,
  getReactiveMaterialSpectrumDemandSnapshot,
  resetReactiveMaterialSpectrumDemand,
  sampleSimulatedBeat,
  stepAudioEnvelope,
  ZERO_AUDIO_LEVELS,
} from "./materialAudioSignal";
import { MaterialLayer } from "./MaterialLayer";
import { MATERIAL_SPECS } from "./materials";
import { resolveAppearance } from "./resolveAppearance";
import type { MaterialDynamicPalette } from "./types";

const SAMPLE_DARK_PALETTE: MaterialDynamicPalette = {
  ink: "#91E9DB",
  backdrop: "#0B182B",
  glowPrimary: "#285E72",
  glowVibrant: "#91E9DB",
  glowAmbient: "#0C2536",
  glowTop: "#285875",
};

const SAMPLE_LIGHT_PALETTE: MaterialDynamicPalette = {
  ink: "#754B34",
  backdrop: "#F7F1E6",
  glowPrimary: "#E1CABA",
  glowVibrant: "#B18366",
  glowAmbient: "#E9DFCC",
  glowTop: "#F0E6D8",
};

function createRecordingCanvasContext() {
  const ops: string[] = [];
  const state = {
    fillStyle: "" as string | CanvasGradient,
    strokeStyle: "" as string | CanvasGradient,
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: "butt",
    font: "",
  };
  const ctx = {
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(val: string | CanvasGradient) {
      state.fillStyle = val;
    },
    get strokeStyle() {
      return state.strokeStyle;
    },
    set strokeStyle(val: string | CanvasGradient) {
      state.strokeStyle = val;
    },
    get lineWidth() {
      return state.lineWidth;
    },
    set lineWidth(val: number) {
      state.lineWidth = val;
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(val: number) {
      state.globalAlpha = val;
    },
    get lineCap() {
      return state.lineCap;
    },
    set lineCap(val: string) {
      state.lineCap = val;
    },
    get font() {
      return state.font;
    },
    set font(val: string) {
      state.font = val;
    },
    setTransform: vi.fn(),
    clearRect: vi.fn(() => {
      ops.push("clearRect");
    }),
    beginPath: vi.fn(() => {
      ops.push("beginPath");
    }),
    closePath: vi.fn(() => {
      ops.push("closePath");
    }),
    moveTo: vi.fn((x: number, y: number) => {
      ops.push(`M:${Math.round(x)},${Math.round(y)}`);
    }),
    lineTo: vi.fn((x: number, y: number) => {
      ops.push(`L:${Math.round(x)},${Math.round(y)}`);
    }),
    rect: vi.fn((x: number, y: number, w: number, h: number) => {
      ops.push(`R:${Math.round(x)},${Math.round(y)},${w.toFixed(1)},${h.toFixed(1)}`);
    }),
    arc: vi.fn((x: number, y: number, r: number) => {
      ops.push(`A:${Math.round(x)},${Math.round(y)},${r.toFixed(2)}`);
    }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      ops.push(`FR:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}:${state.globalAlpha.toFixed(2)}`);
    }),
    fillText: vi.fn((text: string, x: number, y: number) => {
      ops.push(`T:${text}@${Math.round(x)},${Math.round(y)}:${state.globalAlpha.toFixed(2)}`);
    }),
    fill: vi.fn(() => {
      ops.push(`fill:${state.globalAlpha.toFixed(2)}`);
    }),
    stroke: vi.fn(() => {
      ops.push(`stroke:${state.lineWidth.toFixed(2)}:${state.globalAlpha.toFixed(2)}`);
    }),
    createLinearGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    createRadialGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    drawImage: vi.fn((_img: unknown, sx: number, _sy: number, _sw: number, _sh: number, dx: number) => {
      ops.push(`IMG:${sx.toFixed(1)}->${dx.toFixed(1)}`);
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, ops };
}

const NATIVE_QUEUE = {
  generation: 10,
  selectedIndex: 0,
  items: [
    {
      id: "0039MnYb0qxYhV",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      durationMs: 269_000,
    },
  ],
} as const;

const NATIVE_PLAYER_PLAYING = {
  state: "playing",
  generation: 10,
  positionMs: 5_000,
  durationMs: 269_000,
  volume: 0.7,
  muted: false,
  currentTrack: { id: "0039MnYb0qxYhV", title: "晴天", artist: "周杰伦" },
  failure: null,
} as const;

const NATIVE_PLAYER_PAUSED = {
  ...NATIVE_PLAYER_PLAYING,
  state: "paused",
} as const;

describe("20 种动态材质渲染引擎与音频律动信号", () => {
  afterEach(() => {
    clearFlutedGlassCache();
    vi.restoreAllMocks();
  });

  it("全部 20 种材质都有独立律动提示，且各自绘制不同动态帧并在音强变化时产生响应", () => {
    expect(MATERIAL_SPECS).toHaveLength(20);
    const tips = new Set(MATERIAL_SPECS.map((m) => m.reactiveTip));
    expect(tips.size).toBe(20);

    const signatures = new Set<string>();

    for (const spec of MATERIAL_SPECS) {
      const silentRec = createRecordingCanvasContext();
      drawDynamicMaterialFrame(silentRec.ctx, {
        materialId: spec.id,
        width: 240,
        height: 160,
        motion: 1.8,
        energy: 0.72,
        low: 0,
        mid: 0,
        high: 0,
        tone: "dark",
        palette: SAMPLE_DARK_PALETTE,
      });

      const activeRec = createRecordingCanvasContext();
      drawDynamicMaterialFrame(activeRec.ctx, {
        materialId: spec.id,
        width: 240,
        height: 160,
        motion: 1.8,
        energy: 0.72,
        low: 0.82,
        mid: 0.71,
        high: 0.76,
        tone: "dark",
        palette: SAMPLE_DARK_PALETTE,
      });

      const lightRec = createRecordingCanvasContext();
      drawDynamicMaterialFrame(lightRec.ctx, {
        materialId: spec.id,
        width: 240,
        height: 160,
        motion: 2.6,
        energy: 0.62,
        low: 0.5,
        mid: 0.4,
        high: 0.3,
        tone: "light",
        palette: SAMPLE_LIGHT_PALETTE,
      });

      expect(silentRec.ops.length).toBeGreaterThan(2);
      expect(activeRec.ops.length).toBeGreaterThan(2);
      expect(lightRec.ops.length).toBeGreaterThan(2);

      // Music reactivity must genuinely alter each material's rendered output
      expect(activeRec.ops.join("|")).not.toBe(silentRec.ops.join("|"));
      signatures.add(activeRec.ops.slice(0, 60).join("|"));
    }

    // All 20 materials produce distinct visual draw sequences
    expect(signatures.size).toBe(20);
  });

  it("24 频段真实帧映射准确区分低/中/高频，静音归零，预览模拟节拍确定可复现", () => {
    expect(extractReactiveBandsFromSpectrum(null)).toEqual(ZERO_AUDIO_LEVELS);
    expect(extractReactiveBandsFromSpectrum(Array(SPECTRUM_BAND_COUNT).fill(0))).toEqual(
      ZERO_AUDIO_LEVELS,
    );

    const bassOnly = Array(SPECTRUM_BAND_COUNT).fill(0);
    for (let i = 0; i < 6; i += 1) bassOnly[i] = 0.85;
    const bassLevels = extractReactiveBandsFromSpectrum(bassOnly);
    expect(bassLevels.low).toBeGreaterThan(0.7);
    expect(bassLevels.mid).toBe(0);
    expect(bassLevels.high).toBe(0);

    const midOnly = Array(SPECTRUM_BAND_COUNT).fill(0);
    for (let i = 6; i < 16; i += 1) midOnly[i] = 0.75;
    const midLevels = extractReactiveBandsFromSpectrum(midOnly);
    expect(midLevels.low).toBe(0);
    expect(midLevels.mid).toBeGreaterThan(0.6);
    expect(midLevels.high).toBe(0);

    const highOnly = Array(SPECTRUM_BAND_COUNT).fill(0);
    for (let i = 16; i < 23; i += 1) highOnly[i] = 0.65;
    const highLevels = extractReactiveBandsFromSpectrum(highOnly);
    expect(highLevels.low).toBe(0);
    expect(highLevels.mid).toBe(0);
    expect(highLevels.high).toBeGreaterThan(0.6);

    const attacked = stepAudioEnvelope(ZERO_AUDIO_LEVELS, bassLevels, 1 / 30);
    expect(attacked.low).toBeGreaterThan(0.25);
    const released = stepAudioEnvelope(attacked, ZERO_AUDIO_LEVELS, 1 / 30);
    expect(released.low).toBeLessThan(attacked.low);

    const beatA = sampleSimulatedBeat(0.05);
    const beatB = sampleSimulatedBeat(0.35);
    expect(beatA.low).toBeGreaterThan(beatB.low);
    expect(beatA).toEqual(sampleSimulatedBeat(0.05));

    const slowStep = advanceMaterialMotion(0, 0.05, 0.5, 0.5, 0);
    const fastStep = advanceMaterialMotion(0, 0.05, 1.5, 0.5, 0.8);
    expect(fastStep).toBeGreaterThan(slowStep * 3);
  });
});

describe("动态材质偏好兼容、策略降级与 MaterialLayer 生命周期", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSpectrumStore();
    resetReactiveMaterialSpectrumDemand();
  });

  afterEach(() => {
    publishGameModeEnabled(false);
    cleanup();
    localStorage.clear();
    resetSpectrumStore();
    resetReactiveMaterialSpectrumDemand();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("旧偏好默认静态且兼容原强度不透明度，新动态参数完整校验与持久化", () => {
    const legacy = parseAppearancePreferences({
      version: 1,
      mode: "fixed",
      fixedId: "11",
      stageTone: "dark",
      material: "wave-lines",
      strength: "standard",
      lyricSource: "theme",
      lyricId: "11",
      stageStroke: "existing",
      immersiveStroke: "existing",
    });
    expect(getMaterialMotion(legacy)).toBe("static");
    expect(getMaterialSpeed(legacy)).toBe(1);
    expect(getMaterialEnergy(legacy)).toBe(0.62);
    expect(getMaterialOpacityPercent(legacy)).toBe(50);

    const resolvedLegacy = resolveAppearance({
      preferences: legacy,
      nativePalette: DEFAULT_PALETTE,
      coverAnalysis: { kind: "empty" },
      view: "stage",
      uiMode: "normal",
      immersiveTheme: "light",
      hasTrack: true,
      glowIntensity: "standard",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
    expect(resolvedLegacy.effectiveMaterialMotion).toBe("static");
    expect(resolvedLegacy.materialOpacityStage).toBeCloseTo(0.125, 6);

    // Partial invalid dynamic fields clamp or recover without dropping valid fields
    const recovered = parseAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "fixed",
      fixedId: "08",
      strength: "strong",
      materialMotion: "reactive",
      materialSpeed: 9.5,
      materialEnergy: -2,
      materialOpacity: 67,
    });
    expect(recovered.materialMotion).toBe("reactive");
    expect(recovered.materialSpeed).toBe(2);
    expect(recovered.materialEnergy).toBe(0);
    expect(recovered.materialOpacity).toBe(67);

    writeAppearancePreferences(recovered);
    expect(readAppearancePreferences()).toEqual(recovered);

    // Explicit 0% concentration disables material cleanly
    const zeroed = parseAppearancePreferences({
      ...recovered,
      materialOpacity: 0,
    });
    expect(zeroed.strength).toBe("off");
    expect(getMaterialOpacityPercent(zeroed)).toBe(0);
  });

  it("游戏模式、系统减少动态与强制高对比均强制保持静态或关闭", () => {
    const reactivePrefs = {
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "fixed" as const,
      fixedId: "11" as const,
      strength: "standard" as const,
      materialMotion: "reactive" as const,
    };
    const base = {
      preferences: reactivePrefs,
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

    expect(resolveAppearance(base).effectiveMaterialMotion).toBe("reactive");
    expect(resolveAppearance({ ...base, gameModeActive: true }).effectiveMaterialMotion).toBe(
      "static",
    );
    expect(resolveAppearance({ ...base, reducedMotion: true }).effectiveMaterialMotion).toBe(
      "static",
    );
    const forced = resolveAppearance({ ...base, forcedColors: true });
    expect(forced.materialId).toBeNull();
    expect(forced.effectiveMaterialMotion).toBe("static");
  });

  it("MaterialLayer 在静态模式零 canvas/rAF，在动态模式暂停/隐藏/卸载时立即停止 rAF、释放频谱需求与 canvas 显存", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });
    const disconnectSpy = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect = disconnectSpy;
      },
    );

    const { ctx } = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ctx as unknown as ReturnType<HTMLCanvasElement["getContext"]>,
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 480,
      height: 320,
      top: 0,
      left: 0,
      bottom: 320,
      right: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // 1. Static mode: zero canvas, zero rAF, zero spectrum demand
    const view = render(
      <MaterialLayer
        materialId="wave-lines"
        opacity={0.125}
        dynamicOpacity={0.5}
        tone="dark"
        scene="stage"
        motion="static"
        active
        playing
        allowSimulatedBeat={false}
      />,
    );
    expect(view.container.querySelector("canvas")).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(getReactiveMaterialSpectrumDemandSnapshot()).toBe(false);

    // 2. Reactive mode (live): mounts canvas, starts rAF, acquires demand, honestly marks unavailable
    view.rerender(
      <MaterialLayer
        materialId="wave-lines"
        opacity={0.125}
        dynamicOpacity={0.5}
        tone="dark"
        scene="stage"
        motion="reactive"
        speed={1.2}
        energy={0.8}
        palette={SAMPLE_DARK_PALETTE}
        active
        playing
        allowSimulatedBeat={false}
      />,
    );
    const canvas = view.container.querySelector("canvas")!;
    expect(canvas).toBeInTheDocument();
    expect(rafSpy).toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(getReactiveMaterialSpectrumDemandSnapshot()).toBe(true);
    expect(view.container.querySelector(".album-material-layer")).toHaveAttribute(
      "data-material-signal",
      "live",
    );

    // Honest degradation when spectrum reports unavailable
    act(() => {
      acceptSpectrumFrame({
        epoch: 1,
        sequence: 1,
        state: "unavailable",
        bands: Array(SPECTRUM_BAND_COUNT).fill(0),
      });
    });
    expect(view.container.querySelector(".album-material-layer")).toHaveAttribute(
      "data-material-signal",
      "degraded",
    );

    // 3. Pause: releases spectrum demand immediately, coasts down then stops rAF
    view.rerender(
      <MaterialLayer
        materialId="wave-lines"
        opacity={0.125}
        dynamicOpacity={0.5}
        tone="dark"
        scene="stage"
        motion="reactive"
        speed={1.2}
        energy={0.8}
        palette={SAMPLE_DARK_PALETTE}
        active
        playing={false}
        allowSimulatedBeat={false}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(getReactiveMaterialSpectrumDemandSnapshot()).toBe(false);

    // Advance coast frames past PAUSE_COAST_SECONDS (0.38s) -> loop halts completely
    let simNow = 100;
    for (let step = 0; step < 20 && rafCallbacks.size > 0; step += 1) {
      simNow += 45;
      const pending = Array.from(rafCallbacks.entries());
      rafCallbacks.clear();
      pending.forEach(([, cb]) => cb(simNow));
    }
    expect(rafCallbacks.size).toBe(0);

    // 4. Resume then hide (active=false) -> cancels rAF immediately & releases demand
    view.rerender(
      <MaterialLayer
        materialId="wave-lines"
        opacity={0.125}
        dynamicOpacity={0.5}
        tone="dark"
        scene="stage"
        motion="reactive"
        palette={SAMPLE_DARK_PALETTE}
        active
        playing
        allowSimulatedBeat={false}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(rafCallbacks.size).toBeGreaterThan(0);
    expect(getReactiveMaterialSpectrumDemandSnapshot()).toBe(true);

    view.rerender(
      <MaterialLayer
        materialId="wave-lines"
        opacity={0.125}
        dynamicOpacity={0.5}
        tone="dark"
        scene="stage"
        motion="reactive"
        palette={SAMPLE_DARK_PALETTE}
        active={false}
        playing
        allowSimulatedBeat={false}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(cancelSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);
    expect(getReactiveMaterialSpectrumDemandSnapshot()).toBe(false);

    // 5. Unmount disconnects ResizeObserver and zeroes canvas backing buffer
    view.unmount();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });
});

describe("色彩实验室与主播放器端到端：动态材质控制、跨场景生效与独立频谱驱动", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    resetPlayerFixture();
    resetSpectrumStore();
    resetReactiveMaterialSpectrumDemand();
    localStorage.clear();
    settingsMock.snapshot.mockReset().mockResolvedValue({
      preferredQuality: "flac",
      liveSpectrumEnabled: false,
    });
    settingsMock.setPreferredQuality.mockReset().mockResolvedValue({
      preferredQuality: "flac",
      liveSpectrumEnabled: false,
    });
    settingsMock.setLiveSpectrum.mockReset().mockResolvedValue({
      preferredQuality: "flac",
      liveSpectrumEnabled: true,
    });
    windowLifecycleMock.publish = undefined;
    windowLifecycleMock.unlisten.mockReset();
    windowLifecycleMock.listen.mockReset().mockImplementation(async (listener) => {
      windowLifecycleMock.publish = listener;
      listener(true);
      return windowLifecycleMock.unlisten;
    });
    spectrumBridgeMock.calls.length = 0;
  });

  afterEach(() => {
    publishGameModeEnabled(false);
    cleanup();
    localStorage.clear();
    resetSpectrumStore();
    resetReactiveMaterialSpectrumDemand();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("色彩实验室支持静态/流动/音乐律动、速度/强度/浓度预览、模拟节拍提示、取消不写盘、应用重启持久化", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(<App />);

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const lab = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab).getByRole("radio", { name: "自选" }));
    await user.click(within(lab).getByRole("button", { name: /11，低潮/ }));

    // Defaults to static; speed & energy sliders are disabled
    expect(within(lab).getByRole("radio", { name: "静态" })).toBeChecked();
    expect(within(lab).getByLabelText("运动速度")).toBeDisabled();
    expect(within(lab).getByLabelText("动态强度")).toBeDisabled();
    expect(within(lab).getByLabelText("材质浓度")).toBeEnabled();

    // Switch to 音乐律动 -> unlocks sliders, shows reactive tip and simulated beat preview badge
    await user.click(within(lab).getByRole("radio", { name: "音乐律动" }));
    expect(within(lab).getByLabelText("运动速度")).toBeEnabled();
    expect(within(lab).getByLabelText("动态强度")).toBeEnabled();
    expect(within(lab).getByText(/低音抬起波峰，中高频在波面上叠出细纹/)).toBeInTheDocument();
    expect(within(lab).getByText("模拟节拍预览 · 86 BPM")).toBeInTheDocument();

    // All three preview scenes render dynamic reactive material canvas with simulated preview beat
    const stageEntering = lab.querySelector(
      ".color-lab-material-plate--entering .album-material-layer--stage",
    );
    expect(stageEntering).toHaveAttribute("data-material-motion", "reactive");
    expect(stageEntering).toHaveAttribute("data-material-signal", "simulated");

    await user.click(within(lab).getByRole("button", { name: "沉浸歌词" }));
    expect(lab.querySelector(".album-material-layer--immersive")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );

    await user.click(within(lab).getByRole("button", { name: "莱茵模式" }));
    expect(lab.querySelector(".album-material-layer--rhine")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );

    // Adjust sliders
    fireEvent.change(within(lab).getByLabelText("运动速度"), { target: { value: "145" } });
    fireEvent.change(within(lab).getByLabelText("动态强度"), { target: { value: "84" } });
    fireEvent.change(within(lab).getByLabelText("材质浓度"), { target: { value: "66" } });

    // Cancel discards without saving
    await user.click(within(lab).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument(),
    );
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();

    // Reopen, apply dynamic settings -> persists & survives remount
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const lab2 = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab2).getByRole("radio", { name: "自选" }));
    await user.click(within(lab2).getByRole("button", { name: /11，低潮/ }));
    await user.click(within(lab2).getByRole("radio", { name: "音乐律动" }));
    fireEvent.change(within(lab2).getByLabelText("运动速度"), { target: { value: "140" } });
    fireEvent.change(within(lab2).getByLabelText("动态强度"), { target: { value: "80" } });
    fireEvent.change(within(lab2).getByLabelText("材质浓度"), { target: { value: "65" } });
    await user.click(within(lab2).getByRole("button", { name: "应用" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument(),
    );

    const saved = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!);
    expect(saved).toMatchObject({
      mode: "fixed",
      fixedId: "11",
      materialMotion: "reactive",
      materialSpeed: 1.4,
      materialEnergy: 0.8,
      materialOpacity: 65,
    });
    expect(container.querySelector(".album-material-layer--stage")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );

    // Remount restores dynamic material settings
    unmount();
    const { container: remounted } = render(<App />);
    expect(remounted.querySelector(".album-material-layer--stage")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );
    expect(remounted.querySelector(".album-material-layer--stage")).toHaveAttribute(
      "data-material-signal",
      "live",
    );
  }, 40_000);

  it("原频谱开关关闭时，音乐律动在本机播放的舞台/沉浸/莱茵均独立驱动单一频谱通道，切曲库/暂停/隐藏即释放且不改用户开关", async () => {
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "fixed",
      fixedId: "11",
      strength: "standard",
      materialMotion: "reactive",
    });
    await playerActions.hydrateNative(NATIVE_QUEUE, NATIVE_PLAYER_PLAYING);

    const user = userEvent.setup();
    const { container } = render(<App />);

    // 1. Normal Stage: bar spectrum OFF (active=false), reactive material ON (reactiveMaterialActive=true)
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });
    expect(settingsMock.setLiveSpectrum).not.toHaveBeenCalled();

    // 2. Enter Immersive Lyrics: still drives reactive material live spectrum!
    await user.keyboard("l");
    await waitFor(() => expect(container.querySelector(".immersive-lyrics")).toBeInTheDocument());
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });
    expect(container.querySelector(".album-material-layer--immersive")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );

    // 3. Return to Stage then switch to Library: material unmounts -> releases spectrum demand
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "曲库" }));
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: false });
    });

    // 4. Return to Stage -> resumes reactive demand; then pause -> releases demand
    await user.click(screen.getByRole("button", { name: "返回舞台" }));
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });

    await act(async () => {
      await playerActions.hydrateNative(NATIVE_QUEUE, NATIVE_PLAYER_PAUSED);
    });
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: false });
    });

    // 5. Resume playing -> hide window -> releases demand; restore -> resumes
    await act(async () => {
      await playerActions.hydrateNative(NATIVE_QUEUE, NATIVE_PLAYER_PLAYING);
    });
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });

    act(() => windowLifecycleMock.publish?.(false));
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: false });
    });

    act(() => windowLifecycleMock.publish?.(true));
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });

    // 6. Switch to Rhine Mode -> drives reactive material live spectrum too!
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitemradio", { name: "莱茵" }));
    await waitFor(() => expect(container.querySelector(".rhine-mode")).toBeInTheDocument(), {
      timeout: 5_000,
    });
    expect(container.querySelector(".album-material-layer--rhine")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );
    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });

    // Never mutated user's liveSpectrumEnabled toggle
    expect(settingsMock.setLiveSpectrum).not.toHaveBeenCalled();
  }, 40_000);

  it("色彩实验室在真实本机播放中使用真实频谱（不伪造节拍），游戏模式即时回退静态且释放频谱，迷你模式完全隔离", async () => {
    await playerActions.hydrateNative(NATIVE_QUEUE, NATIVE_PLAYER_PLAYING);

    const user = userEvent.setup();
    const { container } = render(<App />);

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const lab = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab).getByRole("radio", { name: "自选" }));
    await user.click(within(lab).getByRole("button", { name: /11，低潮/ }));
    await user.click(within(lab).getByRole("radio", { name: "音乐律动" }));

    // Real native playback in Color Lab preview uses live spectrum, never simulated beat
    const livePreviewLayer = lab.querySelector(
      ".color-lab-material-plate--entering .album-material-layer--stage",
    );
    expect(livePreviewLayer).toHaveAttribute("data-material-signal", "live");
    expect(within(lab).queryByText("模拟节拍预览 · 86 BPM")).not.toBeInTheDocument();

    await waitFor(() => {
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: true });
    });

    // Apply and close Color Lab -> stage runs live reactive material
    await user.click(within(lab).getByRole("button", { name: "应用" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument(),
    );
    expect(container.querySelector(".album-material-layer--stage")).toHaveAttribute(
      "data-material-motion",
      "reactive",
    );

    // Enabling Game Mode forces static SVG and releases spectrum demand immediately
    act(() => {
      publishGameModeEnabled(true);
    });
    await waitFor(() => {
      expect(container.querySelector(".album-material-layer--stage")).toHaveAttribute(
        "data-material-motion",
        "static",
      );
      const last = spectrumBridgeMock.calls[spectrumBridgeMock.calls.length - 1];
      expect(last).toEqual({ active: false, reactiveMaterialActive: false });
    });

    // Terminal Mini Mode stays isolated with zero material layers
    cleanup();
    const mini = render(<TerminalMiniMode onExit={vi.fn()} />);
    expect(mini.container.querySelector(".album-material-layer")).toBeNull();
  }, 40_000);
});
