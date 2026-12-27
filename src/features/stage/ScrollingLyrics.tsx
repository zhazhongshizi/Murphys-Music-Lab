import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import { resolveEffectiveStroke } from "../appearance/effectiveStroke";
import type { Stroke } from "../appearance/types";
import type { TimedLyricWord } from "../../contracts/lyrics";
import type { LyricLine } from "../player/fixtures";
import { getPlaybackClockAnchor, subscribePlaybackClock, type LyricsStatus } from "../player/playerStore";
import {
  computeWordSweep,
  MAX_INTERPOLATION_LEAD_MS,
  readInterpolatedPositionMs,
  SmoothPlaybackClock,
} from "./lyricClock";
import { groupLyricWordsForLayout } from "./lyricTokenizer";
import "./scrolling-lyrics.css";

export interface ScrollingLyricsProps {
  readonly lyrics: readonly LyricLine[];
  readonly activeIndex: number;
  readonly pastCount?: number;
  readonly positionMs?: number;
  readonly sourceLabel?: string;
  readonly lyricsStatus?: LyricsStatus;
  readonly emptyMessage?: string;
  readonly onSeek?: (atMs: number) => void;
  readonly variant?: "stage" | "immersive";
  readonly centerOnMount?: boolean;
  readonly wordMotionEnabled?: boolean;
  readonly allowLineMotion?: boolean;
  readonly stroke?: Stroke;
  readonly staticOnly?: boolean;
  readonly customPaletteActive?: boolean;
  readonly customStyle?: CSSProperties;
  readonly lyricFontStyle?: CSSProperties;
  readonly lyricFontKey?: string;
  readonly playbackActive?: boolean;
  readonly showTranslation?: boolean;
  readonly showRomanization?: boolean;
  readonly hideEyebrow?: boolean;
}

const MANUAL_SCROLL_RESUME_MS = 4_000;
const DRAG_THRESHOLD_PX = 5;
const IMMERSIVE_ANCHOR_RATIO = 0.34;
const STAGE_ANCHOR_RATIO = 0.46;
const SPRING_DURATION_MS = 620;
const SPRING_SAMPLE_COUNT = 32;
const BASE_LINE_PRE_ROLL_MS = 110;
const TIGHT_LINE_PRE_ROLL_MS = 70;

// Pre-sampled damped harmonic spring factors x(t) in [1 -> 0] (omega0 = 10.6, zeta = 0.93: responsive yet velvety glide).
const SPRING_FACTORS: readonly number[] = (() => {
  const omega0 = 10.6;
  const zeta = 0.93;
  const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
  const totalSec = SPRING_DURATION_MS / 1000;
  const samples: number[] = [];
  for (let i = 0; i <= SPRING_SAMPLE_COUNT; i += 1) {
    if (i === 0) {
      samples.push(1);
      continue;
    }
    if (i === SPRING_SAMPLE_COUNT) {
      samples.push(0);
      continue;
    }
    const t = (i / SPRING_SAMPLE_COUNT) * totalSec;
    const envelope = Math.exp(-zeta * omega0 * t);
    const value = envelope * (Math.cos(omegaD * t) + ((zeta * omega0) / omegaD) * Math.sin(omegaD * t));
    samples.push(value);
  }
  return samples;
})();

function buildSpringKeyframes(invertY: number): Keyframe[] {
  return SPRING_FACTORS.map((factor, idx) => ({
    transform: `translate3d(0, ${(invertY * factor).toFixed(2)}px, 0)`,
    offset: idx / SPRING_SAMPLE_COUNT,
  }));
}

function formatMmSs(atMs: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(atMs) ? atMs : 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return -1;
  return Math.max(0, Math.min(index, length - 1));
}

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function effectiveLineStartMs(line: LyricLine): number {
  const firstWordAt = line.words?.[0]?.atMs;
  return firstWordAt !== undefined ? Math.min(line.atMs, firstWordAt) : line.atMs;
}

/**
 * Computes the timestamp at which `lyrics[index]` visually activates during active playback.
 * Applies a subtle 70..110ms pre-roll before Word #1's vocal attack so the line is already
 * gliding into focus and Word #1 ALWAYS jumps & sweeps from 0%.
 */
function computePlayingTriggerMs(lyrics: readonly LyricLine[], index: number): number {
  const line = lyrics[index];
  if (!line) return Number.POSITIVE_INFINITY;
  const startMs = effectiveLineStartMs(line);
  if (startMs <= 0) return 0;
  const prev = index > 0 ? lyrics[index - 1] : undefined;
  if (!prev) {
    return Math.max(0, startMs - Math.min(BASE_LINE_PRE_ROLL_MS, startMs));
  }
  if (prev.endMs !== undefined) {
    if (startMs <= prev.endMs) return startMs;
    const gap = startMs - prev.endMs;
    return startMs - Math.min(BASE_LINE_PRE_ROLL_MS, Math.floor(gap * 0.35));
  }
  const prevStart = effectiveLineStartMs(prev);
  const lineSpan = startMs - prevStart;
  if (lineSpan <= 180) return startMs;

  const lastWord = prev.words && prev.words.length > 0 ? prev.words[prev.words.length - 1] : undefined;
  if (lastWord) {
    const prevVocalEnd = lastWord.atMs + lastWord.durationMs;
    const breathGap = startMs - prevVocalEnd;
    if (breathGap >= BASE_LINE_PRE_ROLL_MS) {
      return startMs - BASE_LINE_PRE_ROLL_MS;
    }
    const lead = Math.min(TIGHT_LINE_PRE_ROLL_MS, Math.floor(lineSpan * 0.25));
    return Math.max(prevStart + 80, startMs - lead);
  }

  const lead = Math.min(BASE_LINE_PRE_ROLL_MS, Math.floor(lineSpan * 0.22));
  return startMs - lead;
}

interface LiveLyricState {
  readonly trackKey: string;
  readonly activeIdx: number;
  readonly pastCnt: number;
}

