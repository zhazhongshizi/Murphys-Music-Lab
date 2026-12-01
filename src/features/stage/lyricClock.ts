import type { TimedLyricWord } from "../../contracts/lyrics";
import { getPlaybackClockAnchor } from "../player/playerStore";

/**
 * Maximum interpolation lead ahead of the last authoritative snapshot.
 * Covers 500ms focused polls, focus->blur transition gaps, and 2000ms unfocused polls.
 */
export const MAX_INTERPOLATION_LEAD_MS = 3_200;
const SEEK_JUMP_THRESHOLD_MS = 160;

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Computes the current playback position in milliseconds with bounded local interpolation.
 */
export function readInterpolatedPositionMs(nowMs = nowPerfMs()): number {
  const anchor = getPlaybackClockAnchor();
  if (!anchor.isPlaying) {
    return anchor.positionMs;
  }
  const elapsed = Math.max(0, Math.min(MAX_INTERPOLATION_LEAD_MS, nowMs - anchor.syncedAtMs));
  const raw = anchor.positionMs + elapsed;
  return anchor.durationMs > 0 ? Math.min(anchor.durationMs, raw) : raw;
}

/**
 * Monotonic smoother for per-frame word progress so minor +/-20ms poll jitter
 * never causes a karaoke wipe to visibly step backwards, while real seeks snap immediately.
 */
export class SmoothPlaybackClock {
  private lastPositionMs = -1;
  private lastTrackKey = "";

  sample(nowMs = nowPerfMs()): number {
    const anchor = getPlaybackClockAnchor();
    const key = `${anchor.trackId ?? ""}:${anchor.generation}`;
    const target = readInterpolatedPositionMs(nowMs);
    if (key !== this.lastTrackKey || this.lastPositionMs < 0) {
      this.lastTrackKey = key;
      this.lastPositionMs = target;
      return target;
    }
    const delta = target - this.lastPositionMs;
    if (Math.abs(delta) > SEEK_JUMP_THRESHOLD_MS) {
      this.lastPositionMs = target;
      return target;
    }
    if (delta < 0) {
      // Hold steady across minor negative poll jitter rather than rewinding the wipe.
      return this.lastPositionMs;
    }
    this.lastPositionMs = target;
    return target;
  }

  reset(): void {
    this.lastPositionMs = -1;
    this.lastTrackKey = "";
  }
}

export interface WordSweepState {
  /** Karaoke wipe fill ratio in [0, 1]. */
  readonly progress: number;
  /** Vertical syllable float intensity in [0, 1]. */
  readonly lift: number;
}

export function computeWordSweep(word: TimedLyricWord, positionMs: number): WordSweepState {
  if (positionMs < word.atMs) {
    return { progress: 0, lift: 0 };
  }
  if (word.durationMs <= 0) {
    return { progress: 1, lift: 1 };
  }
  const elapsed = positionMs - word.atMs;
  if (elapsed >= word.durationMs) {
    return { progress: 1, lift: 1 };
  }
  const progress = Math.max(0, Math.min(1, elapsed / word.durationMs));
  // Crisp vocal-attack float over the first 48% of the syllable (36..135ms) so Word #1 visibly pops on-beat.
  const liftWindow = Math.max(36, Math.min(135, word.durationMs * 0.48));
  const liftRaw = Math.min(1, elapsed / liftWindow);
  const lift = 1 - Math.pow(1 - liftRaw, 2.4);
  return { progress, lift };
}
