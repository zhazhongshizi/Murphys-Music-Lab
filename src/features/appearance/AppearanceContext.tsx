import { createContext, useContext, type CSSProperties } from "react";
import type { CoverAnalysisState, CoverPalette, GlowIntensityLevel, ImmersiveLyricTheme } from "../stage/coverPalette";
import type { ResolvedAppearance } from "./resolveAppearance";
import type { AppearanceV1 } from "./types";

export interface AppearanceContextValue {
  readonly committed: AppearanceV1;
  readonly resolved: ResolvedAppearance;
  readonly nativePalette: CoverPalette;
  readonly coverAnalysis: CoverAnalysisState;
  readonly glowIntensity: GlowIntensityLevel;
  readonly immersiveTheme: ImmersiveLyricTheme;
  readonly lyricMotionEnabled: boolean;
  readonly stageWordSweepEnabled: boolean;
  readonly gameModeActive: boolean;
  readonly reducedMotion: boolean;
  readonly forcedColors: boolean;
  readonly lyricFontStyle?: CSSProperties;
  readonly lyricFontKey?: string;
  readonly commitAppearance: (next: AppearanceV1) => { readonly ok: boolean };
  readonly retryPersistAppearance: (prefs: AppearanceV1) => { readonly ok: boolean };
}

export const AppearanceContext = createContext<AppearanceContextValue | null>(null);

export function useAppearanceContext(): AppearanceContextValue | null {
  return useContext(AppearanceContext);
}
