import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteCustomFont,
  importCustomFontsFromDialog,
  importCustomFontsFromFiles,
  loadSystemFonts,
  WINDOWS_FALLBACK_FONTS,
  type CustomFontImportResult,
  type SystemFontFamily,
  type SystemFontsResult,
} from "../../backend/systemFontsAdapter";
import { Icon } from "../../components/Icon";
import { WindowControls } from "../../components/WindowControls";
import { getCurrentTrack, usePlayerSelector, type PlayerSnapshot } from "../player/playerStore";
import { useSpectrumSnapshot } from "../spectrum/spectrumStore";
import { DEFAULT_PALETTE, type ImmersiveLyricTheme } from "../stage/coverPalette";
import { useAppearanceContext } from "./AppearanceContext";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  parseAppearancePreferences,
} from "./appearancePreferences";
import type { FontInstallNotice, FontPreviewState } from "./ColorLabFontSection";
import { ensureCustomFontLoaded, unloadCustomFont } from "./customFontLoader";
import { ColorLabInspector, type ColorLabPreviewSignalMode } from "./ColorLabInspector";
import { ColorLabPreviewStage, type ColorLabScene } from "./ColorLabPreviewStage";
import { COLOR_LAB_SAMPLE_ALBUMS } from "./colorLabSamples";
import { ColorLabSwatchShelf } from "./ColorLabSwatchShelf";
import { findFontEntry, getLyricFonts, resolveLyricFontStyle, stripLyricFonts, withLyricFonts } from "./lyricFonts";
import { getPresetById } from "./presets";
import { resolveAppearance } from "./resolveAppearance";
import { hexStopsFromColors } from "./surfaceTokens";
import type { AppearanceV1, Five, LyricFontPreferences, PresetId } from "./types";
import "./color-lab.css";

export interface ColorLabProps {
  readonly initialScene?: "stage" | "rhine";
  readonly closing?: boolean;
  readonly windowRenderable: boolean;
  readonly windowFocused: boolean;
  readonly onClose: () => void;
  readonly onCommitted?: () => void;
}

const selectIsPlaying = (s: PlayerSnapshot) => Boolean(s.isPlaying && !s.playbackError);
const selectNativeMode = (s: PlayerSnapshot) => s.nativeMode;

function prefsEqual(a: AppearanceV1, b: AppearanceV1): boolean {
  return JSON.stringify(parseAppearancePreferences(a)) === JSON.stringify(parseAppearancePreferences(b));
}

/**
 * Full-window in-app theme editor ("色彩实验室 · Color Lab").
 * Owns an isolated draft; hovers only preview temporarily; Escape exits full-size preview first.
 */
