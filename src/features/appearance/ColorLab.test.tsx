import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { getCurrentTrack, playerActions, resetPlayerFixture } from "../player/playerStore";
import { DEFAULT_PALETTE, type CoverAnalysisState } from "../stage/coverPalette";
import { AppearanceContext, type AppearanceContextValue } from "./AppearanceContext";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE_PREFERENCES } from "./appearancePreferences";
import { ColorLab } from "./ColorLab";
import { resolveAppearance } from "./resolveAppearance";
import type { AppearanceV1 } from "./types";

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

describe("色彩实验室 Color Lab 交互与边界", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    resetPlayerFixture();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("完整渲染 20 张带编号、中文名、五阶渐变与独立纹理的色卡，悬停临时预览并移开恢复，点击从智能切换自选", async () => {
    const user = userEvent.setup();
    const ctx = buildContext({
      committed: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "smart", strength: "standard" },
      coverAnalysis: {
        kind: "image",
        analysis: {
          source: "image",
          key: "tide-cover",
          primaryRaw: [50, 109, 121],
          accentRaw: [147, 191, 180],
          averageRgb: [72, 127, 133],
          tone: "dark",
          primaryCoverage: 0.6,
          accentCoverage: 0.25,
        },
      },
    });
    const { container } = render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    const cards = container.querySelectorAll(".color-lab-card");
    expect(cards).toHaveLength(20);
    expect(container.querySelectorAll(".color-lab-card__grain")).toHaveLength(20);

    // Smart mode marks matched card 11 低潮
    const card11 = container.querySelector<HTMLButtonElement>('[data-preset-id="11"]')!;
    expect(card11).toHaveAttribute("data-smart-match", "true");
    expect(card11).toHaveTextContent("11");
    expect(card11).toHaveTextContent("低潮");

    const specimen = screen.getByLabelText("当前主题信息");
    expect(specimen).toHaveTextContent("低潮");

    // Hover 04 京都暮色 -> temporary preview, no persistence, keeps smart badge on 11
    const card04 = container.querySelector<HTMLButtonElement>('[data-preset-id="04"]')!;
    fireEvent.pointerEnter(card04);
    expect(specimen).toHaveTextContent("京都暮色");
    expect(specimen).toHaveTextContent("悬停预览");
    expect(screen.queryByText("应用后将固定配色")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("悬停预览 · 04 京都暮色");
    expect(card11).toHaveAttribute("data-smart-match", "true");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();
    expect(ctx.commitAppearance).not.toHaveBeenCalled();

    // Pointer leave restores previous smart draft (11 低潮)
    fireEvent.pointerLeave(card04);
    expect(specimen).toHaveTextContent("低潮");
    expect(specimen).not.toHaveTextContent("悬停预览");

    // Clicking card 04 from smart mode transitions naturally to fixed mode
    await user.click(card04);
    expect(screen.getByText("应用后将固定配色")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "自选" })).toBeChecked();
    expect(card04).toHaveAttribute("aria-pressed", "true");
    expect(card11).not.toHaveAttribute("data-smart-match");
  });

  it("固定智能结果只保存原卡编号，清除先前自选的旧版五色快照", async () => {
    const user = userEvent.setup();
    const ctx = buildContext({
      committed: {
        ...DEFAULT_APPEARANCE_PREFERENCES, mode: "smart",
        frozenStops: ["#000000", "#111111", "#222222", "#333333", "#444444"],
      },
      coverAnalysis: {
        kind: "image",
        analysis: {
          source: "image", key: "green", primaryRaw: [129, 188, 61], accentRaw: [129, 188, 61],
          averageRgb: [92, 127, 55], tone: "dark", primaryCoverage: 0.6, accentCoverage: 0.25,
        },
      },
    });
    render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );
    const swatches = screen.getByLabelText("五阶色标");
    const colors = swatches.textContent;
    await user.click(screen.getByRole("button", { name: "固定这套配色" }));
    expect(screen.getByRole("radio", { name: "自选" })).toBeChecked();
    expect(swatches.textContent).toBe(colors);
    await user.click(screen.getByRole("button", { name: "应用" }));
    const saved = vi.mocked(ctx.commitAppearance).mock.calls[0]![0];
    expect(saved.fixedId).toBe(ctx.resolved.resolvedPreset!.id);
    expect(saved.frozenStops).toBeUndefined();
  });

  it("真实切歌时智能模式响应新封面并保留未应用的草稿参数", async () => {
    const user = userEvent.setup();
    const tideAnalysis: CoverAnalysisState = {
      kind: "image",
      analysis: {
        source: "image",
        key: "tide",
        primaryRaw: [50, 109, 121],
        accentRaw: [147, 191, 180],
        averageRgb: [72, 127, 133],
        tone: "dark",
        primaryCoverage: 0.6,
        accentCoverage: 0.25,
      },
    };
    const duskAnalysis: CoverAnalysisState = {
      kind: "image",
      analysis: {
        source: "image",
        key: "dusk",
        primaryRaw: [27, 57, 104],
        accentRaw: [239, 152, 91],
        averageRgb: [117, 111, 123],
        tone: "dark",
        primaryCoverage: 0.6,
        accentCoverage: 0.25,
      },
    };

    const view = render(
      <AppearanceContext.Provider value={buildContext({ coverAnalysis: tideAnalysis })}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await user.click(screen.getByRole("radio", { name: "智能" }));
    await user.click(screen.getByRole("radio", { name: "明显" }));
    await user.selectOptions(screen.getByLabelText("标准舞台歌词笔触"), "wash");
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("低潮");

    // Simulate real track cover changing while Color Lab stays open
    view.rerender(
      <AppearanceContext.Provider value={buildContext({ coverAnalysis: duskAnalysis })}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");
    expect(screen.getByRole("radio", { name: "明显" })).toBeChecked();
    expect(screen.getByLabelText("标准舞台歌词笔触")).toHaveValue("wash");
  });

  it("按住对比原效果支持指针与键盘释放，且在 pointerLeave / pointerCancel / blur 时可靠退出", async () => {
    const user = userEvent.setup();
    const ctx = buildContext({
      committed: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "11" },
    });
    render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: /04，京都暮色/ }));
    const specimen = screen.getByLabelText("当前主题信息");
    expect(specimen).toHaveTextContent("京都暮色");

    const compareBtn = screen.getByRole("button", { name: "按住对比原效果" });

    // Pointer hold & leave
    fireEvent.pointerDown(compareBtn, { button: 0 });
    expect(compareBtn).toHaveAttribute("aria-pressed", "true");
    expect(specimen).toHaveTextContent("低潮");
    expect(screen.getByRole("status")).toHaveTextContent("对比原效果");

    fireEvent.pointerLeave(compareBtn);
    expect(compareBtn).toHaveAttribute("aria-pressed", "false");
    expect(specimen).toHaveTextContent("京都暮色");

    // Pointer hold & window blur
    fireEvent.pointerDown(compareBtn, { button: 0 });
    expect(specimen).toHaveTextContent("低潮");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(compareBtn).toHaveAttribute("aria-pressed", "false");
    expect(specimen).toHaveTextContent("京都暮色");

    // Pointer hold & pointerCancel
    fireEvent.pointerDown(compareBtn, { button: 0 });
    expect(specimen).toHaveTextContent("低潮");
    fireEvent.pointerCancel(compareBtn);
    expect(compareBtn).toHaveAttribute("aria-pressed", "false");
    expect(specimen).toHaveTextContent("京都暮色");

    // Keyboard Space hold & release
    fireEvent.keyDown(compareBtn, { key: " " });
    expect(specimen).toHaveTextContent("低潮");
    fireEvent.keyUp(compareBtn, { key: " " });
    expect(specimen).toHaveTextContent("京都暮色");
  });

  it("全尺寸预览支持按钮与 F 快捷键切换，Escape 优先退出全尺寸再关闭实验室", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { container } = render(
      <AppearanceContext.Provider value={buildContext()}>
        <ColorLab windowRenderable windowFocused onClose={onClose} />
      </AppearanceContext.Provider>,
    );

    const lab = container.querySelector<HTMLElement>("#color-lab-editor")!;
    const expandBtn = screen.getByRole("button", { name: "展开全尺寸预览" });

    await user.click(expandBtn);
    expect(lab).toHaveAttribute("data-full-preview", "true");
    expect(container.querySelector(".color-lab__inspector")).toHaveAttribute("inert");
    expect(container.querySelector(".color-lab__shelf")).toHaveAttribute("inert");

    // First Escape exits full-size preview without closing Color Lab
    await user.keyboard("{Escape}");
    expect(lab).not.toHaveAttribute("data-full-preview");
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "展开全尺寸预览" })).toHaveFocus());

    // F key toggles full-size preview on and off
    await user.keyboard("f");
    expect(lab).toHaveAttribute("data-full-preview", "true");
    await user.keyboard("{Escape}");
    expect(lab).not.toHaveAttribute("data-full-preview");

    // Second Escape closes Color Lab
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("三种舞台预览保留同一草稿且每次仅挂载一个 ScrollingLyrics，不改变实际界面模式", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <AppearanceContext.Provider value={buildContext()}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: /04，京都暮色/ }));
    expect(container.querySelectorAll(".color-lab .lyrics-scroll")).toHaveLength(1);
    expect(container.querySelector('.color-lab-scene[data-scene="stage"]')).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "沉浸歌词" }));
    expect(container.querySelectorAll(".color-lab .lyrics-scroll")).toHaveLength(1);
    expect(container.querySelector('.color-lab-scene[data-scene="immersive"]')).toBeInTheDocument();
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");

    await user.click(screen.getByRole("button", { name: "莱茵模式" }));
    expect(container.querySelectorAll(".color-lab .lyrics-scroll")).toHaveLength(1);
    expect(container.querySelector('.color-lab-scene[data-scene="rhine"]')).toBeInTheDocument();
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");
    expect(screen.getByText(/莱茵模式始终保留浅色档案纸面/)).toBeInTheDocument();
  });

  it("无歌曲时自动展示示例专辑并可切换与拖动进度，不影响真实播放器", async () => {
    const user = userEvent.setup();
    act(() => {
      playerActions.clearQueue();
    });
    expect(getCurrentTrack()).toBeNull();

    render(
      <AppearanceContext.Provider value={buildContext()}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await user.click(screen.getByRole("radio", { name: "智能" }));
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("低潮");

    // Next sample: 电车向晚 -> smart match 04 京都暮色
    await user.click(screen.getByRole("button", { name: "下一张示例专辑" }));
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");

    // Scrub sample progress slider without touching real player
    const slider = screen.getByLabelText("示例歌词进度");
    fireEvent.change(slider, { target: { value: "82000" } });
    expect(slider).toHaveValue("82000");
    expect(getCurrentTrack()).toBeNull();
  });

  it("无封面曲目在智能模式下显示备用配色，无歌词曲目显示暂无歌词", async () => {
    const user = userEvent.setup();
    act(() => {
      playerActions.applyAuthoritativeSession({
        requestedQuality: "flac",
        mode: "sequence",
        queue: {
          generation: 2,
          selectedIndex: 0,
          items: [{ id: "no-cover-no-lyrics", title: "纯音乐测试", artist: "匿名", album: "测试", durationMs: 120_000 }],
        },
        player: {
          state: "paused",
          generation: 2,
          currentTrack: { id: "no-cover-no-lyrics", title: "纯音乐测试", artist: "匿名" },
          positionMs: 10_000,
          durationMs: 120_000,
          volume: 0.5,
          muted: false,
          failure: null,
        },
      });
    });

    const ctx = buildContext({
      coverAnalysis: { kind: "fallback", reason: "no-cover", fallbackAccent: "#667788" },
    });
    render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await user.click(screen.getByRole("radio", { name: "智能" }));
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("使用备用配色");
    expect(screen.getByText("暂无歌词")).toBeInTheDocument();
  });

  it("支持色卡网格方向键 / Home / End 导航，打开期间隔离背景全局快捷键", async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const lab = screen.getByRole("region", { name: "色彩实验室" });
    const card01 = container.querySelector<HTMLButtonElement>('[data-preset-id="01"]')!;
    card01.focus();
    await user.keyboard("{ArrowRight}");
    expect(container.querySelector('[data-preset-id="02"]')).toHaveFocus();
    await user.keyboard("{End}");
    expect(container.querySelector('[data-preset-id="20"]')).toHaveFocus();
    await user.keyboard("{Home}");
    expect(card01).toHaveFocus();

    // Pressing q/l/ArrowRight while Color Lab is open must not open queue or immersive lyrics behind it
    await user.keyboard("q");
    expect(screen.queryByRole("dialog", { name: "播放队列" })).not.toBeInTheDocument();
    await user.keyboard("l");
    expect(container.querySelector(".immersive-lyrics")).toBeNull();
    expect(within(lab).getByRole("heading", { name: "色彩实验室" })).toBeInTheDocument();
  });
});
