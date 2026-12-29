import { useCallback, useEffect, useRef } from "react";

import { setSpectrumStageActive } from "./spectrumStore";

export interface SpectrumBridgeProps {
  readonly active: boolean;
  readonly reactiveMaterialActive?: boolean;
}

/**
 * Serializes the renderer's stage/visibility intent into the bounded native
 * spectrum lifecycle. It renders nothing and never subscribes to frame data.
 */
export function SpectrumBridge({ active, reactiveMaterialActive }: SpectrumBridgeProps) {
  const commandQueueRef = useRef<Promise<void>>(Promise.resolve());

  const enqueue = useCallback((nextActive: boolean, nextReactive?: boolean) => {
    const synchronize = () =>
      nextReactive === undefined
        ? setSpectrumStageActive(nextActive)
        : setSpectrumStageActive(nextActive, { reactiveMaterial: nextReactive });
    const pending = commandQueueRef.current.then(synchronize, synchronize);
    commandQueueRef.current = pending.catch(() => undefined);
  }, []);

  useEffect(() => {
    enqueue(active, reactiveMaterialActive);
  }, [active, reactiveMaterialActive, enqueue]);

  useEffect(() => {
    return () => {
      enqueue(false, undefined);
    };
  }, [enqueue]);

  return null;
}
