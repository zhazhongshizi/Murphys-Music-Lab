import { createSchemaGuards } from "./schemaGuards";
import { hasPlaybackTransport, invokePlayback, playbackSessionIdentity } from "./playbackTransport";
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const CACHE_KEY = /^[A-Za-z0-9_-]{1,128}$/;

export const COVER_COMMAND = "cover_get" as const;

export interface CoverImagePayload {
  readonly mimeType: "image/jpeg" | "image/png" | "image/webp";
  readonly bytes: Uint8Array;
}

export class CoverAdapterError extends Error {
  readonly code: "QMG-COVER-001" | "QMG-COVER-002";

  constructor(code: CoverAdapterError["code"]) {
    super(code);
    this.name = "CoverAdapterError";
    this.code = code;
  }
}

const { exactRecord } = createSchemaGuards(invalid);

function invalid(): never {
  throw new CoverAdapterError("QMG-COVER-002");
}

function isTauriRuntime(): boolean {
  return hasPlaybackTransport();
}

function parseMimeType(value: unknown): CoverImagePayload["mimeType"] {
  if (value === "image/jpeg" || value === "image/png" || value === "image/webp") return value;
  return invalid();
}

export function parseCoverPayload(value: unknown): CoverImagePayload {
  const record = exactRecord(value, ["mimeType", "bytes"]);
  const mimeType = parseMimeType(record.mimeType);
  const binary = record.bytes instanceof Uint8Array ? record.bytes
    : record.bytes instanceof ArrayBuffer ? new Uint8Array(record.bytes) : null;
  if (binary) {
    if (!binary.byteLength || binary.byteLength > MAX_COVER_BYTES) return invalid();
    return { mimeType, bytes: binary };
  }
  if (!Array.isArray(record.bytes) || record.bytes.length === 0 || record.bytes.length > MAX_COVER_BYTES) {
    return invalid();
  }
  if (!record.bytes.every((byte) => Number.isInteger(byte) && (byte as number) >= 0 && (byte as number) <= 255)) {
    return invalid();
  }
  return { mimeType, bytes: Uint8Array.from(record.bytes as number[]) };
}

async function invoke(command: string, payload: Record<string, unknown>): Promise<unknown> {
  if (!isTauriRuntime()) throw new CoverAdapterError("QMG-COVER-001");
  try {
    return await invokePlayback(command, payload);
  } catch (error) {
    if (error instanceof CoverAdapterError) throw error;
    throw new CoverAdapterError("QMG-COVER-001");
  }
}

const cachedImages = new Map<string, CoverImagePayload>();
const pendingImages = new Map<string, Promise<CoverImagePayload>>();
let cacheSession = playbackSessionIdentity();
let cachedBytes = 0;
const MAX_CACHED_BYTES = 32 * 1024 * 1024;

function readImage(cacheKey: string, kind: "album" | "artist" | "playlist"): Promise<CoverImagePayload> {
  if (!CACHE_KEY.test(cacheKey)) return Promise.reject(new CoverAdapterError("QMG-COVER-002"));
  const session = playbackSessionIdentity();
  if (cacheSession !== session) {
    cacheSession = session;
    cachedImages.clear(); pendingImages.clear(); cachedBytes = 0;
  }
  if (!isTauriRuntime()) return Promise.reject(new CoverAdapterError("QMG-COVER-001"));
  const key = `${kind}:${cacheKey}`;
  const cached = cachedImages.get(key);
  if (cached) {
    cachedImages.delete(key); cachedImages.set(key, cached);
    return Promise.resolve(cached);
  }
  const existing = pendingImages.get(key);
  if (existing) return existing;
  const pending = invoke(COVER_COMMAND, { cacheKey, ...(kind !== "album" ? { kind } : {}) })
    .then(parseCoverPayload).then(image => {
      if (session === playbackSessionIdentity() && cacheSession === session) {
        cachedImages.set(key, image); cachedBytes += image.bytes.byteLength;
        while (cachedImages.size > 128 || cachedBytes > MAX_CACHED_BYTES) {
          const oldest = cachedImages.keys().next().value!;
          cachedBytes -= cachedImages.get(oldest)!.bytes.byteLength;
          cachedImages.delete(oldest);
        }
      }
      return image;
    }).finally(() => { if (pendingImages.get(key) === pending) pendingImages.delete(key); });
  pendingImages.set(key, pending);
  return pending;
}

export function getCoverImage(cacheKey: string): Promise<CoverImagePayload> {
  return readImage(cacheKey, "album");
}

export function getPlaylistImage(cacheKey: string): Promise<CoverImagePayload> {
  return readImage(cacheKey, "playlist");
}

export async function getArtistImage(avatarCacheKey: string): Promise<CoverImagePayload> {
  return readImage(avatarCacheKey, "artist");
}

export interface CoverObjectUrlLease {
  readonly url: string;
  readonly mimeType: CoverImagePayload["mimeType"];
  readonly cacheKey: string;
  release(): void;
}

