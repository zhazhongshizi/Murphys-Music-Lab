import { memo, useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { Icon } from "../../components/Icon";
import { Tooltip } from "../../components/Tooltip";
import { WindowControls } from "../../components/WindowControls";
import { localMusicFormatFromId } from "../../contracts/localMusic";
import { trackProvider } from "../../contracts/providerIdentity";
import type { LyricLine, Track } from "../player/fixtures";
import { usePlayerSelector, type PlayerSnapshot } from "../player/playerStore";
import { SOURCE_LABELS } from "../providers/DesktopProviders";
import { SourceBadge } from "../providers/SourceBadge";
import { AlbumArtwork } from "../stage/AlbumArtwork";
import { CachedGlow } from "../stage/CachedGlow";
import type { CoverTone, GlowIntensityLevel, ImmersiveLyricTheme } from "../stage/coverPalette";
import { activeLyricIndexAt, formatLyricSourceLabel, pastLyricCountAt } from "../stage/lyricSelection";
import { NeedleScale } from "../stage/NeedleScale";
import { ScrollingLyrics } from "../stage/ScrollingLyrics";
import type { ColorLabSampleAlbum } from "./colorLabSamples";
import type { ColorLabPreviewSignalMode } from "./ColorLabInspector";
import { MaterialLayer } from "./MaterialLayer";
import type { ResolvedAppearance } from "./resolveAppearance";
import { SampleAlbumSleeve } from "./SampleAlbumSleeve";
import type {
  AppearancePreset,
  AppearanceV1,
  MaterialDynamicPalette,
  MaterialId,
  MaterialMotionMode,
  Stroke,
} from "./types";

export type ColorLabScene = "stage" | "immersive" | "rhine";

interface MaterialSnapshot {
  readonly id: MaterialId;
  readonly tone: CoverTone;
  readonly opacity: number;
  readonly dynamicOpacity: number;
  readonly motion: MaterialMotionMode;
  readonly speed: number;
  readonly energy: number;
  readonly palette: MaterialDynamicPalette;
}

const CrossfadeMaterialLayer = memo(function CrossfadeMaterialLayer({
  materialId,
  opacity,
  dynamicOpacity,
  tone,
  scene,
  motion,
  speed,
  energy,
  palette,
  active,
  playing,
  allowSimulatedBeat,
  reducedMotion,
}: {
  readonly materialId: MaterialId | null;
  readonly opacity: number;
  readonly dynamicOpacity: number;
  readonly tone: CoverTone;
  readonly scene: "stage" | "immersive" | "rhine";
  readonly motion: MaterialMotionMode;
  readonly speed: number;
  readonly energy: number;
  readonly palette: MaterialDynamicPalette;
  readonly active: boolean;
  readonly playing: boolean;
  readonly allowSimulatedBeat: boolean;
  readonly reducedMotion: boolean;
}) {
  const visibleOpacity = motion === "static" ? opacity : dynamicOpacity;
  const activeSnapshot: MaterialSnapshot | null =
    materialId && visibleOpacity > 0
      ? { id: materialId, tone, opacity, dynamicOpacity, motion, speed, energy, palette }
      : null;
  const activeKey = activeSnapshot
    ? `${activeSnapshot.id}:${activeSnapshot.tone}:${activeSnapshot.motion === "static" ? "static" : "dynamic"}`
    : "none";

  const prevRef = useRef<{ key: string; snapshot: MaterialSnapshot | null }>({
    key: activeKey,
    snapshot: activeSnapshot,
  });
  const [exiting, setExiting] = useState<MaterialSnapshot | null>(null);

  useEffect(() => {
    const prev = prevRef.current;
    if (prev.key === activeKey) {
      prevRef.current = { key: activeKey, snapshot: activeSnapshot };
      return undefined;
    }
    const outgoing = prev.snapshot;
    prevRef.current = { key: activeKey, snapshot: activeSnapshot };
    if (reducedMotion || !outgoing) {
      setExiting(null);
      return undefined;
    }
    setExiting(outgoing);
    const timer = window.setTimeout(() => setExiting(null), 280);
    return () => window.clearTimeout(timer);
  }, [activeKey, activeSnapshot?.opacity, activeSnapshot?.dynamicOpacity, reducedMotion]);

  return (
    <div className="color-lab-material-host" aria-hidden="true">
      {exiting ? (
        <div className="color-lab-material-plate color-lab-material-plate--exiting">
          <MaterialLayer
            materialId={exiting.id}
            opacity={exiting.opacity}
            dynamicOpacity={exiting.dynamicOpacity}
            tone={exiting.tone}
            scene={scene}
            motion="static"
            active={false}
            playing={false}
            allowSimulatedBeat={false}
          />
        </div>
      ) : null}
      {activeSnapshot ? (
        <div
          key={activeKey}
          className={
            reducedMotion
              ? "color-lab-material-plate"
              : "color-lab-material-plate color-lab-material-plate--entering"
          }
        >
          <MaterialLayer
            materialId={activeSnapshot.id}
            opacity={activeSnapshot.opacity}
            dynamicOpacity={activeSnapshot.dynamicOpacity}
            tone={activeSnapshot.tone}
            scene={scene}
            motion={activeSnapshot.motion}
            speed={activeSnapshot.speed}
            energy={activeSnapshot.energy}
            palette={activeSnapshot.palette}
            active={active}
            playing={playing}
            allowSimulatedBeat={allowSimulatedBeat}
          />
        </div>
      ) : null}
    </div>
  );
});

const selectPositionMs = (s: PlayerSnapshot) => s.positionMs;
const selectLyricsStatus = (s: PlayerSnapshot) => s.lyricsStatus;

function formatMmSs(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSec = Math.floor(safe / 1_000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function LiveNeedleScale({ durationMs }: { readonly durationMs: number }) {
  const positionMs = usePlayerSelector(selectPositionMs);
  const progress = durationMs <= 0 ? 0 : Math.min(1, Math.max(0, positionMs / durationMs));
  return <NeedleScale progress={progress} />;
}

function LiveProgressReadout({
  durationMs,
  isPlaying,
  compact = false,
}: {
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly compact?: boolean;
}) {
  const positionMs = usePlayerSelector(selectPositionMs);
  const pct = durationMs <= 0 ? 0 : Math.min(100, Math.max(0, (positionMs / durationMs) * 100));
  return (
    <div className={compact ? "color-lab-timeline color-lab-timeline--compact" : "color-lab-timeline"}>
      {!compact ? (
        <span className="color-lab-timeline__sync">
          <i data-playing={isPlaying ? "true" : "false"} />
          {isPlaying ? "实时同步" : "已暂停"}
        </span>
      ) : null}
      <span className="color-lab-timeline__time">{formatMmSs(positionMs)}</span>
      <div className="color-lab-timeline__bar" aria-hidden="true">
        <span style={{ width: `${pct.toFixed(2)}%` }} />
      </div>
      <span className="color-lab-timeline__time">{formatMmSs(durationMs)}</span>
    </div>
  );
}

function SampleProgressSlider({
  positionMs,
  durationMs,
  onChange,
  compact = false,
}: {
  readonly positionMs: number;
  readonly durationMs: number;
  readonly onChange: (ms: number) => void;
  readonly compact?: boolean;
}) {
  const pct = durationMs <= 0 ? 0 : Math.min(100, Math.max(0, (positionMs / durationMs) * 100));
  return (
    <div className={compact ? "color-lab-timeline color-lab-timeline--compact" : "color-lab-timeline"}>
      {!compact ? <span className="color-lab-timeline__label">示例进度</span> : null}
      <span className="color-lab-timeline__time">{formatMmSs(positionMs)}</span>
      <input
        type="range"
        className="color-lab-timeline__range"
        aria-label="示例歌词进度"
        min={0}
        max={durationMs}
        step={250}
        value={Math.min(positionMs, durationMs)}
        style={{ "--range-progress": `${pct.toFixed(2)}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <span className="color-lab-timeline__time">{formatMmSs(durationMs)}</span>
    </div>
  );
}

function PreviewLyrics({
  usingSample,
  lyrics,
  trackId,
  lyricSourceLabel,
  variant,
  wordMotionEnabled,
  allowLineMotion,
  staticOnly,
  stroke,
  customPaletteActive,
  customStyle,
  lyricFontStyle,
  lyricFontKey,
  playbackActive,
  samplePositionMs,
  onSamplePositionChange,
  showTranslation,
  showRomanization,
  hideEyebrow,
}: {
  readonly usingSample: boolean;
  readonly lyrics: readonly LyricLine[];
  readonly trackId: string;
  readonly lyricSourceLabel?: string;
  readonly variant: "stage" | "immersive";
  readonly wordMotionEnabled: boolean;
  readonly allowLineMotion: boolean;
  readonly staticOnly?: boolean;
  readonly stroke: Stroke;
  readonly customPaletteActive: boolean;
  readonly customStyle?: CSSProperties;
  readonly lyricFontStyle?: CSSProperties;
  readonly lyricFontKey?: string;
  readonly playbackActive: boolean;
  readonly samplePositionMs: number;
  readonly onSamplePositionChange: (ms: number) => void;
  readonly showTranslation?: boolean;
  readonly showRomanization?: boolean;
  readonly hideEyebrow?: boolean;
}) {
  const liveActiveIndex = usePlayerSelector((s) =>
    usingSample ? -1 : activeLyricIndexAt(s.positionMs, lyrics),
  );
  const livePastCount = usePlayerSelector((s) =>
    usingSample ? 0 : pastLyricCountAt(s.positionMs, lyrics),
  );
  const liveStatus = usePlayerSelector(selectLyricsStatus);

  const activeIndex = usingSample ? activeLyricIndexAt(samplePositionMs, lyrics) : liveActiveIndex;
  const pastCount = usingSample ? pastLyricCountAt(samplePositionMs, lyrics) : livePastCount;
  const lyricsStatus = usingSample ? "ready" : liveStatus;
  const emptyMessage =
    !usingSample && trackId.startsWith("bilibili:") && liveStatus === "error"
      ? "字幕加载失败"
      : undefined;

  return (
    <ScrollingLyrics
      lyrics={lyrics}
      activeIndex={activeIndex}
      pastCount={pastCount}
      positionMs={usingSample ? samplePositionMs : undefined}
      sourceLabel={lyricSourceLabel}
      lyricsStatus={lyricsStatus}
      emptyMessage={emptyMessage}
      onSeek={usingSample ? onSamplePositionChange : undefined}
      variant={variant}
      centerOnMount
      wordMotionEnabled={wordMotionEnabled}
      allowLineMotion={allowLineMotion}
      staticOnly={staticOnly}
      stroke={stroke}
      customPaletteActive={customPaletteActive}
      customStyle={customStyle}
      lyricFontStyle={lyricFontStyle}
      lyricFontKey={lyricFontKey}
      playbackActive={playbackActive}
      showTranslation={showTranslation}
      showRomanization={showRomanization}
      hideEyebrow={hideEyebrow}
    />
  );
}

const IMMERSIVE_TONE_LABELS: Record<ImmersiveLyricTheme, string> = {
  light: "浅色",
  dark: "深色",
  auto: "自动",
};

const NEXT_IMMERSIVE_TONE: Record<ImmersiveLyricTheme, ImmersiveLyricTheme> = {
  light: "dark",
  dark: "auto",
  auto: "light",
};

export interface ColorLabPreviewStageProps {
  readonly scene: ColorLabScene;
  readonly onSceneChange: (scene: ColorLabScene) => void;
  readonly effectivePrefs: AppearanceV1;
  readonly resolved: ResolvedAppearance;
  readonly lyricFontStyle?: CSSProperties;
  readonly lyricFontKey?: string;
  readonly currentTrack: Track | null;
  readonly usingSample: boolean;
  readonly sampleAlbum: ColorLabSampleAlbum;
  readonly sampleCount: number;
  readonly samplePositionMs: number;
  readonly onSamplePositionChange: (ms: number) => void;
  readonly onPrevSample: () => void;
  readonly onNextSample: () => void;
  readonly onToggleSampleOverride: () => void;
  readonly isPlaying: boolean;
  readonly nativeMode: boolean;
  readonly closing?: boolean;
  readonly useSimulatedBeat?: boolean;
  readonly previewSignalMode?: ColorLabPreviewSignalMode;
  readonly windowRenderable: boolean;
  readonly windowFocused: boolean;
  readonly glowIntensity: GlowIntensityLevel;
  readonly lyricMotionEnabled: boolean;
  readonly stageWordSweepEnabled: boolean;
  readonly gameModeActive: boolean;
  readonly reducedMotion: boolean;
  readonly comparingOriginal: boolean;
  readonly onCompareStart: () => void;
  readonly onCompareEnd: () => void;
  readonly hoveredPreset: AppearancePreset | null;
  readonly fullSize: boolean;
  readonly onToggleFullSize: () => void;
  readonly expandButtonRef: RefObject<HTMLButtonElement | null>;
  readonly immersivePreviewTone: ImmersiveLyricTheme;
  readonly onImmersivePreviewToneChange: (tone: ImmersiveLyricTheme) => void;
}

export function ColorLabPreviewStage({
  scene,
  onSceneChange,
  effectivePrefs,
  resolved,
  lyricFontStyle,
  lyricFontKey,
  currentTrack,
  usingSample,
  sampleAlbum,
  sampleCount,
  samplePositionMs,
  onSamplePositionChange,
  onPrevSample,
  onNextSample,
  onToggleSampleOverride,
  isPlaying,
  nativeMode,
  closing = false,
  useSimulatedBeat = false,
  previewSignalMode = "none",
  windowRenderable,
  windowFocused,
  glowIntensity,
  lyricMotionEnabled,
  stageWordSweepEnabled,
  gameModeActive,
  reducedMotion,
  comparingOriginal,
  onCompareStart,
  onCompareEnd,
  hoveredPreset,
  fullSize,
  onToggleFullSize,
  expandButtonRef,
  immersivePreviewTone,
  onImmersivePreviewToneChange,
}: ColorLabPreviewStageProps) {
  const [showTranslation, setShowTranslation] = useState(true);
  const [showRomanization, setShowRomanization] = useState(true);

  const liveLyrics = currentTrack?.lyrics ?? [];
  const activeLyrics = usingSample ? sampleAlbum.lyrics : liveLyrics;
  const activeTrackId = usingSample ? sampleAlbum.id : (currentTrack?.id ?? "empty");
  const activeTitle = usingSample ? sampleAlbum.title : (currentTrack?.title ?? "未播放曲目");
  const activeArtist = usingSample ? sampleAlbum.artist : (currentTrack?.artist ?? "");
  const activeAlbumName = usingSample ? sampleAlbum.album : (currentTrack?.album ?? "");
  const activeDurationMs = usingSample ? sampleAlbum.durationMs : (currentTrack?.durationMs ?? 0);
  const activeSourceLabel = usingSample ? "示例歌词" : formatLyricSourceLabel(currentTrack?.lyricSource);

  const stageWordMotion =
    lyricMotionEnabled && stageWordSweepEnabled && !gameModeActive && !reducedMotion;
  const stageLineMotion =
    lyricMotionEnabled &&
    !gameModeActive &&
    !reducedMotion &&
    (stageWordMotion || effectivePrefs.stageStroke === "solid" || effectivePrefs.stageStroke === "line");
  const immersiveMotion = lyricMotionEnabled && !gameModeActive && !reducedMotion;
  const livePlaybackActive = !usingSample && windowRenderable && windowFocused && isPlaying;
  const customLyricPalette = resolved.themeActive || effectivePrefs.lyricSource !== "theme";

  const canAnimateGlow =
    !usingSample &&
    isPlaying &&
    windowRenderable &&
    windowFocused &&
    !gameModeActive &&
    !reducedMotion &&
    (glowIntensity === "standard" || glowIntensity === "enhanced");

  const previewMaterialActive =
    windowRenderable && !closing && !gameModeActive && !reducedMotion;
  const previewMaterialPlaying =
    resolved.effectiveMaterialMotion === "flow"
      ? true
      : resolved.effectiveMaterialMotion === "reactive"
        ? useSimulatedBeat || isPlaying
        : false;

  const previewBeatBadge = (() => {
    if (!resolved.materialId || resolved.materialMotion === "static") return null;
    if (gameModeActive || reducedMotion) {
      return {
        kind: "paused-policy" as const,
        text: reducedMotion ? "减少动态 · 材质已暂停" : "游戏模式 · 材质已暂停",
      };
    }
    if (resolved.effectiveMaterialMotion !== "reactive") return null;
    if (previewSignalMode === "simulated") {
      return { kind: "simulated" as const, text: "模拟节拍预览 · 86 BPM" };
    }
    if (previewSignalMode === "live") {
      return { kind: "live" as const, text: "实时频谱驱动" };
    }
    if (previewSignalMode === "starting") {
      return { kind: "starting" as const, text: "连接本机频谱…" };
    }
    if (previewSignalMode === "degraded") {
      return { kind: "degraded" as const, text: "频谱不可用 · 自然流动降级" };
    }
    return null;
  })();

  const statusBanner = comparingOriginal
    ? { kind: "compare" as const, text: "对比原效果 · 已保存主题" }
    : hoveredPreset
      ? { kind: "hover" as const, text: `悬停预览 · ${hoveredPreset.id} ${hoveredPreset.name}` }
      : null;

  const editionLeft = usingSample
    ? "SAMPLE EDITION"
    : currentTrack
      ? localMusicFormatFromId(currentTrack.id)
        ? "LOCAL MUSIC"
        : nativeMode
          ? trackProvider(currentTrack.id) === "qqmusic"
            ? "QQ LIVE"
            : SOURCE_LABELS[trackProvider(currentTrack.id) ?? "qqmusic"]
          : "LOCAL FIXTURE"
      : "NO TRACK";

  const rhineCustomMode =
    resolved.themeActive ||
    effectivePrefs.lyricSource !== "theme" ||
    effectivePrefs.stageStroke !== "existing";

  const hasAnyTranslation = activeLyrics.some((l) => Boolean(l.translation));
  const hasAnyRomanization = activeLyrics.some((l) => Boolean(l.romanized));

  const renderArtwork = (compact: boolean) =>
    usingSample || !currentTrack ? (
      <SampleAlbumSleeve album={sampleAlbum} compact={compact} />
    ) : (
      <AlbumArtwork track={currentTrack} compact={compact} renderable={windowRenderable} />
    );

  return (
    <div className="color-lab__preview-frame">
      <div
        className={fullSize ? "color-lab-bar color-lab-bar--floating" : "color-lab-bar"}
        data-tauri-drag-region={fullSize ? "" : undefined}
      >
        <div
          className="color-lab-scenes"
          role="group"
          aria-label="预览舞台"
          data-tauri-drag-region="false"
        >
          {(
            [
              ["stage", "标准舞台"],
              ["immersive", "沉浸歌词"],
              ["rhine", "莱茵模式"],
            ] as const
          ).map(([sceneId, label]) => (
            <button
              key={sceneId}
              type="button"
              className="color-lab-scenes__btn"
              aria-pressed={scene === sceneId}
              onClick={() => onSceneChange(sceneId)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="color-lab-source-pill" data-tauri-drag-region="false">
          {usingSample ? (
            <>
              <button
                type="button"
                className="color-lab-source-pill__nav"
                aria-label="上一张示例专辑"
                onClick={onPrevSample}
              >
                <Icon name="chevron-left" size={14} />
              </button>
              <span className="color-lab-source-pill__text">
                <strong>{sampleAlbum.title}</strong>
                <small>{sampleAlbum.index + 1}/{sampleCount}</small>
              </span>
              <button
                type="button"
                className="color-lab-source-pill__nav"
                aria-label="下一张示例专辑"
                onClick={onNextSample}
              >
                <Icon name="chevron-right" size={14} />
              </button>
              {currentTrack ? (
                <button
                  type="button"
                  className="color-lab-source-pill__switch"
                  onClick={onToggleSampleOverride}
                >
                  返回当前歌曲
                </button>
              ) : null}
            </>
          ) : (
            <>
              <span className="color-lab-source-pill__text">
                <i
                  className="color-lab-live-dot"
                  data-playing={isPlaying ? "true" : "false"}
                  aria-hidden="true"
                />
                <span>{isPlaying ? "实时播放" : "当前曲目"}</span>
                <strong>{currentTrack?.title}</strong>
              </span>
              <button
                type="button"
                className="color-lab-source-pill__switch"
                onClick={onToggleSampleOverride}
              >
                示例唱片
              </button>
            </>
          )}
        </div>

        <div className="color-lab-bar__actions" data-tauri-drag-region="false">
          <button
            type="button"
            className="color-lab-compare-btn"
            aria-pressed={comparingOriginal}
            title="按住查看进入实验室前已保存的主题效果"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              onCompareStart();
            }}
            onPointerUp={onCompareEnd}
            onPointerLeave={onCompareEnd}
            onMouseLeave={onCompareEnd}
            onPointerCancel={onCompareEnd}
            onBlur={onCompareEnd}
            onKeyDown={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                if (!event.repeat) onCompareStart();
              }
            }}
            onKeyUp={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                onCompareEnd();
              }
            }}
          >
            <Icon name="eye" size={14} />
            <span>按住对比原效果</span>
          </button>

          <Tooltip content={fullSize ? "退出全尺寸预览 (Esc / F)" : "全尺寸预览 (F)"} side="bottom">
            <button
              ref={expandButtonRef}
              type="button"
              className="color-lab-expand-btn"
              aria-pressed={fullSize}
              aria-label={fullSize ? "退出全尺寸预览" : "展开全尺寸预览"}
              onClick={onToggleFullSize}
            >
              <Icon name={fullSize ? "restore" : "expand"} size={14} />
              <span>{fullSize ? "退出全尺寸" : "全尺寸预览"}</span>
            </button>
          </Tooltip>

          {fullSize ? (
            <>
              <span aria-orientation="vertical" className="color-lab__divider" role="separator" />
              <WindowControls />
            </>
          ) : null}
        </div>
      </div>

      <div className="color-lab__preview-stage">
        {statusBanner ? (
          <div
            className={`color-lab-preview-banner color-lab-preview-banner--${statusBanner.kind}`}
            role="status"
            aria-live="polite"
          >
            {statusBanner.text}
          </div>
        ) : null}

        {previewBeatBadge && !statusBanner ? (
          <div
            className={`color-lab-signal-badge color-lab-signal-badge--${previewBeatBadge.kind}`}
            data-preview-signal={previewBeatBadge.kind}
          >
            <i aria-hidden="true" />
            <span>{previewBeatBadge.text}</span>
          </div>
        ) : null}

        {scene === "stage" ? (
          <div
            className="color-lab-scene color-lab-scene--stage"
            data-scene="stage"
            data-album-theme={resolved.themeActive ? "custom" : "native"}
            data-cover-tone={resolved.stageTone}
            data-glow-intensity={glowIntensity}
            style={resolved.shellStyle}
          >
            <div className="color-lab-scene__ambient" aria-hidden="true">
              <CachedGlow
                kind="field"
                paletteKey={resolved.glowPaletteKey}
                renderable={windowRenderable}
                animate={canAnimateGlow}
                intensity={glowIntensity}
                primaryColor={resolved.glowColors.primary}
                vibrantColor={resolved.glowColors.vibrant}
                ambientColor={resolved.glowColors.ambient}
                topColor={resolved.glowColors.top}
              />
            </div>
            <CrossfadeMaterialLayer
              key="stage"
              materialId={resolved.materialId}
              opacity={resolved.materialOpacityStage}
              dynamicOpacity={resolved.dynamicMaterialOpacityStage}
              tone={resolved.materialTone}
              scene="stage"
              motion={resolved.effectiveMaterialMotion}
              speed={resolved.materialSpeed}
              energy={resolved.materialEnergy}
              palette={resolved.materialPaletteStage}
              active={previewMaterialActive}
              playing={previewMaterialPlaying}
              allowSimulatedBeat={useSimulatedBeat}
              reducedMotion={reducedMotion}
            />

            <div className="color-lab-stage__layout">
              <div className="color-lab-stage__cover-col">
                <div className="color-lab-stage__edition">
                  <span>{editionLeft}</span>
                  <span>{usingSample ? sampleAlbum.subtitle : (currentTrack?.actualQuality ?? "")}</span>
                </div>
                <div className="color-lab-stage__art-wrap">
                  <div className="color-lab-stage__art-glow" aria-hidden="true">
                    <CachedGlow
                      kind="artwork-core"
                      paletteKey={resolved.glowPaletteKey}
                      renderable={windowRenderable}
                      intensity={glowIntensity}
                      primaryColor={resolved.glowColors.primary}
                      vibrantColor={resolved.glowColors.vibrant}
                      ambientColor={resolved.glowColors.ambient}
                      topColor={resolved.glowColors.top}
                    />
                  </div>
                  <div className="color-lab-stage__cover-slot" data-color-lab-cover="true">
                    {renderArtwork(false)}
                  </div>
                </div>
                <div className="color-lab-stage__meta">
                  <h2>{activeTitle}</h2>
                  <p>
                    {activeArtist}
                    {activeAlbumName && activeAlbumName !== activeTitle ? ` · ${activeAlbumName}` : ""}
                  </p>
                  {!usingSample && currentTrack ? (
                    <div className="color-lab-stage__badges">
                      <SourceBadge track={currentTrack} />
                      <span className="color-lab-stage__quality">{currentTrack.actualQuality}</span>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="color-lab-stage__spine" aria-hidden="true">
                {usingSample ? (
                  <NeedleScale
                    progress={
                      activeDurationMs <= 0
                        ? 0
                        : Math.min(1, Math.max(0, samplePositionMs / activeDurationMs))
                    }
                  />
                ) : (
                  <LiveNeedleScale durationMs={activeDurationMs} />
                )}
              </div>

              <div className="color-lab-stage__lyrics-col">
                <PreviewLyrics
                  usingSample={usingSample}
                  lyrics={activeLyrics}
                  trackId={activeTrackId}
                  lyricSourceLabel={activeSourceLabel}
                  variant="stage"
                  wordMotionEnabled={stageWordMotion}
                  allowLineMotion={stageLineMotion}
                  stroke={effectivePrefs.stageStroke}
                  customPaletteActive={customLyricPalette}
                  customStyle={resolved.stageLyricStyle}
                  lyricFontStyle={lyricFontStyle}
                  lyricFontKey={lyricFontKey}
                  playbackActive={livePlaybackActive}
                  samplePositionMs={samplePositionMs}
                  onSamplePositionChange={onSamplePositionChange}
                />
              </div>
            </div>

            <div className="color-lab-stage__foot">
              {usingSample ? (
                <SampleProgressSlider
                  positionMs={samplePositionMs}
                  durationMs={activeDurationMs}
                  onChange={onSamplePositionChange}
                />
              ) : (
                <LiveProgressReadout durationMs={activeDurationMs} isPlaying={isPlaying} />
              )}
            </div>
          </div>
        ) : scene === "immersive" ? (
          <div
            className="color-lab-scene color-lab-scene--immersive"
            data-scene="immersive"
            data-tone={resolved.immersiveResolvedTone}
            data-motion={immersiveMotion ? "on" : "off"}
            style={resolved.immersiveStyle}
          >
            <div className="color-lab-scene__ambient" aria-hidden="true">
              <CachedGlow
                kind={resolved.immersiveResolvedTone === "light" ? "immersive-light" : "immersive-dark"}
                paletteKey={`${resolved.glowPaletteKey}:${resolved.immersiveResolvedTone}`}
                renderable={windowRenderable}
                animate={canAnimateGlow && immersiveMotion}
                intensity={resolved.immersiveGlowIntensity}
                primaryColor={resolved.glowColors.primary}
                vibrantColor={resolved.glowColors.vibrant}
                ambientColor={resolved.glowColors.ambient}
                topColor={resolved.glowColors.top}
              />
            </div>
            <CrossfadeMaterialLayer
              key="immersive"
              materialId={resolved.materialId}
              opacity={resolved.materialOpacityImmersive}
              dynamicOpacity={resolved.dynamicMaterialOpacityImmersive}
              tone={resolved.immersiveResolvedTone}
              scene="immersive"
              motion={resolved.effectiveMaterialMotion}
              speed={resolved.materialSpeed}
              energy={resolved.materialEnergy}
              palette={resolved.materialPaletteImmersive}
              active={previewMaterialActive}
              playing={previewMaterialPlaying}
              allowSimulatedBeat={useSimulatedBeat}
              reducedMotion={reducedMotion}
            />

            <header className="color-lab-imm__header">
              <div className="color-lab-imm__cover-slot" data-color-lab-cover="true">
                {renderArtwork(true)}
              </div>
              <div className="color-lab-imm__meta">
                <div className="color-lab-imm__title-row">
                  <h2>{activeTitle}</h2>
                  {!usingSample && currentTrack ? <SourceBadge track={currentTrack} /> : null}
                </div>
                <p>{activeArtist}</p>
              </div>
              <span className="color-lab-imm__tag">LYRIC / FOCUS</span>
            </header>

            <div className="color-lab-imm__body">
              <PreviewLyrics
                usingSample={usingSample}
                lyrics={activeLyrics}
                trackId={activeTrackId}
                lyricSourceLabel={activeSourceLabel}
                variant="immersive"
                wordMotionEnabled={immersiveMotion}
                allowLineMotion={immersiveMotion}
                stroke={effectivePrefs.immersiveStroke}
                customPaletteActive={customLyricPalette}
                customStyle={resolved.immersiveStyle}
                lyricFontStyle={lyricFontStyle}
                lyricFontKey={lyricFontKey}
                playbackActive={livePlaybackActive}
                samplePositionMs={samplePositionMs}
                onSamplePositionChange={onSamplePositionChange}
                showTranslation={showTranslation}
                showRomanization={showRomanization}
                hideEyebrow
              />
            </div>

            <footer className="color-lab-imm__dock">
              <div className="color-lab-imm__capsule">
                <div className="color-lab-imm__pills" role="group" aria-label="沉浸预览选项">
                  <button
                    type="button"
                    className="color-lab-imm__pill"
                    aria-pressed={showTranslation}
                    data-has-content={hasAnyTranslation ? "true" : "false"}
                    onClick={() => setShowTranslation((v) => !v)}
                  >
                    译
                  </button>
                  <button
                    type="button"
                    className="color-lab-imm__pill"
                    aria-pressed={showRomanization}
                    data-has-content={hasAnyRomanization ? "true" : "false"}
                    onClick={() => setShowRomanization((v) => !v)}
                  >
                    音
                  </button>
                  <button
                    type="button"
                    className="color-lab-imm__pill color-lab-imm__pill--wide"
                    aria-label={`沉浸预览色调：${IMMERSIVE_TONE_LABELS[immersivePreviewTone]}`}
                    onClick={() => onImmersivePreviewToneChange(NEXT_IMMERSIVE_TONE[immersivePreviewTone])}
                  >
                    {IMMERSIVE_TONE_LABELS[immersivePreviewTone]}
                  </button>
                </div>
                {usingSample ? (
                  <SampleProgressSlider
                    positionMs={samplePositionMs}
                    durationMs={activeDurationMs}
                    onChange={onSamplePositionChange}
                    compact
                  />
                ) : (
                  <LiveProgressReadout durationMs={activeDurationMs} isPlaying={isPlaying} compact />
                )}
              </div>
            </footer>
          </div>
        ) : (
          <div
            className="color-lab-scene color-lab-scene--rhine"
            data-scene="rhine"
            style={resolved.rhineStyle}
          >
            <CrossfadeMaterialLayer
              key="rhine"
              materialId={resolved.materialId}
              opacity={resolved.materialOpacityRhine}
              dynamicOpacity={resolved.dynamicMaterialOpacityRhine}
              tone="light"
              scene="rhine"
              motion={resolved.effectiveMaterialMotion}
              speed={resolved.materialSpeed}
              energy={resolved.materialEnergy}
              palette={resolved.materialPaletteRhine}
              active={previewMaterialActive}
              playing={previewMaterialPlaying}
              allowSimulatedBeat={useSimulatedBeat}
              reducedMotion={reducedMotion}
            />

            <div className="color-lab-rhine__index">
              <span>RHINE / ARCHIVE · {usingSample ? `0${sampleAlbum.index + 1}` : "LIVE"}</span>
              <i aria-hidden="true" />
              <span>ANALOG FORM / DIGITAL SOUND</span>
            </div>

            <div className="color-lab-rhine__layout">
              <div className="color-lab-rhine__specimen">
                <div className="color-lab-rhine__art-frame" data-color-lab-cover="true">
                  {renderArtwork(false)}
                </div>
                <div className="color-lab-rhine__meta">
                  <span>{usingSample ? sampleAlbum.subtitle : "CURRENT SELECTION"}</span>
                  <h2>{activeTitle}</h2>
                  <p>{activeArtist}</p>
                </div>
                <div className="color-lab-rhine__transport">
                  <div className="color-lab-rhine__transport-row">
                    <span>RL–01 / 磁带读取器</span>
                    <span>{usingSample ? "SAMPLE" : (isPlaying ? "PLAY" : "PAUSE")}</span>
                  </div>
                  {usingSample ? (
                    <SampleProgressSlider
                      positionMs={samplePositionMs}
                      durationMs={activeDurationMs}
                      onChange={onSamplePositionChange}
                      compact
                    />
                  ) : (
                    <LiveProgressReadout durationMs={activeDurationMs} isPlaying={isPlaying} compact />
                  )}
                </div>
              </div>

              <div className="color-lab-rhine__lyrics rhine-lyrics">
                <PreviewLyrics
                  usingSample={usingSample}
                  lyrics={activeLyrics}
                  trackId={activeTrackId}
                  lyricSourceLabel={activeSourceLabel}
                  variant="stage"
                  wordMotionEnabled={false}
                  allowLineMotion={false}
                  staticOnly={rhineCustomMode}
                  stroke={effectivePrefs.stageStroke}
                  customPaletteActive={customLyricPalette}
                  customStyle={resolved.rhineLyricStyle}
                  lyricFontStyle={lyricFontStyle}
                  lyricFontKey={lyricFontKey}
                  playbackActive={livePlaybackActive}
                  samplePositionMs={samplePositionMs}
                  onSamplePositionChange={onSamplePositionChange}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
