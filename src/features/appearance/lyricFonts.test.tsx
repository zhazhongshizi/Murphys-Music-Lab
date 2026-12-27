import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import {
  clearSystemFontsCache,
  CUSTOM_FONT_BYTES_COMMAND,
  CUSTOM_FONTS_LIST_COMMAND,
  loadCustomFonts,
  loadSystemFonts,
  WINDOWS_FALLBACK_FONTS,
} from "../../backend/systemFontsAdapter";
import { clearLoadedCustomFonts, ensureCommittedCustomFontsLoaded, ensureCustomFontLoaded, unloadCustomFont } from "./customFontLoader";
import { publishGameModeEnabled } from "../player/gameModeState";
import { playerActions, resetPlayerFixture } from "../player/playerStore";
import type { LyricLine } from "../player/fixtures";
import { DEFAULT_PALETTE } from "../stage/coverPalette";
import { ScrollingLyrics } from "../stage/ScrollingLyrics";
import { TapeDeck } from "../rhine/TapeDeck";
import { AppearanceContext, type AppearanceContextValue } from "./AppearanceContext";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  parseAppearancePreferences,
  writeAppearancePreferences,
} from "./appearancePreferences";
import { ColorLab } from "./ColorLab";
import {
  buildLyricFontStack,
  DEFAULT_LYRIC_FONT_PREFERENCES,
  findMissingLyricFonts,
  getLyricFonts,
  parseLyricFontPreferences,
  resolveLyricFontStyle,
  sanitizeFontFamilyName,
  searchSystemFonts,
} from "./lyricFonts";
import * as resolveAppearanceModule from "./resolveAppearance";
import type { AppearanceV1 } from "./types";

const MULTILINGUAL_LYRICS: readonly LyricLine[] = [
  {
    atMs: 0,
    endMs: 12_000,
    original: "夜風を吸い込んで We walk beneath the lantern lights along the quiet riverside promenade",
    translation: "深吸一口夜风，我们沿着安静河岸的灯火缓缓同行",
    romanized: "yokaze wo suikonde we walk beneath the lantern lights",
    words: [
      { text: "夜風を", atMs: 0, durationMs: 1_500 },
      { text: "吸い込んで", atMs: 1_500, durationMs: 2_000 },
      { text: " ", atMs: 3_500, durationMs: 100 },
      { text: "We ", atMs: 3_600, durationMs: 900 },
      { text: "walk ", atMs: 4_500, durationMs: 1_200 },
      { text: "beneath ", atMs: 5_700, durationMs: 1_500 },
      { text: "the ", atMs: 7_200, durationMs: 600 },
      { text: "lantern ", atMs: 7_800, durationMs: 1_800 },
      { text: "lights", atMs: 9_600, durationMs: 2_400 },
    ],
  },
  {
    atMs: 12_500,
    endMs: 24_000,
    original: "微风吹过窗口，把未寄出的晚霞折成一枚书签",
    translation: "A gentle breeze drifts through the window and folds dusk into a bookmark",
    romanized: "wēi fēng chuī guò chuāng kǒu",
  },
];

function buildContext(overrides: Partial<AppearanceContextValue> = {}): AppearanceContextValue {
  const committed: AppearanceV1 = overrides.committed ?? DEFAULT_APPEARANCE_PREFERENCES;
  const resolved =
    overrides.resolved ??
    resolveAppearanceModule.resolveAppearance({
      preferences: committed,
      nativePalette: overrides.nativePalette ?? DEFAULT_PALETTE,
      coverAnalysis: overrides.coverAnalysis ?? { kind: "empty" },
      view: "stage",
      uiMode: "normal",
      immersiveTheme: overrides.immersiveTheme ?? "light",
      hasTrack: true,
      glowIntensity: "standard",
      lyricMotionEnabled: true,
      stageWordSweepEnabled: true,
      gameModeActive: false,
      reducedMotion: false,
      forcedColors: false,
    });
  const fonts = resolveLyricFontStyle(getLyricFonts(committed));
  return {
    committed,
    resolved,
    nativePalette: DEFAULT_PALETTE,
    coverAnalysis: { kind: "empty" },
    glowIntensity: "standard",
    immersiveTheme: "light",
    lyricMotionEnabled: true,
    stageWordSweepEnabled: true,
    gameModeActive: false,
    reducedMotion: false,
    forcedColors: false,
    lyricFontStyle: fonts.style,
    lyricFontKey: fonts.fontKey,
    commitAppearance: vi.fn(() => ({ ok: true })),
    retryPersistAppearance: vi.fn(() => ({ ok: true })),
    ...overrides,
  };
}