export function ColorLab({
  initialScene = "stage",
  closing = false,
  windowRenderable,
  windowFocused,
  onClose,
  onCommitted,
}: ColorLabProps) {
  const ctx = useAppearanceContext();
  const currentTrack = usePlayerSelector(getCurrentTrack);
  const isPlaying = usePlayerSelector(selectIsPlaying);
  const nativeMode = usePlayerSelector(selectNativeMode);
  const spectrumSnapshot = useSpectrumSnapshot();

  const headingRef = useRef<HTMLHeadingElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const restoreExpandFocusRef = useRef(false);

  const [draft, setDraft] = useState<AppearanceV1>(() => ctx?.committed ?? DEFAULT_APPEARANCE_PREFERENCES);
  const [hoveredPresetId, setHoveredPresetId] = useState<PresetId | null>(null);
  const [hoveredFontPreview, setHoveredFontPreview] = useState<FontPreviewState | null>(null);
  const [fontPickerOpenCount, setFontPickerOpenCount] = useState(0);
  const [fontPickerCloseSignal, setFontPickerCloseSignal] = useState(0);
  const [fontsLoading, setFontsLoading] = useState(false);
  const [installingFonts, setInstallingFonts] = useState(false);
  const [installNotice, setInstallNotice] = useState<FontInstallNotice | null>(null);
  const [fontsResult, setFontsResult] = useState<SystemFontsResult>({
    source: "fallback",
    fonts: WINDOWS_FALLBACK_FONTS,
  });
  const [comparingOriginal, setComparingOriginal] = useState(false);
  const [fullSizePreview, setFullSizePreview] = useState(false);
  const [scene, setScene] = useState<ColorLabScene>(initialScene);
  const [useSampleOverride, setUseSampleOverride] = useState(false);
  const [sampleIndex, setSampleIndex] = useState(0);
  const [samplePositionMs, setSamplePositionMs] = useState<number>(
    () => COLOR_LAB_SAMPLE_ALBUMS[0]!.defaultPositionMs,
  );
  const [immersivePreviewTone, setImmersivePreviewTone] = useState<ImmersiveLyricTheme>(
    () => ctx?.immersiveTheme ?? "light",
  );
  const [persistFailed, setPersistFailed] = useState(false);

  const usingSample = !currentTrack || useSampleOverride;
  const sampleAlbum = COLOR_LAB_SAMPLE_ALBUMS[sampleIndex % COLOR_LAB_SAMPLE_ALBUMS.length]!;

  useEffect(() => {
    if (!closing) {
      headingRef.current?.focus();
    }
  }, [closing]);

  // Lazily load system font list once when Color Lab opens (cached across reopens).
  useEffect(() => {
    let active = true;
    setFontsLoading(true);
    void loadSystemFonts()
      .then((result) => {
        if (active) setFontsResult(result);
      })
      .finally(() => {
        if (active) setFontsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleRefreshFonts = useCallback(() => {
    setFontsLoading(true);
    void loadSystemFonts({ refresh: true })
      .then((result) => setFontsResult(result))
      .finally(() => setFontsLoading(false));
  }, []);

  const handleFontPickerOpenChange = useCallback((open: boolean) => {
    setFontPickerOpenCount((count) => Math.max(0, count + (open ? 1 : -1)));
  }, []);

  // Restore focus to expand button after exiting full-size preview.
  useEffect(() => {
    if (!fullSizePreview && restoreExpandFocusRef.current) {
      restoreExpandFocusRef.current = false;
      expandButtonRef.current?.focus();
    }
  }, [fullSizePreview]);

  // Safety cleanup so hold-to-compare can never get stuck on blur / pointercancel / tab switch.
  useEffect(() => {
    if (!comparingOriginal) return undefined;
    const clear = () => setComparingOriginal(false);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") clear();
    };
    window.addEventListener("blur", clear);
    window.addEventListener("pointerup", clear);
    window.addEventListener("pointercancel", clear);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [comparingOriginal]);

  // Global keyboard shortcuts scoped to Color Lab while open.
  useEffect(() => {
    if (closing) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (fontPickerOpenCount > 0) {
          setFontPickerCloseSignal((signal) => signal + 1);
        } else if (fullSizePreview) {
          restoreExpandFocusRef.current = true;
          setFullSizePreview(false);
        } else {
          onClose();
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest("input, textarea, select")))
      ) {
        return;
      }
      if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        if (fullSizePreview) {
          restoreExpandFocusRef.current = true;
          setFullSizePreview(false);
        } else {
          setFontPickerCloseSignal((signal) => signal + 1);
          setFullSizePreview(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closing, fontPickerOpenCount, fullSizePreview, onClose]);

  const committed = ctx?.committed ?? DEFAULT_APPEARANCE_PREFERENCES;
  const activeNativePalette = usingSample ? sampleAlbum.coverPalette : (ctx?.nativePalette ?? DEFAULT_PALETTE);
  const activeCoverAnalysis = usingSample
    ? sampleAlbum.coverAnalysis
    : (ctx?.coverAnalysis ?? { kind: "empty" as const });
  const glowIntensity = ctx?.glowIntensity ?? "standard";
  const lyricMotionEnabled = ctx?.lyricMotionEnabled ?? true;
  const stageWordSweepEnabled = ctx?.stageWordSweepEnabled ?? true;
  const gameModeActive = ctx?.gameModeActive ?? false;
  const reducedMotion = ctx?.reducedMotion ?? false;
  const forcedColors = ctx?.forcedColors ?? false;

  const effectiveColorPrefs: AppearanceV1 = useMemo(() => {
    const base = stripLyricFonts(comparingOriginal ? committed : draft);
    if (comparingOriginal) return base;
    if (hoveredPresetId) {
      const { frozenStops: _drop, ...rest } = base;
      return {
        ...rest,
        mode: "fixed",
        fixedId: hoveredPresetId,
      };
    }
    return base;
  }, [
    comparingOriginal,
    committed.mode,
    committed.monetStyle,
    committed.fixedId,
    committed.frozenStops,
    committed.stageTone,
    committed.material,
    committed.strength,
    committed.materialMotion,
    committed.materialSpeed,
    committed.materialEnergy,
    committed.materialOpacity,
    committed.lyricSource,
    committed.lyricId,
    committed.stageStroke,
    committed.immersiveStroke,
    draft.mode,
    draft.monetStyle,
    draft.fixedId,
    draft.frozenStops,
    draft.stageTone,
    draft.material,
    draft.strength,
    draft.materialMotion,
    draft.materialSpeed,
    draft.materialEnergy,
    draft.materialOpacity,
    draft.lyricSource,
    draft.lyricId,
    draft.stageStroke,
    draft.immersiveStroke,
    hoveredPresetId,
  ]);

  const effectiveLyricFonts: LyricFontPreferences = useMemo(() => {
    if (comparingOriginal) return getLyricFonts(committed);
    const base = getLyricFonts(draft);
    if (!hoveredFontPreview) return base;
    if (hoveredFontPreview.slot === "original") {
      return { ...base, original: hoveredFontPreview.family };
    }
    if (hoveredFontPreview.slot === "translation") {
      return {
        ...base,
        translation: hoveredFontPreview.family
          ? { mode: "custom", family: hoveredFontPreview.family }
          : { mode: "default" },
      };
    }
    return {
      ...base,
      romanized: hoveredFontPreview.family
        ? { mode: "custom", family: hoveredFontPreview.family }
        : { mode: "default" },
    };
  }, [comparingOriginal, committed.lyricFonts, draft.lyricFonts, hoveredFontPreview]);

  const previewLyricFonts = useMemo(
    () => resolveLyricFontStyle(effectiveLyricFonts),
    [effectiveLyricFonts],
  );

  const effectivePrefs = effectiveColorPrefs;
  const resolveView = scene === "immersive" ? "lyrics" : "stage";
  const resolveUiMode = scene === "rhine" ? "rhine" : "normal";

  const previewResolved = useMemo(
    () =>
      resolveAppearance({
        preferences: effectiveColorPrefs,
        nativePalette: activeNativePalette,
        coverAnalysis: activeCoverAnalysis,
        view: resolveView,
        uiMode: resolveUiMode,
        immersiveTheme: immersivePreviewTone,
        hasTrack: true,
        glowIntensity,
        lyricMotionEnabled,
        stageWordSweepEnabled,
        gameModeActive,
        reducedMotion,
        forcedColors,
      }),
    [
      effectiveColorPrefs,
      activeNativePalette,
      activeCoverAnalysis,
      resolveView,
      resolveUiMode,
      immersivePreviewTone,
      glowIntensity,
      lyricMotionEnabled,
      stageWordSweepEnabled,
      gameModeActive,
      reducedMotion,
      forcedColors,
    ],
  );

  const draftColorPrefs = useMemo(
    () => stripLyricFonts(draft),
    [
      draft.mode,
      draft.monetStyle,
      draft.fixedId,
      draft.frozenStops,
      draft.stageTone,
      draft.material,
      draft.strength,
      draft.materialMotion,
      draft.materialSpeed,
      draft.materialEnergy,
      draft.materialOpacity,
      draft.lyricSource,
      draft.lyricId,
      draft.stageStroke,
      draft.immersiveStroke,
    ],
  );

  // Compute draft smart/monet metadata independently so shelf badges and material-source hints
  // stay accurate while hovering other cards on the bottom shelf.
  const draftModeResolved = useMemo(() => {
    if (draftColorPrefs.mode !== "smart" && draftColorPrefs.mode !== "monet") return null;
    return resolveAppearance({
      preferences: draftColorPrefs,
      nativePalette: activeNativePalette,
      coverAnalysis: activeCoverAnalysis,
      view: resolveView,
      uiMode: resolveUiMode,
      immersiveTheme: immersivePreviewTone,
      hasTrack: true,
      glowIntensity,
      lyricMotionEnabled,
      stageWordSweepEnabled,
      gameModeActive,
      reducedMotion,
      forcedColors,
    });
  }, [
    draftColorPrefs,
    activeNativePalette,
    activeCoverAnalysis,
    resolveView,
    resolveUiMode,
    immersivePreviewTone,
    glowIntensity,
    lyricMotionEnabled,
    stageWordSweepEnabled,
    gameModeActive,
    reducedMotion,
    forcedColors,
  ]);

  const displayStops: Five = useMemo(() => {
    if (previewResolved.resolvedStops) return previewResolved.resolvedStops;
    return hexStopsFromColors([
      activeNativePalette.primary,
      activeNativePalette.vibrant,
      activeNativePalette.ambient,
      activeNativePalette.top,
      activeNativePalette.surface.accentLight,
    ]);
  }, [previewResolved.resolvedStops, activeNativePalette]);

  const handleSelectCard = useCallback((id: PresetId) => {
    setHoveredPresetId(null);
    setDraft((prev) => {
      const { frozenStops: _drop, ...rest } = prev;
      return {
        ...rest,
        mode: "fixed",
        fixedId: id,
      };
    });
  }, []);

  const handleHoverStart = useCallback((id: PresetId) => {
    setHoveredPresetId(id);
  }, []);

  const handleHoverEnd = useCallback((id: PresetId) => {
    setHoveredPresetId((current) => (current === id ? null : current));
  }, []);

  const handleClearHover = useCallback(() => {
    setHoveredPresetId(null);
  }, []);

  const handlePinMatched = useCallback(() => {
    if (
      !previewResolved.canPinMatch ||
      !previewResolved.resolvedPreset ||
      !previewResolved.resolvedStops ||
      comparingOriginal ||
      hoveredPresetId
    ) {
      return;
    }
    handleSelectCard(previewResolved.resolvedPreset.id);
  }, [previewResolved, comparingOriginal, hoveredPresetId, handleSelectCard]);

  const handleCompareStart = useCallback(() => {
    setComparingOriginal(true);
  }, []);

  const handleCompareEnd = useCallback(() => {
    setComparingOriginal(false);
  }, []);

  const handleToggleFullSize = useCallback(() => {
    setFullSizePreview((prev) => {
      if (prev) restoreExpandFocusRef.current = true;
      else setFontPickerCloseSignal((signal) => signal + 1);
      return !prev;
    });
  }, []);

  const handleUpdateFonts = useCallback((nextFonts: LyricFontPreferences) => {
    setHoveredFontPreview(null);
    setDraft((prev) => withLyricFonts(prev, nextFonts));
    for (const family of [
      nextFonts.original,
      nextFonts.translation.mode === "custom" ? nextFonts.translation.family : null,
      nextFonts.romanized.mode === "custom" ? nextFonts.romanized.family : null,
    ]) {
      if (!family) continue;
      const entry = findFontEntry(family, fontsResult.fonts);
      if (entry?.customId) {
        void ensureCustomFontLoaded(entry, fontsResult.fonts);
      }
    }
  }, [fontsResult.fonts]);

  const handlePreviewFont = useCallback((preview: FontPreviewState | null) => {
    if (preview?.family) {
      const entry = findFontEntry(preview.family, fontsResult.fonts);
      if (entry?.customId) {
        void ensureCustomFontLoaded(entry, fontsResult.fonts);
      }
    }
    setHoveredFontPreview(preview);
  }, [fontsResult.fonts]);

  const applyInstalledFonts = useCallback(
    async (result: CustomFontImportResult, targetSlot: FontPreviewState["slot"]) => {
      let refreshed = await loadSystemFonts({ refresh: true });
      const ready: SystemFontFamily[] = [];
      const failures = [...result.failures];
      // A valid file signature does not guarantee that WebView2 can decode the font.
      // Check each new copy before selecting it, without loading a whole batch at once.
      for (const font of result.imported) {
        if (await ensureCustomFontLoaded(font, refreshed.fonts)) {
          ready.push(font);
          continue;
        }
        const removed = font.customId && await deleteCustomFont(font.customId).catch(() => false);
        failures.push({
          fileName: font.displayName,
          reason: removed ? "无法加载字体，已撤销本次导入" : "无法加载字体，请检查文件或移除后重试",
        });
      }
      if (ready.length !== result.imported.length) {
        refreshed = await loadSystemFonts({ refresh: true });
      }
      setFontsResult(refreshed);
      const first = ready[0];
      if (first) {
        setDraft((prev) => {
          const current = getLyricFonts(prev);
          if (targetSlot === "original") {
            return withLyricFonts(prev, { ...current, original: first.family });
          }
          if (targetSlot === "translation") {
            return withLyricFonts(prev, {
              ...current,
              translation: { mode: "custom", family: first.family },
            });
          }
          return withLyricFonts(prev, {
            ...current,
            romanized: { mode: "custom", family: first.family },
          });
        });
      }

      const parts: string[] = [];
      if (first) {
        parts.push(
          ready.length > 1
            ? `已安装 ${ready.length} 款字体，已选中${first.displayName}`
            : `已安装并选中：${first.displayName}`,
        );
      }
      if (result.duplicateCount > 0) {
        parts.push(`跳过 ${result.duplicateCount} 款重复字体`);
      }
      if (failures.length > 0) {
        const reason = failures[0]!.reason;
        parts.push(`${failures.length} 个文件失败：${failures[0]!.fileName}（${reason}）`);
      }
      if (parts.length > 0) {
        setInstallNotice({
          kind: !first && failures.length > 0 ? "error" : "info",
          text: parts.join(" · "),
        });
      }
    },
    [],
  );

  const handleInstallFonts = useCallback(
    (targetSlot: FontPreviewState["slot"]) => {
      setInstallingFonts(true);
      setInstallNotice(null);
      void importCustomFontsFromDialog()
        .then(async (result) => {
          if (result) {
            await applyInstalledFonts(result, targetSlot);
          }
        })
        .catch(() => {
          setInstallNotice({ kind: "error", text: "安装字体失败，请确认文件格式有效后重试" });
        })
        .finally(() => {
          setInstallingFonts(false);
        });
    },
    [applyInstalledFonts],
  );

  const handleInstallBrowserFiles = useCallback(
    (files: FileList | null, targetSlot: FontPreviewState["slot"]) => {
      if (!files || files.length === 0) return;
      setInstallingFonts(true);
      setInstallNotice(null);
      void importCustomFontsFromFiles(Array.from(files))
        .then((result) => applyInstalledFonts(result, targetSlot))
        .catch(() => {
          setInstallNotice({ kind: "error", text: "安装字体失败，请确认文件格式有效后重试" });
        })
        .finally(() => {
          setInstallingFonts(false);
        });
    },
    [applyInstalledFonts],
  );

  const handleDeleteCustomFont = useCallback(
    (font: SystemFontFamily) => {
      if (!font.customId) return;
      const customId = font.customId;
      void deleteCustomFont(customId)
        .then(async (deleted) => {
          if (!deleted) return;
          unloadCustomFont(customId);
          const refreshed = await loadSystemFonts({ refresh: true });
          setFontsResult(refreshed);
          const stillExists = refreshed.fonts.some(
            (item) => item.family.toLowerCase() === font.family.toLowerCase(),
          );
          if (!stillExists) {
            setHoveredFontPreview((prev) =>
              prev?.family?.toLowerCase() === font.family.toLowerCase() ? null : prev,
            );
            setDraft((prev) => {
              const current = getLyricFonts(prev);
              const nextOriginal =
                current.original?.toLowerCase() === font.family.toLowerCase()
                  ? null
                  : current.original;
              const nextTranslation =
                current.translation.mode === "custom" &&
                current.translation.family?.toLowerCase() === font.family.toLowerCase()
                  ? { mode: "default" as const }
                  : current.translation;
              const nextRomanized =
                current.romanized.mode === "custom" &&
                current.romanized.family?.toLowerCase() === font.family.toLowerCase()
                  ? { mode: "default" as const }
                  : current.romanized;
              return withLyricFonts(prev, {
                original: nextOriginal,
                translation: nextTranslation,
                romanized: nextRomanized,
              });
            });
          }
          setInstallNotice({
            kind: "info",
            text: `已移除自定义字体：${font.displayName}`,
          });
        })
        .catch(() => {
          setInstallNotice({ kind: "error", text: `移除字体失败：${font.displayName}` });
        });
    },
    [],
  );

  const handlePrevSample = useCallback(() => {
    setSampleIndex((prev) => {
      const next = (prev - 1 + COLOR_LAB_SAMPLE_ALBUMS.length) % COLOR_LAB_SAMPLE_ALBUMS.length;
      setSamplePositionMs(COLOR_LAB_SAMPLE_ALBUMS[next]!.defaultPositionMs);
      return next;
    });
  }, []);

  const handleNextSample = useCallback(() => {
    setSampleIndex((prev) => {
      const next = (prev + 1) % COLOR_LAB_SAMPLE_ALBUMS.length;
      setSamplePositionMs(COLOR_LAB_SAMPLE_ALBUMS[next]!.defaultPositionMs);
      return next;
    });
  }, []);

  const handleToggleSampleOverride = useCallback(() => {
    setUseSampleOverride((prev) => {
      const next = !prev;
      if (next) {
        setSamplePositionMs(sampleAlbum.defaultPositionMs);
      }
      return next;
    });
  }, [sampleAlbum.defaultPositionMs]);

  const handleResetDefaults = useCallback(() => {
    setPersistFailed(false);
    setHoveredPresetId(null);
    setHoveredFontPreview(null);
    setDraft({ ...DEFAULT_APPEARANCE_PREFERENCES });
  }, []);

  const handleApply = useCallback(() => {
    if (!ctx) return;
    const res = ctx.commitAppearance(draft);
    if (!res.ok) {
      setPersistFailed(true);
      return;
    }
    setPersistFailed(false);
    if (onCommitted) onCommitted();
    else onClose();
  }, [ctx, draft, onCommitted, onClose]);

  const handleRetryPersist = useCallback(() => {
    if (!ctx) return;
    const res = ctx.retryPersistAppearance(draft);
    if (res.ok) {
      setPersistFailed(false);
      if (onCommitted) onCommitted();
      else onClose();
    }
  }, [ctx, draft, onCommitted, onClose]);

  if (!ctx) return null;

  const isDirty = !prefsEqual(draft, committed);
  const hoveredPreset = hoveredPresetId ? getPresetById(hoveredPresetId) : null;
  const livePlaybackInPreview = !usingSample && isPlaying && nativeMode;
  const useSimulatedBeat =
    previewResolved.effectiveMaterialMotion === "reactive" &&
    Boolean(previewResolved.materialId) &&
    !livePlaybackInPreview;
  const previewSignalMode: ColorLabPreviewSignalMode = (() => {
    if (!previewResolved.materialId || previewResolved.effectiveMaterialMotion !== "reactive") {
      return "none";
    }
    if (useSimulatedBeat) return "simulated";
    if (spectrumSnapshot.status === "active") return "live";
    if (spectrumSnapshot.status === "unavailable" || spectrumSnapshot.status === "failed") {
      return "degraded";
    }
    return "starting";
  })();
  const smartMatchedId = draft.mode === "smart" ? (draftModeResolved?.resolvedPreset?.id ?? null) : null;
  const draftMonetSmartPreset =
    draft.mode === "monet" ? (draftModeResolved?.monetInfo?.smartMaterialPreset ?? null) : null;
  const smartStatusNote =
    draft.mode === "smart" && draftModeResolved
      ? `${draftModeResolved.statusLabel} · ${draftModeResolved.detailReason}`
      : draft.mode === "monet" && draftModeResolved
        ? draft.material === "preset" && draftMonetSmartPreset
          ? `${draftModeResolved.statusLabel} · 材质跟随 ${draftMonetSmartPreset.id} ${draftMonetSmartPreset.name}`
          : `${draftModeResolved.statusLabel} · ${draftModeResolved.detailReason}`
        : null;

  return (
    <section
      id="color-lab-editor"
      role="region"
      aria-label="色彩实验室"
      className="color-lab"
      data-closing={closing ? "true" : undefined}
      data-full-preview={fullSizePreview ? "true" : undefined}
      inert={closing || undefined}
      aria-hidden={closing ? "true" : undefined}
    >
      <header
        className="color-lab__topbar"
        data-tauri-drag-region
        aria-hidden={fullSizePreview ? "true" : undefined}
        inert={fullSizePreview || undefined}
      >
        <div className="color-lab__topbar-left">
          <button
            type="button"
            className="color-lab-btn color-lab-btn--ghost"
            data-tauri-drag-region="false"
            onClick={onClose}
          >
            <Icon name="back" size={16} />
            <span>返回设置</span>
          </button>
          <span aria-orientation="vertical" className="color-lab__divider" role="separator" />
          <div className="color-lab__heading">
            <h1 ref={headingRef} tabIndex={-1}>
              色彩实验室
            </h1>
            <span className="color-lab__en-badge">COLOR LAB</span>
            {isDirty ? (
              <span className="color-lab__dirty-pill" aria-live="polite">
                {draft.mode === "fixed" && committed.mode !== "fixed" ? "应用后将固定配色" : "未应用"}
              </span>
            ) : null}
          </div>
        </div>

        <div className="color-lab__topbar-right" data-tauri-drag-region="false">
          <button
            type="button"
            className="color-lab-btn color-lab-btn--subtle"
            onClick={handleResetDefaults}
          >
            恢复默认
          </button>
          <button
            type="button"
            className="color-lab-btn color-lab-btn--subtle"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="color-lab-btn color-lab-btn--primary"
            disabled={installingFonts}
            onClick={handleApply}
          >
            应用
          </button>
          <span aria-orientation="vertical" className="color-lab__divider" role="separator" />
          <WindowControls />
        </div>
      </header>

      {persistFailed && !fullSizePreview ? (
        <div className="color-lab__save-error" role="alert">
          <span>本次已应用，重启后可能恢复原设置</span>
          <button type="button" className="color-lab-btn color-lab-btn--compact" onClick={handleRetryPersist}>
            再次保存
          </button>
        </div>
      ) : null}

      <div className="color-lab__workspace">
        <ColorLabPreviewStage
          scene={scene}
          onSceneChange={setScene}
          effectivePrefs={effectivePrefs}
          resolved={previewResolved}
          lyricFontStyle={previewLyricFonts.style}
          lyricFontKey={previewLyricFonts.fontKey}
          currentTrack={currentTrack}
          usingSample={usingSample}
          sampleAlbum={sampleAlbum}
          sampleCount={COLOR_LAB_SAMPLE_ALBUMS.length}
          samplePositionMs={samplePositionMs}
          onSamplePositionChange={setSamplePositionMs}
          onPrevSample={handlePrevSample}
          onNextSample={handleNextSample}
          onToggleSampleOverride={handleToggleSampleOverride}
          isPlaying={isPlaying}
          nativeMode={nativeMode}
          closing={closing}
          useSimulatedBeat={useSimulatedBeat}
          previewSignalMode={previewSignalMode}
          windowRenderable={windowRenderable}
          windowFocused={windowFocused}
          glowIntensity={glowIntensity}
          lyricMotionEnabled={lyricMotionEnabled}
          stageWordSweepEnabled={stageWordSweepEnabled}
          gameModeActive={gameModeActive}
          reducedMotion={reducedMotion}
          comparingOriginal={comparingOriginal}
          onCompareStart={handleCompareStart}
          onCompareEnd={handleCompareEnd}
          hoveredPreset={hoveredPreset}
          fullSize={fullSizePreview}
          onToggleFullSize={handleToggleFullSize}
          expandButtonRef={expandButtonRef}
          immersivePreviewTone={immersivePreviewTone}
          onImmersivePreviewToneChange={setImmersivePreviewTone}
        />

        <ColorLabInspector
          draft={draft}
          effectiveMaterial={effectivePrefs.material}
          resolved={previewResolved}
          draftMonetSmartPreset={draftMonetSmartPreset}
          scene={scene}
          hoveredPreset={hoveredPreset}
          comparingOriginal={comparingOriginal}
          displayStops={displayStops}
          gameModeActive={gameModeActive}
          reducedMotion={reducedMotion}
          previewSignalMode={previewSignalMode}
          inert={fullSizePreview}
          fontsResult={fontsResult}
          fontsLoading={fontsLoading}
          installingFonts={installingFonts}
          installNotice={installNotice}
          fontPickerCloseSignal={fontPickerCloseSignal}
          onUpdateDraft={setDraft}
          onUpdateFonts={handleUpdateFonts}
          onPreviewFont={handlePreviewFont}
          onRefreshFonts={handleRefreshFonts}
          onInstallFonts={handleInstallFonts}
          onInstallBrowserFiles={handleInstallBrowserFiles}
          onDeleteCustomFont={handleDeleteCustomFont}
          onDismissInstallNotice={() => setInstallNotice(null)}
          onFontPickerOpenChange={handleFontPickerOpenChange}
          onPinMatched={handlePinMatched}
        />
      </div>

      <ColorLabSwatchShelf
        selectedId={draft.mode === "fixed" ? draft.fixedId : null}
        smartMatchedId={smartMatchedId}
        hoveredId={hoveredPresetId}
        frozenStops={draft.frozenStops}
        smartStatusNote={smartStatusNote}
        inert={fullSizePreview}
        onSelect={handleSelectCard}
        onHoverStart={handleHoverStart}
        onHoverEnd={handleHoverEnd}
        onClearHover={handleClearHover}
      />
    </section>
  );
}
