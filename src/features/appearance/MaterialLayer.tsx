import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import { getLatestSpectrumFrame, useSpectrumSnapshot } from "../spectrum/spectrumStore";
import {
  computeMaterialCanvasScale,
  drawDynamicMaterialFrame,
} from "./dynamicMaterialRenderer";
import {
  acquireReactiveMaterialSpectrumDemand,
  advanceMaterialMotion,
  extractReactiveBandsFromSpectrum,
  PAUSE_COAST_SECONDS,
  sampleSimulatedBeat,
  stepAudioEnvelope,
  ZERO_AUDIO_LEVELS,
  type ReactiveAudioLevels,
} from "./materialAudioSignal";
import { getMaterialById, getMaterialTileBackground } from "./materials";
import type { MaterialDynamicPalette, MaterialId, MaterialMotionMode } from "./types";

const TARGET_FRAME_INTERVAL_MS = 32;

const DEFAULT_DARK_PALETTE: MaterialDynamicPalette = Object.freeze({
  ink: "#91E9DB",
  backdrop: "#0B182B",
  glowPrimary: "#285E72",
  glowVibrant: "#91E9DB",
  glowAmbient: "#0C2536",
  glowTop: "#285875",
});

const DEFAULT_LIGHT_PALETTE: MaterialDynamicPalette = Object.freeze({
  ink: "#754B34",
  backdrop: "#F5F2EB",
  glowPrimary: "#D7C3B0",
  glowVibrant: "#9F6B4B",
  glowAmbient: "#E9DFCC",
  glowTop: "#EFE9DC",
});

export interface MaterialLayerProps {
  readonly materialId: MaterialId | null;
  readonly opacity: number;
  readonly dynamicOpacity?: number;
  readonly tone: "light" | "dark";
  readonly scene: "stage" | "immersive" | "rhine" | "preview";
  readonly motion?: MaterialMotionMode;
  readonly speed?: number;
  readonly energy?: number;
  readonly palette?: MaterialDynamicPalette;
  /** True when the scene is visible and allowed to animate (not minimized, hidden, covered, or game mode). */
  readonly active?: boolean;
  /** True when playback (or preview animation) is currently running. */
  readonly playing?: boolean;
  /**
   * Preview-only flag for Color Lab when nothing is playing.
   * MUST remain false for all actual playback scenes.
   */
  readonly allowSimulatedBeat?: boolean;
}

interface DynamicCanvasProps {
  readonly materialId: MaterialId;
  readonly opacity: number;
  readonly tone: "light" | "dark";
  readonly scene: "stage" | "immersive" | "rhine" | "preview";
  readonly motion: Exclude<MaterialMotionMode, "static">;
  readonly speed: number;
  readonly energy: number;
  readonly palette: MaterialDynamicPalette;
  readonly active: boolean;
  readonly playing: boolean;
  readonly allowSimulatedBeat: boolean;
}