describe("自定义歌词字体：模型、安全、搜索与回退", () => {
  it("拒绝控制字符、CSS 注入字符、竖排 @ 字体与保留关键字", () => {
    expect(sanitizeFontFamilyName("@Microsoft YaHei")).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi; color: red")).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi} body{display:none")).toBeNull();
    expect(sanitizeFontFamilyName('KaiTi"')).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi'")).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi<script>")).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi\\20")).toBeNull();
    expect(sanitizeFontFamilyName("KaiTi\nSimSun")).toBeNull();
    expect(sanitizeFontFamilyName("inherit")).toBeNull();
    expect(sanitizeFontFamilyName("initial")).toBeNull();
    expect(sanitizeFontFamilyName("none")).toBeNull();
    expect(sanitizeFontFamilyName("A".repeat(129))).toBeNull();
    expect(sanitizeFontFamilyName("  KaiTi  ")).toBe("KaiTi");

    const stack = buildLyricFontStack("KaiTi");
    expect(stack.startsWith('"KaiTi", ')).toBe(true);
    expect(stack).toContain("Microsoft YaHei UI");
    expect(stack).toContain("Yu Gothic UI");
    expect(stack).toContain("Malgun Gothic");
  });

  it("兼容旧版 qqmusic_appearance_v1 数据并独立恢复局部非法字体字段", () => {
    const legacy = parseAppearancePreferences({
      version: 1,
      mode: "fixed",
      fixedId: "04",
      stageTone: "dark",
      material: "digits",
      strength: "standard",
      lyricSource: "theme",
      lyricId: "11",
      stageStroke: "line",
      immersiveStroke: "wash",
    });
    expect(legacy.mode).toBe("fixed");
    expect(legacy.fixedId).toBe("04");
    expect(legacy.lyricFonts).toBeUndefined();
    expect(getLyricFonts(legacy)).toEqual(DEFAULT_LYRIC_FONT_PREFERENCES);

    const partial = parseLyricFontPreferences({
      original: "KaiTi",
      translation: { mode: "custom", family: "bad;injection" },
      romanized: { mode: "follow" },
    });
    expect(partial).toEqual({
      original: "KaiTi",
      translation: { mode: "default" },
      romanized: { mode: "follow" },
    });

    // When original is default, romanized follow uses body font instead of staying monospace
    const followVars = resolveLyricFontStyle({
      original: null,
      translation: { mode: "follow" },
      romanized: { mode: "follow" },
    }).style as Record<string, string>;
    expect(followVars["--lyric-font-original"]).toBeUndefined();
    expect(followVars["--lyric-font-translation"]).toBeUndefined();
    expect(followVars["--lyric-font-romanized"]).toContain("--font-body");
  });

  it("支持中英文字体名搜索与缺失字体检测", () => {
    const byZh = searchSystemFonts(WINDOWS_FALLBACK_FONTS, "楷体");
    expect(byZh[0]?.family).toBe("KaiTi");

    const byEn = searchSystemFonts(WINDOWS_FALLBACK_FONTS, "yahei ui");
    expect(byEn[0]?.family).toBe("Microsoft YaHei UI");

    const missing = findMissingLyricFonts(
      {
        original: "RemovedCustomFont",
        translation: { mode: "custom", family: "KaiTi" },
        romanized: { mode: "default" },
      },
      WINDOWS_FALLBACK_FONTS,
    );
    expect(missing).toEqual([
      { slot: "original", label: "原文", family: "RemovedCustomFont" },
    ]);
  });
});

