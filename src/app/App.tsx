import { UpdateNotice } from "../features/player/UpdateSettings";
import {
  lazy, Suspense,
  useMemo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { authRecover, authStatus, listenAuthChanges } from "../backend/authAdapter";
import {
  nativeSetLiveSpectrumEnabled,
  nativeSettingsSnapshot,
} from "../backend/settingsAdapter";
import type { PlaybackQuality } from "../contracts/settings";
import { setSmtcDynamicLyricsEnabled } from "../backend/smtcDynamicLyricsAdapter";
import {
  listenWindowFocused,
  listenWindowRenderable,
  windowEnterMiniMode,
  windowRestoreNormal,
  type WindowRenderability,
  type WindowSnapshot,
} from "../backend/windowAdapter";
import type { AuthSnapshot } from "../contracts/auth";
import { DesktopAccountDialog } from "../features/providers/ProviderAccount";
import { DesktopProviders } from "../features/providers/DesktopProviders";
import { NativePlayerBridge } from "../features/player/NativePlayerBridge";
import { useAccountLikes } from "../features/player/useAccountLikes";
import {
  getGameModeEnabledSnapshot,
  hydrateGameModeStatus,
  subscribeGameModeEnabled,
} from "../features/player/gameModeState";
import { SpectrumBridge } from "../features/spectrum/SpectrumBridge";
import {
  getCurrentTrack,
  playerActions,
  usePlayerSelector,
  type PlayerSnapshot,
} from "../features/player/playerStore";
import {
  useCoverPalette,
  type GlowIntensityLevel,
  type ImmersiveLyricTheme,
} from "../features/stage/coverPalette";
import { AppearanceContext } from "../features/appearance/AppearanceContext";
import { ColorLab } from "../features/appearance/ColorLab";
import {
  readAppearancePreferences,
  writeAppearancePreferences,
} from "../features/appearance/appearancePreferences";
import {
  getLyricFonts,
  resolveLyricFontStyle,
  stripLyricFonts,
} from "../features/appearance/lyricFonts";
import { ensureCommittedCustomFontsLoaded } from "../features/appearance/customFontLoader";
import { useReactiveMaterialSpectrumDemand } from "../features/appearance/materialAudioSignal";
import { resolveAppearance } from "../features/appearance/resolveAppearance";
import { extractMonetSeedAsync } from "../features/appearance/monetSeedRunner";
import type { AppearanceV1 } from "../features/appearance/types";
import "../features/appearance/appearance.css";
import type { FixtureStatus } from "../features/status/PublicState";
import { TerminalMiniMode } from "../features/terminal/TerminalMiniMode";
import { ModeLoadBoundary } from "./ModeLoadBoundary";
import { NormalMode } from "./NormalMode";
import type { AppView, LibrarySection, UiMode } from "./uiModes";
import "../styles/app.css";

const RhineMode = lazy(() => import("../features/rhine/RhineMode"));

export const UI_MODE_STORAGE_KEY = "qqmusic_ui_mode";

function readUiMode(): UiMode {
  try {
    const saved = window.localStorage.getItem(UI_MODE_STORAGE_KEY);
    return saved === "terminal" || saved === "rhine" ? saved : "normal";
  } catch {
    return "normal";
  }
}

function waitForViewportPaint(): Promise<void> {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

export const WINDOWS_DYNAMIC_LYRICS_STORAGE_KEY = "qqmusic_windows_dynamic_lyrics" as const;
const WINDOWS_DYNAMIC_LYRICS_STORAGE_VALUE = "enabled" as const;

const selectNativeMode = (snapshot: PlayerSnapshot) => snapshot.nativeMode;
const selectIsPlaying = (snapshot: PlayerSnapshot) => snapshot.isPlaying;
const selectActivePlaying = (snapshot: PlayerSnapshot) => Boolean(snapshot.isPlaying && !snapshot.playbackError);

function readDynamicLyricsPreference(): boolean {
  try {
    return typeof window !== "undefined" &&
      window.localStorage.getItem(WINDOWS_DYNAMIC_LYRICS_STORAGE_KEY) === WINDOWS_DYNAMIC_LYRICS_STORAGE_VALUE;
  } catch {
    return false;
  }
}

function persistDynamicLyricsPreference(enabled: boolean): void {
  try {
    if (typeof window === "undefined") return;
    if (enabled) {
      window.localStorage.setItem(
        WINDOWS_DYNAMIC_LYRICS_STORAGE_KEY,
        WINDOWS_DYNAMIC_LYRICS_STORAGE_VALUE,
      );
    } else {
      window.localStorage.removeItem(WINDOWS_DYNAMIC_LYRICS_STORAGE_KEY);
    }
  } catch {
    // Storage errors must not affect the confirmed native state.
  }
}

export const GLOW_MOTION_STORAGE_KEY = "qqmusic_glow_motion_enabled";
export const LYRIC_MOTION_STORAGE_KEY = "qqmusic_lyric_motion_enabled";
export const STAGE_WORD_SWEEP_STORAGE_KEY = "qqmusic_stage_word_sweep_enabled";

function readGlowMotionEnabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem(GLOW_MOTION_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function readLyricMotionEnabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem(LYRIC_MOTION_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function readStageWordSweepEnabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem(STAGE_WORD_SWEEP_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function readImmersiveLyricThemeSnapshot(): ImmersiveLyricTheme {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem("qqmusic_immersive_lyric_theme") : null;
    if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  } catch {
    // Ignore storage read errors.
  }
  return "light";
}

function readMediaFlag(query: string): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? Boolean(window.matchMedia(query).matches)
    : false;
}

export function App() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = () => {
    setSettingsOpen(false);
    document.getElementById("settings-trigger")?.focus();
  };
  const [glowMotionEnabled, setGlowMotionEnabled] = useState<boolean>(readGlowMotionEnabled);
  const [lyricMotionEnabled, setLyricMotionEnabled] = useState<boolean>(readLyricMotionEnabled);
  const [stageWordSweepEnabled, setStageWordSweepEnabled] = useState<boolean>(readStageWordSweepEnabled);
  const [gameModeActive, setGameModeActive] = useState<boolean>(getGameModeEnabledSnapshot);
  const [committedAppearance, setCommittedAppearance] = useState<AppearanceV1>(readAppearancePreferences);
  const [colorLabOpen, setColorLabOpen] = useState(false);
  const [colorLabRendered, setColorLabRendered] = useState(false);
  const [colorLabInitialScene, setColorLabInitialScene] = useState<"stage" | "rhine">("stage");
  const [colorLabFocusToken, setColorLabFocusToken] = useState(0);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => readMediaFlag("(prefers-reduced-motion: reduce)"));
  const [forcedColors, setForcedColors] = useState<boolean>(() => readMediaFlag("(forced-colors: active)"));
  const [view, setView] = useState<AppView>("stage");
  const [librarySection, setLibrarySection] = useState<LibrarySection>("discover");
  const [queueOpen, setQueueOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [authSnapshot, setAuthSnapshot] = useState<AuthSnapshot>({ state: "signedOut" });
  const [authRecovering, setAuthRecovering] = useState(true);
  const authRevision = useRef(0);
  useAccountLikes(authSnapshot, authRecovering);
  const [uiMode, setUiMode] = useState<UiMode>(readUiMode);
  const [fixtureStatus, setFixtureStatus] = useState<FixtureStatus>("normal");
  const [dynamicLyricsEnabled, setDynamicLyricsEnabled] = useState(false);
  const [liveSpectrumEnabled, setLiveSpectrumEnabled] = useState(false);
  const [windowRenderability, setWindowRenderability] = useState<WindowRenderability>(() => (
    typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)
      ? typeof document === "undefined" || document.visibilityState === "visible"
      : null
  ));
  const [nativeRenderabilityUnavailable, setNativeRenderabilityUnavailable] = useState(false);
  const windowRenderable = windowRenderability === true;
  const staticVisualRenderable =
    windowRenderable || (windowRenderability === null && nativeRenderabilityUnavailable);
  const [windowFocused, setWindowFocused] = useState(true);
  const miniWindowSnapshotRef = useRef<WindowSnapshot | null>(null);
  const initialUiModeRef = useRef(uiMode);
  const uiModeStartupAppliedRef = useRef(false);
  const uiModeIntentRef = useRef<UiMode>(uiMode === "terminal" ? "normal" : uiMode);
  const windowTransitionRef = useRef<Promise<void>>(Promise.resolve());
  const dynamicLyricsRequestEpochRef = useRef(0);
  const dynamicLyricsCommandQueueRef = useRef<Promise<void>>(Promise.resolve());
  const dynamicLyricsIntentRef = useRef(false);
  const dynamicLyricsConfirmedRef = useRef(false);
  const dynamicLyricsMountedRef = useRef(true);
  const dynamicLyricsStartupSyncRef = useRef(false);
  const liveSpectrumRequestEpochRef = useRef(0);
  const liveSpectrumIntentRef = useRef(false);
  const liveSpectrumConfirmedRef = useRef(false);
  const liveSpectrumMountedRef = useRef(true);
  const [glowIntensity, setGlowIntensity] = useState<GlowIntensityLevel>(() => {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem("qqmusic_glow_intensity");
      if (stored === "off" || stored === "subtle" || stored === "standard" || stored === "enhanced") {
        return stored;
      }
    }
    return "standard";
  });

  const currentTrack = usePlayerSelector(getCurrentTrack);
  const isPlaying = usePlayerSelector(selectIsPlaying);
  const activePlaying = usePlayerSelector(selectActivePlaying);
  const nativeMode = usePlayerSelector(selectNativeMode);
  const reactiveMaterialDemand = useReactiveMaterialSpectrumDemand();
  const monetExtractionNeeded = committedAppearance.mode === "monet" || colorLabOpen;
  const { palette, analysisState, style: coverPaletteStyle } = useCoverPalette(
    currentTrack,
    glowIntensity,
    {
      enabled: staticVisualRenderable,
      gameModeActive,
      trackPending: committedAppearance.mode !== "fixed" || committedAppearance.lyricSource === "cover" || colorLabOpen,
      monetExtractor: monetExtractionNeeded ? extractMonetSeedAsync : undefined,
    },
  );
  const immersiveThemeSnapshot = view === "lyrics" || settingsOpen || colorLabOpen ? readImmersiveLyricThemeSnapshot() : "light";
  const colorPreferences = useMemo(
    () => stripLyricFonts(committedAppearance),
    [
      committedAppearance.mode,
      committedAppearance.monetStyle,
      committedAppearance.fixedId,
      committedAppearance.frozenStops,
      committedAppearance.stageTone,
      committedAppearance.material,
      committedAppearance.strength,
      committedAppearance.materialMotion,
      committedAppearance.materialSpeed,
      committedAppearance.materialEnergy,
      committedAppearance.materialOpacity,
      committedAppearance.lyricSource,
      committedAppearance.lyricId,
      committedAppearance.stageStroke,
      committedAppearance.immersiveStroke,
    ],
  );
  const resolvedLyricFonts = useMemo(
    () => resolveLyricFontStyle(getLyricFonts(committedAppearance)),
    [committedAppearance.lyricFonts],
  );
  useEffect(() => {
    void ensureCommittedCustomFontsLoaded(getLyricFonts(committedAppearance));
  }, [committedAppearance.lyricFonts]);
  const resolvedAppearance = useMemo(
    () =>
      resolveAppearance({
        preferences: colorPreferences,
        nativePalette: palette,
        coverAnalysis: analysisState,
        view,
        uiMode,
        immersiveTheme: immersiveThemeSnapshot,
        hasTrack: currentTrack !== null,
        glowIntensity,
        lyricMotionEnabled,
        stageWordSweepEnabled,
        gameModeActive,
        reducedMotion,
        forcedColors,
      }),
    [
      colorPreferences,
      palette,
      analysisState,
      view,
      uiMode,
      immersiveThemeSnapshot,
      currentTrack,
      glowIntensity,
      lyricMotionEnabled,
      stageWordSweepEnabled,
      gameModeActive,
      reducedMotion,
      forcedColors,
    ],
  );
  const glowPaletteKey = resolvedAppearance.glowPaletteKey;
  const coverTone = uiMode === "normal" ? resolvedAppearance.stageTone : "dark";

  const openColorLab = useCallback((scene: "stage" | "rhine") => {
    setColorLabInitialScene(scene);
    setColorLabOpen(true);
    setColorLabRendered(true);
  }, []);

  const closeColorLab = useCallback(() => {
    setColorLabOpen(false);
    setColorLabFocusToken((token) => token + 1);
  }, []);

  useEffect(() => {
    if (colorLabOpen || !colorLabRendered) return undefined;
    if (reducedMotion) {
      setColorLabRendered(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setColorLabRendered(false), 260);
    return () => window.clearTimeout(timer);
  }, [colorLabOpen, colorLabRendered, reducedMotion]);

  const colorLabClosing = !colorLabOpen && colorLabRendered && !reducedMotion;

  const commitAppearance = useCallback((next: AppearanceV1) => {
    setCommittedAppearance(next);
    return writeAppearancePreferences(next);
  }, []);

  const retryPersistAppearance = useCallback((prefs: AppearanceV1) => {
    return writeAppearancePreferences(prefs);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const motionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");
    const contrastMedia = window.matchMedia("(forced-colors: active)");
    const syncMotion = () => setReducedMotion(motionMedia.matches);
    const syncContrast = () => setForcedColors(contrastMedia.matches);
    motionMedia.addEventListener?.("change", syncMotion);
    contrastMedia.addEventListener?.("change", syncContrast);
    return () => {
      motionMedia.removeEventListener?.("change", syncMotion);
      contrastMedia.removeEventListener?.("change", syncContrast);
    };
  }, []);

  const appearanceContextValue = useMemo(
    () => ({
      committed: committedAppearance,
      resolved: resolvedAppearance,
      nativePalette: palette,
      coverAnalysis: analysisState,
      glowIntensity,
      immersiveTheme: immersiveThemeSnapshot,
      lyricMotionEnabled,
      stageWordSweepEnabled,
      gameModeActive,
      reducedMotion,
      forcedColors,
      lyricFontStyle: resolvedLyricFonts.style,
      lyricFontKey: resolvedLyricFonts.fontKey,
      commitAppearance,
      retryPersistAppearance,
    }),
    [
      committedAppearance,
      resolvedAppearance,
      palette,
      analysisState,
      glowIntensity,
      immersiveThemeSnapshot,
      lyricMotionEnabled,
      stageWordSweepEnabled,
      gameModeActive,
      reducedMotion,
      forcedColors,
      resolvedLyricFonts,
      commitAppearance,
      retryPersistAppearance,
    ],
  );

  const enqueueWindowTransition = useCallback((transition: () => Promise<void>) => {
    const next = windowTransitionRef.current.then(transition, transition);
    windowTransitionRef.current = next.catch(() => undefined);
  }, []);

  const handleEnterTerminal = useCallback(() => {
    if (uiModeIntentRef.current === "terminal") return;
    setColorLabOpen(false);
    setColorLabRendered(false);
    uiModeIntentRef.current = "terminal";
    enqueueWindowTransition(async () => {
      const transition = await windowEnterMiniMode();
      if (transition.snapshot && miniWindowSnapshotRef.current === null) {
        miniWindowSnapshotRef.current = transition.snapshot;
      }
      if (uiModeIntentRef.current === "terminal") {
        setUiMode("terminal");
      }
    });
  }, [enqueueWindowTransition]);

  const handleExitTerminal = useCallback(() => {
    if (uiModeIntentRef.current === "normal" && uiMode === "normal") return;
    uiModeIntentRef.current = "normal";
    enqueueWindowTransition(async () => {
      const snapshot = miniWindowSnapshotRef.current;
      miniWindowSnapshotRef.current = null;
      try {
        await windowRestoreNormal(snapshot);
      } finally {
        await waitForViewportPaint();
        if (uiModeIntentRef.current === "normal") {
          setUiMode("normal");
        }
      }
    });
  }, [enqueueWindowTransition, uiMode]);

  const handleExitRhine = useCallback(() => {
    uiModeIntentRef.current = "normal";
    setUiMode("normal");
  }, []);

  const handleEnterRhine = () => {
    uiModeIntentRef.current = "rhine";
    setQueueOpen(false); setSettingsOpen(false); setUiMode("rhine");
  };

  useEffect(() => {
    if (uiModeStartupAppliedRef.current) return;
    uiModeStartupAppliedRef.current = true;
    if (initialUiModeRef.current === "terminal") handleEnterTerminal();
  }, [handleEnterTerminal]);

  useEffect(() => {
    try {
      window.localStorage.setItem(UI_MODE_STORAGE_KEY, uiMode);
    } catch {
      // Preference storage must not prevent playback or mode switching.
    }
  }, [uiMode]);

  function handleGlowIntensityChange(nextLevel: GlowIntensityLevel) {
    setGlowIntensity(nextLevel);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("qqmusic_glow_intensity", nextLevel);
      }
    } catch {
      // Storage error ignored
    }
  }

  const handleGlowMotionToggle = useCallback(() => {
    setGlowMotionEnabled((prev) => {
      const next = !prev;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(GLOW_MOTION_STORAGE_KEY, next ? "on" : "off");
        }
      } catch {
        // Storage error ignored
      }
      return next;
    });
  }, []);

  const handleLyricMotionToggle = useCallback(() => {
    setLyricMotionEnabled((prev) => {
      const next = !prev;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(LYRIC_MOTION_STORAGE_KEY, next ? "on" : "off");
        }
      } catch {
        // Storage error ignored
      }
      return next;
    });
  }, []);

  const handleStageWordSweepToggle = useCallback(() => {
    setStageWordSweepEnabled((prev) => {
      const next = !prev;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(STAGE_WORD_SWEEP_STORAGE_KEY, next ? "on" : "off");
        }
      } catch {
        // Storage error ignored
      }
      return next;
    });
  }, []);

  useEffect(() => {
    void hydrateGameModeStatus();
    return subscribeGameModeEnabled(setGameModeActive);
  }, []);

  const requestDynamicLyricsState = useCallback((enabled: boolean) => {
    dynamicLyricsIntentRef.current = enabled;
    const requestEpoch = ++dynamicLyricsRequestEpochRef.current;
    const synchronize = async () => {
      if (!dynamicLyricsMountedRef.current) return;
      try {
        const result = await setSmtcDynamicLyricsEnabled(enabled);
        if (
          !dynamicLyricsMountedRef.current ||
          requestEpoch !== dynamicLyricsRequestEpochRef.current
        ) return;
        dynamicLyricsIntentRef.current = result.enabled;
        dynamicLyricsConfirmedRef.current = result.enabled;
        setDynamicLyricsEnabled(result.enabled);
        persistDynamicLyricsPreference(result.enabled);
      } catch {
        if (
          !dynamicLyricsMountedRef.current ||
          requestEpoch !== dynamicLyricsRequestEpochRef.current
        ) return;
        dynamicLyricsIntentRef.current = dynamicLyricsConfirmedRef.current;
        // Keep the last confirmed state. The first failed sync therefore stays off
        // and does not create an enabled preference.
      }
    };
    const next = dynamicLyricsCommandQueueRef.current.then(synchronize, synchronize);
    dynamicLyricsCommandQueueRef.current = next.catch(() => undefined);
  }, []);

  const handleDynamicLyricsToggle = useCallback(() => {
    requestDynamicLyricsState(!dynamicLyricsIntentRef.current);
  }, [requestDynamicLyricsState]);

  const requestLiveSpectrumState = useCallback(async (enabled: boolean): Promise<void> => {
    liveSpectrumIntentRef.current = enabled;
    const requestEpoch = ++liveSpectrumRequestEpochRef.current;
    try {
      const result = await nativeSetLiveSpectrumEnabled(enabled);
      if (
        !liveSpectrumMountedRef.current ||
        requestEpoch !== liveSpectrumRequestEpochRef.current
      ) return;
      liveSpectrumIntentRef.current = result.liveSpectrumEnabled;
      liveSpectrumConfirmedRef.current = result.liveSpectrumEnabled;
      setLiveSpectrumEnabled(result.liveSpectrumEnabled);
    } catch (error) {
      if (
        liveSpectrumMountedRef.current &&
        requestEpoch === liveSpectrumRequestEpochRef.current
      ) {
        liveSpectrumIntentRef.current = liveSpectrumConfirmedRef.current;
      }
      throw error;
    }
  }, []);

  const handleLiveSpectrumToggle = useCallback(() => {
    return requestLiveSpectrumState(!liveSpectrumIntentRef.current);
  }, [requestLiveSpectrumState]);

  const handleDefaultQualityChange = useCallback(
    (quality: PlaybackQuality) => playerActions.setDefaultQuality(quality),
    [],
  );

  useEffect(() => {
    void playerActions.hydrateDefaultQuality().catch(() => undefined);
  }, []);

  useEffect(() => {
    dynamicLyricsMountedRef.current = true;
    if (!dynamicLyricsStartupSyncRef.current) {
      dynamicLyricsStartupSyncRef.current = true;
      requestDynamicLyricsState(readDynamicLyricsPreference());
    }
    return () => {
      dynamicLyricsMountedRef.current = false;
    };
  }, [requestDynamicLyricsState]);

  useEffect(() => {
    liveSpectrumMountedRef.current = true;
    let current = true;
    const requestEpochAtStart = liveSpectrumRequestEpochRef.current;
    void nativeSettingsSnapshot().then(
      (settings) => {
        if (
          !current ||
          !liveSpectrumMountedRef.current ||
          requestEpochAtStart !== liveSpectrumRequestEpochRef.current
        ) return;
        liveSpectrumIntentRef.current = settings.liveSpectrumEnabled;
        liveSpectrumConfirmedRef.current = settings.liveSpectrumEnabled;
        setLiveSpectrumEnabled(settings.liveSpectrumEnabled);
      },
      () => undefined,
    );
    return () => {
      current = false;
      liveSpectrumMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    let unlisten = () => {};
    function read(source: () => Promise<AuthSnapshot>) {
      const revision = ++authRevision.current;
      void source().catch(() => ({ state: "unavailable" } as const)).then(snapshot => {
        if (!mounted || revision !== authRevision.current) return;
        setAuthSnapshot(snapshot);
        setAuthRecovering(false);
      });
    }
    const sync = () => read(authStatus);
    void listenAuthChanges(sync).then(stop => {
      if (mounted) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    read(authRecover);
    return () => {
      mounted = false;
      unlisten();
    };
  }, []);

  useEffect(() => {
    if (authSnapshot.state !== "unavailable" || authRecovering) return;
    function resume() {
      const revision = ++authRevision.current;
      void authStatus().then(snapshot => {
        if (revision === authRevision.current) setAuthSnapshot(snapshot);
      }).catch(() => undefined);
    }
    window.addEventListener("online", resume);
    window.addEventListener("focus", resume);
    return () => {
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
    };
  }, [authSnapshot.state, authRecovering]);

  useEffect(() => {
    let disposed = false;
    let unlisten: () => void = () => undefined;
    void listenWindowRenderable(
      (renderable) => {
        if (disposed) return;
        setWindowRenderability(renderable);
        if (renderable === true) {
          setNativeRenderabilityUnavailable(false);
        }
      },
      {
        onNativeUnavailable: () => {
          if (!disposed) setNativeRenderabilityUnavailable(true);
        },
      },
    )
      .then((nextUnlisten) => {
        if (disposed) nextUnlisten();
        else unlisten = nextUnlisten;
      })
      .catch(() => {
        if (!disposed) setNativeRenderabilityUnavailable(true);
      });
    return () => {
      disposed = true;
      unlisten();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: () => void = () => undefined;
    void listenWindowFocused((focused) => {
      if (!disposed) setWindowFocused(focused);
    }).then((nextUnlisten) => {
      if (disposed) nextUnlisten();
      else unlisten = nextUnlisten;
    });
    return () => {
      disposed = true;
      unlisten();
    };
  }, []);

  useEffect(() => {
    if (uiMode !== "normal" || colorLabOpen) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (queueOpen) {
          setQueueOpen(false);
        } else if (view === "lyrics") {
          setView("stage");
        }
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (
          target.isContentEditable ||
          Boolean(target.closest("button, input, textarea, select, a[href], [role='button'], [role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio'], [role='listbox']"))
        )
      ) return;

      if (event.key === " ") {
        event.preventDefault();
        playerActions.toggle();
      } else if (event.key === "ArrowLeft") {
        playerActions.seekBy(-5_000);
      } else if (event.key === "ArrowRight") {
        playerActions.seekBy(5_000);
      } else if (event.key.toLowerCase() === "q") {
        setQueueOpen((open) => !open);
      } else if (event.key.toLowerCase() === "l") {
        setSettingsOpen(false);
        setView((current) => (current === "lyrics" ? "stage" : "lyrics"));
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [uiMode, colorLabOpen, queueOpen, view]);

  function navigateToLibrary(section: LibrarySection) {
    setLibrarySection(section);
    setView("library");
  }


  function handlePublicStateAction(status: Exclude<FixtureStatus, "normal" | "partial" | "loading">) {
    setFixtureStatus("normal");
    if (status === "empty") navigateToLibrary("search");
  }

  const accountLabel = authSnapshot.state === "authenticated"
    ? authSnapshot.account?.musicId ?? "已登录"
    : authSnapshot.state === "unavailable"
      ? "账号不可用"
      : "未登录";
  const glowMotionActive =
    uiMode === "normal" &&
    isPlaying &&
    glowMotionEnabled &&
    !gameModeActive &&
    windowRenderable &&
    windowFocused &&
    (glowIntensity === "standard" || glowIntensity === "enhanced");
  const glowColors = resolvedAppearance.glowColors;

  const spectrumStageActive = liveSpectrumEnabled &&
    windowRenderable &&
    windowFocused &&
    uiMode === "normal" &&
    view === "stage" &&
    !colorLabOpen &&
    currentTrack !== null &&
    nativeMode &&
    fixtureStatus === "normal" &&
    !accountOpen;

  const reactiveMaterialSpectrumActive =
    reactiveMaterialDemand &&
    windowRenderable &&
    !gameModeActive &&
    !reducedMotion &&
    !forcedColors &&
    activePlaying &&
    currentTrack !== null &&
    nativeMode &&
    !accountOpen;

  return (
    <DesktopProviders>
    <AppearanceContext.Provider value={appearanceContextValue}>
    <NativePlayerBridge renderable={windowRenderability} focused={windowFocused} />
    <SpectrumBridge
      active={spectrumStageActive}
      reactiveMaterialActive={reactiveMaterialSpectrumActive}
    />
    <UpdateNotice />
    <div
      aria-hidden={accountOpen ? "true" : undefined}
      className={uiMode === "terminal" ? "app-shell app-shell--terminal" : uiMode === "rhine" ? "app-shell app-shell--rhine" : "app-shell app-shell--normal"}
      data-desktop-shell={uiMode === "normal" ? "true" : undefined}
      data-album-theme={uiMode === "normal" ? (resolvedAppearance.themeActive ? "custom" : "native") : undefined}
      data-cover-tone={coverTone}
      data-view={view}
      data-glow-intensity={glowIntensity}
      data-glow-renderer="cached"
      data-glow-motion={glowMotionActive ? "playing" : "still"}
      data-window-renderable={windowRenderable ? "true" : "false"}
      data-window-focused={windowFocused ? "true" : "false"}
      inert={accountOpen ? true : undefined}
      style={uiMode === "terminal" ? coverPaletteStyle : resolvedAppearance.shellStyle}
    >
      {uiMode === "terminal" ? (
        <TerminalMiniMode onExit={handleExitTerminal} />
      ) : uiMode === "rhine" ? (
        <ModeLoadBoundary onExit={handleExitRhine}><Suspense fallback={<div role="status">正在载入莱茵界面…<button onClick={handleExitRhine}>返回主界面</button></div>}>
          <RhineMode
            auth={authSnapshot}
            authRecovering={authRecovering}
            active={windowRenderable && windowFocused && !accountOpen && !colorLabOpen}
            renderable={windowRenderable && !accountOpen && !colorLabOpen}
            colorLabOpen={colorLabOpen}
            colorLabFocusToken={colorLabFocusToken}
            onOpenColorLab={() => openColorLab("rhine")}
            onExit={handleExitRhine}
            onAccount={() => setAccountOpen(true)}
          />
        </Suspense></ModeLoadBoundary>
      ) : (
        <NormalMode
          onEnterRhine={handleEnterRhine}
          accountOpen={accountOpen}
          colorLabOpen={colorLabOpen}
          colorLabFocusToken={colorLabFocusToken}
          onOpenColorLab={() => openColorLab("stage")}
          accountLabel={accountLabel}
          setQueueOpen={setQueueOpen}
          setAccountOpen={setAccountOpen}
          setView={setView}
          handleEnterTerminal={handleEnterTerminal}
          setSettingsOpen={setSettingsOpen}
          navigateToLibrary={navigateToLibrary}
          view={view}
          settingsOpen={settingsOpen}
          fixtureStatus={fixtureStatus}
          setFixtureStatus={setFixtureStatus}
          palette={palette}
          glowIntensity={glowIntensity}
          glowMotionEnabled={glowMotionEnabled}
          handleGlowMotionToggle={handleGlowMotionToggle}
          lyricMotionEnabled={lyricMotionEnabled}
          handleLyricMotionToggle={handleLyricMotionToggle}
          stageWordSweepEnabled={stageWordSweepEnabled}
          handleStageWordSweepToggle={handleStageWordSweepToggle}
          gameModeActive={gameModeActive}
          glowMotionActive={glowMotionActive}
          glowColors={glowColors}
          handleGlowIntensityChange={handleGlowIntensityChange}
          dynamicLyricsEnabled={dynamicLyricsEnabled}
          handleDynamicLyricsToggle={handleDynamicLyricsToggle}
          liveSpectrumEnabled={liveSpectrumEnabled}
          handleLiveSpectrumToggle={handleLiveSpectrumToggle}
          handleDefaultQualityChange={handleDefaultQualityChange}
          closeSettings={closeSettings}
          windowRenderable={windowRenderable}
          staticVisualRenderable={staticVisualRenderable}
          authRecovering={authRecovering}
          authSnapshot={authSnapshot}
          librarySection={librarySection}
          queueOpen={queueOpen}
          handlePublicStateAction={handlePublicStateAction}
          glowPaletteKey={glowPaletteKey}
          spectrumPaletteKey={resolvedAppearance.spectrumPaletteKey}
        />
      )}
      {(colorLabOpen || colorLabClosing) && uiMode !== "terminal" ? (
        <ColorLab
          initialScene={colorLabInitialScene}
          closing={colorLabClosing}
          windowRenderable={staticVisualRenderable}
          windowFocused={windowFocused}
          onClose={closeColorLab}
          onCommitted={closeColorLab}
        />
      ) : null}
    </div>
    {accountOpen ? (
      <DesktopAccountDialog
        auth={authSnapshot}
        onAuthChange={snapshot => {
          authRevision.current += 1;
          setAuthSnapshot(snapshot);
          setAuthRecovering(false);
        }}
        onClose={() => setAccountOpen(false)}
        variant={uiMode === "rhine" ? "rhine" : "default"}
      />
    ) : null}
    </AppearanceContext.Provider>
    </DesktopProviders>
  );
}
