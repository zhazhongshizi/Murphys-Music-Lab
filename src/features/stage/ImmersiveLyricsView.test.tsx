import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { App } from "../../app/App";
import { writeAppearancePreferences, DEFAULT_APPEARANCE_PREFERENCES } from "../appearance/appearancePreferences";
import { publishGameModeEnabled } from "../player/gameModeState";
import * as playerStore from "../player/playerStore";
import { computeWordSweep, MAX_INTERPOLATION_LEAD_MS, readInterpolatedPositionMs } from "./lyricClock";
import { groupLyricWordsForLayout } from "./lyricTokenizer";
import { ListeningStage } from "./ListeningStage";
import { ScrollingLyrics } from "./ScrollingLyrics";

const { playerActions, resetPlayerFixture } = playerStore;

function mockLyricFrames() {
  const pendingFrames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    pendingFrames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { pendingFrames.delete(id); });
  return {
    pendingFrames,
    paint() {
      act(() => {
        for (const [id, callback] of [...pendingFrames]) {
          if (pendingFrames.delete(id)) callback(performance.now());
        }
      });
    },
  };
}

const clockTestTrack = { id: "word-sweep", title: "慢唱快接", artist: "测试", album: "测试", durationMs: 60_000 };
function publishTestPosition(positionMs: number, state: "playing" | "paused" = "playing") {
  const track = clockTestTrack;
  act(() => playerActions.applyAuthoritativeSession({
    requestedQuality: "flac",
    mode: "sequence",
    queue: { generation: 1, selectedIndex: 0, items: [track] },
    player: {
      state, generation: 1, currentTrack: track, positionMs,
      durationMs: track.durationMs, volume: 0.8, muted: false, failure: null,
    },
  }));
}