describe("自定义歌词字体：Color Lab 与 App 生命周期、解耦与隔离", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    clearSystemFontsCache();
    resetPlayerFixture();
    publishGameModeEnabled(false);
    localStorage.clear();
  });

  afterEach(() => {
    publishGameModeEnabled(false);
    cleanup();
    localStorage.clear();
    clearSystemFontsCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("切换歌词字体不触发 resolveAppearance 重算或重新匹配封面，切色卡也不丢字体", async () => {
    const user = userEvent.setup();
    const resolveSpy = vi.spyOn(resolveAppearanceModule, "resolveAppearance");
    const ctx = buildContext({
      committed: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "04" },
    });
    const { container } = render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector(".color-lab-font-trigger")).toBeInTheDocument());
    resolveSpy.mockClear();

    await user.click(screen.getByRole("button", { name: /原文字体：跟随默认/ }));
    const search = screen.getByLabelText("搜索原文字体");
    await user.type(search, "楷体");
    await user.click(screen.getByRole("option", { name: /楷体/ }));

    expect(resolveSpy).not.toHaveBeenCalled();
    const previewLyrics = container.querySelector<HTMLElement>(".color-lab .lyrics-scroll")!;
    expect(previewLyrics).toHaveAttribute("data-lyric-font", "custom");
    expect(previewLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');

    // Switch color preset card -> custom font must remain intact
    await user.click(screen.getByRole("button", { name: /11，低潮/ }));
    expect(previewLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
  });

  it("完整验证即时预览、应用持久化、取消/Esc 优先级、按住对比还原字体、单独恢复默认与重新打开", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(<App />);

    const initialStageLyrics = container.querySelector<HTMLElement>(".stage .lyrics-scroll")!;
    expect(initialStageLyrics).not.toHaveAttribute("data-lyric-font");

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));

    const lab = screen.getByRole("region", { name: "色彩实验室" });

    // Pick KaiTi and expand sub-fonts to follow original for romanized
    await user.click(within(lab).getByRole("button", { name: /原文字体：跟随默认/ }));
    const popover = screen.getByRole("dialog", { name: "选择原文字体" });
    await user.type(within(popover).getByLabelText("搜索原文字体"), "楷体");
    await user.click(within(popover).getByRole("option", { name: /楷体/ }));

    // Draft previews in Color Lab without mutating root stage or localStorage
    const labLyrics = lab.querySelector<HTMLElement>(".lyrics-scroll")!;
    expect(labLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();

    // Open picker and press Escape -> closes ONLY picker first
    await user.click(within(lab).getByRole("button", { name: /原文字体：楷体/ }));
    expect(screen.getByRole("dialog", { name: "选择原文字体" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "选择原文字体" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "色彩实验室" })).toBeInTheDocument();

    // Cancel discards font draft
    await user.click(within(lab).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBeNull();

    // Reopen, choose 04 京都暮色 + KaiTi + romanized follow -> Apply
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const lab2 = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab2).getByRole("button", { name: /04，京都暮色/ }));
    await user.click(within(lab2).getByRole("button", { name: /原文字体：跟随默认/ }));
    await user.type(screen.getByLabelText("搜索原文字体"), "KaiTi");
    await user.click(screen.getByRole("option", { name: /楷体/ }));
    await user.click(within(lab2).getByRole("button", { name: /译文与罗马音/ }));
    const romanGroup = within(lab2).getByRole("group", { name: "罗马音" });
    await user.click(within(romanGroup).getByRole("radio", { name: "跟随原文" }));

    // Full-size preview retains custom font
    await user.click(within(lab2).getByRole("button", { name: "展开全尺寸预览" }));
    expect(lab2).toHaveAttribute("data-full-preview", "true");
    expect(lab2.querySelector<HTMLElement>(".lyrics-scroll")!.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
    await user.keyboard("{Escape}");
    expect(lab2).not.toHaveAttribute("data-full-preview");

    await user.click(within(lab2).getByRole("button", { name: "应用" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "色彩实验室" })).not.toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!).lyricFonts).toMatchObject({
      original: "KaiTi",
      romanized: { mode: "follow" },
    });

    // Close settings briefly to inspect applied stage lyrics DOM directly
    await user.click(screen.getByRole("button", { name: "关闭设置" }));
    const stageLyrics = container.querySelector<HTMLElement>(".stage .lyrics-scroll")!;
    expect(stageLyrics).toHaveAttribute("data-lyric-font", "custom");
    expect(stageLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
    expect(stageLyrics.style.getPropertyValue("--lyric-font-romanized")).toContain('"KaiTi"');

    // Reopen settings -> Color Lab -> hold-to-compare restores BOTH saved theme AND saved font
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitem", { name: /色彩与材质/ }));
    const lab3 = screen.getByRole("region", { name: "色彩实验室" });
    await user.click(within(lab3).getByRole("button", { name: /原文字体：楷体/ }));
    await user.type(screen.getByLabelText("搜索原文字体"), "Georgia");
    await user.click(screen.getByRole("option", { name: /Georgia/ }));
    const lab3Lyrics = lab3.querySelector<HTMLElement>(".lyrics-scroll")!;
    expect(lab3Lyrics.style.getPropertyValue("--lyric-font-original")).toContain('"Georgia"');

    const compareBtn = within(lab3).getByRole("button", { name: "按住对比原效果" });
    fireEvent.pointerDown(compareBtn, { button: 0 });
    expect(lab3Lyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
    fireEvent.pointerUp(compareBtn);
    expect(lab3Lyrics.style.getPropertyValue("--lyric-font-original")).toContain('"Georgia"');

    // Independent reset resets ONLY fonts while keeping fixed color card 04
    await user.click(within(lab3).getByRole("button", { name: "恢复默认字体" }));
    expect(lab3Lyrics).not.toHaveAttribute("data-lyric-font");
    expect(within(lab3).getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");

    // Cancel leaves KaiTi persisted; remount restores KaiTi
    await user.click(within(lab3).getByRole("button", { name: "取消" }));
    unmount();
    const remounted = render(<App />);
    const remountedLyrics = remounted.container.querySelector<HTMLElement>(".stage .lyrics-scroll")!;
    expect(remountedLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"KaiTi"');
    expect(remounted.container.querySelector<HTMLElement>(".stage h1")).not.toHaveStyle({
      fontFamily: expect.stringContaining("KaiTi"),
    });
  }, 45_000);

  it("缺失字体显示明确回退提示，且莱茵单行 DeckLyric 应用原文与译文字体", async () => {
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      lyricFonts: {
        original: "UninstalledFontXYZ",
        translation: { mode: "custom", family: "KaiTi" },
        romanized: { mode: "default" },
      },
    });

    const ctx = buildContext({
      committed: {
        ...DEFAULT_APPEARANCE_PREFERENCES,
        lyricFonts: {
          original: "UninstalledFontXYZ",
          translation: { mode: "custom", family: "KaiTi" },
          romanized: { mode: "default" },
        },
      },
    });

    render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/未检测到字体：原文（UninstalledFontXYZ）/)).toBeInTheDocument();
    });
    expect(screen.getByText("未安装")).toBeInTheDocument();

    // Check browser fallback mode returns WINDOWS_FALLBACK_FONTS without throwing
    const fallbackResult = await loadSystemFonts({ refresh: true });
    expect(fallbackResult.source).toBe("fallback");
    expect(fallbackResult.fonts.length).toBeGreaterThan(10);

    // Check Rhine single-line DeckLyric receives font CSS vars
    cleanup();
    act(() => {
      playerActions.applyAuthoritativeSession({
        requestedQuality: "flac",
        mode: "sequence",
        queue: {
          generation: 1,
          selectedIndex: 0,
          items: [{ id: "rhine-lyric-track", title: "测试曲目", artist: "测试歌手", album: "测试专辑", durationMs: 30_000 }],
        },
        player: {
          state: "paused",
          generation: 1,
          currentTrack: { id: "rhine-lyric-track", title: "测试曲目", artist: "测试歌手" },
          positionMs: 2_000,
          durationMs: 30_000,
          volume: 0.5,
          muted: false,
          failure: null,
        },
      });
      playerActions.applyTimedLyrics(
        "rhine-lyric-track",
        1,
        MULTILINGUAL_LYRICS.map((line) => ({
          atMs: line.atMs,
          endMs: line.endMs,
          original: line.original,
          words: line.words,
          translation: line.translation,
          romanization: line.romanized,
        })),
      );
    });

    const rhine = render(
      <AppearanceContext.Provider value={ctx}>
        <TapeDeck onBack={vi.fn()} onLyrics={vi.fn()} onQueue={vi.fn()} />
      </AppearanceContext.Provider>,
    );
    const deckLyric = rhine.container.querySelector<HTMLElement>(".rhine-deck-lyric")!;
    expect(deckLyric).toHaveAttribute("data-lyric-font", "custom");
    expect(deckLyric.style.getPropertyValue("--lyric-font-original")).toContain('"UninstalledFontXYZ"');
    expect(deckLyric.style.getPropertyValue("--lyric-font-translation")).toContain('"KaiTi"');
  });
});

