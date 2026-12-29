import {
  lazy, Suspense, useEffect, useRef, useState,
  type Dispatch, type SetStateAction, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon } from "../components/Icon";
import { Tooltip } from "../components/Tooltip";
import { APP_NAME, APP_SHORT_NAME } from "./branding";
import { useDesktopProviders } from "../features/providers/DesktopProviders";
import { WindowControls } from "../components/WindowControls";
import { PlayerBar } from "../features/player/PlayerBar";
import { ArtistNavigationContext, ArtistNavigationContent, useArtistNavigation } from "../features/artist/ArtistNavigation";
import { SmartShuffleToggle } from "../features/player/SmartShuffleToggle";
import { MvFallbackSetting } from "../features/player/MvPlaybackSettings";
import { RemoteControlSettings } from "../features/player/RemoteControlSettings";
import { LoggingSettings } from "../features/player/LoggingSettings";
import { ShortcutSettings } from "../features/player/ShortcutSettings";
import UpdateSettings from "../features/player/UpdateSettings";
import MediaCacheSettings from "../features/player/MediaCacheSettings";
import GameModeSettings from "../features/player/GameModeSettings";
import { QueueDrawer } from "../features/player/QueueDrawer";
import { StageLyricsPanel } from "../features/stage/StageLyricsPanel";
import { useAppearanceContext } from "../features/appearance/AppearanceContext";
import { ListeningStage } from "../features/stage/ListeningStage";
import { ImmersiveLyricsView } from "../features/stage/ImmersiveLyricsView";
import { HeroCoverFlight, type HeroCoverSlot } from "../features/stage/HeroCoverFlight";
import { CachedGlow } from "../features/stage/CachedGlow";
import { BackendStatus } from "../features/status/BackendStatus";
import { PLAYBACK_QUALITY_OPTIONS, type PlaybackQuality } from "../contracts/settings";
import type { AuthSnapshot } from "../contracts/auth";
import { getCurrentTrack, usePlayerSelector, type PlayerSnapshot } from "../features/player/playerStore";
import type { CoverPalette, GlowIntensityLevel } from "../features/stage/coverPalette";
import { PublicState, type FixtureStatus } from "../features/status/PublicState";
import type { AppView, LibrarySection } from "./uiModes";
const LibraryWorkspace = lazy(() => import("../features/library/LibraryWorkspace"));
const selectNativeMode = (snapshot: PlayerSnapshot) => snapshot.nativeMode;

const STATUS_OPTIONS: readonly { id: FixtureStatus; label: string }[] = [
  { id: "normal", label: "正常" },
  { id: "loading", label: "载入中" },
  { id: "empty", label: "空内容" },
  { id: "partial", label: "部分内容" },
  { id: "error", label: "读取失败" },
  { id: "unauthenticated", label: "未登录" },
];

const GLOW_OPTIONS: readonly { id: GlowIntensityLevel; label: string }[] = [
  { id: "off", label: "关闭" },
  { id: "subtle", label: "柔和" },
  { id: "standard", label: "标准" },
  { id: "enhanced", label: "增强" },
];

interface TopBarProps {
  view: AppView;
  onNavigate: (section: LibrarySection) => void;
  onBack: () => void;
  onAccount: () => void;
  accountLabel: string;
  settingsOpen: boolean;
  onSettingsToggle: () => void;
  onEnterTerminal: () => void;
}

