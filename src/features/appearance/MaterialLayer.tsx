import { useMemo, type CSSProperties } from "react";
import { getMaterialById, getMaterialTileBackground } from "./materials";
import type { MaterialId } from "./types";

export interface MaterialLayerProps {
  readonly materialId: MaterialId | null;
  readonly opacity: number;
  readonly tone: "light" | "dark";
  readonly scene: "stage" | "immersive" | "rhine" | "preview";
}

/**
 * Static decorative texture plate layer.
 * Mounts nothing when disabled (`materialId === null` or `opacity <= 0`) and never schedules timers or rAF.
 */
export function MaterialLayer({ materialId, opacity, tone, scene }: MaterialLayerProps) {
  const background = useMemo(() => {
    if (!materialId || opacity <= 0) return null;
    return getMaterialTileBackground(materialId, tone);
  }, [materialId, tone, opacity]);

  if (!materialId || !background || opacity <= 0) {
    return null;
  }

  const spec = getMaterialById(materialId);
  const style: CSSProperties = {
    background,
    opacity,
  };

  return (
    <div
      aria-hidden="true"
      className={`album-material-layer album-material-layer--${scene}`}
      data-material-id={spec.id}
      data-material-tone={tone}
      style={style}
    />
  );
}