function DynamicMaterialCanvas({
  materialId,
  opacity,
  tone,
  scene,
  motion,
  speed,
  energy,
  palette,
  active,
  playing,
  allowSimulatedBeat,
}: DynamicCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const spectrumSnapshot = useSpectrumSnapshot();

  const wantsLiveSpectrum =
    motion === "reactive" && !allowSimulatedBeat && active && playing && opacity > 0;

  useEffect(() => {
    if (!wantsLiveSpectrum) return undefined;
    return acquireReactiveMaterialSpectrumDemand();
  }, [wantsLiveSpectrum]);

  const configRef = useRef({
    materialId,
    motion,
    speed,
    energy,
    tone,
    palette,
    active,
    playing,
    allowSimulatedBeat,
  });

  const animRef = useRef({
    motionClock: 0,
    beatClock: 0,
    levels: ZERO_AUDIO_LEVELS as ReactiveAudioLevels,
    coastSec: 0,
    prevPlaying: playing,
    lastFrameMs: 0,
    width: 0,
    height: 0,
    rafId: null as number | null,
    dirty: true,
  });

  const scheduleRef = useRef<() => void>(() => undefined);

  // Sync live configuration into refs without restarting the canvas or calling setState.
  configRef.current = {
    materialId,
    motion,
    speed,
    energy,
    tone,
    palette,
    active,
    playing,
    allowSimulatedBeat,
  };

  useEffect(() => {
    const anim = animRef.current;
    if (!active) {
      anim.coastSec = 0;
      anim.lastFrameMs = 0;
      anim.prevPlaying = playing;
      if (anim.rafId !== null) {
        window.cancelAnimationFrame?.(anim.rafId);
        anim.rafId = null;
      }
      return;
    }

    if (anim.prevPlaying && !playing) {
      anim.coastSec = PAUSE_COAST_SECONDS;
    } else if (playing) {
      anim.coastSec = 0;
    }
    anim.prevPlaying = playing;
    anim.dirty = true;
    scheduleRef.current();
  }, [
    materialId,
    motion,
    speed,
    energy,
    tone,
    palette.ink,
    palette.backdrop,
    palette.glowPrimary,
    palette.glowVibrant,
    palette.glowAmbient,
    palette.glowTop,
    active,
    playing,
    allowSimulatedBeat,
  ]);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return undefined;

    let disposed = false;

    const cancelLoop = () => {
      const anim = animRef.current;
      if (anim.rafId !== null) {
        window.cancelAnimationFrame?.(anim.rafId);
        anim.rafId = null;
      }
    };

    const resize = () => {
      const rect = host.getBoundingClientRect();
      const width = Math.max(0, Math.round(rect.width || host.clientWidth || 0));
      const height = Math.max(0, Math.round(rect.height || host.clientHeight || 0));
      const anim = animRef.current;
      if (width <= 0 || height <= 0) {
        anim.width = 0;
        anim.height = 0;
        return;
      }
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const scale = computeMaterialCanvasScale(width, height, dpr);
      const pixelW = Math.max(1, Math.round(width * scale));
      const pixelH = Math.max(1, Math.round(height * scale));
      if (canvas.width !== pixelW) canvas.width = pixelW;
      if (canvas.height !== pixelH) canvas.height = pixelH;
      const ctx = canvas.getContext("2d");
      if (ctx && typeof ctx.setTransform === "function") {
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
      }
      anim.width = width;
      anim.height = height;
      anim.dirty = true;
    };

    const renderOnce = (nowMs: number, forceStep: boolean) => {
      const cfg = configRef.current;
      const anim = animRef.current;
      if (disposed || !cfg.active || document.visibilityState === "hidden") {
        anim.lastFrameMs = 0;
        return false;
      }
      if (anim.width <= 0 || anim.height <= 0) {
        resize();
        if (anim.width <= 0 || anim.height <= 0) {
          return false;
        }
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return false;

      if (!forceStep && !anim.dirty && anim.lastFrameMs > 0 && nowMs - anim.lastFrameMs < TARGET_FRAME_INTERVAL_MS) {
        return cfg.playing || anim.coastSec > 0;
      }

      const dt =
        anim.lastFrameMs > 0
          ? Math.min(0.12, Math.max(0, (nowMs - anim.lastFrameMs) / 1000))
          : 1 / 30;
      anim.lastFrameMs = nowMs;

      if (cfg.motion === "reactive") {
        if (cfg.playing) {
          let target: ReactiveAudioLevels;
          if (cfg.allowSimulatedBeat) {
            anim.beatClock = (anim.beatClock + dt) % 96;
            target = sampleSimulatedBeat(anim.beatClock);
          } else {
            const frame = getLatestSpectrumFrame();
            target =
              frame && frame.state === "active"
                ? extractReactiveBandsFromSpectrum(frame.bands)
                : ZERO_AUDIO_LEVELS;
          }
          anim.levels = stepAudioEnvelope(anim.levels, target, dt);
        } else if (anim.coastSec > 0) {
          anim.coastSec = Math.max(0, anim.coastSec - dt);
          anim.levels = {
            low: anim.levels.low * 0.75,
            mid: anim.levels.mid * 0.75,
            high: anim.levels.high * 0.75,
          };
        } else {
          anim.levels = ZERO_AUDIO_LEVELS;
        }
      } else {
        anim.levels = ZERO_AUDIO_LEVELS;
        if (!cfg.playing && anim.coastSec > 0) {
          anim.coastSec = Math.max(0, anim.coastSec - dt);
        }
      }

      const isReactive = cfg.motion === "reactive";
      const lowLevel = isReactive ? anim.levels.low : 0;
      const midLevel = isReactive ? anim.levels.mid : 0;
      const highLevel = isReactive ? anim.levels.high : 0;

      if (cfg.playing || anim.coastSec > 0) {
        const coastFactor = cfg.playing
          ? 1
          : Math.pow(anim.coastSec / PAUSE_COAST_SECONDS, 2);
        anim.motionClock = advanceMaterialMotion(
          anim.motionClock,
          dt,
          cfg.speed,
          cfg.energy,
          lowLevel,
          coastFactor,
        );
      }

      drawDynamicMaterialFrame(ctx, {
        materialId: cfg.materialId,
        width: anim.width,
        height: anim.height,
        motion: anim.motionClock,
        energy: cfg.energy,
        low: lowLevel * cfg.energy,
        mid: midLevel * cfg.energy,
        high: highLevel * cfg.energy,
        tone: cfg.tone,
        palette: cfg.palette,
      });

      anim.dirty = false;
      return cfg.playing || anim.coastSec > 0;
    };

    const tick = (nowMs: number) => {
      animRef.current.rafId = null;
      const shouldContinue = renderOnce(nowMs, false);
      if (!disposed && shouldContinue && typeof window.requestAnimationFrame === "function") {
        animRef.current.rafId = window.requestAnimationFrame(tick);
      }
    };

    const schedule = () => {
      if (disposed) return;
      const cfg = configRef.current;
      const anim = animRef.current;
      if (!cfg.active || document.visibilityState === "hidden") {
        cancelLoop();
        anim.lastFrameMs = 0;
        return;
      }
      if (anim.rafId !== null) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const shouldContinue = renderOnce(now, true);
      if (!disposed && shouldContinue && typeof window.requestAnimationFrame === "function") {
        anim.rafId = window.requestAnimationFrame(tick);
      }
    };

    scheduleRef.current = schedule;

    const onResize = () => {
      resize();
      schedule();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        cancelLoop();
        animRef.current.lastFrameMs = 0;
      } else {
        animRef.current.lastFrameMs = 0;
        animRef.current.dirty = true;
        schedule();
      }
    };

    resize();
    schedule();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(onResize);
      resizeObserver.observe(host);
    } else if (typeof window !== "undefined") {
      window.addEventListener("resize", onResize);
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      scheduleRef.current = () => undefined;
      cancelLoop();
      resizeObserver?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onResize);
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      animRef.current.lastFrameMs = 0;
      animRef.current.coastSec = 0;
      animRef.current.levels = ZERO_AUDIO_LEVELS;
      canvas.width = 0;
      canvas.height = 0;
    };
  }, []);

  const signalSource =
    motion === "flow"
      ? "none"
      : allowSimulatedBeat
        ? "simulated"
        : spectrumSnapshot.status === "unavailable" || spectrumSnapshot.status === "failed"
          ? "degraded"
          : "live";

  const style: CSSProperties = { opacity };

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className={`album-material-layer album-material-layer--${scene} album-material-layer--dynamic`}
      data-material-id={materialId}
      data-material-tone={tone}
      data-material-motion={motion}
      data-material-active={active && playing ? "true" : "false"}
      data-material-signal={signalSource}
      style={style}
    >
      <canvas ref={canvasRef} className="album-material-layer__canvas" />
    </div>
  );
}