function TopBar({
  view,
  onNavigate,
  onBack,
  onAccount,
  accountLabel,
  settingsOpen,
  onSettingsToggle,
  onEnterTerminal,
}: TopBarProps) {
  const { source, snapshots } = useDesktopProviders();
  const browseAccount = source === "netease" || source === "bilibili" ? snapshots[source] : null;

  return (
    <header className="top-bar" data-tauri-drag-region>
      <div className="top-bar__brand" data-tauri-drag-region>
        <span aria-hidden="true" className="brand-mark"><i /><i /><i /></span>
        <div>
          <strong className="app-brand-name" title={APP_NAME}><b className="app-brand-name__full">{APP_NAME}</b><b className="app-brand-name__short">{APP_SHORT_NAME}</b></strong>
          <span>VINYL GREENHOUSE</span>
        </div>
      </div>

      {view === "stage" ? (
        <nav aria-label="主要导航" className="top-bar__nav">
          <button onClick={() => onNavigate("discover")} type="button"><Icon name="library" size={17} />曲库</button>
          <button onClick={() => onNavigate("search")} type="button"><Icon name="search" size={17} />搜索</button>
          {(source === "qqmusic" || source === "netease") && <button onClick={() => onNavigate("liked")} type="button"><Icon name="heart" size={17} />喜欢</button>}
        </nav>
      ) : (
        <button className="back-button" onClick={onBack} type="button"><Icon name="back" size={18} />返回舞台</button>
      )}

      <div className="top-bar__actions">
        <BackendStatus />
        <button aria-label="账号" className="account-button" onClick={onAccount} type="button"><Icon name="user" size={17} /><span>{browseAccount?.state === "ready" ? browseAccount.account.displayName : source === "qqmusic" || source === "local" ? accountLabel : "登录此来源"}</span></button>
        <Tooltip content="进入迷你终端模式" side="bottom">
          <button
            aria-label="进入终端模式"
            className="icon-button icon-button--quiet"
            data-tauri-drag-region="false"
            onClick={onEnterTerminal}
            type="button"
          >
            <Icon name="mini-window" size={18} />
          </button>
        </Tooltip>
        <Tooltip content="设置" side="bottom">
          <button
            aria-expanded={settingsOpen}
            aria-controls="stage-settings"
            aria-label="设置"
            id="settings-trigger"
            className="icon-button icon-button--quiet"
            onClick={onSettingsToggle}
            type="button"
          >
            <Icon name="settings" size={18} />
          </button>
        </Tooltip>
        <span aria-orientation="vertical" className="top-bar__divider" role="separator" />
        <WindowControls />
      </div>
    </header>
  );
}

interface StageSettingsProps {
  onEnterRhine: () => void;
  onOpenTerminal: () => void;
  onOpenColorLab: () => void;
  colorLabOpen: boolean;
  colorLabFocusToken: number;
  fixtureStatus: FixtureStatus;
  onFixtureStatusChange: (status: FixtureStatus) => void;
  glowIntensity: GlowIntensityLevel;
  onGlowIntensityChange: (intensity: GlowIntensityLevel) => void;
  glowMotionEnabled: boolean;
  onGlowMotionToggle: () => void;
  lyricMotionEnabled: boolean;
  onLyricMotionToggle: () => void;
  stageWordSweepEnabled: boolean;
  onStageWordSweepToggle: () => void;
  dynamicLyricsEnabled: boolean;
  onDynamicLyricsToggle: () => void;
  liveSpectrumEnabled: boolean;
  onLiveSpectrumToggle: () => Promise<void>;
  onDefaultQualityChange: (quality: PlaybackQuality) => Promise<void>;
  onClose: () => void;
}

