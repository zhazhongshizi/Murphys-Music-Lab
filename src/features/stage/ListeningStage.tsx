import {
  type CSSProperties,
  type ReactNode,
} from "react";

import { AlbumArtwork } from "./AlbumArtwork";
import { NeedleScale } from "./NeedleScale";
import { StageLyricsPanel } from "./StageLyricsPanel";
import { ScrollingLyrics } from "./ScrollingLyrics";
import { activeLyricIndexAt, formatLyricSourceLabel, pastLyricCountAt } from "./lyricSelection";
import {
  getCurrentTrack,
  playerActions,
  usePlayerSelector,
  type PlayerSnapshot,
} from "../player/playerStore";
import { PlaybackQualitySelector } from "../player/PlaybackQualitySelector";
import { SourceBadge } from "../providers/SourceBadge";
import { SOURCE_LABELS } from "../providers/DesktopProviders";
import { trackProvider } from "../../contracts/providerIdentity";
import { MvLyricOffsetControl } from "../player/MvPlaybackSettings";
import { localMusicFormatFromId } from "../../contracts/localMusic";
import { StageSpectrum } from "../spectrum/StageSpectrum";
import { CachedGlow } from "./CachedGlow";
import type { GlowIntensityLevel } from "./coverPalette";
import { SongArtistLinks } from "../artist/SongArtistLinks";
import { MaterialLayer } from "../appearance/MaterialLayer";
import { useAppearanceContext } from "../appearance/AppearanceContext";

const selectNativeMode = (snapshot: PlayerSnapshot) => snapshot.nativeMode;
const selectPosition = (snapshot: PlayerSnapshot) => snapshot.positionMs;
const selectRequestedQuality = (snapshot: PlayerSnapshot) => snapshot.requestedQuality;
const selectLyricsStatus = (snapshot: PlayerSnapshot) => snapshot.lyricsStatus;
const selectStagePlaying = (snapshot: PlayerSnapshot) => snapshot.isPlaying && !snapshot.playbackError;

export function lyricIndexAt(positionMs: number, timings: readonly { atMs: number; endMs?: number }[]) {
  return activeLyricIndexAt(positionMs, timings);
}

function StageNeedleScale({ track }: { track: NonNullable<ReturnType<typeof getCurrentTrack>> }) {
  const positionMs = usePlayerSelector(selectPosition);
  const progress = track.durationMs === 0 ? 0 : positionMs / track.durationMs;
  return <NeedleScale progress={progress} />;
}

const seekLyricLine = (atMs: number) => {
  playerActions.seek(atMs);
};

function StageScrollingLyrics({
  track,
  wordMotionEnabled = false,
  allowLineMotion,
  playbackActive = false,
}: {
  track: NonNullable<ReturnType<typeof getCurrentTrack>>;
  wordMotionEnabled?: boolean;
  allowLineMotion?: boolean;
  playbackActive?: boolean;
}) {
  const appearance = useAppearanceContext();
  const activeIndex = usePlayerSelector((snapshot) => activeLyricIndexAt(snapshot.positionMs, track.lyrics));
  const pastCount = usePlayerSelector((snapshot) => pastLyricCountAt(snapshot.positionMs, track.lyrics));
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
      onSeek={seekLyricLine}
      centerOnMount
      wordMotionEnabled={wordMotionEnabled}
      allowLineMotion={allowLineMotion}
      stroke={appearance?.committed.stageStroke ?? "existing"}
      customPaletteActive={Boolean(appearance && (appearance.resolved.themeActive || appearance.committed.lyricSource !== "theme"))}
      customStyle={appearance?.resolved.stageLyricStyle}
      lyricFontStyle={appearance?.lyricFontStyle}
      lyricFontKey={appearance?.lyricFontKey}
      playbackActive={playbackActive}
    />
  );
}

export interface ListeningStageGlowColors {
  readonly primary?: string;
  readonly vibrant?: string;
  readonly ambient?: string;
  readonly top?: string;
}