/**
 * Surface texture plate layer supporting both original deterministic static SVG tiles
 * (zero timers / zero rAF / zero canvas overhead) and the 20 dynamic Canvas animations
 * ("flow" and "reactive" modes).
 */
export function MaterialLayer({
  materialId,
  opacity,
  dynamicOpacity,
  tone,
  scene,
  motion = "static",
  speed = 1,
  energy = 0.62,
  palette,
  active = false,
  playing = false,
  allowSimulatedBeat = false,
}: MaterialLayerProps) {
  const isDynamic = motion !== "static";
  const resolvedDynamicOpacity = dynamicOpacity ?? opacity;
  const effectiveOpacity = isDynamic ? resolvedDynamicOpacity : opacity;

  const staticBackground = useMemo(() => {
    if (!materialId || isDynamic || effectiveOpacity <= 0) return null;
    return getMaterialTileBackground(materialId, tone);
  }, [materialId, isDynamic, tone, effectiveOpacity]);

  if (!materialId || effectiveOpacity <= 0) {
    return null;
  }

  const spec = getMaterialById(materialId);

  if (isDynamic) {
    const resolvedPalette = palette ?? (tone === "light" ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE);
    return (
      <DynamicMaterialCanvas
        materialId={spec.id}
        opacity={effectiveOpacity}
        tone={tone}
        scene={scene}
        motion={motion}
        speed={speed}
        energy={energy}
        palette={resolvedPalette}
        active={active}
        playing={playing}
        allowSimulatedBeat={allowSimulatedBeat}
      />
    );
  }

  if (!staticBackground) {
    return null;
  }

  const style: CSSProperties = {
    background: staticBackground,
    opacity: effectiveOpacity,
  };

  return (
    <div
      aria-hidden="true"
      className={`album-material-layer album-material-layer--${scene}`}
      data-material-id={spec.id}
      data-material-tone={tone}
      data-material-motion="static"
      style={style}
    />
  );
}
