import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { publishGameModeEnabled } from "../player/gameModeState";
import { resetPlayerFixture } from "../player/playerStore";
import { ScrollingLyrics } from "../stage/ScrollingLyrics";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  writeAppearancePreferences,
} from "./appearancePreferences";

const WORD_LYRICS = [
  {
    atMs: 0,
    original: "第一句",
    words: [{ text: "第", atMs: 0, durationMs: 300 }, { text: "一句", atMs: 300, durationMs: 400 }],
  },
  {
    atMs: 2_000,
    original: "第二句无逐字",
  },
] as const;

describe("A5 歌词五种笔触、动态/静态解耦、回落与单一播报", () => {
  beforeEach(() => {
    localStorage.clear();
    publishGameModeEnabled(false);
    resetPlayerFixture();
  });

  afterEach(() => {
    publishGameModeEnabled(false);
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("纯色与整行渐变不创建 .lyrics-word 节点，但保留行级时钟推进与单一 live region", () => {
    for (const stroke of ["solid", "line"] as const) {
      const view = render(
        <ScrollingLyrics
          lyrics={WORD_LYRICS}
          activeIndex={0}
          wordMotionEnabled={true}
          allowLineMotion={true}
          stroke={stroke}
          playbackActive={false}
          onSeek={vi.fn()}
        />,
      );
      expect(view.container.querySelectorAll(".lyrics-word")).toHaveLength(0);
      const activeOption = view.container.querySelector(".lyrics-scroll__line--active")!;
      expect(activeOption).toHaveAttribute("data-line-stroke", stroke);
      if (stroke === "solid") {
        expect(activeOption).toHaveClass("lyrics-scroll__line--solid-stroke");
      } else {
        expect(activeOption).toHaveClass("lyrics-scroll__line--gradient-stroke");
      }
      expect(view.container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
      cleanup();
    }
  });

  it("逐字流光与水彩晕染在无逐字、关闭动效或静态模式时按矩阵回落到纯色与整行渐变", () => {
    // 1. sweep + no word timings -> solid
    const sweepNoWords = render(
      <ScrollingLyrics
        lyrics={WORD_LYRICS}
        activeIndex={1}
        wordMotionEnabled={true}
        stroke="sweep"
        onSeek={vi.fn()}
      />,
    );
    expect(sweepNoWords.container.querySelector(".lyrics-scroll__line--active")).toHaveAttribute(
      "data-line-stroke",
      "solid",
    );
    expect(sweepNoWords.container.querySelectorAll(".lyrics-word")).toHaveLength(0);
    cleanup();

    // 2. wash + motion disabled -> line
    const washStatic = render(
      <ScrollingLyrics
        lyrics={WORD_LYRICS}
        activeIndex={0}
        wordMotionEnabled={false}
        stroke="wash"
        onSeek={vi.fn()}
      />,
    );
    expect(washStatic.container.querySelector(".lyrics-scroll__line--active")).toHaveAttribute(
      "data-line-stroke",
      "line",
    );
    expect(washStatic.container.querySelectorAll(".lyrics-word")).toHaveLength(0);
    cleanup();

    // 3. wash + word timings + motion enabled -> wash with .lyrics-word; sung/unsung words have no inline filter/gradient
    const washActive = render(
      <ScrollingLyrics
        lyrics={WORD_LYRICS}
        activeIndex={0}
        positionMs={1200}
        wordMotionEnabled={true}
        stroke="wash"
        onSeek={vi.fn()}
      />,
    );
    expect(washActive.container.querySelector(".lyrics-scroll__line--active")).toHaveAttribute(
      "data-line-stroke",
      "wash",
    );
    const words = Array.from(washActive.container.querySelectorAll<HTMLElement>(".lyrics-word"));
    expect(words.length).toBeGreaterThan(0);
    for (const word of words) {
      expect(word.dataset.wordState).toBe("sung");
      expect(word.style.filter).toBe("");
      expect(word.style.backgroundImage).toBe("");
    }
    expect(washActive.container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it("独立歌词色卡在原生界面下只改歌词变量，且在游戏模式开启时自动回落静态笔触", () => {
    writeAppearancePreferences({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      mode: "native",
      lyricSource: "fixed",
      lyricId: "04",
      stageStroke: "wash",
      immersiveStroke: "sweep",
    });

    const { container } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(shell).toHaveAttribute("data-album-theme", "native");

    const stageLyrics = container.querySelector<HTMLElement>(".stage .lyrics-scroll")!;
    expect(stageLyrics).toHaveAttribute("data-lyric-custom", "true");
    expect(stageLyrics.style.getPropertyValue("--lyric-wipe-crest")).toBeTruthy();
    expect(container.querySelector(".stage .lyrics-scroll__line--active")).toHaveAttribute(
      "data-line-stroke",
      "wash",
    );

    // Game mode turns off word sweep -> wash falls back to line, 0 .lyrics-word nodes
    act(() => publishGameModeEnabled(true));
    expect(container.querySelector(".stage .lyrics-scroll__line--active")).toHaveAttribute(
      "data-line-stroke",
      "line",
    );
    expect(container.querySelectorAll(".stage .lyrics-word")).toHaveLength(0);

    // Translation remains solid plain element without gradient stroke class
    const translation = screen.getByText("Leave the unsent evening breeze by this window");
    expect(translation).toHaveClass("lyrics-scroll__translation");
  });
});