function StageSettings({
  onEnterRhine,
  onOpenTerminal,
  onOpenColorLab,
  colorLabOpen,
  colorLabFocusToken,
  fixtureStatus,
  onFixtureStatusChange,
  glowIntensity,
  onGlowIntensityChange,
  glowMotionEnabled,
  onGlowMotionToggle,
  lyricMotionEnabled,
  onLyricMotionToggle,
  stageWordSweepEnabled,
  onStageWordSweepToggle,
  dynamicLyricsEnabled,
  onDynamicLyricsToggle,
  liveSpectrumEnabled,
  onLiveSpectrumToggle,
  onDefaultQualityChange,
  onClose,
}: StageSettingsProps) {
  const nativeMode = usePlayerSelector(selectNativeMode);
  const defaultQuality = usePlayerSelector((snapshot) => snapshot.defaultQuality);
  const appearance = useAppearanceContext();
  const [qualitySaving, setQualitySaving] = useState(false);
  const [qualitySaveError, setQualitySaveError] = useState(false);
  const [liveSpectrumSaving, setLiveSpectrumSaving] = useState(false);
  const [liveSpectrumSaveError, setLiveSpectrumSaveError] = useState<string | null>(null);
  const menuRootRef = useRef<HTMLDivElement>(null);
  const appearanceEntryRef = useRef<HTMLButtonElement>(null);
  const initialFocusTokenRef = useRef(colorLabFocusToken);

  useEffect(() => {
    if (colorLabOpen) return;
    if (colorLabFocusToken !== initialFocusTokenRef.current) {
      initialFocusTokenRef.current = colorLabFocusToken;
      appearanceEntryRef.current?.focus();
      return;
    }
    menuRootRef.current?.querySelector<HTMLButtonElement>("button[aria-checked='true']")?.focus();
  }, [colorLabOpen, colorLabFocusToken]);

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      menuRootRef.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) ?? [],
    ).filter((item) => item.role === "menuitemradio" || item.role === "menuitemcheckbox" || item.role === "menuitem");
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    let nextIndex: number | null = null;

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    } else if (event.key === "ArrowUp") {
      nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      items[nextIndex]?.focus();
    }
  }

  return (
    <section className="stage-settings" id="stage-settings" aria-label="设置"
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <header className="stage-song-list__header">
        <h2>设置</h2>
        <button className="stage-settings__close" type="button" onClick={onClose} aria-label="关闭设置">
          <Icon name="back" size={16} />返回
        </button>
      </header>
      <div className="fixture-menu__popover stage-settings__content" ref={menuRootRef} onKeyDown={onMenuKeyDown} role="menu" aria-label="播放设置">
        {!nativeMode ? (
          <>
            <span className="section-label" role="presentation">本地界面状态</span>
            {STATUS_OPTIONS.map((option) => (
              <button
                aria-checked={fixtureStatus === option.id}
                key={option.id}
                onClick={() => {
                  onFixtureStatusChange(option.id);
                  onClose();
                }}
                role="menuitemradio"
                type="button"
              >
                <span>{option.label}</span>
                <i aria-hidden="true" />
              </button>
            ))}
            <div className="fixture-menu__divider" role="separator" />
          </>
        ) : null}
        <span className="section-label" role="presentation">默认音质</span>
        {PLAYBACK_QUALITY_OPTIONS.map((option) => (
          <button
            aria-checked={defaultQuality === option.value}
            disabled={qualitySaving}
            key={option.value}
            onClick={() => {
              setQualitySaving(true);
              setQualitySaveError(false);
              void onDefaultQualityChange(option.value).catch(() => setQualitySaveError(true)).finally(() => setQualitySaving(false));
            }}
            role="menuitemradio"
            type="button"
          >
            <span>{option.label}</span>
            <i aria-hidden="true" />
          </button>
        ))}
        {qualitySaveError ? <span className="fixture-menu__error" role="status">默认音质保存失败</span> : null}
        <SmartShuffleToggle />
        <MvFallbackSetting />
        <RemoteControlSettings />
        <ShortcutSettings />
        <LoggingSettings />
        <UpdateSettings />
        <MediaCacheSettings />
        <GameModeSettings />
        <div className="fixture-menu__divider" role="separator" />
        <span className="section-label" role="presentation">歌词动效</span>
        <button
          aria-checked={lyricMotionEnabled}
          className="stage-menu__switch-item"
          onClick={onLyricMotionToggle}
          role="menuitemcheckbox"
          type="button"
        >
          <span>灵动逐字歌词动效</span>
          <span className="settings-switch__track" aria-hidden="true">
            <span className="settings-switch__thumb" />
          </span>
        </button>
        <button
          aria-checked={lyricMotionEnabled && stageWordSweepEnabled}
          className="stage-menu__switch-item"
          disabled={!lyricMotionEnabled}
          onClick={onStageWordSweepToggle}
          role="menuitemcheckbox"
          type="button"
        >
          <span>标准舞台同步启用逐字扫光</span>
          <span className="settings-switch__track" aria-hidden="true">
            <span className="settings-switch__thumb" />
          </span>
        </button>
        <div className="fixture-menu__divider" role="separator" />
        <span className="section-label" role="presentation">封面氛围</span>
        <button
          aria-checked={glowMotionEnabled}
          className="stage-menu__switch-item"
          onClick={onGlowMotionToggle}
          role="menuitemcheckbox"
          type="button"
        >
          <span>轻量动态微光</span>
          <span className="settings-switch__track" aria-hidden="true">
            <span className="settings-switch__thumb" />
          </span>
        </button>
        <div role="group" aria-label="封面氛围" className="settings-segment settings-segment--4">
          {GLOW_OPTIONS.map((option) => (
            <button
              aria-checked={glowIntensity === option.id}
              key={option.id}
              onClick={() => onGlowIntensityChange(option.id)}
              role="menuitemradio"
              type="button"
            >
              <span>{option.label}</span>
            </button>
          ))}
        </div>
        {appearance ? (
          <button
            ref={appearanceEntryRef}
            className="stage-settings__appearance-entry"
            onClick={onOpenColorLab}
            role="menuitem"
            type="button"
          >
            <span>色彩与材质</span>
            <span className="stage-settings__appearance-meta">
              <span>{appearance.resolved.statusLabel}</span>
              <span aria-hidden="true">›</span>
            </span>
          </button>
        ) : null}
        <div className="fixture-menu__divider" role="separator" />
        <span className="section-label" role="presentation">界面模式</span>
        <div role="group" aria-label="界面模式" className="settings-segment settings-segment--3">
          <button type="button" role="menuitemradio" aria-checked={true}><span>标准</span></button>
          <button type="button" role="menuitemradio" aria-checked={false} onClick={onEnterRhine}><span>莱茵</span></button>
          <button type="button" role="menuitemradio" aria-checked={false} onClick={onOpenTerminal}><span>迷你</span></button>
        </div>
        <div className="fixture-menu__divider" role="separator" />
        <span className="section-label" role="presentation">实验性功能</span>
        <button
          aria-checked={liveSpectrumEnabled}
          className="stage-menu__switch-item"
          disabled={liveSpectrumSaving}
          onClick={() => {
            setLiveSpectrumSaving(true);
            setLiveSpectrumSaveError(null);
            void onLiveSpectrumToggle().catch(() => setLiveSpectrumSaveError("实时频谱设置保存失败")).finally(() => setLiveSpectrumSaving(false));
          }}
          role="menuitemcheckbox"
          type="button"
        >
          <span>实时频谱·实验</span>
          <span className="settings-switch__track" aria-hidden="true">
            <span className="settings-switch__thumb" />
          </span>
        </button>
        {liveSpectrumSaveError ? (
          <span className="fixture-menu__error" role="status">{liveSpectrumSaveError}</span>
        ) : null}
        <button
          aria-checked={dynamicLyricsEnabled}
          className="stage-menu__switch-item"
          onClick={onDynamicLyricsToggle}
          role="menuitemcheckbox"
          type="button"
        >
          <span>Windows 动态歌词</span>
          <span className="settings-switch__track" aria-hidden="true">
            <span className="settings-switch__thumb" />
          </span>
        </button>
      </div>
    </section>
  );
}

