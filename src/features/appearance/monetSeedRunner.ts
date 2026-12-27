import { extractMonetCoverSeed } from "./monetSeed";
import type { MonetWorkerRequest, MonetWorkerResponse } from "./monetWorker";
import type { MonetCoverSeed } from "./types";

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Monet seed extraction aborted", "AbortError");
  }
  const error = new Error("Monet seed extraction aborted");
  error.name = "AbortError";
  return error;
}

interface PendingJob {
  readonly id: number;
  readonly rgba: Uint8ClampedArray;
  readonly signal?: AbortSignal;
  readonly resolve: (seed: MonetCoverSeed) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanupAbort: () => void;
  settled: boolean;
}

let nextJobId = 1;
let workerInstance: Worker | null = null;
let workerUnavailable = false;
let inFlightJob: PendingJob | null = null;
let queuedJob: PendingJob | null = null;

function settleJobReject(job: PendingJob, error: unknown): void {
  if (job.settled) return;
  job.settled = true;
  job.cleanupAbort();
  job.reject(error);
}

function settleJobResolve(job: PendingJob, seed: MonetCoverSeed): void {
  if (job.settled) return;
  job.settled = true;
  job.cleanupAbort();
  job.resolve(seed);
}

function runInlineFallback(job: PendingJob, yieldMacrotask: boolean): void {
  const execute = () => {
    if (job.settled || job.signal?.aborted) {
      settleJobReject(job, createAbortError());
      return;
    }
    try {
      const seed = extractMonetCoverSeed(job.rgba);
      if (job.settled || job.signal?.aborted) {
        settleJobReject(job, createAbortError());
        return;
      }
      settleJobResolve(job, seed);
    } catch (error) {
      settleJobReject(job, error);
    }
  };

  if (yieldMacrotask && typeof setTimeout === "function") {
    setTimeout(execute, 0);
  } else {
    void Promise.resolve().then(execute);
  }
}

function teardownWorkerAndFallback(): void {
  workerUnavailable = true;
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // Ignore worker termination errors.
    }
    workerInstance = null;
  }
  const active = inFlightJob;
  const queued = queuedJob;
  inFlightJob = null;
  queuedJob = null;
  if (active && !active.settled) {
    runInlineFallback(active, true);
  }
  if (queued && !queued.settled) {
    runInlineFallback(queued, true);
  }
}

function getOrCreateWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (workerInstance) return workerInstance;
  if (typeof Worker !== "function") {
    workerUnavailable = true;
    return null;
  }
  try {
    const worker = new Worker(new URL("./monetWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<MonetWorkerResponse>) => {
      const data = event.data;
      const current = inFlightJob;
      if (current && current.id === data.id) {
        inFlightJob = null;
        if (current.settled || current.signal?.aborted) {
          settleJobReject(current, createAbortError());
        } else if (data.seed) {
          settleJobResolve(current, data.seed);
        } else {
          settleJobReject(current, new Error(data.error || "monet_worker_failed"));
        }
      }
      pumpQueue();
    };
    worker.onerror = () => {
      teardownWorkerAndFallback();
    };
    workerInstance = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function dispatchToWorker(worker: Worker, job: PendingJob): void {
  if (job.settled || job.signal?.aborted) {
    settleJobReject(job, createAbortError());
    pumpQueue();
    return;
  }
  inFlightJob = job;
  try {
    // Copy into a dedicated ArrayBuffer so transferring never detaches caller-owned buffers
    // and keeps a clean zero-copy transfer into the worker thread.
    const owned = new Uint8ClampedArray(job.rgba.length);
    owned.set(job.rgba);
    const request: MonetWorkerRequest = {
      id: job.id,
      buffer: owned.buffer,
      byteOffset: 0,
      byteLength: owned.byteLength,
    };
    worker.postMessage(request, [owned.buffer]);
  } catch {
    inFlightJob = null;
    teardownWorkerAndFallback();
    if (!job.settled) {
      runInlineFallback(job, true);
    }
  }
}

function pumpQueue(): void {
  if (inFlightJob || !queuedJob) return;
  const next = queuedJob;
  queuedJob = null;
  if (next.settled || next.signal?.aborted) {
    settleJobReject(next, createAbortError());
    return;
  }
  const worker = getOrCreateWorker();
  if (!worker) {
    runInlineFallback(next, typeof Worker === "function");
    return;
  }
  dispatchToWorker(worker, next);
}

/**
 * Runs official Monet QuantizerCelebi + Score seed extraction off the main thread in a lazy
 * dedicated Web Worker (when supported), with automatic single-slot latest-wins coalescing,
 * AbortSignal cancellation, and graceful main-thread fallback in non-Worker environments.
 */
export function extractMonetSeedAsync(
  rgba: Uint8ClampedArray,
  signal?: AbortSignal,
): Promise<MonetCoverSeed> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise<MonetCoverSeed>((resolve, reject) => {
    const id = nextJobId++;
    const onAbort = () => {
      if (queuedJob?.id === id) {
        queuedJob = null;
      }
      settleJobReject(job, createAbortError());
    };
    const job: PendingJob = {
      id,
      rgba,
      signal,
      resolve,
      reject,
      cleanupAbort: () => {
        signal?.removeEventListener("abort", onAbort);
      },
      settled: false,
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const worker = getOrCreateWorker();
    if (!worker) {
      runInlineFallback(job, typeof Worker === "function");
      return;
    }

    if (!inFlightJob) {
      dispatchToWorker(worker, job);
      return;
    }

    // Coalesce rapid track switches: discard any older unstarted queued job.
    if (queuedJob && !queuedJob.settled) {
      settleJobReject(queuedJob, createAbortError());
    }
    queuedJob = job;
  });
}

/**
 * Test helper to reset lazy worker state cleanly between unit tests.
 */
export function resetMonetWorkerStateForTests(): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // Ignore cleanup errors.
    }
    workerInstance = null;
  }
  workerUnavailable = false;
  if (inFlightJob && !inFlightJob.settled) {
    settleJobReject(inFlightJob, createAbortError());
  }
  if (queuedJob && !queuedJob.settled) {
    settleJobReject(queuedJob, createAbortError());
  }
  inFlightJob = null;
  queuedJob = null;
}