export function ListeningStage({
  settings,
  liveSpectrumEnabled = false,
  spectrumRenderable = true,
  spectrumPaletteKey,
  glowPaletteKey = "",
  glowIntensity,
  glowColors,
  wordMotionEnabled = false,
  windowRenderable = true,
  windowActive = true,
  onEnterImmersiveLyrics,
}: {
  readonly settings?: ReactNode;
  readonly liveSpectrumEnabled?: boolean;
  readonly spectrumRenderable?: boolean;
  readonly spectrumPaletteKey?: string;
  readonly glowPaletteKey?: string;
  readonly glowIntensity?: GlowIntensityLevel;
  readonly glowColors?: ListeningStageGlowColors;
  readonly wordMotionEnabled?: boolean;
  readonly windowRenderable?: boolean;
  readonly windowActive?: boolean;
  readonly onEnterImmersiveLyrics?: () => void;
}) {
  const track = usePlayerSelector(getCurrentTrack);
  const nativeMode = usePlayerSelector(selectNativeMode);
  const requestedQuality = usePlayerSelector(selectRequestedQuality);
  const isPlaying = usePlayerSelector(selectStagePlaying);
  const appearance = useAppearanceContext();
  const allowLineMotion = appearance
    ? appearance.lyricMotionEnabled && !appearance.gameModeActive && !appearance.reducedMotion && (wordMotionEnabled || appearance.committed.stageStroke === "solid" || appearance.committed.stageStroke === "line")
    : wordMotionEnabled;

  if (!track) {
    return (
      <section className={settings ? "stage stage--settings-empty" : "stage stage--empty"}>
        <div className="stage--empty">
        <p>队列是空的</p>
        <span>从曲库选择一首歌，音乐会从这里开始。</span>
        </div>
        {settings ? <><div aria-hidden="true" /><StageLyricsPanel settings={settings}>{null}</StageLyricsPanel></> : null}
      </section>
    );
  }
  const localFormat = localMusicFormatFromId(track.id);

  return (
    <main className="stage" data-playing={isPlaying} id="main-content">
      <MaterialLayer
        materialId={appearance?.resolved.materialId ?? null}
        opacity={appearance?.resolved.materialOpacityStage ?? 0}
        dynamicOpacity={appearance?.resolved.dynamicMaterialOpacityStage ?? 0}
        tone={appearance?.resolved.materialTone ?? "dark"}
        scene="stage"
        motion={appearance?.resolved.effectiveMaterialMotion ?? "static"}
        speed={appearance?.resolved.materialSpeed ?? 1}
        energy={appearance?.resolved.materialEnergy ?? 0.62}
        palette={appearance?.resolved.materialPaletteStage}
        active={windowActive && !appearance?.gameModeActive && !appearance?.reducedMotion}
        playing={isPlaying}
        allowSimulatedBeat={false}
      />
      <div
        aria-hidden="true"
        className="stage__ambient"
        style={{ "--ambient-color": track.accent } as CSSProperties}
      >
        <CachedGlow
          kind="artwork-core"
          paletteKey={glowPaletteKey}
          renderable={windowRenderable}
          intensity={glowIntensity}
          primaryColor={glowColors?.primary}
          vibrantColor={glowColors?.vibrant}
          ambientColor={glowColors?.ambient}
          topColor={glowColors?.top}
        />
      </div>

      <section className="stage__cover-column" aria-label="当前专辑">
        <div className="stage__edition">
          <span>{localFormat ? "LOCAL MUSIC" : nativeMode ? trackProvider(track.id) === "qqmusic" ? "QQ LIVE" : SOURCE_LABELS[trackProvider(track.id) ?? "qqmusic"] : "LOCAL FIXTURE"}</span>
          <span>{nativeMode ? "NATIVE SESSION" : "SESSION 01"}</span>
        </div>
        <AlbumArtwork track={track} renderable={windowRenderable} />
        <div key={track.id} className="stage__metadata">
          <p className="stage__album">{track.album}</p>
          <div className="stage__track-heading">
            <h1>{track.title}</h1>
            <SourceBadge track={track} />
          </div>
          <p><SongArtistLinks track={track} /></p>
        </div>
        <div className="stage__quality" aria-label="播放质量">
          <span>实际 {track.actualQuality}</span>
          {localFormat ? <span>本地文件</span> : <PlaybackQualitySelector quality={requestedQuality} />}
        </div>
        <MvLyricOffsetControl />
      </section>

      <div className="stage__spine">
        {liveSpectrumEnabled ? <StageSpectrum renderable={spectrumRenderable} paletteKey={spectrumPaletteKey} /> : null}
        <StageNeedleScale track={track} />
      </div>

      <StageLyricsPanel
        settings={settings}
        hasLyrics={track.lyrics.some((line) => line.original.trim().length > 0)}
        suspendLyricsWhenHidden={track.lyrics.length > 0}
        onExpandLyrics={onEnterImmersiveLyrics}
      >
        <StageScrollingLyrics
          track={track}
          wordMotionEnabled={wordMotionEnabled}
          allowLineMotion={allowLineMotion}
          playbackActive={windowActive && isPlaying}
        />
      </StageLyricsPanel>
    </main>
  );
}
