import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App } from "../../app/App";
import { publishGameModeEnabled } from "../player/MediaCacheSettings";
import { playerActions, resetPlayerFixture } from "../player/playerStore";
import { computeWordSweep, MAX_INTERPOLATION_LEAD_MS, readInterpolatedPositionMs } from "./lyricClock";
import { groupLyricWordsForLayout } from "./lyricTokenizer";
import { ListeningStage } from "./ListeningStage";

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
    expect(wordsAtPreRoll[0]?.style.getPropertyValue("--word-p")).toBe("0%");

    // Wait ~120ms more (~4,060ms interpolated, mid-syllable on Word #1 "初", STILL before any 4,180ms poll!)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 120));
    });
    expect(wordsAtPreRoll[0]?.dataset.wordState).toBe("singing");
    const firstWordLift = Number(wordsAtPreRoll[0]?.style.getPropertyValue("--word-lift") || "0");
    expect(firstWordLift).toBeGreaterThan(0);
    expect(wordsAtPreRoll[1]?.style.getPropertyValue("--word-p")).toBe("0%");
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