export interface GlowColors {
  readonly primary: string;
  readonly vibrant: string;
  readonly ambient: string;
  readonly top: string;
}

interface NormalModeProps {
  onEnterRhine: () => void;
  accountOpen?: boolean;
  colorLabOpen?: boolean;
  colorLabFocusToken?: number;
  onOpenColorLab?: () => void;
  accountLabel: string;
  setQueueOpen: Dispatch<SetStateAction<boolean>>;
  setAccountOpen: Dispatch<SetStateAction<boolean>>;
  setView: Dispatch<SetStateAction<AppView>>;
  handleEnterTerminal: () => void;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  navigateToLibrary: (section: LibrarySection) => void;
  view: AppView;
  settingsOpen: boolean;
  fixtureStatus: FixtureStatus;
  setFixtureStatus: Dispatch<SetStateAction<FixtureStatus>>;
  palette: CoverPalette;
  glowIntensity: GlowIntensityLevel;
  glowMotionEnabled: boolean;
  handleGlowMotionToggle: () => void;
  lyricMotionEnabled: boolean;
  handleLyricMotionToggle: () => void;
  stageWordSweepEnabled: boolean;
  handleStageWordSweepToggle: () => void;
  gameModeActive: boolean;
  glowMotionActive: boolean;
  glowColors: GlowColors;
  handleGlowIntensityChange: (level: GlowIntensityLevel) => void;
  dynamicLyricsEnabled: boolean;
  handleDynamicLyricsToggle: () => void;
  liveSpectrumEnabled: boolean;
  handleLiveSpectrumToggle: () => Promise<void>;
  handleDefaultQualityChange: (quality: PlaybackQuality) => Promise<void>;
  closeSettings: () => void;
  windowRenderable: boolean;
  staticVisualRenderable?: boolean;
  authRecovering: boolean;
  authSnapshot: AuthSnapshot;
  librarySection: LibrarySection;
  queueOpen: boolean;
  handlePublicStateAction: (status: Exclude<FixtureStatus, "normal" | "partial" | "loading">) => void;
  glowPaletteKey: string;
  spectrumPaletteKey: string;
}