function computeLiveLyricSchedule(
  nowPos: number,
  lyrics: readonly LyricLine[],
): { activeIdx: number; pastCnt: number; nextBoundaryMs: number | null } {
  if (!Number.isFinite(nowPos) || lyrics.length === 0) {
    return { activeIdx: -1, pastCnt: 0, nextBoundaryMs: null };
  }
  let low = 0;
  let high = lyrics.length - 1;
  let candidate = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (computePlayingTriggerMs(lyrics, mid) <= nowPos) {
      candidate = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const nextLineTrigger =
    candidate + 1 < lyrics.length ? computePlayingTriggerMs(lyrics, candidate + 1) : null;
  if (candidate < 0) {
    return { activeIdx: -1, pastCnt: 0, nextBoundaryMs: nextLineTrigger };
  }
  const endMs = lyrics[candidate]!.endMs;
  if (endMs !== undefined && nowPos >= endMs) {
    return { activeIdx: -1, pastCnt: candidate + 1, nextBoundaryMs: nextLineTrigger };
  }
  const nextBoundaryMs =
    endMs !== undefined && (nextLineTrigger === null || endMs < nextLineTrigger)
      ? endMs
      : nextLineTrigger;
  return { activeIdx: candidate, pastCnt: candidate, nextBoundaryMs };
}

function isReducedMotionPreferred(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function distanceBucket(index: number, activeIndex: number): number | undefined {
  if (activeIndex < 0) return undefined;
  const diff = Math.abs(index - activeIndex);
  if (diff === 0) return 0;
  if (diff === 1) return 1;
  if (diff === 2) return 2;
  if (diff === 3) return 3;
  if (diff <= 7) return 4;
  return undefined;
}

const WAVE_TAIL_PX = 78;
const WAVE_LEAD_PX = 22;
const WAVE_BARRIER_PX = 104;
const PHRASE_REST_GAP_MS = 260;
const AFTERGLOW_DECAY_MS = 260;
const STAGE_SWEEP_INTERVAL_MS = 1_000 / 60;
const STAGE_SWEEP_FRAME_TOLERANCE_MS = 1;

interface StreamWordMetric {
  readonly startPx: number;
  readonly widthPx: number;
  readonly isWhitespace: boolean;
}

function computeGlobalWaveCursor(
  words: readonly TimedLyricWord[],
  metrics: readonly StreamWordMetric[],
  nowPositionMs: number,
): { cursorPx: number; moving: boolean } {
  let firstIdx = -1;
  for (let i = 0; i < words.length; i += 1) {
    if (!metrics[i]?.isWhitespace) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0) return { cursorPx: -WAVE_LEAD_PX - 16, moving: false };
  if (nowPositionMs < words[firstIdx]!.atMs) {
    return { cursorPx: metrics[firstIdx]!.startPx - WAVE_LEAD_PX - 16, moving: false };
  }

  let lastSungIdx = -1;
  for (let i = 0; i < words.length; i += 1) {
    const m = metrics[i];
    const w = words[i];
    if (!m || !w || m.isWhitespace) continue;
    if (nowPositionMs < w.atMs) break;
    const dur = Math.max(0, w.durationMs);
    if (dur > 0 && nowPositionMs < w.atMs + dur) {
      const ratio = (nowPositionMs - w.atMs) / dur;
      return { cursorPx: m.startPx + ratio * m.widthPx, moving: true };
    }
    lastSungIdx = i;
  }

  if (lastSungIdx < 0) {
    return { cursorPx: metrics[firstIdx]!.startPx - WAVE_LEAD_PX - 16, moving: false };
  }

  const lastM = metrics[lastSungIdx]!;
  const lastW = words[lastSungIdx]!;
  const endMs = lastW.atMs + Math.max(0, lastW.durationMs);
  const endPx = lastM.startPx + lastM.widthPx;

  let nextIdx = -1;
  for (let i = lastSungIdx + 1; i < words.length; i += 1) {
    if (!metrics[i]?.isWhitespace) {
      nextIdx = i;
      break;
    }
  }

  if (nextIdx >= 0) {
    const nextM = metrics[nextIdx]!;
    const hasBarrier = nextM.startPx - endPx >= WAVE_BARRIER_PX * 0.5;
    if (!hasBarrier) {
      return { cursorPx: endPx, moving: false };
    }
  }

  const restElapsed = Math.max(0, nowPositionMs - endMs);
  const decay = Math.min(1, restElapsed / AFTERGLOW_DECAY_MS);
  return { cursorPx: endPx + decay * (WAVE_TAIL_PX + 4), moving: decay < 1 };
}

function ActiveWordSpans({
  words,
  limitFrameRate,
  playbackActive,
  explicitPositionMs,
  fontSignature,
  measureTargetRef,
}: {
  readonly words: readonly TimedLyricWord[];
  readonly limitFrameRate: boolean;
  readonly playbackActive: boolean;
  readonly explicitPositionMs?: number;
  readonly fontSignature?: string;
  readonly measureTargetRef?: RefObject<HTMLParagraphElement | null>;
}) {
  const groups = useMemo(() => groupLyricWordsForLayout(words), [words]);
  const spanRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const metricsRef = useRef<StreamWordMetric[]>([]);
  const prevStateRef = useRef<{ x: number; lift: number; state: string }[]>([]);
  const clockRef = useRef<SmoothPlaybackClock | null>(null);
  if (clockRef.current === null) {
    clockRef.current = new SmoothPlaybackClock();
  }
  const latestPosInputsRef = useRef({ explicitPositionMs, playbackActive });
  latestPosInputsRef.current = { explicitPositionMs, playbackActive };
  const initialFontSignatureRef = useRef(fontSignature);

  const measureStreamMetrics = useCallback(() => {
    const next: StreamWordMetric[] = [];
    let cursor = 0;
    let prevVocalEndMs: number | null = null;
    let sawWhitespaceSincePrev = false;

    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      const isWs = word.text.trim().length === 0;
      if (isWs) {
        next.push({ startPx: cursor, widthPx: 12, isWhitespace: true });
        cursor += 12;
        sawWhitespaceSincePrev = true;
        continue;
      }
      if (
        prevVocalEndMs !== null &&
        (sawWhitespaceSincePrev || word.atMs - prevVocalEndMs >= PHRASE_REST_GAP_MS)
      ) {
        cursor += WAVE_BARRIER_PX;
      }
      const el = spanRefs.current[i];
      const fallbackWidth = Math.max(18, Array.from(word.text).length * 32);
      const widthPx = el && el.offsetWidth > 0 ? el.offsetWidth : fallbackWidth;
      next.push({ startPx: cursor, widthPx, isWhitespace: false });
      cursor += widthPx;
      prevVocalEndMs = word.atMs + Math.max(0, word.durationMs);
      sawWhitespaceSincePrev = false;
    }
    metricsRef.current = next;
  }, [words]);

  const applySweepAt = useCallback(
    (nowPositionMs: number) => {
      if (metricsRef.current.length !== words.length) {
        measureStreamMetrics();
      }
      const metrics = metricsRef.current;
      const wave = computeGlobalWaveCursor(words, metrics, nowPositionMs);
      let moving = wave.moving;
      let nextWordMs = Number.POSITIVE_INFINITY;

      for (let i = 0; i < words.length; i += 1) {
        const span = spanRefs.current[i];
        const word = words[i];
        const metric = metrics[i];
        if (!span || !word || !metric || metric.isWhitespace) continue;
        const { progress, lift } = computeWordSweep(word, nowPositionMs);
        if (word.atMs > nowPositionMs) nextWordMs = Math.min(nextWordMs, word.atMs);
        else if (progress < 1) moving = true;
        const roundedLift = Math.round(lift * 100) / 100;
        const localWipeX = Math.round((wave.cursorPx - metric.startPx) * 10) / 10;
        const wordState =
          localWipeX >= metric.widthPx + WAVE_TAIL_PX
            ? "sung"
            : localWipeX > -WAVE_LEAD_PX
              ? "singing"
              : "unsung";

        const prev = (prevStateRef.current[i] ??= { x: 0, lift: -1, state: "" });
        // Sync the coordinate before showing the gradient again.
        if (wordState === "singing" && (prev.state !== "singing" || prev.x !== localWipeX)) {
          span.style.setProperty("--wipe-x", `${localWipeX}px`);
          prev.x = localWipeX;
        }
        if (prev.lift !== roundedLift) {
          span.style.setProperty("--word-lift", String(roundedLift));
          prev.lift = roundedLift;
        }
        if (prev.state !== wordState) {
          span.dataset.wordState = wordState;
          prev.state = wordState;
        }
      }
      return { moving, nextWordMs };
    },
    [words, measureStreamMetrics],
  );

  // Initialize word metrics & state synchronously before paint so Frame 0 starts cleanly at unsung (0%).
  useLayoutEffect(() => {
    spanRefs.current.length = words.length;
    measureStreamMetrics();
    prevStateRef.current = [];
    clockRef.current?.reset();
    if (isReducedMotionPreferred()) {
      for (let i = 0; i < words.length; i += 1) {
        const span = spanRefs.current[i];
        if (!span) continue;
        span.style.setProperty("--word-lift", "0");
        span.dataset.wordState = "sung";
      }
      return;
    }
    const initialPos =
      explicitPositionMs !== undefined
        ? explicitPositionMs
        : clockRef.current
          ? clockRef.current.sample()
          : readInterpolatedPositionMs();
    applySweepAt(initialPos);
  }, [words, explicitPositionMs, measureStreamMetrics, applySweepAt]);

  const remeasureAndRepaint = useCallback(() => {
    metricsRef.current = [];
    prevStateRef.current = [];
    measureStreamMetrics();
    if (isReducedMotionPreferred()) {
      for (let i = 0; i < words.length; i += 1) {
        const span = spanRefs.current[i];
        if (!span) continue;
        span.style.setProperty("--word-lift", "0");
        span.dataset.wordState = "sung";
      }
      return;
    }
    const { explicitPositionMs: latestExplicit, playbackActive: latestPlaying } = latestPosInputsRef.current;
    const pos =
      latestExplicit !== undefined
        ? latestExplicit
        : latestPlaying && clockRef.current
          ? clockRef.current.sample()
          : readInterpolatedPositionMs();
    applySweepAt(pos);
  }, [words, measureStreamMetrics, applySweepAt]);

  // Invalidate cached word metrics immediately when lyric font changes without resetting clock or playback.
  useLayoutEffect(() => {
    if (initialFontSignatureRef.current === fontSignature) return;
    initialFontSignatureRef.current = fontSignature;
    remeasureAndRepaint();
  }, [fontSignature, remeasureAndRepaint]);

  // Re-measure once web/system fonts finish loading after switching font family.
  useEffect(() => {
    if (!fontSignature || typeof document === "undefined" || !("fonts" in document) || !document.fonts) {
      return undefined;
    }
    let disposed = false;
    const fonts = document.fonts;
    const onDone = () => {
      if (!disposed) remeasureAndRepaint();
    };
    void fonts.ready.then(onDone).catch(() => undefined);
    fonts.addEventListener?.("loadingdone", onDone);
    return () => {
      disposed = true;
      fonts.removeEventListener?.("loadingdone", onDone);
    };
  }, [fontSignature, remeasureAndRepaint]);

  // Observe only the active original paragraph; coalesce layout deltas into one rAF (zero per-frame measurement).
  useEffect(() => {
    const target = measureTargetRef?.current;
    if (!target || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    let rafId: number | null = null;
    let lastW = target.clientWidth;
    let lastH = target.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextW = target.clientWidth;
      const nextH = target.clientHeight;
      if (Math.abs(nextW - lastW) < 0.5 && Math.abs(nextH - lastH) < 0.5) return;
      lastW = nextW;
      lastH = nextH;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        remeasureAndRepaint();
      });
    });
    observer.observe(target);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [measureTargetRef, remeasureAndRepaint]);

  useEffect(() => {
    if (isReducedMotionPreferred()) {
      return undefined;
    }
    let rafId: number | null = null;
    let timerId: number | null = null;
    let nextFrameAtMs = Number.NEGATIVE_INFINITY;
    let nextWordBoundaryMs = Number.POSITIVE_INFINITY;
    const clearScheduledUpdate = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearTimeout(timerId);
      rafId = null;
      timerId = null;
    };

    const requestFrame = () => {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncAndSchedule("frame");
      });
    };

    const syncAndSchedule = (source?: "clock" | "frame") => {
      clearScheduledUpdate();
      const nowMs = nowPerfMs();
      const positionMs = explicitPositionMs ?? (source === "clock"
        ? readInterpolatedPositionMs(nowMs)
        : clockRef.current!.sample(nowMs));
      const anchor = getPlaybackClockAnchor();
      const horizonMs = Math.min(
        anchor.positionMs + MAX_INTERPOLATION_LEAD_MS,
        anchor.durationMs > 0 ? anchor.durationMs : Number.POSITIVE_INFINITY,
      );
      if (limitFrameRate) {
        const regularFrameDue = nowMs + STAGE_SWEEP_FRAME_TOLERANCE_MS >= nextFrameAtMs;
        // A word attack and the playback horizon must be handled on their first frame.
        if (source === "frame" && !regularFrameDue && positionMs < Math.min(nextWordBoundaryMs, horizonMs)) {
          requestFrame();
          return;
        }
        if (regularFrameDue) {
          // Keep the cadence when a high-refresh frame arrives between deadlines.
          nextFrameAtMs = nextFrameAtMs + STAGE_SWEEP_INTERVAL_MS > nowMs
            ? nextFrameAtMs + STAGE_SWEEP_INTERVAL_MS
            : nowMs + STAGE_SWEEP_INTERVAL_MS;
        }
      }

      const { moving, nextWordMs } = applySweepAt(positionMs);
      nextWordBoundaryMs = nextWordMs;
      if (!playbackActive || explicitPositionMs !== undefined || !anchor.isPlaying) return;

      if (moving && positionMs < horizonMs) {
        requestFrame();
      } else if (!moving && nextWordMs <= horizonMs) {
        // The clock subscription reschedules boundaries outside the current interpolation window.
        timerId = window.setTimeout(() => {
          timerId = null;
          syncAndSchedule();
        }, Math.max(1, Math.ceil(nextWordMs - readInterpolatedPositionMs(nowMs))));
      }
    };

    syncAndSchedule();
    const unsubscribeClock = subscribePlaybackClock(() => syncAndSchedule("clock"));

    return () => {
      clearScheduledUpdate();
      unsubscribeClock();
    };
  }, [words, limitFrameRate, playbackActive, explicitPositionMs, applySweepAt]);

  return (
    <>
      {groups.map((group, groupIdx) => {
        if (!group.unbreakable) {
          const token = group.tokens[0]!;
          if (token.isWhitespaceOnly) {
            return <span key={token.index}>{token.text}</span>;
          }
          return (
            <span
              key={token.index}
              ref={(el) => {
                spanRefs.current[token.index] = el;
              }}
              className="lyrics-word"
              style={{ "--wipe-feather": `${token.featherPct}%` } as CSSProperties}
            >
              {token.text}
            </span>
          );
        }
        return (
          <span key={`g-${groupIdx}`} className="lyrics-word-group">
            {group.tokens.map((token) => (
              <span
                key={token.index}
                ref={(el) => {
                  spanRefs.current[token.index] = el;
                }}
                className="lyrics-word"
                style={{ "--wipe-feather": `${token.featherPct}%` } as CSSProperties}
              >
                {token.text}
              </span>
            ))}
          </span>
        );
      })}
    </>
  );
}

