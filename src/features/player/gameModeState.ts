import { hasPlaybackTransport, invokePlayback, isRemotePlayback } from "../../backend/playbackTransport";

export interface CacheStatus {
  enabled: boolean;
  preloadEnabled: boolean;
  available: boolean;
  usedBytes: number;
  limitMib: number;
  gameModeEnabled: boolean;
  gameModeLimitKbPerSec: number;
}

export type CacheRequest =
  | { action: "status" | "clear" }
  | { action: "configure"; enabled: boolean; limitMib: number; preloadEnabled?: boolean }
  | { action: "configureGameMode"; enabled: boolean; limitKbPerSec: number };

export const MIN_GAME_MODE_LIMIT = 16;
export const MAX_GAME_MODE_LIMIT = 16384;
export const GAME_MODE_CACHE_STORAGE_KEY = "qqmusic_game_mode_cached";

function readInitialCachedGameMode(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(GAME_MODE_CACHE_STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

let latestGameModeEnabled = readInitialCachedGameMode();
const gameModeListeners = new Set<(enabled: boolean) => void>();

export function publishGameModeEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (enabled) localStorage.setItem(GAME_MODE_CACHE_STORAGE_KEY, "on");
      else localStorage.removeItem(GAME_MODE_CACHE_STORAGE_KEY);
    }
  } catch {
    // Storage errors must not block playback or settings.
  }
  if (latestGameModeEnabled === enabled) return;
  latestGameModeEnabled = enabled;
  gameModeListeners.forEach((listener) => listener(enabled));
}

export function getGameModeEnabledSnapshot(): boolean {
  return latestGameModeEnabled;
}

export function subscribeGameModeEnabled(listener: (enabled: boolean) => void): () => void {
  gameModeListeners.add(listener);
  return () => {
    gameModeListeners.delete(listener);
  };
}

export async function hydrateGameModeStatus(): Promise<void> {
  if (!hasPlaybackTransport() || isRemotePlayback()) return;
  try {
    await readMediaCacheStatus({ action: "status" });
  } catch {
    // Keep cached local preference when backend status is unavailable.
  }
}

export function validGameModeLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= MIN_GAME_MODE_LIMIT && value <= MAX_GAME_MODE_LIMIT;
}

export async function readMediaCacheStatus(request: CacheRequest): Promise<CacheStatus> {
  const value = await invokePlayback("media_cache_control", { request }) as Partial<CacheStatus> | null;
  if (!value || typeof value.enabled !== "boolean" || typeof value.preloadEnabled !== "boolean" || typeof value.available !== "boolean"
    || typeof value.limitMib !== "number" || !Number.isSafeInteger(value.limitMib)
    || typeof value.usedBytes !== "number" || !Number.isSafeInteger(value.usedBytes) || value.usedBytes < 0
    || typeof value.gameModeEnabled !== "boolean" || !validGameModeLimit(value.gameModeLimitKbPerSec)) {
    throw new Error("media_cache_invalid_response");
  }
  const { enabled, preloadEnabled, available, usedBytes, limitMib, gameModeEnabled, gameModeLimitKbPerSec } = value;
  publishGameModeEnabled(gameModeEnabled);
  return { enabled, preloadEnabled, available, usedBytes, limitMib, gameModeEnabled, gameModeLimitKbPerSec };
}

