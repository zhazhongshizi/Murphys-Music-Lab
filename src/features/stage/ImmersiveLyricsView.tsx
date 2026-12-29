import { useMemo, useState, type CSSProperties } from "react";

import { isRemotePlayback } from "../../backend/playbackTransport";
import { Icon } from "../../components/Icon";
import { Tooltip } from "../../components/Tooltip";
import { WindowControls } from "../../components/WindowControls";
import { localMusicFormatFromId } from "../../contracts/localMusic";
import { SongArtistLinks } from "../artist/SongArtistLinks";
import { CommitRange } from "../player/CommitRange";
import { MvLyricOffsetControl } from "../player/MvPlaybackSettings";
import { PlaybackNotice } from "../player/PlaybackNotice";
import {
  getCurrentTrack,
  playerActions,
  usePlayerSelector,
  type PlayerSnapshot,
} from "../player/playerStore";
import { SourceBadge } from "../providers/SourceBadge";
import { AlbumArtwork } from "./AlbumArtwork";
import { CachedGlow } from "./CachedGlow";
import {
  deriveImmersiveLyricTokens,
  type CoverPalette,
  type GlowIntensityLevel,
  type ImmersiveLyricTheme,
} from "./coverPalette";
import { activeLyricIndexAt, formatLyricSourceLabel, pastLyricCountAt } from "./lyricSelection";
import { ScrollingLyrics } from "./ScrollingLyrics";
import { MaterialLayer } from "../appearance/MaterialLayer";
import { useAppearanceContext } from "../appearance/AppearanceContext";
import { stripLyricFonts } from "../appearance/lyricFonts";
import { resolveAppearance } from "../appearance/resolveAppearance";
import type { Stroke } from "../appearance/types";
import "./immersive-lyrics.css";

export const IMMERSIVE_THEME_STORAGE_KEY = "qqmusic_immersive_lyric_theme";
export const IMMERSIVE_TRANSLATION_STORAGE_KEY = "qqmusic_immersive_show_translation";
export const IMMERSIVE_ROMANIZATION_STORAGE_KEY = "qqmusic_immersive_show_romanization";

function readStoredTheme(): ImmersiveLyricTheme {
  try {
    const raw = window.localStorage.getItem(IMMERSIVE_THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  } catch {
    // Ignore storage read errors.
  }
  return "light";
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage read errors.
  }
  return fallback;
}

function persistValue(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage write errors.
  }
}

