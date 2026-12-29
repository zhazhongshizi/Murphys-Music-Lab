import { useSyncExternalStore } from "react";

export interface ReactiveAudioLevels {
  readonly low: number;
  readonly mid: number;
  readonly high: number;
}

export const ZERO_AUDIO_LEVELS: ReactiveAudioLevels = Object.freeze({
  low: 0,
  mid: 0,
  high: 0,
});

export const SIMULATED_PREVIEW_BPM = 86;
export const PAUSE_COAST_SECONDS = 0.38;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function frac(value: number): number {
  return value - Math.floor(value);
}

function bandEnergy(
  bands: readonly number[],
  start: number,
  endExclusive: number,
): number {
  const safeStart = Math.max(0, Math.min(bands.length, start));
  const safeEnd = Math.max(safeStart, Math.min(bands.length, endExclusive));
  const count = safeEnd - safeStart;
  if (count <= 0) return 0;

  let sumSq = 0;
  let peak = 0;
  for (let i = safeStart; i < safeEnd; i += 1) {
    const mag = clamp01(bands[i] ?? 0);
    sumSq += mag * mag;
    if (mag > peak) peak = mag;
  }
  const rms = Math.sqrt(sumSq / count);
  return clamp01((0.62 * rms + 0.38 * peak - 0.06) * 1.22);
}

/**
 * Extracts normalized low / mid / high reactivity bands from the player's
 * 24 log-spaced real spectrum bands (45 Hz .. 16 kHz):
 * - bands [0..6)   ≈ 45–195 Hz    (bass / kick)
 * - bands [6..16)  ≈ 195–2258 Hz  (vocals / harmonic body)
 * - bands [16..23) ≈ 2258–12520 Hz (treble / hi-hat / air)
 */
export function extractReactiveBandsFromSpectrum(
  bands: readonly number[] | null | undefined,
): ReactiveAudioLevels {
  if (!bands || bands.length === 0) return ZERO_AUDIO_LEVELS;
  const low = bandEnergy(bands, 0, 6);
  const mid = bandEnergy(bands, 6, 16);
  const high = clamp01(1.32 * bandEnergy(bands, 16, Math.min(23, bands.length)));
  return { low, mid, high };
}

/**
 * Preview-only deterministic 86 BPM beat generator ported from the approved
 * Material Lab demo. MUST NEVER be used during real playback scenes.
 */
export function sampleSimulatedBeat(clockSec: number): ReactiveAudioLevels {
  const beat = (Math.max(0, clockSec) * SIMULATED_PREVIEW_BPM) / 60;
  const low =
    Math.exp(-frac(beat) * 6.8) * (0.7 + 0.28 * Math.cos(Math.floor(beat) * Math.PI));
  const mid = 0.44 + 0.24 * Math.sin(beat * 1.57) + 0.19 * Math.sin(beat * 3.14 + 0.4);
  const high = 0.13 + 0.69 * Math.exp(-frac(beat * 2 + 0.1) * 6);
  return {
    low: clamp01(low),
    mid: clamp01(mid),
    high: clamp01(high),
  };
}

/** Smooth asymmetric attack/release envelope follower matching the demo feel. */
export function stepAudioEnvelope(
  current: ReactiveAudioLevels,
  target: ReactiveAudioLevels,
  dtSec: number,
): ReactiveAudioLevels {
  const dt = Math.max(0, Math.min(0.12, dtSec));
  const attack = 1 - Math.exp(-dt * 16);
  const release = 1 - Math.exp(-dt * 5.5);
  const lerp = (from: number, to: number) =>
    from + (to - from) * (to > from ? attack : release);
  return {
    low: clamp01(lerp(current.low, target.low)),
    mid: clamp01(lerp(current.mid, target.mid)),
    high: clamp01(lerp(current.high, target.high)),
  };
}

/** Advances the continuous material motion clock matching the demo pacing. */
export function advanceMaterialMotion(
  currentMotion: number,
  dtSec: number,
  speed: number,
  energy: number,
  lowLevel: number,
  coastFactor = 1,
): number {
  const dt = Math.max(0, Math.min(0.12, dtSec));
  const clampedCoast = clamp01(coastFactor);
  return (
    currentMotion +
    dt *
      speed *
      clampedCoast *
      (0.52 + 0.8 * energy + 0.32 * lowLevel * energy)
  );
}

// ---------------------------------------------------------------------------
// Ref-counted live spectrum demand shared across all visible dynamic material
// surfaces (Stage, Immersive Lyrics, Rhine, and Color Lab live preview).
// Coalesces same-commit unmount/remount transitions via microtask so switching
// between two reactive scenes never tears down WASAPI process loopback.
// ---------------------------------------------------------------------------

let demandCount = 0;
let publishedDemand = false;
let notifyScheduled = false;
const demandListeners = new Set<() => void>();

function flushDemandNotification(): void {
  notifyScheduled = false;
  const next = demandCount > 0;
  if (next === publishedDemand) return;
  publishedDemand = next;
  demandListeners.forEach((listener) => listener());
}

function scheduleDemandNotification(): void {
  if (notifyScheduled) return;
  notifyScheduled = true;
  queueMicrotask(flushDemandNotification);
}

export function acquireReactiveMaterialSpectrumDemand(): () => void {
  demandCount += 1;
  scheduleDemandNotification();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    demandCount = Math.max(0, demandCount - 1);
    scheduleDemandNotification();
  };
}

export function getReactiveMaterialSpectrumDemandSnapshot(): boolean {
  return publishedDemand;
}

export function subscribeReactiveMaterialSpectrumDemand(listener: () => void): () => void {
  demandListeners.add(listener);
  return () => {
    demandListeners.delete(listener);
  };
}

export function useReactiveMaterialSpectrumDemand(): boolean {
  return useSyncExternalStore(
    subscribeReactiveMaterialSpectrumDemand,
    getReactiveMaterialSpectrumDemandSnapshot,
    getReactiveMaterialSpectrumDemandSnapshot,
  );
}

/** Test teardown helper: clears all active demand immediately. */
export function resetReactiveMaterialSpectrumDemand(): void {
  demandCount = 0;
  publishedDemand = false;
  notifyScheduled = false;
  demandListeners.clear();
}
