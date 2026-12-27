import { extractMonetCoverSeed } from "./monetSeed";
import type { MonetCoverSeed } from "./types";

export interface MonetWorkerRequest {
  readonly id: number;
  readonly buffer: ArrayBuffer;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface MonetWorkerResponse {
  readonly id: number;
  readonly seed?: MonetCoverSeed;
  readonly error?: string;
}

self.onmessage = (event: MessageEvent<MonetWorkerRequest>) => {
  const { id, buffer, byteOffset, byteLength } = event.data;
  try {
    const rgba = new Uint8ClampedArray(buffer, byteOffset, byteLength);
    const seed = extractMonetCoverSeed(rgba);
    const response: MonetWorkerResponse = { id, seed };
    self.postMessage(response);
  } catch (err) {
    const response: MonetWorkerResponse = {
      id,
      error: err instanceof Error ? err.message : "monet_worker_failed",
    };
    self.postMessage(response);
  }
};