/** Normal-mode presentation. App retains state across mode switches. */
export function NormalMode({
  onEnterRhine,
  accountOpen = false,
  colorLabOpen = false,
  colorLabFocusToken = 0,
  onOpenColorLab,
  accountLabel,
  setQueueOpen,
  setAccountOpen,
  setView,
  handleEnterTerminal,
  setSettingsOpen,
  navigateToLibrary,
  view,
  settingsOpen,
  fixtureStatus,
  setFixtureStatus,
  palette,
  glowIntensity,
  glowMotionEnabled,
  handleGlowMotionToggle,
  lyricMotionEnabled,
  handleLyricMotionToggle,
  stageWordSweepEnabled,
  handleStageWordSweepToggle,
  gameModeActive,
  glowMotionActive,
  glowColors,
  handleGlowIntensityChange,
  dynamicLyricsEnabled,
  handleDynamicLyricsToggle,
  liveSpectrumEnabled,
  handleLiveSpectrumToggle,
  handleDefaultQualityChange,
  closeSettings,
  windowRenderable,
  staticVisualRenderable = windowRenderable,
  authRecovering,
  authSnapshot,
  librarySection,
  queueOpen,
  handlePublicStateAction,
  glowPaletteKey,
  spectrumPaletteKey
}: NormalModeProps) {
  const { source, selectSource } = useDesktopProviders();
  const artistNavigation = useArtistNavigation();
  const currentTrack = usePlayerSelector(getCurrentTrack);
  const blockingStatus = fixtureStatus === "normal" || fixtureStatus === "partial" ? null : fixtureStatus;
  const reducedMotion =
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

  // Warm-preload LibraryWorkspace chunk shortly after startup so first click into Library animates immediately.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void import("../features/library/LibraryWorkspace").catch(() => undefined);
    }, 250);
    return () => window.clearTimeout(timer);
  }, []);

  // Spatial cross-plane choreography between Stage and Library (keeps outgoing plane 260ms with aria-hidden/inert).
  const baseView: "stage" | "library" = view === "library" ? "library" : "stage";
  const [renderedBaseView, setRenderedBaseView] = useState<"stage" | "library">(baseView);
  const [exitingBaseView, setExitingBaseView] = useState<"stage" | "library" | null>(null);
  const [planeMotion, setPlaneMotion] = useState<"none" | "to-library" | "to-stage">("none");

  if (baseView !== renderedBaseView) {
    const prev = renderedBaseView;
    setRenderedBaseView(baseView);
    setPlaneMotion(baseView === "library" ? "to-library" : "to-stage");
    setExitingBaseView(reducedMotion ? null : prev);
  }

  useEffect(() => {
    if (!exitingBaseView) return;
    if (reducedMotion) {
      setExitingBaseView(null);
      return;
    }
    const timer = window.setTimeout(() => setExitingBaseView(null), 265);
    return () => window.clearTimeout(timer);
  }, [exitingBaseView, reducedMotion]);

  // Layered sheet expand/collapse choreography for Immersive Lyrics over the Stage shell.
  const immersiveOpen = view === "lyrics" && !artistNavigation.artist && !blockingStatus;
  const [immersiveRendered, setImmersiveRendered] = useState(immersiveOpen);
  if (immersiveOpen && !immersiveRendered) {
    setImmersiveRendered(true);
  }

  useEffect(() => {
    if (immersiveOpen || !immersiveRendered) return;
    if (reducedMotion) {
      setImmersiveRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setImmersiveRendered(false), 455);
    return () => window.clearTimeout(timer);
  }, [immersiveOpen, immersiveRendered, reducedMotion]);

  const immersiveClosing = !immersiveOpen && immersiveRendered && !reducedMotion;
  const shellBackgroundedByOverlay = immersiveOpen || colorLabOpen;
  const activeCoverSlot: HeroCoverSlot = colorLabOpen
    ? "color-lab"
    : immersiveOpen
      ? "lyrics"
      : baseView === "stage" && !artistNavigation.artist
        ? "stage"
        : "dock";
  const showStageLayer = baseView === "stage" || exitingBaseView === "stage";
  const showLibraryLayer = baseView === "library" || exitingBaseView === "library";
  const stageExiting = baseView !== "stage" && exitingBaseView === "stage";
  const libraryExiting = baseView !== "library" && exitingBaseView === "library";
  const stagePlaneState = stageExiting
    ? "exit-to-library"
    : planeMotion === "to-stage"
      ? "enter-from-library"
      : "idle";
  const libraryPlaneState = libraryExiting
    ? "exit-to-stage"
    : planeMotion === "to-library"
      ? "enter-from-stage"
      : "idle";

  return (
    <ArtistNavigationContext.Provider value={artist => { setQueueOpen(false); setSettingsOpen(false); if (view === "lyrics") setView("stage"); artistNavigation.openArtist(artist); }}>
      <a className="skip-link" href="#main-content">跳到主要内容</a>
      <div className="app-shell__ambient" aria-hidden="true">
        <CachedGlow
          kind="field"
          paletteKey={glowPaletteKey}
          renderable={staticVisualRenderable}
          animate={glowMotionActive && !immersiveOpen && !colorLabOpen}
          intensity={glowIntensity}
          primaryColor={glowColors.primary}
          vibrantColor={glowColors.vibrant}
          ambientColor={glowColors.ambient}
          topColor={glowColors.top}
        />
      </div>
      <div
        aria-hidden={shellBackgroundedByOverlay ? "true" : undefined}
        className="normal-shell-underlay"
        inert={shellBackgroundedByOverlay || undefined}
      >
        <TopBar
          accountLabel={accountLabel}
          onAccount={() => {
            setQueueOpen(false);
            setAccountOpen(true);
          }}
          onBack={() => { artistNavigation.closeArtist(false); setView("stage"); }}
          onEnterTerminal={handleEnterTerminal}
          onNavigate={(section) => {
            artistNavigation.closeArtist(false);
            setSettingsOpen(false);
            if (source === "local") selectSource("qqmusic");
            navigateToLibrary(section);
          }}
          view={baseView}
          settingsOpen={settingsOpen}
          onSettingsToggle={() => { artistNavigation.closeArtist(false); setView("stage"); setFixtureStatus("normal"); setSettingsOpen((open) => !open); }}
        />
        {fixtureStatus === "partial" ? <PublicState kind="partial" onAction={() => setFixtureStatus("normal")} /> : null}
        <div
          aria-hidden={blockingStatus ? "true" : undefined}
          className={blockingStatus ? "app-shell__content app-shell__content--obscured" : "app-shell__content"}
          inert={blockingStatus ? true : undefined}
        >
          <ArtistNavigationContent artist={artistNavigation.artist} onBack={artistNavigation.closeArtist}>
            <div className="normal-view-stack">
              {showStageLayer ? (
                <div
                  aria-hidden={stageExiting ? "true" : undefined}
                  className="normal-view-layer normal-view-layer--stage"
                  data-plane-state={stagePlaneState}
                  inert={stageExiting || undefined}
                >
                  <ListeningStage
                    settings={!stageExiting && settingsOpen ? <StageSettings
                      onEnterRhine={onEnterRhine}
                      onOpenTerminal={handleEnterTerminal}
                      onOpenColorLab={() => onOpenColorLab?.()}
                      colorLabOpen={colorLabOpen}
                      colorLabFocusToken={colorLabFocusToken}
                      fixtureStatus={fixtureStatus}
                      glowIntensity={glowIntensity}
                      glowMotionEnabled={glowMotionEnabled}
                      onGlowMotionToggle={handleGlowMotionToggle}
                      lyricMotionEnabled={lyricMotionEnabled}
                      onLyricMotionToggle={handleLyricMotionToggle}
                      stageWordSweepEnabled={stageWordSweepEnabled}
                      onStageWordSweepToggle={handleStageWordSweepToggle}
                      onFixtureStatusChange={setFixtureStatus}
                      onGlowIntensityChange={handleGlowIntensityChange}
                      dynamicLyricsEnabled={dynamicLyricsEnabled}
                      onDynamicLyricsToggle={handleDynamicLyricsToggle}
                      liveSpectrumEnabled={liveSpectrumEnabled}
                      onLiveSpectrumToggle={handleLiveSpectrumToggle}
                      onDefaultQualityChange={handleDefaultQualityChange}
                      onClose={closeSettings}
                    /> : undefined}
                    liveSpectrumEnabled={liveSpectrumEnabled}
                    spectrumRenderable={windowRenderable && view === "stage" && !stageExiting && !artistNavigation.artist && !colorLabOpen}
                    spectrumPaletteKey={spectrumPaletteKey}
                    glowPaletteKey={glowPaletteKey}
                    glowIntensity={glowIntensity}
                    glowColors={glowColors}
                    wordMotionEnabled={lyricMotionEnabled && stageWordSweepEnabled && !gameModeActive && view === "stage" && !stageExiting && !colorLabOpen}
                    windowRenderable={staticVisualRenderable}
                    windowActive={windowRenderable && view === "stage" && !stageExiting && !artistNavigation.artist && !colorLabOpen && !accountOpen}
                    onEnterImmersiveLyrics={() => {
                      setSettingsOpen(false);
                      setView("lyrics");
                    }}
                  />
                </div>
              ) : null}
              {showLibraryLayer ? (
                <div
                  aria-hidden={libraryExiting ? "true" : undefined}
                  className="normal-view-layer normal-view-layer--library"
                  data-plane-state={libraryPlaneState}
                  inert={libraryExiting || undefined}
                >
                  <Suspense fallback={<PublicState kind="loading" />}>
                    <LibraryWorkspace
                      authRecovering={authRecovering}
                      authSnapshot={authSnapshot}
                      initialSection={source === "local" ? "local" : librarySection}
                      onSectionChange={navigateToLibrary}
                      onAccount={() => setAccountOpen(true)}
                      onBack={() => setView("stage")}
                    />
                  </Suspense>
                </div>
              ) : null}
            </div>
          </ArtistNavigationContent>
        </div>
        {blockingStatus ? (
          <PublicState
            focusOnMount
            kind={blockingStatus}
            onAction={blockingStatus === "loading" ? undefined : () => handlePublicStateAction(blockingStatus)}
          />
        ) : null}
        <PlayerBar
          accountKey={`${authSnapshot.state}:${authSnapshot.state === "authenticated" ? authSnapshot.account?.musicId ?? "guest" : "guest"}:${authRecovering}`}
          authenticated={authSnapshot.state === "authenticated" && !authRecovering}
          artworkRenderable={staticVisualRenderable}
          onOpenQueue={() => setQueueOpen(true)}
          onOpenStage={baseView !== "stage" || artistNavigation.artist ? () => { artistNavigation.closeArtist(false); setView("stage"); } : undefined}
          queueOpen={queueOpen}
          variant={baseView === "stage" && !artistNavigation.artist ? "stage" : "dock"}
        />
      </div>
      {(immersiveOpen || immersiveClosing) ? (
        <ImmersiveLyricsView
          palette={palette}
          glowPaletteKey={glowPaletteKey}
          glowIntensity={glowIntensity}
          glowMotionEnabled={glowMotionEnabled}
          lyricMotionEnabled={lyricMotionEnabled}
          onLyricMotionToggle={handleLyricMotionToggle}
          gameModeActive={gameModeActive}
          windowActive={windowRenderable && !colorLabOpen && !accountOpen}
          staticVisualRenderable={staticVisualRenderable}
          closing={immersiveClosing}
          queueOpen={queueOpen}
          onOpenQueue={() => setQueueOpen(true)}
          onExit={() => setView("stage")}
        />
      ) : null}
      {!blockingStatus ? <HeroCoverFlight activeSlot={activeCoverSlot} track={currentTrack} /> : null}
      <QueueDrawer onClose={() => setQueueOpen(false)} open={queueOpen} />
    </ArtistNavigationContext.Provider>
  );
}