function formatTime(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

const THEME_LABELS: Record<ImmersiveLyricTheme, string> = {
  light: "浅色",
  dark: "深色",
  auto: "自动",
};

const NEXT_THEME: Record<ImmersiveLyricTheme, ImmersiveLyricTheme> = {
  light: "dark",
  dark: "auto",
  auto: "light",
};

const selectPosition = (snapshot: PlayerSnapshot) => snapshot.positionMs;
const selectIsPlaying = (snapshot: PlayerSnapshot) => Boolean(snapshot.isPlaying && !snapshot.playbackError);
const selectLyricsStatus = (snapshot: PlayerSnapshot) => snapshot.lyricsStatus;
const selectQueueLength = (snapshot: PlayerSnapshot) => snapshot.queue.length;
const selectLikedIds = (snapshot: PlayerSnapshot) => snapshot.likedIds;
const selectNativeMode = (snapshot: PlayerSnapshot) => snapshot.nativeMode;
const selectLikesReady = (snapshot: PlayerSnapshot) => snapshot.likesReady;
const selectNeteaseLikesReady = (snapshot: PlayerSnapshot) => snapshot.neteaseLikesReady;
const selectLikePendingIds = (snapshot: PlayerSnapshot) => snapshot.likePendingIds;
const selectPlaybackError = (snapshot: PlayerSnapshot) => snapshot.playbackError;

function ImmersiveTimeline({ durationMs }: { readonly durationMs: number }) {
  const positionMs = usePlayerSelector(selectPosition);
  return (
    <div className="immersive-lyrics__timeline">
      <span>{formatTime(positionMs)}</span>
      <CommitRange
        aria-label="播放进度"
        max={durationMs}
        min="0"
        onCommit={playerActions.seek}
        style={{
          "--range-progress": `${durationMs === 0 ? 0 : (positionMs / durationMs) * 100}%`,
        } as CSSProperties}
        type="range"
        value={positionMs}
      />
      <span>{formatTime(durationMs)}</span>
    </div>
  );
}

function ImmersiveLyricCanvas({
  track,
  effectiveMotionEnabled,
  stroke,
  customPaletteActive,
  lyricFontStyle,
  lyricFontKey,
  playbackActive,
  showTranslation,
  showRomanization,
}: {
  readonly track: NonNullable<ReturnType<typeof getCurrentTrack>>;
  readonly effectiveMotionEnabled: boolean;
  readonly stroke: Stroke;
  readonly customPaletteActive: boolean;
  readonly lyricFontStyle?: CSSProperties;
  readonly lyricFontKey?: string;
  readonly playbackActive: boolean;
  readonly showTranslation: boolean;
  readonly showRomanization: boolean;
}) {
  const activeIndex = usePlayerSelector((s) => activeLyricIndexAt(s.positionMs, track.lyrics));
  const pastCount = usePlayerSelector((s) => pastLyricCountAt(s.positionMs, track.lyrics));
  const lyricsStatus = usePlayerSelector(selectLyricsStatus);
  const emptyMessage = track.id.startsWith("bilibili:") && lyricsStatus === "error"
    ? "字幕加载失败"
    : undefined;

  return (
    <ScrollingLyrics
      lyrics={track.lyrics}
      activeIndex={activeIndex}
      pastCount={pastCount}
      sourceLabel={formatLyricSourceLabel(track.lyricSource)}
      lyricsStatus={lyricsStatus}
      emptyMessage={emptyMessage}
      onSeek={playerActions.seek}
      variant="immersive"
      wordMotionEnabled={effectiveMotionEnabled}
      allowLineMotion={effectiveMotionEnabled}
      stroke={stroke}
      customPaletteActive={customPaletteActive}
      lyricFontStyle={lyricFontStyle}
      lyricFontKey={lyricFontKey}
      playbackActive={playbackActive}
      showTranslation={showTranslation}
      showRomanization={showRomanization}
      hideEyebrow
    />
  );
}

export interface ImmersiveLyricsViewProps {
  readonly palette: CoverPalette;
  readonly glowPaletteKey: string;
  readonly glowIntensity: GlowIntensityLevel;
  readonly glowMotionEnabled: boolean;
  readonly lyricMotionEnabled: boolean;
  readonly onLyricMotionToggle: () => void;
  readonly gameModeActive: boolean;
  readonly windowActive: boolean;
  readonly staticVisualRenderable?: boolean;
  readonly closing?: boolean;
  readonly queueOpen: boolean;
  readonly onOpenQueue: () => void;
  readonly onExit: () => void;
}

export function ImmersiveLyricsView({
  palette,
  glowPaletteKey,
  glowIntensity,
  glowMotionEnabled,
  lyricMotionEnabled,
  onLyricMotionToggle,
  gameModeActive,
  windowActive,
  staticVisualRenderable = windowActive,
  closing = false,
  queueOpen,
  onOpenQueue,
  onExit,
}: ImmersiveLyricsViewProps) {
  const [theme, setTheme] = useState<ImmersiveLyricTheme>(readStoredTheme);
  const [showTranslation, setShowTranslation] = useState<boolean>(() =>
    readStoredBool(IMMERSIVE_TRANSLATION_STORAGE_KEY, true),
  );
  const [showRomanization, setShowRomanization] = useState<boolean>(() =>
    readStoredBool(IMMERSIVE_ROMANIZATION_STORAGE_KEY, false),
  );

  const track = usePlayerSelector(getCurrentTrack);
  const isPlaying = usePlayerSelector(selectIsPlaying);
  const queueLength = usePlayerSelector(selectQueueLength);
  const likedIds = usePlayerSelector(selectLikedIds);
  const nativeMode = usePlayerSelector(selectNativeMode);
  const likesReady = usePlayerSelector(selectLikesReady);
  const neteaseLikesReady = usePlayerSelector(selectNeteaseLikesReady);
  const likePendingIds = usePlayerSelector(selectLikePendingIds);
  const playbackError = usePlayerSelector(selectPlaybackError);

  const appearance = useAppearanceContext();
  const { resolvedTone, style: nativeLyricFlowStyle } = useMemo(
    () => deriveImmersiveLyricTokens(palette, theme),
    [palette, theme],
  );
  const appearanceColorPrefs = useMemo(
    () => (appearance ? stripLyricFonts(appearance.committed) : null),
    [
      appearance?.committed.mode,
      appearance?.committed.monetStyle,
      appearance?.committed.fixedId,
      appearance?.committed.frozenStops,
      appearance?.committed.stageTone,
      appearance?.committed.material,
      appearance?.committed.strength,
      appearance?.committed.materialMotion,
      appearance?.committed.materialSpeed,
      appearance?.committed.materialEnergy,
      appearance?.committed.materialOpacity,
      appearance?.committed.lyricSource,
      appearance?.committed.lyricId,
      appearance?.committed.stageStroke,
      appearance?.committed.immersiveStroke,
    ],
  );
  const immersiveAppearance = useMemo(() => {
    if (!appearance || !appearanceColorPrefs) return null;
    return resolveAppearance({
      preferences: appearanceColorPrefs,
      nativePalette: appearance.nativePalette,
      coverAnalysis: appearance.coverAnalysis,
      view: "lyrics",
      uiMode: "normal",
      immersiveTheme: theme,
      hasTrack: Boolean(track),
      glowIntensity,
      lyricMotionEnabled,
      stageWordSweepEnabled: appearance.stageWordSweepEnabled,
      gameModeActive,
      reducedMotion: appearance.reducedMotion,
      forcedColors: appearance.forcedColors,
    });
  }, [
    appearanceColorPrefs,
    appearance?.nativePalette,
    appearance?.coverAnalysis,
    appearance?.stageWordSweepEnabled,
    appearance?.reducedMotion,
    appearance?.forcedColors,
    theme,
    track,
    glowIntensity,
    lyricMotionEnabled,
    gameModeActive,
  ]);

  const effectiveTone = immersiveAppearance ? immersiveAppearance.immersiveResolvedTone : resolvedTone;
  const lyricFlowStyle = immersiveAppearance ? immersiveAppearance.immersiveStyle : nativeLyricFlowStyle;
  const effectiveGlowIntensity = immersiveAppearance
    ? immersiveAppearance.immersiveGlowIntensity
    : (glowIntensity === "off" ? "subtle" : glowIntensity);
  const effectiveGlowColors = immersiveAppearance
    ? immersiveAppearance.glowColors
    : {
        primary: palette.primary,
        vibrant: palette.vibrant,
        ambient: palette.ambient,
        top: palette.top,
      };
  const effectiveGlowKey = immersiveAppearance
    ? `${immersiveAppearance.glowPaletteKey}:${effectiveTone}`
    : `${glowPaletteKey}:${effectiveTone}`;
  const effectiveStroke = appearance?.committed.immersiveStroke ?? "existing";
  const customPaletteActive = Boolean(
    appearance && (immersiveAppearance?.themeActive || appearance.committed.lyricSource !== "theme"),
  );

  const effectiveMotionEnabled = lyricMotionEnabled && !gameModeActive;
  const playbackActive = windowActive && !closing && isPlaying;
  const glowAnimate = effectiveMotionEnabled && glowMotionEnabled && windowActive && !closing && isPlaying;

  const cycleTheme = () => {
    const next = NEXT_THEME[theme];
    setTheme(next);
    persistValue(IMMERSIVE_THEME_STORAGE_KEY, next);
  };

  const toggleTranslation = () => {
    setShowTranslation((prev) => {
      const next = !prev;
      persistValue(IMMERSIVE_TRANSLATION_STORAGE_KEY, String(next));
      return next;
    });
  };

  const toggleRomanization = () => {
    setShowRomanization((prev) => {
      const next = !prev;
      persistValue(IMMERSIVE_ROMANIZATION_STORAGE_KEY, String(next));
      return next;
    });
  };

  if (!track) {
    return (
      <main
        aria-hidden={closing || undefined}
        className="immersive-lyrics immersive-lyrics--empty"
        data-theme={theme}
        data-closing={closing ? "true" : undefined}
        data-tone={effectiveTone}
        id={closing ? undefined : "main-content"}
        inert={closing || undefined}
        style={lyricFlowStyle}
      >
        <header className="immersive-lyrics__header" data-tauri-drag-region>
          <div className="immersive-lyrics__header-left" data-tauri-drag-region="false">
            <button
              type="button"
              className="immersive-lyrics__collapse"
              aria-label="返回播放舞台"
              onClick={onExit}
            >
              <Icon name="down" size={20} />
            </button>
          </div>
          <div className="immersive-lyrics__header-right" data-tauri-drag-region="false">
            <WindowControls />
          </div>
        </header>
        <div className="immersive-lyrics__empty-state">
          <p>队列是空的</p>
          <button type="button" onClick={onExit}>返回舞台选择歌曲</button>
        </div>
      </main>
    );
  }

  const hasAnyTranslation = track.lyrics.some((line) => Boolean(line.translation));
  const hasAnyRomanization = track.lyrics.some((line) => Boolean(line.romanized));
  const canLike = !isRemotePlayback() && !localMusicFormatFromId(track.id) && !track.id.startsWith("bilibili:");
  const liked = likedIds.includes(track.id);
  const currentLikesReady = track.id.startsWith("netease:") ? neteaseLikesReady : likesReady;
  const likeDisabled = nativeMode && (!currentLikesReady || Boolean(likePendingIds?.includes(track.id)));

  return (
    <main
      aria-hidden={closing || undefined}
      aria-label="沉浸流光歌词"
      className="immersive-lyrics"
      data-theme={theme}
      data-closing={closing ? "true" : undefined}
      data-playing={isPlaying}
      data-tone={effectiveTone}
      data-motion={effectiveMotionEnabled ? "on" : "off"}
      id={closing ? undefined : "main-content"}
      inert={closing || undefined}
      style={lyricFlowStyle}
    >
      <div aria-hidden="true" className="immersive-lyrics__ambient">
        <CachedGlow
          kind={effectiveTone === "light" ? "immersive-light" : "immersive-dark"}
          paletteKey={effectiveGlowKey}
          renderable={staticVisualRenderable}
          animate={glowAnimate}
          intensity={effectiveGlowIntensity}
          primaryColor={effectiveGlowColors.primary}
          vibrantColor={effectiveGlowColors.vibrant}
          ambientColor={effectiveGlowColors.ambient}
          topColor={effectiveGlowColors.top}
        />
        <MaterialLayer
          materialId={immersiveAppearance?.materialId ?? null}
          opacity={immersiveAppearance?.materialOpacityImmersive ?? 0}
          dynamicOpacity={immersiveAppearance?.dynamicMaterialOpacityImmersive ?? 0}
          tone={effectiveTone}
          scene="immersive"
          motion={immersiveAppearance?.effectiveMaterialMotion ?? "static"}
          speed={immersiveAppearance?.materialSpeed ?? 1}
          energy={immersiveAppearance?.materialEnergy ?? 0.62}
          palette={immersiveAppearance?.materialPaletteImmersive}
          active={windowActive && !closing && !gameModeActive && !appearance?.reducedMotion}
          playing={isPlaying}
          allowSimulatedBeat={false}
        />
      </div>

      <header className="immersive-lyrics__header" data-tauri-drag-region>
        <div className="immersive-lyrics__header-left" data-tauri-drag-region="false">
          <Tooltip content="收起沉浸歌词 (L / Esc)" side="bottom">
            <button
              type="button"
              className="immersive-lyrics__collapse"
              aria-label="收起沉浸歌词返回舞台"
              onClick={onExit}
            >
              <Icon name="down" size={20} />
            </button>
          </Tooltip>

          <div className="immersive-lyrics__track-card">
            <button
              type="button"
              className="immersive-lyrics__cover-btn"
              aria-label="点击封面返回播放舞台"
              onClick={onExit}
            >
              <AlbumArtwork compact track={track} renderable={staticVisualRenderable} />
            </button>
            <div className="immersive-lyrics__meta">
              <div className="immersive-lyrics__title-row">
                <h1>{track.title}</h1>
                <SourceBadge track={track} />
              </div>
              <p className="immersive-lyrics__artist">
                <SongArtistLinks track={track} />
              </p>
            </div>
            {canLike ? (
              <Tooltip content={liked ? "取消喜欢" : "喜欢"} side="bottom">
                <button
                  type="button"
                  aria-label={liked ? `取消喜欢《${track.title}》` : `喜欢《${track.title}》`}
                  aria-pressed={liked}
                  disabled={likeDisabled}
                  className={liked ? "immersive-lyrics__like immersive-lyrics__like--active" : "immersive-lyrics__like"}
                  onClick={() => playerActions.toggleLike(track.id)}
                >
                  <Icon name="heart" size={18} />
                </button>
              </Tooltip>
            ) : null}
          </div>
        </div>

        <div className="immersive-lyrics__header-right" data-tauri-drag-region="false">
          <MvLyricOffsetControl />
          <WindowControls />
        </div>
      </header>

      <div className="immersive-lyrics__body">
        <ImmersiveLyricCanvas
          track={track}
          effectiveMotionEnabled={effectiveMotionEnabled}
          stroke={effectiveStroke}
          customPaletteActive={customPaletteActive}
          lyricFontStyle={appearance?.lyricFontStyle}
          lyricFontKey={appearance?.lyricFontKey}
          playbackActive={playbackActive}
          showTranslation={showTranslation}
          showRomanization={showRomanization}
        />
      </div>

      <footer className="immersive-lyrics__dock" aria-label="沉浸歌词控制栏">
        <PlaybackNotice />
        {playbackError ? (
          <div className="immersive-lyrics__error" role="alert">
            <span>{playbackError.message}</span>
            <button type="button" onClick={playerActions.retryPlayback}>重试播放</button>
          </div>
        ) : null}
        <div className="immersive-lyrics__capsule">
          <div className="immersive-lyrics__toggles" role="group" aria-label="歌词显示与流光选项">
            <Tooltip content={hasAnyTranslation ? "显示/隐藏翻译" : "当前曲目暂无翻译"}>
              <button
                type="button"
                className="immersive-pill"
                aria-label="显示歌词翻译"
                aria-pressed={showTranslation}
                data-has-content={hasAnyTranslation ? "true" : "false"}
                onClick={toggleTranslation}
              >
                <span>译</span>
                {showTranslation && hasAnyTranslation ? <sup aria-hidden="true">on</sup> : null}
              </button>
            </Tooltip>

            <Tooltip content={hasAnyRomanization ? "显示/隐藏罗马音" : "当前曲目暂无罗马音"}>
              <button
                type="button"
                className="immersive-pill"
                aria-label="显示罗马音"
                aria-pressed={showRomanization}
                data-has-content={hasAnyRomanization ? "true" : "false"}
                onClick={toggleRomanization}
              >
                <span>音</span>
                {showRomanization && hasAnyRomanization ? <sup aria-hidden="true">on</sup> : null}
              </button>
            </Tooltip>

            <Tooltip
              content={
                gameModeActive
                  ? "游戏模式已开启，已自动暂停歌词动效以防抢占资源"
                  : lyricMotionEnabled
                    ? "灵动逐字与景深动效：已开启（点击关闭省电）"
                    : "灵动逐字与景深动效：已关闭（0 FPS 静态模式）"
              }
            >
              <button
                type="button"
                className="immersive-pill immersive-pill--wide"
                aria-label="灵动逐字歌词动效"
                aria-pressed={effectiveMotionEnabled}
                onClick={onLyricMotionToggle}
              >
                <span>{gameModeActive ? "游戏省电" : "动效"}</span>
                {effectiveMotionEnabled ? <sup aria-hidden="true">on</sup> : null}
              </button>
            </Tooltip>

            <Tooltip content={`流光色调：${THEME_LABELS[theme]}（浅色 / 深色 / 自动跟随普通舞台）`}>
              <button
                type="button"
                className="immersive-pill immersive-pill--wide"
                aria-label={`流光色调：${THEME_LABELS[theme]}`}
                onClick={cycleTheme}
              >
                <span>{THEME_LABELS[theme]}</span>
              </button>
            </Tooltip>

            <Tooltip content="播放队列">
              <button
                type="button"
                className="immersive-pill immersive-pill--wide"
                aria-controls="player-queue-dialog"
                aria-expanded={queueOpen}
                aria-label="打开播放队列"
                onClick={onOpenQueue}
              >
                <Icon name="queue" size={15} />
                <span>{queueLength}</span>
              </button>
            </Tooltip>
          </div>

          <ImmersiveTimeline durationMs={track.durationMs} />

          <div className="immersive-lyrics__transport">
            <Tooltip content="上一首">
              <button
                type="button"
                aria-label="上一首"
                className="immersive-transport-btn"
                onClick={playerActions.previous}
              >
                <Icon name="previous" size={18} />
              </button>
            </Tooltip>
            <Tooltip content={isPlaying ? "暂停" : "播放"}>
              <button
                type="button"
                aria-label={isPlaying ? "暂停" : "播放"}
                className="immersive-transport-btn immersive-transport-btn--play"
                onClick={playerActions.toggle}
              >
                <Icon name={isPlaying ? "pause" : "play"} size={20} />
              </button>
            </Tooltip>
            <Tooltip content="下一首">
              <button
                type="button"
                aria-label="下一首"
                className="immersive-transport-btn"
                onClick={playerActions.next}
              >
                <Icon name="next" size={18} />
              </button>
            </Tooltip>
          </div>
        </div>
      </footer>
    </main>
  );
}