export interface AcquireCoverObjectUrlOptions {
  readonly signal?: AbortSignal;
}

interface ActiveObjectUrlEntry {
  readonly cacheKey: string;
  readonly url: string;
  readonly mimeType: CoverImagePayload["mimeType"];
  refCount: number;
  revoked: boolean;
}

interface PendingWaiter {
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  resolve(lease: CoverObjectUrlLease): void;
  reject(reason?: unknown): void;
}

interface PendingObjectUrlEntry {
  readonly waiters: Set<PendingWaiter>;
}

let urlSession = playbackSessionIdentity();
let activeObjectUrls = new Map<string, ActiveObjectUrlEntry>();
let pendingObjectUrls = new Map<string, PendingObjectUrlEntry>();

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function syncObjectUrlSession(session: number) {
  if (urlSession === session) return;
  urlSession = session;
  activeObjectUrls = new Map();
  pendingObjectUrls = new Map();
}

function createObjectUrlLease(
  entry: ActiveObjectUrlEntry,
  sessionActiveMap: Map<string, ActiveObjectUrlEntry>,
): CoverObjectUrlLease {
  let released = false;
  return {
    url: entry.url,
    mimeType: entry.mimeType,
    cacheKey: entry.cacheKey,
    release() {
      if (released) return;
      released = true;
      entry.refCount -= 1;
      if (entry.refCount <= 0 && !entry.revoked) {
        entry.revoked = true;
        if (sessionActiveMap.get(entry.cacheKey) === entry) {
          sessionActiveMap.delete(entry.cacheKey);
        }
        URL.revokeObjectURL(entry.url);
      }
    },
  };
}

export function acquireCoverObjectUrl(
  cacheKey: string,
  options?: AcquireCoverObjectUrlOptions,
): Promise<CoverObjectUrlLease> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (!CACHE_KEY.test(cacheKey)) {
    return Promise.reject(new CoverAdapterError("QMG-COVER-002"));
  }
  const session = playbackSessionIdentity();
  syncObjectUrlSession(session);
  const sessionActiveMap = activeObjectUrls;
  const sessionPendingMap = pendingObjectUrls;

  const active = sessionActiveMap.get(cacheKey);
  if (active && active.refCount > 0 && !active.revoked) {
    active.refCount += 1;
    return Promise.resolve(createObjectUrlLease(active, sessionActiveMap));
  }

  return new Promise<CoverObjectUrlLease>((resolve, reject) => {
    let pending = sessionPendingMap.get(cacheKey);
    const isCreator = !pending;
    if (!pending) {
      pending = { waiters: new Set() };
      sessionPendingMap.set(cacheKey, pending);
    }

    const waiter: PendingWaiter = {
      signal,
      resolve,
      reject,
      onAbort: signal
        ? () => {
            if (!pending!.waiters.delete(waiter)) return;
            if (pending!.waiters.size === 0 && sessionPendingMap.get(cacheKey) === pending) {
              sessionPendingMap.delete(cacheKey);
            }
            reject(createAbortError());
          }
        : undefined,
    };

    if (signal && waiter.onAbort) {
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    pending.waiters.add(waiter);

    if (!isCreator) return;

    const currentPending = pending;
    void readImage(cacheKey, "album").then(
      (image) => {
        if (sessionPendingMap.get(cacheKey) === currentPending) {
          sessionPendingMap.delete(cacheKey);
        }
        const liveWaiters = Array.from(currentPending.waiters);
        currentPending.waiters.clear();
        for (const item of liveWaiters) {
          if (item.signal && item.onAbort) {
            item.signal.removeEventListener("abort", item.onAbort);
          }
        }
        if (liveWaiters.length === 0) return;

        let url: string;
        try {
          const blobBytes = new ArrayBuffer(image.bytes.byteLength);
          new Uint8Array(blobBytes).set(image.bytes);
          url = URL.createObjectURL(new Blob([blobBytes], { type: image.mimeType }));
        } catch (error) {
          for (const item of liveWaiters) {
            item.reject(error);
          }
          return;
        }

        const entry: ActiveObjectUrlEntry = {
          cacheKey,
          url,
          mimeType: image.mimeType,
          refCount: liveWaiters.length,
          revoked: false,
        };
        if (session === playbackSessionIdentity() && urlSession === session && activeObjectUrls === sessionActiveMap) {
          sessionActiveMap.set(cacheKey, entry);
        }
        for (const item of liveWaiters) {
          item.resolve(createObjectUrlLease(entry, sessionActiveMap));
        }
      },
      (error) => {
        if (sessionPendingMap.get(cacheKey) === currentPending) {
          sessionPendingMap.delete(cacheKey);
        }
        const liveWaiters = Array.from(currentPending.waiters);
        currentPending.waiters.clear();
        for (const item of liveWaiters) {
          if (item.signal && item.onAbort) {
            item.signal.removeEventListener("abort", item.onAbort);
          }
          item.reject(error);
        }
      },
    );
  });
}