describe("ScrollingLyrics 字体切换、多语种换行、测量失效与扫光稳定性", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("在播放中与暂停时切换字体都会失效旧测量并重算 --wipe-x，不触发 onSeek 或“回到当前”", async () => {
    let mockedWidth = 40;
    const widthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("lyrics-word")) return mockedWidth;
      return 400;
    });
    const scrollToMock = vi.fn();
    Element.prototype.scrollTo = scrollToMock;

    let readyResolve: (() => void) | null = null;
    const fontListeners = new Set<() => void>();
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        ready: new Promise<void>((resolve) => { readyResolve = resolve; }),
        addEventListener: (_type: string, cb: () => void) => fontListeners.add(cb),
        removeEventListener: (_type: string, cb: () => void) => fontListeners.delete(cb),
      },
    });

    const onSeek = vi.fn();
    act(() => {
      playerActions.applyAuthoritativeSession({
        requestedQuality: "flac",
        mode: "sequence",
        queue: {
          generation: 1,
          selectedIndex: 0,
          items: [{ id: "multi-1", title: "多语种测试", artist: "测试", album: "测试", durationMs: 24_000 }],
        },
        player: {
          state: "playing",
          generation: 1,
          currentTrack: { id: "multi-1", title: "多语种测试", artist: "测试" },
          positionMs: 4_800,
          durationMs: 24_000,
          volume: 0.5,
          muted: false,
          failure: null,
        },
      });
    });

    const kaiti = resolveLyricFontStyle({
      original: "KaiTi",
      translation: { mode: "default" },
      romanized: { mode: "default" },
    });
    const georgia = resolveLyricFontStyle({
      original: "Georgia",
      translation: { mode: "default" },
      romanized: { mode: "default" },
    });

    // Playing state with explicit word-sweep stroke
    const view = render(
      <ScrollingLyrics
        lyrics={MULTILINGUAL_LYRICS}
        activeIndex={0}
        positionMs={4_800}
        onSeek={onSeek}
        stroke="sweep"
        wordMotionEnabled
        allowLineMotion
        playbackActive
        lyricFontStyle={kaiti.style}
        lyricFontKey={kaiti.fontKey}
      />,
    );

    const singingBefore = Array.from(view.container.querySelectorAll<HTMLElement>('.lyrics-word[data-word-state="singing"]'));
    expect(singingBefore.length).toBeGreaterThan(0);
    const wipeBefore = singingBefore.map((el) => el.style.getPropertyValue("--wipe-x"));

    // Switch font while playing -> word widths change dramatically
    mockedWidth = 96;
    view.rerender(
      <ScrollingLyrics
        lyrics={MULTILINGUAL_LYRICS}
        activeIndex={0}
        positionMs={4_800}
        onSeek={onSeek}
        stroke="sweep"
        wordMotionEnabled
        allowLineMotion
        playbackActive
        lyricFontStyle={georgia.style}
        lyricFontKey={georgia.fontKey}
      />,
    );

    const singingAfter = Array.from(view.container.querySelectorAll<HTMLElement>('.lyrics-word[data-word-state="singing"]'));
    expect(singingAfter.length).toBeGreaterThan(0);
    const wipeAfter = singingAfter.map((el) => el.style.getPropertyValue("--wipe-x"));
    expect(wipeAfter).not.toEqual(wipeBefore);
    expect(onSeek).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "回到当前" })).not.toBeInTheDocument();

    // Switch font again while paused & resolve document.fonts.ready
    mockedWidth = 132;
    view.rerender(
      <ScrollingLyrics
        lyrics={MULTILINGUAL_LYRICS}
        activeIndex={0}
        positionMs={4_800}
        onSeek={onSeek}
        stroke="wash"
        wordMotionEnabled
        allowLineMotion
        playbackActive={false}
        lyricFontStyle={kaiti.style}
        lyricFontKey={kaiti.fontKey}
      />,
    );

    await act(async () => {
      readyResolve?.();
      for (const cb of fontListeners) cb();
      await Promise.resolve();
    });

    const washAfterLoad = Array.from(view.container.querySelectorAll<HTMLElement>('.lyrics-word[data-word-state="singing"]'));
    expect(washAfterLoad.length).toBeGreaterThan(0);
    expect(view.container.querySelector(".lyrics-scroll__line--active")).toHaveAttribute("data-line-stroke", "wash");
    expect(onSeek).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "回到当前" })).not.toBeInTheDocument();

    // Game mode (wordMotionEnabled=false) falls back cleanly to static gradient line
    view.rerender(
      <ScrollingLyrics
        lyrics={MULTILINGUAL_LYRICS}
        activeIndex={0}
        positionMs={4_800}
        onSeek={onSeek}
        stroke="wash"
        wordMotionEnabled={false}
        allowLineMotion={false}
        playbackActive={false}
        lyricFontStyle={georgia.style}
        lyricFontKey={georgia.fontKey}
      />,
    );
    expect(view.container.querySelector(".lyrics-scroll__line--active")).toHaveAttribute("data-line-stroke", "line");
    expect(view.container.querySelectorAll(".lyrics-word")).toHaveLength(0);

    widthSpy.mockRestore();
  });
});