export function ScrollingLyrics({
  lyrics,
  activeIndex,
  pastCount,
  positionMs,
  sourceLabel,
  lyricsStatus,
  emptyMessage,
  onSeek,
  variant = "stage",
  centerOnMount = false,
  wordMotionEnabled = true,
  allowLineMotion,
  stroke = "existing",
  staticOnly = false,
  customPaletteActive = false,
  customStyle,
  lyricFontStyle,
  lyricFontKey,
  playbackActive = false,
  showTranslation = true,
  showRomanization = true,
  hideEyebrow = false,
}: ScrollingLyricsProps) {
  const effectiveLineMotion = allowLineMotion ?? wordMotionEnabled;
  const containerRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLDivElement | null)[]>([]);
  const activeOriginalRef = useRef<HTMLParagraphElement | null>(null);
  const flipAnimationsRef = useRef<Map<number, Animation>>(new Map());
  const prevLineVisualTopsRef = useRef<Map<number, number>>(new Map());
  const expectedScrollTopRef = useRef<number | null>(null);
  const manualScrollTimer = useRef<number | null>(null);
  const [userScrolling, setUserScrolling] = useState(false);
  const programmaticScroll = useRef(false);
  const programmaticScrollTimer = useRef<number | null>(null);
  const lastActiveIndex = useRef(-1);
  const hasCenteredLine = useRef(false);
  const initialLyricFontKeyRef = useRef(lyricFontKey);
  const mergedStyle = useMemo<CSSProperties | undefined>(() => {
    if (!customStyle && !lyricFontStyle) return undefined;
    if (!lyricFontStyle) return customStyle;
    if (!customStyle) return lyricFontStyle;
    return { ...customStyle, ...lyricFontStyle };
  }, [customStyle, lyricFontStyle]);

  // Continuous sub-poll line scheduler: subscribes to clockAnchor updates (every 500ms poll + seeks)
  // and arms exact boundary timers so every lyric line lands on-beat and Word #1 always starts at 0%.
  const [liveState, setLiveState] = useState<LiveLyricState | null>(null);
  useEffect(() => {
    if (!playbackActive || positionMs !== undefined || lyrics.length === 0) {
      setLiveState(null);
      return undefined;
    }

    let timerId: number | null = null;
    let disposed = false;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const syncAndSchedule = () => {
      clearTimer();
      if (disposed) return;
      const anchor = getPlaybackClockAnchor();
      if (!anchor.isPlaying) {
        setLiveState(null);
        return;
      }
      const nowMs = nowPerfMs();
      const nowPos = readInterpolatedPositionMs(nowMs);
      const trackKey = `${anchor.trackId ?? ""}:${anchor.generation}`;
      const { activeIdx, pastCnt, nextBoundaryMs } = computeLiveLyricSchedule(nowPos, lyrics);

      setLiveState((prev) =>
        prev &&
        prev.trackKey === trackKey &&
        prev.activeIdx === activeIdx &&
        prev.pastCnt === pastCnt
          ? prev
          : { trackKey, activeIdx, pastCnt },
      );

      if (nextBoundaryMs !== null) {
        const delayMs = nextBoundaryMs - nowPos;
        const remainingLeadBudget = MAX_INTERPOLATION_LEAD_MS - Math.max(0, nowMs - anchor.syncedAtMs);
        if (delayMs > 0 && delayMs <= remainingLeadBudget - 4) {
          timerId = window.setTimeout(syncAndSchedule, Math.max(4, Math.ceil(delayMs) + 2));
        }
      }
    };

    syncAndSchedule();
    const unsubscribe = subscribePlaybackClock(syncAndSchedule);
    return () => {
      disposed = true;
      clearTimer();
      unsubscribe();
    };
  }, [lyrics, playbackActive, positionMs]);

  const currentAnchor = playbackActive && positionMs === undefined ? getPlaybackClockAnchor() : null;
  const currentTrackKey = currentAnchor?.isPlaying
    ? `${currentAnchor.trackId ?? ""}:${currentAnchor.generation}`
    : null;
  const activeLiveState = currentTrackKey === null ? null
    : liveState?.trackKey === currentTrackKey ? liveState
    : computeLiveLyricSchedule(readInterpolatedPositionMs(), lyrics);

  const effectiveActiveIndex = activeLiveState ? activeLiveState.activeIdx : activeIndex;
  const effectivePastCount = activeLiveState ? activeLiveState.pastCnt : pastCount;

  // Snapshot current visual Y of nearby lines BEFORE scroll mutations so FLIP starts with 0.0px jump.
  const captureVisualPositions = useCallback((centerIdx: number) => {
    const container = containerRef.current;
    const map = prevLineVisualTopsRef.current;
    map.clear();
    if (!container || container.clientHeight <= 0 || centerIdx < 0) return;
    const containerTop = container.getBoundingClientRect().top;
    const start = Math.max(0, centerIdx - 6);
    const end = Math.min(lyrics.length - 1, centerIdx + 10);
    for (let i = start; i <= end; i += 1) {
      const el = lineRefs.current[i];
      if (!el) continue;
      map.set(i, el.getBoundingClientRect().top - containerTop);
    }
  }, [lyrics.length]);

  const activeIndexRef = useRef(effectiveActiveIndex);
  if (activeIndexRef.current !== effectiveActiveIndex) {
    captureVisualPositions(effectiveActiveIndex);
    activeIndexRef.current = effectiveActiveIndex;
  }

  const listId = useId();
  const seekable = Boolean(onSeek) && lyrics.length > 0;
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(() => clampIndex(effectiveActiveIndex, lyrics.length));
  const pointerOriginRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressResetTimerRef = useRef<number | null>(null);

  const effectiveFocusedIndex = keyboardActive
    ? clampIndex(focusedIndex, lyrics.length)
    : clampIndex(effectiveActiveIndex, lyrics.length);

  const cancelFlipAnimations = useCallback(() => {
    flipAnimationsRef.current.forEach((anim) => {
      try {
        anim.cancel();
      } catch {
        // Ignore already-finished animation handles.
      }
    });
    flipAnimationsRef.current.clear();
  }, []);

  const clearManualScroll = useCallback(() => {
    if (manualScrollTimer.current !== null) {
      window.clearTimeout(manualScrollTimer.current);
      manualScrollTimer.current = null;
    }
    setUserScrolling(false);
  }, []);

  const clearSuppressResetTimer = useCallback(() => {
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current);
      suppressResetTimerRef.current = null;
    }
  }, []);

  const releaseProgrammaticScrollSoon = useCallback((container: HTMLDivElement | null) => {
    if (programmaticScrollTimer.current !== null) {
      window.clearTimeout(programmaticScrollTimer.current);
      programmaticScrollTimer.current = null;
    }
    if (!container) {
      programmaticScroll.current = false;
      return;
    }
    const release = () => {
      programmaticScroll.current = false;
      if (programmaticScrollTimer.current !== null) {
        window.clearTimeout(programmaticScrollTimer.current);
        programmaticScrollTimer.current = null;
      }
    };
    container.addEventListener("scrollend", release, { once: true });
    programmaticScrollTimer.current = window.setTimeout(release, 600);
    return () => {
      container.removeEventListener("scrollend", release);
      if (programmaticScrollTimer.current !== null) {
        window.clearTimeout(programmaticScrollTimer.current);
        programmaticScrollTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    cancelFlipAnimations();
    prevLineVisualTopsRef.current.clear();
    setKeyboardActive(false);
    setFocusedIndex(clampIndex(activeIndexRef.current, lyrics.length));
    lineRefs.current.length = lyrics.length;
  }, [lyrics, cancelFlipAnimations]);

  const recenterActiveLine = useCallback(() => {
    const container = containerRef.current;
    const current = activeIndexRef.current;
    const active = current >= 0 ? lineRefs.current[current] : null;
    if (!container || !active || userScrolling || keyboardActive) return;
    cancelFlipAnimations();
    programmaticScroll.current = true;
    const anchorRatio = variant === "immersive" ? IMMERSIVE_ANCHOR_RATIO : STAGE_ANCHOR_RATIO;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.max(
      0,
      Math.min(maxScroll, active.offsetTop - container.clientHeight * anchorRatio + active.clientHeight / 2),
    );
    expectedScrollTopRef.current = targetTop;
    if (typeof container.scrollTo === "function") {
      container.scrollTo({ top: targetTop, behavior: "instant" });
    } else {
      container.scrollTop = targetTop;
    }
    releaseProgrammaticScrollSoon(container);
  }, [variant, userScrolling, keyboardActive, cancelFlipAnimations, releaseProgrammaticScrollSoon]);

  // Recenter after a tablet rotation or panel resize, without resetting outro state.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined" || userScrolling || keyboardActive) return;
    const observer = new ResizeObserver(() => {
      recenterActiveLine();
    });
    observer.observe(container);
    return () => { observer.disconnect(); };
  }, [userScrolling, keyboardActive, lyrics, variant, recenterActiveLine]);

  // Recenter cleanly when custom lyric font changes so taller/wrapping lines stay anchored without false manual scroll.
  useLayoutEffect(() => {
    if (initialLyricFontKeyRef.current === lyricFontKey) return;
    initialLyricFontKeyRef.current = lyricFontKey;
    recenterActiveLine();
  }, [lyricFontKey, recenterActiveLine]);

  useEffect(() => {
    if (!lyricFontKey || typeof document === "undefined" || !("fonts" in document) || !document.fonts) {
      return undefined;
    }
    let disposed = false;
    const fonts = document.fonts;
    const onDone = () => {
      if (!disposed) recenterActiveLine();
    };
    void fonts.ready.then(onDone).catch(() => undefined);
    fonts.addEventListener?.("loadingdone", onDone);
    return () => {
      disposed = true;
      fonts.removeEventListener?.("loadingdone", onDone);
    };
  }, [lyricFontKey, recenterActiveLine]);

  // Synchronous FLIP + Physical Spring Cascade before paint so line switches have 0px jump and silky elasticity.
  useLayoutEffect(() => {
    if (effectiveActiveIndex < 0) {
      lastActiveIndex.current = -1;
      prevLineVisualTopsRef.current.clear();
      return;
    }
    if (userScrolling || keyboardActive) {
      prevLineVisualTopsRef.current.clear();
      return;
    }
    const active = lineRefs.current[effectiveActiveIndex];
    const container = containerRef.current;
    if (!active || !container) return;
    const prevIndex = lastActiveIndex.current;
    if (effectiveActiveIndex === prevIndex) return;
    lastActiveIndex.current = effectiveActiveIndex;
    const initialStagePosition = variant === "stage" && !hasCenteredLine.current &&
      (centerOnMount || (wordMotionEnabled && Boolean(lyrics[effectiveActiveIndex]?.words?.length)));
    hasCenteredLine.current = true;

    const reducedMotion = isReducedMotionPreferred();
    programmaticScroll.current = true;

    const stepDiff = prevIndex >= 0 ? Math.abs(effectiveActiveIndex - prevIndex) : 999;
    const canRunFlipSpring =
      effectiveLineMotion &&
      !reducedMotion &&
      container.clientHeight > 0 &&
      typeof active.animate === "function" &&
      prevIndex >= 0 &&
      stepDiff >= 1 &&
      stepDiff <= 4;

    if (canRunFlipSpring) {
      // If render-phase snapshot was empty (e.g. returning from manual scroll), capture right before scroll jump.
      if (prevLineVisualTopsRef.current.size === 0) {
        captureVisualPositions(effectiveActiveIndex);
      }
      const oldVisualTops = new Map(prevLineVisualTopsRef.current);
      prevLineVisualTopsRef.current.clear();
      cancelFlipAnimations();

      const anchorRatio = variant === "immersive" ? IMMERSIVE_ANCHOR_RATIO : STAGE_ANCHOR_RATIO;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const targetTop = Math.max(
        0,
        Math.min(maxScroll, active.offsetTop - container.clientHeight * anchorRatio + active.clientHeight * 0.5),
      );
      expectedScrollTopRef.current = targetTop;
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ top: targetTop, behavior: "instant" });
      } else {
        container.scrollTop = targetTop;
      }

      const containerTopAfter = container.getBoundingClientRect().top;
      const forward = effectiveActiveIndex > prevIndex;
      const start = Math.max(0, effectiveActiveIndex - 5);
      const end = Math.min(lyrics.length - 1, effectiveActiveIndex + 9);

      for (let i = start; i <= end; i += 1) {
        const el = lineRefs.current[i];
        const oldY = oldVisualTops.get(i);
        if (!el || oldY === undefined || typeof el.animate !== "function") continue;
        const newY = el.getBoundingClientRect().top - containerTopAfter;
        const invertY = oldY - newY;
        if (Math.abs(invertY) < 0.75) continue;

        // Both departing and arriving focal lines move immediately (0ms); trailing lines ripple at 24ms.
        const waveIndex = forward
          ? Math.max(0, i - effectiveActiveIndex)
          : Math.max(0, effectiveActiveIndex - i);
        const delayMs = Math.min(168, waveIndex * 24);

        try {
          const anim = el.animate(buildSpringKeyframes(invertY), {
            duration: SPRING_DURATION_MS,
            delay: delayMs,
            easing: "linear",
            fill: "backwards",
          });
          flipAnimationsRef.current.set(i, anim);
          anim.onfinish = () => {
            if (flipAnimationsRef.current.get(i) === anim) {
              flipAnimationsRef.current.delete(i);
            }
          };
        } catch {
          // Ignore environments without Web Animations API support.
        }
      }
    } else {
      expectedScrollTopRef.current = null;
      cancelFlipAnimations();
      prevLineVisualTopsRef.current.clear();
      if (variant === "immersive" && container.clientHeight > 0 && typeof container.scrollTo === "function") {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const targetTop = Math.max(
          0,
          Math.min(
            maxScroll,
            active.offsetTop - container.clientHeight * IMMERSIVE_ANCHOR_RATIO + active.clientHeight * 0.5,
          ),
        );
        container.scrollTo({
          top: targetTop,
          behavior: reducedMotion ? "instant" : "smooth",
        });
      } else if (typeof active.scrollIntoView === "function") {
        active.scrollIntoView({ behavior: reducedMotion || initialStagePosition ? "instant" : "smooth", block: "center" });
      }
    }

    return releaseProgrammaticScrollSoon(container);
  }, [
    effectiveActiveIndex,
    userScrolling,
    keyboardActive,
    variant,
    centerOnMount,
    effectiveLineMotion,
    lyrics,
    captureVisualPositions,
    cancelFlipAnimations,
    releaseProgrammaticScrollSoon,
  ]);

  const handleScroll = useCallback(() => {
    if (programmaticScroll.current) return;
    const container = containerRef.current;
    if (
      container &&
      container.clientHeight > 0 &&
      expectedScrollTopRef.current !== null &&
      Math.abs(container.scrollTop - expectedScrollTopRef.current) <= 2
    ) {
      return;
    }

    expectedScrollTopRef.current = null;
    cancelFlipAnimations();
    setUserScrolling(true);
    if (manualScrollTimer.current !== null) {
      window.clearTimeout(manualScrollTimer.current);
    }
    manualScrollTimer.current = window.setTimeout(() => {
      setUserScrolling(false);
      manualScrollTimer.current = null;
      lastActiveIndex.current = -1;
    }, MANUAL_SCROLL_RESUME_MS);
  }, [cancelFlipAnimations]);

  useEffect(() => {
    return () => {
      cancelFlipAnimations();
      if (manualScrollTimer.current !== null) {
        window.clearTimeout(manualScrollTimer.current);
      }
      if (programmaticScrollTimer.current !== null) {
        window.clearTimeout(programmaticScrollTimer.current);
      }
      clearSuppressResetTimer();
    };
  }, [cancelFlipAnimations, clearSuppressResetTimer]);

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!seekable || event.button !== 0) return;
    clearSuppressResetTimer();
    suppressNextClickRef.current = false;
    pointerOriginRef.current = { x: event.clientX, y: event.clientY };
  }, [seekable, clearSuppressResetTimer]);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const origin = pointerOriginRef.current;
    if (!origin) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > DRAG_THRESHOLD_PX) {
      suppressNextClickRef.current = true;
    }
  }, []);

  const handlePointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const origin = pointerOriginRef.current;
    if (origin) {
      if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > DRAG_THRESHOLD_PX) {
        suppressNextClickRef.current = true;
      }
      pointerOriginRef.current = null;
    }
    if (suppressNextClickRef.current) {
      clearSuppressResetTimer();
      suppressResetTimerRef.current = window.setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressResetTimerRef.current = null;
      }, 0);
    }
  }, [clearSuppressResetTimer]);

  const handlePointerCancel = useCallback(() => {
    pointerOriginRef.current = null;
    clearSuppressResetTimer();
    suppressNextClickRef.current = false;
  }, [clearSuppressResetTimer]);

  const handleLineClick = useCallback((line: LyricLine, index: number) => {
    if (!onSeek) return;
    const suppressed = suppressNextClickRef.current;
    suppressNextClickRef.current = false;
    clearSuppressResetTimer();
    if (suppressed) return;
    if ((window.getSelection?.()?.toString().trim().length ?? 0) > 0) return;

    captureVisualPositions(index);
    clearManualScroll();
    setKeyboardActive(false);
    setFocusedIndex(index);
    setLiveState(null);
    onSeek(line.atMs);
  }, [onSeek, clearSuppressResetTimer, clearManualScroll, captureVisualPositions]);

  const handleContainerKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!seekable || !onSeek) return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      cancelFlipAnimations();
      const base = keyboardActive ? focusedIndex : effectiveActiveIndex;
      const next = event.key === "ArrowDown"
        ? clampIndex(base + 1, lyrics.length)
        : clampIndex((base < 0 ? 0 : base) - 1, lyrics.length);
      setKeyboardActive(true);
      setFocusedIndex(next);

      const target = lineRefs.current[next];
      if (target && typeof target.scrollIntoView === "function") {
        programmaticScroll.current = true;
        target.scrollIntoView({ block: "nearest" });
        releaseProgrammaticScrollSoon(containerRef.current);
      }
      return;
    }

    if (event.key === "Enter") {
      const targetIndex = clampIndex(keyboardActive ? focusedIndex : effectiveActiveIndex, lyrics.length);
      const targetLine = lyrics[targetIndex];
      if (!targetLine) return;
      event.preventDefault();
      captureVisualPositions(targetIndex);
      clearManualScroll();
      setKeyboardActive(false);
      setFocusedIndex(targetIndex);
      setLiveState(null);
      onSeek(targetLine.atMs);
      return;
    }

    if (event.key === "Escape") {
      if (!keyboardActive && !userScrolling) return;
      event.preventDefault();
      if (keyboardActive) {
        event.stopPropagation();
      }
      setKeyboardActive(false);
      setFocusedIndex(clampIndex(effectiveActiveIndex, lyrics.length));
      clearManualScroll();
      lastActiveIndex.current = -1;
    }
  }, [
    seekable,
    onSeek,
    keyboardActive,
    focusedIndex,
    effectiveActiveIndex,
    lyrics,
    userScrolling,
    cancelFlipAnimations,
    captureVisualPositions,
    clearManualScroll,
    releaseProgrammaticScrollSoon,
  ]);

  const handleContainerBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (!seekable) return;
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setKeyboardActive(false);
    }
  }, [seekable]);

  const rootClassName = variant === "immersive"
    ? "lyrics-scroll lyrics-scroll--immersive"
    : "lyrics-scroll";

  const effectiveActiveStrokePreview = resolveEffectiveStroke(stroke, {
    motionAllowed: wordMotionEnabled && !staticOnly && !isReducedMotionPreferred(),
    staticOnly,
  });
  const isCustomLyrics = customPaletteActive || stroke !== "existing";

  if (lyrics.length === 0) {
    const emptyStatus = lyricsStatus === "error"
      ? "error"
      : lyricsStatus === "pending"
        ? "pending"
        : "empty";
    return (
      <section
        aria-label="同步歌词"
        className={rootClassName}
        data-lyric-custom={isCustomLyrics ? "true" : undefined}
        data-lyric-font={lyricFontKey ? "custom" : undefined}
        data-lyric-stroke={effectiveActiveStrokePreview}
        data-lyrics-status={emptyStatus}
        data-word-motion={effectiveLineMotion ? "on" : "off"}
        style={mergedStyle}
      >
        {!hideEyebrow ? <p className="lyrics-scroll__eyebrow">正在播放 · 歌词</p> : null}
        <div className="lyrics-scroll__empty">
          <p className="lyrics-scroll__line lyrics-scroll__line--active">{emptyMessage ?? "暂无歌词"}</p>
        </div>
      </section>
    );
  }

  const eyebrowLabel = sourceLabel ? `正在播放 · 歌词 · ${sourceLabel}` : "正在播放 · 歌词";

  return (
    <section
      aria-label="同步歌词"
      className={rootClassName}
      data-lyric-custom={isCustomLyrics ? "true" : undefined}
      data-lyric-font={lyricFontKey ? "custom" : undefined}
      data-lyric-stroke={effectiveActiveStrokePreview}
      data-lyrics-status={lyricsStatus ?? "ready"}
      data-word-motion={effectiveLineMotion ? "on" : "off"}
      style={mergedStyle}
    >
      {!hideEyebrow ? <p className="lyrics-scroll__eyebrow">{eyebrowLabel}</p> : null}
      <div
        ref={containerRef}
        className="lyrics-scroll__container"
        role={seekable ? "listbox" : undefined}
        aria-label={seekable ? "歌词列表" : undefined}
        tabIndex={seekable ? 0 : undefined}
        aria-activedescendant={seekable && effectiveFocusedIndex >= 0 ? `${listId}-line-${effectiveFocusedIndex}` : undefined}
        onScroll={handleScroll}
        onKeyDown={seekable ? handleContainerKeyDown : undefined}
        onBlur={seekable ? handleContainerBlur : undefined}
        onPointerDown={seekable ? handlePointerDown : undefined}
        onPointerMove={seekable ? handlePointerMove : undefined}
        onPointerUp={seekable ? handlePointerUp : undefined}
        onPointerCancel={seekable ? handlePointerCancel : undefined}
      >
        <div className="lyrics-scroll__spacer lyrics-scroll__spacer--top" />

        {lyrics.map((line, index) => {
          const isActive = index === effectiveActiveIndex;
          const isPast = !isActive && (
            effectivePastCount !== undefined
              ? index < effectivePastCount
              : positionMs !== undefined
                ? line.atMs <= positionMs
                : effectiveActiveIndex >= 0 && index < effectiveActiveIndex
          );
          const isKeyboardFocused = seekable && keyboardActive && index === effectiveFocusedIndex;
          const lineId = seekable ? `${listId}-line-${index}` : undefined;
          const hasWordTimings = Boolean(line.words && line.words.length > 0);
          const wordSweepAllowed = Boolean(wordMotionEnabled && !staticOnly && hasWordTimings);
          const lineStroke = isActive
            ? resolveEffectiveStroke(stroke, { motionAllowed: wordSweepAllowed, staticOnly })
            : undefined;
          const hasWordWipe = Boolean(
            isActive &&
              (lineStroke === "existing"
                ? wordSweepAllowed
                : lineStroke === "sweep" || lineStroke === "wash"),
          );
          const distance = variant === "immersive" && effectiveLineMotion && !userScrolling
            ? distanceBucket(index, effectiveActiveIndex)
            : undefined;
          const cls = [
            "lyrics-scroll__line",
            isActive && "lyrics-scroll__line--active",
            hasWordWipe && "lyrics-scroll__line--word-wipe",
            isActive && lineStroke === "line" && "lyrics-scroll__line--gradient-stroke",
            isActive && lineStroke === "solid" && "lyrics-scroll__line--solid-stroke",
            isPast && "lyrics-scroll__line--past",
            !isActive && !isPast && "lyrics-scroll__line--upcoming",
            seekable && "lyrics-scroll__line--seekable",
            isKeyboardFocused && "lyrics-scroll__line--keyboard-active",
          ]
            .filter(Boolean)
            .join(" ");

          return (
            <div
              key={line.atMs + "-" + index}
              id={lineId}
              ref={(el) => {
                lineRefs.current[index] = el;
              }}
              className={cls}
              data-distance={distance}
              data-line-stroke={lineStroke}
              role={seekable ? "option" : undefined}
              aria-selected={seekable ? (keyboardActive ? isKeyboardFocused : isActive) : undefined}
              aria-current={isActive ? "true" : undefined}
              onClick={seekable ? () => handleLineClick(line, index) : undefined}
            >
              <div className="lyrics-scroll__line-body">
                {hasWordWipe && line.words ? (
                  <>
                    <p
                      ref={isActive ? activeOriginalRef : undefined}
                      className="lyrics-scroll__original"
                      aria-hidden="true"
                    >
                      <ActiveWordSpans
                        words={line.words}
                        limitFrameRate={variant === "stage"}
                        playbackActive={playbackActive}
                        explicitPositionMs={positionMs}
                        fontSignature={lyricFontKey}
                        measureTargetRef={activeOriginalRef}
                      />
                    </p>
                    <p
                      className="sr-only"
                      aria-live={isActive ? "polite" : undefined}
                      aria-atomic={isActive ? "true" : undefined}
                    >
                      {line.original}
                    </p>
                  </>
                ) : (
                  <p
                    className="lyrics-scroll__original"
                    aria-live={isActive ? "polite" : undefined}
                    aria-atomic={isActive ? "true" : undefined}
                  >
                    {line.original}
                  </p>
                )}
                {showTranslation && line.translation ? (
                  <p className="lyrics-scroll__translation">{line.translation}</p>
                ) : null}
                {showRomanization && line.romanized ? (
                  <p className="lyrics-scroll__romanized">{line.romanized}</p>
                ) : null}
              </div>
              {seekable ? (
                <span className="lyrics-scroll__timestamp" aria-hidden="true">
                  {formatMmSs(line.atMs)}
                </span>
              ) : null}
            </div>
          );
        })}

        <div className="lyrics-scroll__spacer lyrics-scroll__spacer--bottom" />
      </div>

      {userScrolling ? (
        <button
          type="button"
          className="lyrics-scroll__back-button"
          onClick={() => {
            clearManualScroll();
            lastActiveIndex.current = -1;
          }}
        >
          回到当前
        </button>
      ) : null}
    </section>
  );
}