describe("Immersive cover-flow lyric view & word-timed engine", () => {
  beforeEach(() => {
    window.localStorage.clear();
    publishGameModeEnabled(false);
    resetPlayerFixture();
  });

  afterEach(() => {
    publishGameModeEnabled(false);
    window.localStorage.clear();
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("groups multi-syllable ASCII words into unbreakable units while keeping CJK characters wrap-natural", () => {
    const groups = groupLyricWordsForLayout([
      { text: "へ", atMs: 0, durationMs: 40 },
      { text: "び", atMs: 40, durationMs: 40 },
      { text: " ", atMs: 80, durationMs: 0 },
      { text: "Yo", atMs: 120, durationMs: 60 },
      { text: "ru", atMs: 180, durationMs: 60 },
      { text: "shi", atMs: 240, durationMs: 60 },
      { text: "ka", atMs: 300, durationMs: 80 },
    ]);
    expect(groups).toHaveLength(4);
    expect(groups[0]?.unbreakable).toBe(false);
    expect(groups[2]?.tokens[0]?.isWhitespaceOnly).toBe(true);
    expect(groups[3]?.unbreakable).toBe(true);
    expect(groups[3]?.tokens.map((t) => t.text).join("")).toBe("Yorushika");
  });

  it("computes soft-edge word progress and bounds local interpolation lead", () => {
    expect(computeWordSweep({ text: "り", atMs: 1_000, durationMs: 800 }, 900)).toEqual({
      progress: 0,
      lift: 0,
    });
    const mid = computeWordSweep({ text: "り", atMs: 1_000, durationMs: 800 }, 1_400);
    expect(mid.progress).toBeCloseTo(0.5, 4);
    expect(mid.lift).toBeGreaterThan(0.8);
    expect(computeWordSweep({ text: "り", atMs: 1_000, durationMs: 800 }, 1_900)).toEqual({
      progress: 1,
      lift: 1,
    });

    act(() => {
      playerActions.seek(10_000);
      playerActions.toggle();
    });
    const farFuture = performance.now() + 5_000;
    expect(readInterpolatedPositionMs(farFuture)).toBeLessThanOrEqual(10_000 + MAX_INTERPOLATION_LEAD_MS);
  });

  it("writes coordinates only for the changing wave and restores them immediately on a backward seek", () => {
    let now = 0;
    const { pendingFrames, paint } = mockLyricFrames();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const frame = (position: number) => {
      now = position;
      paint();
    };
    const text = "慢唱直至晚风来";
    const lyrics = [{
      atMs: 0,
      original: text,
      words: Array.from(text, (word, index) => ({
        text: word, atMs: index === 0 ? 0 : 1_000 + (index - 1) * 250,
        durationMs: index === 0 ? 1_000 : 250,
      })),
    }];
    publishTestPosition(0);
    const view = render(<ScrollingLyrics lyrics={lyrics} activeIndex={0} wordMotionEnabled playbackActive />);
    // A single CJK character uses the 32 px fallback width in jsdom.
    const tokens = Array.from(view.container.querySelectorAll<HTMLSpanElement>(".lyrics-word"));
    expect(tokens).toHaveLength(7);
    const [first, second, third, fourth, , , last] = tokens;
    const writes = tokens.map((token) => vi.spyOn(token.style, "setProperty"));
    const writtenProperties = (index: number) => writes[index]!.mock.calls.map(([property]) => property);

    frame(70);
    expect(first!.style.getPropertyValue("--word-lift")).toBe("0.83");
    frame(500);
    expect(first).toHaveAttribute("data-word-state", "singing");
    expect(second).toHaveAttribute("data-word-state", "singing");
    expect(first!.style.getPropertyValue("--wipe-x")).toBe("16px");
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("-16px");

    frame(1_725);
    expect(first).toHaveAttribute("data-word-state", "sung");
    expect(last).toHaveAttribute("data-word-state", "unsung");
    expect(third).toHaveAttribute("data-word-state", "singing");
    expect(fourth).toHaveAttribute("data-word-state", "singing");
    writes.forEach((write) => write.mockClear());
    frame(1_742);
    expect(writtenProperties(0)).toEqual([]);
    expect(writtenProperties(6)).toEqual([]);
    expect(writtenProperties(2)).toEqual(["--wipe-x"]);
    expect(writtenProperties(3)).toEqual(["--wipe-x"]);

    // Seek through the clock subscription, without running another animation frame.
    publishTestPosition(625);
    view.container.querySelectorAll(".lyrics-word").forEach((token, index) => {
      expect(token).toBe(tokens[index]);
    });
    expect(first).toHaveAttribute("data-word-state", "singing");
    expect(first!.style.getPropertyValue("--wipe-x")).toBe("20px");
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("-12px");
    expect(fourth).toHaveAttribute("data-word-state", "unsung");
    expect(fourth!.style.getPropertyValue("--word-lift")).toBe("0");

    view.rerender(<ScrollingLyrics lyrics={lyrics} activeIndex={0} wordMotionEnabled playbackActive={false} />);
    expect(pendingFrames.size).toBe(0);
    view.rerender(<ScrollingLyrics lyrics={lyrics} activeIndex={0} wordMotionEnabled playbackActive />);
    expect(pendingFrames.size).toBe(1);
    view.unmount();
    expect(pendingFrames.size).toBe(0);
  });

  it.each([
    { variant: "stage", hz: 50, expected: 50 },
    { variant: "stage", hz: 60, expected: 60 },
    { variant: "stage", hz: 120, expected: 60 },
    { variant: "stage", hz: 144, expected: 60 },
    { variant: "immersive", hz: 144, expected: 144 },
  ] as const)("writes $variant at $expected Hz on a $hz Hz clock", ({ variant, hz, expected }) => {
    let now = 0;
    const { paint } = mockLyricFrames();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const lyrics = [{ atMs: 0, original: "長", words: [{ text: "長", atMs: 0, durationMs: 1_000 }] }];
    publishTestPosition(0);
    const view = render(<ScrollingLyrics lyrics={lyrics} activeIndex={0} playbackActive variant={variant} />);
    const word = view.container.querySelector<HTMLElement>(".lyrics-word")!;
    const writes = vi.spyOn(word.style, "setProperty");
    for (let frame = 1; frame <= hz; frame += 1) {
      now = frame * 1_000 / hz;
      paint();
    }
    expect(writes.mock.calls.filter(([name]) => name === "--wipe-x")).toHaveLength(expected);
    expect(word.style.getPropertyValue("--wipe-x")).toBe("32px");
  });

  it("updates the stage on the first high-refresh frame that crosses a word attack", () => {
    let now = 0;
    const { paint } = mockLyricFrames();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const lyrics = [{ atMs: 0, original: "前後", words: [
      { text: "前", atMs: 0, durationMs: 25 },
      { text: "後", atMs: 25, durationMs: 1_000 },
    ] }];
    publishTestPosition(0);
    const view = render(<ScrollingLyrics lyrics={lyrics} activeIndex={0} playbackActive />);
    const [, second] = view.container.querySelectorAll<HTMLElement>(".lyrics-word");
    for (let frame = 1; frame <= 3; frame += 1) {
      now = frame * 1_000 / 144;
      paint();
    }
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("-5.3px");
    now = 4 * 1_000 / 144;
    paint();
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("0.1px");
    expect(second!.style.getPropertyValue("--word-lift")).not.toBe("0");
  });

  it("stops the stage sweep behind the queue and settings and opens on the current interpolated line", () => {
    let now = 0;
    const { pendingFrames } = mockLyricFrames();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    publishTestPosition(200);
    act(() => playerActions.applyTimedLyrics(clockTestTrack.id, 1, [
      { atMs: 0, original: "前", words: [{ text: "前", atMs: 0, durationMs: 1_000 }] },
      { atMs: 1_600, original: "中", words: [{ text: "中", atMs: 1_600, durationMs: 1_200 }] },
      { atMs: 3_200, original: "后", words: [{ text: "后", atMs: 3_200, durationMs: 1_000 }] },
    ]));
    const view = render(<ListeningStage wordMotionEnabled />);
    const sweep = () => view.container.querySelector<HTMLElement>(".lyrics-word");
    expect(sweep()).toHaveTextContent("前");
    expect(pendingFrames.size).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "展开歌曲列表" }));
    expect(pendingFrames.size).toBe(0);
    now = 1_800;
    expect(sweep()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回歌词" }));
    expect(sweep()).toHaveTextContent("中");
    expect(sweep()?.style.getPropertyValue("--wipe-x")).toBe("10.7px");
    expect(pendingFrames.size).toBe(1);

    view.rerender(<ListeningStage wordMotionEnabled settings={<p>测试设置</p>} />);
    expect(pendingFrames.size).toBe(0);
    publishTestPosition(2_100);
    now = 3_100;
    expect(sweep()).toBeNull();
    view.rerender(<ListeningStage wordMotionEnabled />);
    expect(sweep()).toHaveTextContent("后");
    expect(sweep()?.style.getPropertyValue("--wipe-x")).toBe("6.4px");
    expect(pendingFrames.size).toBe(1);
  });

  it.each([
    { title: "line-only lyrics", wordMotionEnabled: true, hasWordTimings: false },
    { title: "word-timed lyrics in Game Mode", wordMotionEnabled: false, hasWordTimings: true },
  ])("suspends hidden line scheduling for $title and immediately centers the current line", ({ wordMotionEnabled, hasWordTimings }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const unsubscribe = vi.fn();
    const subscribe = playerStore.subscribePlaybackClock;
    const clock = vi.spyOn(playerStore, "subscribePlaybackClock").mockImplementation((listener) => {
      const cleanup = subscribe(listener);
      return () => { cleanup(); unsubscribe(); };
    });
    const schedule = vi.spyOn(window, "setTimeout");
    const cancel = vi.spyOn(window, "clearTimeout");
    const scroll = vi.fn();
    const originalScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scroll, configurable: true });
    onTestFinished(() => {
      if (originalScroll) Object.defineProperty(Element.prototype, "scrollIntoView", originalScroll);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });

    publishTestPosition(200);
    act(() => playerActions.applyTimedLyrics(clockTestTrack.id, 1, [
      { atMs: 0, original: "第一行" },
      { atMs: 1_600, original: "第二行" },
      { atMs: 3_200, original: "第三行" },
    ].map((line) => hasWordTimings
      ? { ...line, words: [{ text: line.original, atMs: line.atMs, durationMs: 1_000 }] }
      : line)));
    const view = render(<ListeningStage wordMotionEnabled={wordMotionEnabled} />);
    const currentLine = () => view.container.querySelector('.lyrics-scroll__line[aria-current="true"]');
    expect(currentLine()).toHaveTextContent("第一行");
    expect(clock).toHaveBeenCalledTimes(1);
    const lineTimer = schedule.mock.calls.findIndex(([, delay]) => delay === 1_292);
    expect(lineTimer).toBeGreaterThanOrEqual(0);

    fireEvent.click(screen.getByRole("button", { name: "展开歌曲列表" }));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(schedule.mock.results[lineTimer]!.value);
    act(() => vi.advanceTimersByTime(1_800));
    expect(currentLine()).toBeNull();
    scroll.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "返回歌词" }));
    expect(currentLine()).toHaveTextContent("第二行");
    expect(scroll).toHaveBeenCalledWith({ behavior: "instant", block: "center" });
    expect(clock).toHaveBeenCalledTimes(2);

    view.rerender(<ListeningStage wordMotionEnabled={wordMotionEnabled} settings={<p>测试设置</p>} />);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    publishTestPosition(2_100);
    act(() => vi.advanceTimersByTime(1_300));
    expect(currentLine()).toBeNull();
    scroll.mockClear();
    view.rerender(<ListeningStage wordMotionEnabled={wordMotionEnabled} />);
    expect(currentLine()).toHaveTextContent("第三行");
    expect(scroll).toHaveBeenCalledWith({ behavior: "instant", block: "center" });
    expect(clock).toHaveBeenCalledTimes(3);
  });

  it("keeps afterglow frames, sleeps through a long rest, and wakes on the next word or a seek", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { pendingFrames, paint } = mockLyricFrames();
    const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
    const lyrics = [{
      atMs: 0, original: "前后", words: [
        { text: "前", atMs: 0, durationMs: 400 },
        { text: "后", atMs: 5_000, durationMs: 500 },
      ],
    }];
    publishTestPosition(0);
    const view = render(<ScrollingLyrics lyrics={lyrics} activeIndex={0} playbackActive />);
    const [first, second] = view.container.querySelectorAll<HTMLElement>(".lyrics-word");

    advance(500);
    paint();
    expect(first).toHaveAttribute("data-word-state", "singing");
    expect(pendingFrames.size).toBe(1);
    advance(160);
    paint();
    expect(first).toHaveAttribute("data-word-state", "sung");
    expect(pendingFrames.size).toBe(0);

    // Sample four seconds at 60 Hz, with one authoritative poll inside the rest.
    for (let frame = 1; frame <= 240; frame += 1) {
      const elapsed = Math.floor(frame * 1_000 / 60);
      const previous = Math.floor((frame - 1) * 1_000 / 60);
      advance(elapsed - previous);
      if (frame === 90) publishTestPosition(660 + elapsed);
      expect(pendingFrames.size).toBe(0);
      paint();
    }
    advance(339);
    expect(second).toHaveAttribute("data-word-state", "unsung");
    expect(pendingFrames.size).toBe(0);
    advance(1);
    expect(second).toHaveAttribute("data-word-state", "singing");
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("0px");
    expect(pendingFrames.size).toBe(1);

    publishTestPosition(2_000);
    expect(pendingFrames.size).toBe(0);
    publishTestPosition(5_250);
    expect(second!.style.getPropertyValue("--wipe-x")).toBe("16px");
    expect(pendingFrames.size).toBe(1);
    publishTestPosition(2_000);
    publishTestPosition(200);
    expect(first!.style.getPropertyValue("--wipe-x")).toBe("16px");
    expect(second).toHaveAttribute("data-word-state", "unsung");
    expect(pendingFrames.size).toBe(1);

    publishTestPosition(2_200, "paused");
    advance(3_000);
    expect(pendingFrames.size).toBe(0);
    expect(second).toHaveAttribute("data-word-state", "unsung");
    publishTestPosition(2_200);
    advance(2_800);
    expect(second).toHaveAttribute("data-word-state", "singing");
    expect(pendingFrames.size).toBe(1);
  });

  it("keeps the stage palette under the automatic sheet and restores it after a manual override", async () => {
    writeAppearancePreferences({ ...DEFAULT_APPEARANCE_PREFERENCES, mode: "fixed", fixedId: "02" });
    localStorage.setItem("qqmusic_immersive_lyric_theme", "auto");
    const user = userEvent.setup();
    const { container } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    const base = shell.style.getPropertyValue("--album-base");
    expect(base).toBeTruthy();
    fireEvent.keyDown(window, { key: "l" });
    const sheet = screen.getByRole("main", { name: "沉浸流光歌词" });
    expect(sheet.parentElement).toBe(shell);
    expect(shell).toHaveAttribute("data-cover-tone", "light");
    expect(sheet).toHaveAttribute("data-theme", "auto");
    expect(sheet.style.getPropertyValue("--lyric-flow-bg")).toBe(base);
    await user.click(within(sheet).getByRole("button", { name: "流光色调：自动" }));
    await user.click(within(sheet).getByRole("button", { name: "流光色调：浅色" }));
    expect(sheet).toHaveAttribute("data-tone", "dark");
    expect(shell).toHaveAttribute("data-cover-tone", "light");
    await user.click(within(sheet).getByRole("button", { name: "流光色调：深色" }));
    expect(sheet).toHaveAttribute("data-tone", "light");
    expect(sheet.style.getPropertyValue("--lyric-flow-bg")).toBe(base);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(shell.style.getPropertyValue("--album-base")).toBe(base);
  });

  it("opens immersive lyric view via button or shortcut L, toggles 译/音/色调, and exits with Escape", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Standard stage starts with word-by-word spans on active line (line 2 at 132_000ms)
    expect(document.querySelectorAll(".lyrics-word").length).toBeGreaterThan(0);

    // Enter immersive view via stage pill button
    await user.click(screen.getByRole("button", { name: "进入沉浸流光歌词" }));
    const immersive = screen.getByRole("main", { name: "沉浸流光歌词" });
    expect(immersive).toHaveAttribute("data-tone", "light");
    expect(immersive).toHaveAttribute("data-motion", "on");

    // Translation defaults to shown; romanization defaults to hidden
    expect(within(immersive).getByText("Leave the unsent evening breeze by this window")).toBeInTheDocument();
    expect(
      within(immersive).queryByText("bǎ méi yǒu jì chū de wǎn fēng · liú zài zhè yī miàn chuāng"),
    ).not.toBeInTheDocument();

    // Toggle 音 on and 译 off
    await user.click(screen.getByRole("button", { name: "显示罗马音" }));
    expect(
      within(immersive).getByText("bǎ méi yǒu jì chū de wǎn fēng · liú zài zhè yī miàn chuāng"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "显示歌词翻译" }));
    expect(within(immersive).queryByText("Leave the unsent evening breeze by this window")).not.toBeInTheDocument();

    // Cycle theme: 浅色 -> 深色 -> 自动
    await user.click(screen.getByRole("button", { name: "流光色调：浅色" }));
    expect(immersive).toHaveAttribute("data-tone", "dark");

    // Escape exits back to standard stage with closing sheet transition (aria-hidden immediately)
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("main", { name: "沉浸流光歌词" })).not.toBeInTheDocument();
    expect(immersive).toHaveAttribute("data-closing", "true");

    // Shortcut L re-enters immersive view
    fireEvent.keyDown(window, { key: "l" });
    expect(screen.getByRole("main", { name: "沉浸流光歌词" })).toBeInTheDocument();
  });

  it("suspends word-by-word DOM spans and blur filters when motion toggle is turned off or Game Mode activates", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open stage settings and disable stage-only word sweep while keeping global motion on
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: "标准舞台同步启用逐字扫光" }));
    await user.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(document.querySelectorAll(".lyrics-word")).toHaveLength(0);

    // Enter immersive view: immersive view still has word motion until Game Mode or global toggle disables it
    fireEvent.keyDown(window, { key: "l" });
    const immersive = screen.getByRole("main", { name: "沉浸流光歌词" });
    expect(immersive).toHaveAttribute("data-motion", "on");
    expect(immersive.querySelectorAll(".lyrics-word").length).toBeGreaterThan(0);

    // Activating Game Mode automatically suspends lyric motion to 0-FPS static mode
    act(() => publishGameModeEnabled(true));
    expect(immersive).toHaveAttribute("data-motion", "off");
    expect(immersive.querySelectorAll(".lyrics-word")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "灵动逐字歌词动效" })).toHaveTextContent("游戏省电");

    // Turning Game Mode off restores motion; clicking capsule motion toggle disables globally
    act(() => publishGameModeEnabled(false));
    expect(immersive).toHaveAttribute("data-motion", "on");
    await user.click(screen.getByRole("button", { name: "灵动逐字歌词动效" }));
    expect(immersive).toHaveAttribute("data-motion", "off");
    expect(immersive.querySelectorAll(".lyrics-word")).toHaveLength(0);
  });

  it("advances long (>3s) lyric lines between 500ms polls so Word #1 always starts sweeping from 0%", async () => {
    const track = {
      id: "001testQrcSync",
      title: "へび",
      artist: "ヨルシカ",
      album: "へび",
      durationMs: 60_000,
    };
    const emitPollAt = (positionMs: number) => {
      playerActions.applyAuthoritativeSession({
        requestedQuality: "flac",
        mode: "sequence",
        queue: { generation: 1, selectedIndex: 0, items: [track] },
        player: {
          state: "playing",
          generation: 1,
          currentTrack: track,
          positionMs,
          durationMs: 60_000,
          volume: 0.8,
          muted: false,
          failure: null,
        },
      });
    };

    emitPollAt(200);
    playerActions.applyTimedLyrics(track.id, 1, [
      {
        atMs: 0,
        original: "第一句漫长铺垫",
        words: [
          { text: "第", atMs: 0, durationMs: 400 },
          { text: "一句漫长铺垫", atMs: 400, durationMs: 800 },
        ],
      },
      {
        atMs: 4_000,
        original: "初音未来",
        words: [
          { text: "初", atMs: 4_000, durationMs: 420 },
          { text: "音", atMs: 4_420, durationMs: 240 },
          { text: "未", atMs: 4_660, durationMs: 240 },
          { text: "来", atMs: 4_900, durationMs: 300 },
        ],
      },
    ]);

    render(<ListeningStage wordMotionEnabled windowActive />);
    const options = screen.getAllByRole("option");
    const line1 = options[0]!;
    const line2 = options[1]!;
    expect(line1).toHaveClass("lyrics-scroll__line--active");

    // Simulate 500ms poll arriving at 3,680ms (320ms before line 2's 4,000ms vocal attack; next poll wouldn't arrive until 4,180ms!)
    act(() => emitPollAt(3_680));
    expect(line1).toHaveClass("lyrics-scroll__line--active");

    // Wait ~260ms real time (~3,940ms interpolated, inside the 110ms pre-roll BEFORE 4,000ms, with NO new poll!)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 260));
    });
    expect(line2).toHaveClass("lyrics-scroll__line--active");
    const wordsAtPreRoll = line2.querySelectorAll<HTMLElement>(".lyrics-word");
    expect(wordsAtPreRoll).toHaveLength(4);
    expect(wordsAtPreRoll[0]?.dataset.wordState).toBe("unsung");
    expect(wordsAtPreRoll[0]?.style.getPropertyValue("--word-lift")).toBe("0");

    // Wait ~120ms more (~4,060ms interpolated, mid-syllable on Word #1 "初", STILL before any 4,180ms poll!)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 120));
    });
    expect(wordsAtPreRoll[0]?.dataset.wordState).toBe("singing");
    const firstWordLift = Number(wordsAtPreRoll[0]?.style.getPropertyValue("--word-lift") || "0");
    expect(firstWordLift).toBeGreaterThan(0);
    expect(wordsAtPreRoll[1]?.style.getPropertyValue("--word-lift")).toBe("0");
  });

  it("keeps word-by-word motion live on a second monitor when Game Mode is off, and switches to 0-FPS punctual line sync when Game Mode is on", async () => {
    render(<App />);
    fireEvent.keyDown(window, { key: "l" });
    const immersive = screen.getByRole("main", { name: "沉浸流光歌词" });

    // Unfocused on Monitor 2 with Game Mode OFF: full word-by-word sweep stays active
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });

    expect(document.querySelector(".app-shell")).toHaveAttribute("data-window-focused", "false");
    expect(document.querySelector(".app-shell")).toHaveAttribute("data-window-renderable", "true");
    expect(immersive).toHaveAttribute("data-motion", "on");
    expect(immersive.querySelectorAll(".lyrics-word").length).toBeGreaterThan(0);

    const visibility = vi.spyOn(document, "visibilityState", "get");
    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.querySelector(".app-shell")).toHaveAttribute("data-window-renderable", "false");
    act(() => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.querySelector(".app-shell")).toHaveAttribute("data-window-renderable", "true");
    visibility.mockRestore();

    // Turning Game Mode ON switches Monitor 2 to 0-FPS static mode while keeping punctual line sync
    act(() => publishGameModeEnabled(true));
    expect(immersive).toHaveAttribute("data-motion", "off");
    expect(immersive.querySelectorAll(".lyrics-word")).toHaveLength(0);
    cleanup();

    // Verify Game Mode static mode (wordMotionEnabled=false) still advances lines on-beat across >1s unfocused poll gaps
    const track = {
      id: "001unfocusedSync",
      title: "Unfocused Flow",
      artist: "Artist",
      album: "Album",
      durationMs: 60_000,
    };
    playerActions.applyAuthoritativeSession({
      requestedQuality: "flac",
      mode: "sequence",
      queue: { generation: 2, selectedIndex: 0, items: [track] },
      player: {
        state: "playing",
        generation: 2,
        currentTrack: track,
        positionMs: 1_000,
        durationMs: 60_000,
        volume: 0.8,
        muted: false,
        failure: null,
      },
    });
    playerActions.applyTimedLyrics(track.id, 2, [
      { atMs: 0, original: "第一句", words: [{ text: "第一句", atMs: 0, durationMs: 600 }] },
      { atMs: 2_050, original: "副屏准点换句", words: [{ text: "副", atMs: 2_050, durationMs: 300 }, { text: "屏准点换句", atMs: 2_350, durationMs: 500 }] },
    ]);

    render(<ListeningStage wordMotionEnabled={false} windowActive />);
    const secondLine = screen.getAllByRole("option")[1]!;
    expect(secondLine).not.toHaveClass("lyrics-scroll__line--active");
    expect(document.querySelectorAll(".lyrics-word")).toHaveLength(0);

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1_020));
    });
    expect(secondLine).toHaveClass("lyrics-scroll__line--active");
  });
});