function buildSyntheticTtfBytes(enName: string, zhName: string, weight = 400): Uint8Array<ArrayBuffer> {
  const encodeUtf16Be = (str: string) => {
    const out: number[] = [];
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      out.push((code >> 8) & 0xff, code & 0xff);
    }
    return out;
  };
  const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
  const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

  const enBytes = encodeUtf16Be(enName);
  const zhBytes = encodeUtf16Be(zhName);
  const nameTable = [
    ...u16(0),
    ...u16(2),
    ...u16(6 + 2 * 12),
    // en-US nameId 16
    ...u16(3), ...u16(1), ...u16(0x0409), ...u16(16), ...u16(enBytes.length), ...u16(0),
    // zh-CN nameId 16
    ...u16(3), ...u16(1), ...u16(0x0804), ...u16(16), ...u16(zhBytes.length), ...u16(enBytes.length),
    ...enBytes,
    ...zhBytes,
  ];
  const os2 = new Array<number>(64).fill(0);
  os2[4] = (weight >> 8) & 0xff;
  os2[5] = weight & 0xff;

  const nameOffset = 12 + 2 * 16;
  const os2Offset = nameOffset + nameTable.length;
  return new Uint8Array([
    0x00, 0x01, 0x00, 0x00,
    ...u16(2),
    0, 0, 0, 0, 0, 0,
    0x4f, 0x53, 0x2f, 0x32, ...u32(0), ...u32(os2Offset), ...u32(os2.length),
    0x6e, 0x61, 0x6d, 0x65, ...u32(0), ...u32(nameOffset), ...u32(nameTable.length),
    ...nameTable,
    ...os2,
  ]);
}

