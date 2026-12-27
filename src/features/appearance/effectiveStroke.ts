import type { Stroke } from "./types";

// The desktop and remote lyric views share motion policy, not palette generation.
export function resolveEffectiveStroke(
  requested: Stroke,
  options: { readonly motionAllowed: boolean; readonly staticOnly?: boolean },
): Stroke {
  if (options.staticOnly || !options.motionAllowed) {
    if (requested === "sweep") return "solid";
    if (requested === "wash") return "line";
  }
  return requested;
}
