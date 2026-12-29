import type { AppearanceMode } from "./types";

export const APPEARANCE_MODE_LABELS = {
  native: "原生",
  fixed: "自选",
  smart: "智能",
  monet: "莫奈",
} as const satisfies Record<AppearanceMode, string>;

export const APPEARANCE_MODE_OPTIONS = (Object.keys(APPEARANCE_MODE_LABELS) as AppearanceMode[]).map(
  (id) => ({ id, label: APPEARANCE_MODE_LABELS[id] }),
);