describe("自定义字体安装、管理与启动水合", () => {
  const originalFontFace = globalThis.FontFace;
  const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
  const addedFaces: Array<{ family: string }> = [];

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    clearSystemFontsCache();
    clearLoadedCustomFonts();
    resetPlayerFixture();
    localStorage.clear();
    addedFaces.length = 0;

    class MockFontFace {
      family: string;
      status = "unloaded";
      constructor(family: string, _source: ArrayBuffer, _desc?: FontFaceDescriptors) {
        this.family = family;
      }
      async load() {
        this.status = "loaded";
        return this;
      }
    }
    vi.stubGlobal("FontFace", MockFontFace);
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        ready: Promise.resolve(),
        add: (face: { family: string }) => { addedFaces.push(face); },
        delete: (face: { family: string }) => {
          const idx = addedFaces.indexOf(face);
          if (idx >= 0) addedFaces.splice(idx, 1);
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
  });

  afterEach(() => {
    clearLoadedCustomFonts();
    clearSystemFontsCache();
    cleanup();
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    if (originalFontFace) vi.stubGlobal("FontFace", originalFontFace);
    else vi.unstubAllGlobals();
    if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
    vi.restoreAllMocks();
  });

  it("支持上传真实结构 TTF 自动解析中英文名、注册 FontFace、即时预览、拦截非法文件及移除字体", async () => {
    const user = userEvent.setup();
    const ctx = buildContext({
      committed: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "04" },
    });
    const { container } = render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const ttfBytes = buildSyntheticTtfBytes("Dream Lyric", "梦境歌词体", 500);
    const validFile = new File([ttfBytes], "dream-lyric.ttf", { type: "font/ttf" });
    const invalidFile = new File([new Uint8Array([1, 2, 3, 4])], "corrupt.ttf", { type: "font/ttf" });

    fireEvent.change(fileInput, { target: { files: [validFile, invalidFile] } });

    await waitFor(() => {
      expect(screen.getByText(/已安装并选中：梦境歌词体/)).toBeInTheDocument();
    });
    expect(screen.getByText(/corrupt\.ttf/)).toBeInTheDocument();
    expect(addedFaces.some((f) => f.family === "Dream Lyric")).toBe(true);

    const previewLyrics = container.querySelector<HTMLElement>(".color-lab .lyrics-scroll")!;
    expect(previewLyrics.style.getPropertyValue("--lyric-font-original")).toContain('"Dream Lyric"');

    // Open picker -> imported font shows 自装 badge and delete button
    await user.click(screen.getByRole("button", { name: /原文字体：梦境歌词体/ }));
    expect(screen.getByText("自装")).toBeInTheDocument();

    const removeBtn = screen.getByRole("button", { name: "移除字体 梦境歌词体" });
    await user.click(removeBtn);

    await waitFor(() => {
      expect(screen.getByText(/已移除自定义字体：梦境歌词体/)).toBeInTheDocument();
    });
    expect(addedFaces).toHaveLength(0);
    expect(previewLyrics).not.toHaveAttribute("data-lyric-font");
    // Fixed color card 04 remains intact after removing font
    expect(within(screen.getByLabelText("当前主题信息"))).toBeDefined();
    expect(screen.getByLabelText("当前主题信息")).toHaveTextContent("京都暮色");
  });

  it("导入时跳过文件头有效但解码失败的字体，保留莫奈风格并选中首个有效字体", async () => {
    vi.spyOn(FontFace.prototype, "load").mockRejectedValueOnce(new Error("invalid font"));
    const ctx = buildContext({
      committed: { ...DEFAULT_APPEARANCE_PREFERENCES, mode: "monet", monetStyle: "vibrant" },
    });
    const { container } = render(
      <AppearanceContext.Provider value={ctx}>
        <ColorLab windowRenderable windowFocused onClose={vi.fn()} />
      </AppearanceContext.Provider>,
    );
    const files = [
      new File([new Uint8Array([119, 79, 70, 50, 0, 0])], "broken.woff2"),
      new File([buildSyntheticTtfBytes("Good Font", "有效字体")], "good.ttf"),
    ];
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } });
    await screen.findByText(/已安装并选中：有效字体.*无法加载字体/);
    expect((await loadCustomFonts()).map(f => f.family)).toEqual(["Good Font"]);
    expect(container.querySelector('input[value="vibrant"]')).toBeChecked();
    expect(addedFaces.map(f => f.family)).toEqual(["Good Font"]);
  });

  it("移除字体后不注册晚到的解码结果", async () => {
    const id = "b".repeat(64);
    const bytes = buildSyntheticTtfBytes("Late", "延迟字体").buffer;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: async () => bytes };
    const pending = ensureCustomFontLoaded({ ...WINDOWS_FALLBACK_FONTS[0]!, customId: id });
    unloadCustomFont(id);
    expect(await pending).toBe(false);
    expect(addedFaces).toHaveLength(0);
  });

  it("默认字体启动时不触发自定义字体 IPC，已保存自定义字体时自动从 Tauri 读取并注册 FontFace", async () => {
    const invokeSpy = vi.fn(async (cmd: string, args?: { id?: string }) => {
      if (cmd === CUSTOM_FONTS_LIST_COMMAND) {
        return [
          {
            id: "a".repeat(64),
            family: "Saved Custom",
            displayName: "已保存字体",
            aliases: ["Saved Custom"],
            hasCjkName: true,
            format: "ttf",
            weight: 400,
            italic: false,
          },
        ];
      }
      if (cmd === CUSTOM_FONT_BYTES_COMMAND && args?.id === "a".repeat(64)) {
        return buildSyntheticTtfBytes("Saved Custom", "已保存字体").buffer;
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: invokeSpy };

    await ensureCommittedCustomFontsLoaded(DEFAULT_LYRIC_FONT_PREFERENCES);
    expect(invokeSpy).not.toHaveBeenCalled();

    await ensureCommittedCustomFontsLoaded({
      original: "Saved Custom",
      translation: { mode: "default" },
      romanized: { mode: "default" },
    });
    expect(invokeSpy).toHaveBeenCalledWith(CUSTOM_FONTS_LIST_COMMAND, {}, undefined);
    expect(invokeSpy).toHaveBeenCalledWith(
      CUSTOM_FONT_BYTES_COMMAND,
      { id: "a".repeat(64) },
      undefined,
    );
    expect(addedFaces.some((f) => f.family === "Saved Custom")).toBe(true);
  });
});
