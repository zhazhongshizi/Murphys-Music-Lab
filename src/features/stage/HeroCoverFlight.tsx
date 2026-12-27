import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { AlbumArtwork, type ArtworkTrack } from "./AlbumArtwork";
import "./hero-cover-flight.css";

export type HeroCoverSlot = "stage" | "dock" | "lyrics" | "color-lab";

interface SlotRectSnapshot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly imgSrc: string | null;
  readonly trackId: string;
}

interface ActiveFlight {
  readonly id: number;
  readonly from: SlotRectSnapshot;
  readonly to: SlotRectSnapshot;
  readonly baseSize: number;
  readonly imgSrc: string | null;
  readonly track: ArtworkTrack;
}

const FLIGHT_DURATION_MS = 450;
const FLIGHT_SAMPLE_COUNT = 34;

const SLOT_RADIUS_PX: Record<HeroCoverSlot, number> = {
  stage: 24,
  dock: 10,
  lyrics: 10,
  "color-lab": 20,
};

const SLOT_SELECTORS: Record<HeroCoverSlot, string> = {
  stage: '.normal-view-layer--stage:not([aria-hidden="true"]) .stage__cover-column > .album-artwork',
  dock: '.player-bar[data-variant="dock"] .player-bar__track .album-artwork',
  lyrics: '.immersive-lyrics:not([data-closing="true"]) .immersive-lyrics__cover-btn .album-artwork',
  "color-lab": '.color-lab:not([data-closing="true"]) [data-color-lab-cover="true"]',
};

function sampleDampedSpring(tNorm: number, omega0: number, zeta: number): number {
  if (tNorm <= 0) return 0;
  if (tNorm >= 1) return 1;
  const t = tNorm * (FLIGHT_DURATION_MS / 1000);
  const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
  const env = Math.exp(-zeta * omega0 * t);
  const restDelta = env * (Math.cos(omegaD * t) + ((zeta * omega0) / omegaD) * Math.sin(omegaD * t));
  return 1 - restDelta;
}

function buildCoverFlightKeyframes(
  from: SlotRectSnapshot,
  to: SlotRectSnapshot,
  baseSize: number,
): Keyframe[] {
  const expanding = to.width >= from.width;
  const frames: Keyframe[] = [];

  for (let i = 0; i <= FLIGHT_SAMPLE_COUNT; i += 1) {
    const tNorm = i / FLIGHT_SAMPLE_COUNT;
    // Slight horizontal vs vertical phase offset produces a natural Apple-Music curved trajectory.
    const progX = expanding
      ? sampleDampedSpring(tNorm, 12.2, 0.94)
      : sampleDampedSpring(tNorm, 11.4, 0.92);
    const progY = expanding
      ? sampleDampedSpring(tNorm, 10.8, 0.90)
      : sampleDampedSpring(tNorm, 12.4, 0.95);
    const progScale = sampleDampedSpring(tNorm, 11.2, 0.91);

    const x = from.left + (to.left - from.left) * progX;
    const y = from.top + (to.top - from.top) * progY;
    const w = Math.max(8, from.width + (to.width - from.width) * progScale);
    const h = Math.max(8, from.height + (to.height - from.height) * progScale);
    const r = Math.max(2, from.radius + (to.radius - from.radius) * progScale);

    const sx = w / baseSize;
    const sy = h / baseSize;
    const counterScaledRadius = r / Math.max(0.05, (sx + sy) * 0.5);

    frames.push({
      transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`,
      borderRadius: `${counterScaledRadius.toFixed(2)}px`,
      offset: tNorm,
    });
  }
  return frames;
}

function isReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function querySlotSnapshot(slot: HeroCoverSlot, trackId: string): SlotRectSnapshot | null {
  if (typeof document === "undefined") return null;
  const shell = document.querySelector<HTMLElement>(".app-shell.app-shell--normal");
  const root = shell ?? document;
  const el =
    root.querySelector<HTMLElement>(SLOT_SELECTORS[slot]) ??
    (slot === "color-lab" ? root.querySelector<HTMLElement>('.color-lab [data-color-lab-cover="true"]') : null);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return null;
  const img = el.querySelector<HTMLImageElement>("img.album-artwork__image");
  const imgSrc = img && img.complete && img.currentSrc ? img.currentSrc : img?.getAttribute("src") ?? null;
  let radius = SLOT_RADIUS_PX[slot];
  if (slot === "color-lab" && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const parsedRadius = Number.parseFloat(window.getComputedStyle(el).borderRadius);
    if (Number.isFinite(parsedRadius) && parsedRadius >= 0) {
      radius = parsedRadius;
    }
  }
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    radius,
    imgSrc,
    trackId,
  };
}

export interface HeroCoverFlightProps {
  readonly activeSlot: HeroCoverSlot;
  readonly track: ArtworkTrack | null;
}

export function HeroCoverFlight({ activeSlot, track }: HeroCoverFlightProps) {
  const prevSlotRef = useRef<HeroCoverSlot>(activeSlot);
  const prevTrackIdRef = useRef<string | null>(track?.id ?? null);
  const lastRestingSnapshotRef = useRef<SlotRectSnapshot | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const flightCounterRef = useRef(0);
  const [flight, setFlight] = useState<ActiveFlight | null>(null);

  const setShellFlightAttr = useCallback((active: boolean) => {
    if (typeof document === "undefined") return;
    const shell = document.querySelector<HTMLElement>(".app-shell.app-shell--normal");
    if (!shell) return;
    if (active) {
      shell.setAttribute("data-cover-flight", "active");
    } else {
      shell.removeAttribute("data-cover-flight");
    }
  }, []);

  const refreshRestingSnapshot = useCallback(() => {
    if (!track) {
      lastRestingSnapshotRef.current = null;
      return;
    }
    const snap = querySlotSnapshot(activeSlot, track.id);
    if (snap) {
      lastRestingSnapshotRef.current = snap;
    }
  }, [activeSlot, track]);

  // Keep resting slot coordinates & decoded image src fresh for instant launch on view switch.
  useEffect(() => {
    if (!track || flight !== null) return undefined;
    refreshRestingSnapshot();
    const timer = window.setTimeout(refreshRestingSnapshot, 90);
    const shell = document.querySelector<HTMLElement>(".app-shell.app-shell--normal");
    shell?.addEventListener("load", refreshRestingSnapshot, true);
    window.addEventListener("resize", refreshRestingSnapshot);
    return () => {
      window.clearTimeout(timer);
      shell?.removeEventListener("load", refreshRestingSnapshot, true);
      window.removeEventListener("resize", refreshRestingSnapshot);
    };
  }, [activeSlot, track, flight, refreshRestingSnapshot]);

  // Synchronously measure destination & launch shared-element flight BEFORE browser paints the new view.
  useLayoutEffect(() => {
    const prevSlot = prevSlotRef.current;
    const prevTrackId = prevTrackIdRef.current;
    prevSlotRef.current = activeSlot;
    prevTrackIdRef.current = track?.id ?? null;

    if (!track || prevTrackId !== track.id) {
      animationRef.current?.cancel();
      animationRef.current = null;
      setFlight(null);
      setShellFlightAttr(false);
      if (track) {
        const snap = querySlotSnapshot(activeSlot, track.id);
        if (snap) lastRestingSnapshotRef.current = snap;
      }
      return;
    }

    if (prevSlot === activeSlot) {
      return;
    }

    if (isReducedMotion() || typeof Element === "undefined" || typeof Element.prototype.animate !== "function") {
      setFlight(null);
      setShellFlightAttr(false);
      return;
    }

    // 1. Resolve departure rect: prefer mid-air ghost if interrupted, else live exiting DOM, else cached resting snapshot.
    let fromSnap: SlotRectSnapshot | null = null;
    const inFlightEl = ghostRef.current;
    if (inFlightEl) {
      const r = inFlightEl.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4) {
        fromSnap = {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          radius: r.width > 140 ? 20 : 10,
          imgSrc: lastRestingSnapshotRef.current?.imgSrc ?? null,
          trackId: track.id,
        };
      }
    }
    if (!fromSnap && lastRestingSnapshotRef.current?.trackId === track.id) {
      fromSnap = lastRestingSnapshotRef.current;
    }

    // 2. Resolve destination rect in the newly committed layout.
    const toSnap = querySlotSnapshot(activeSlot, track.id);
    if (!fromSnap || !toSnap) {
      animationRef.current?.cancel();
      animationRef.current = null;
      setFlight(null);
      setShellFlightAttr(false);
      if (toSnap) lastRestingSnapshotRef.current = toSnap;
      return;
    }

    const dx = Math.abs(toSnap.left - fromSnap.left);
    const dy = Math.abs(toSnap.top - fromSnap.top);
    const dw = Math.abs(toSnap.width - fromSnap.width);
    if (dx < 2 && dy < 2 && dw < 2) {
      lastRestingSnapshotRef.current = toSnap;
      return;
    }

    const baseSize = Math.round(Math.max(fromSnap.width, toSnap.width, fromSnap.height, toSnap.height));
    const imgSrc = fromSnap.imgSrc ?? toSnap.imgSrc;
    const nextId = ++flightCounterRef.current;

    setShellFlightAttr(true);
    setFlight({
      id: nextId,
      from: fromSnap,
      to: toSnap,
      baseSize,
      imgSrc,
      track,
    });
  }, [activeSlot, track, setShellFlightAttr]);

  // Drive WAAPI spring animation as soon as the flying ghost mounts or updates.
  useLayoutEffect(() => {
    if (!flight) return undefined;
    const el = ghostRef.current;
    if (!el || typeof el.animate !== "function") {
      setFlight(null);
      setShellFlightAttr(false);
      return undefined;
    }

    animationRef.current?.cancel();
    const keyframes = buildCoverFlightKeyframes(flight.from, flight.to, flight.baseSize);
    const anim = el.animate(keyframes, {
      duration: FLIGHT_DURATION_MS,
      easing: "linear",
      fill: "forwards",
    });
    animationRef.current = anim;

    const flightId = flight.id;
    const finishFlight = () => {
      if (flightCounterRef.current !== flightId) return;
      animationRef.current = null;
      lastRestingSnapshotRef.current = querySlotSnapshot(prevSlotRef.current, flight.track.id) ?? flight.to;
      setShellFlightAttr(false);
      setFlight(null);
    };
    anim.onfinish = finishFlight;
    const fallbackTimer = window.setTimeout(finishFlight, FLIGHT_DURATION_MS + 60);

    return () => {
      window.clearTimeout(fallbackTimer);
      anim.cancel();
    };
  }, [flight, setShellFlightAttr]);

  useEffect(() => {
    return () => {
      animationRef.current?.cancel();
      setShellFlightAttr(false);
    };
  }, [setShellFlightAttr]);

  if (!flight || typeof document === "undefined") return null;

  const initialSx = flight.from.width / flight.baseSize;
  const initialSy = flight.from.height / flight.baseSize;
  const initialRadius = flight.from.radius / Math.max(0.05, (initialSx + initialSy) * 0.5);

  return createPortal(
    <div
      key={flight.id}
      ref={ghostRef}
      aria-hidden="true"
      className="hero-cover-flight"
      style={{
        width: `${flight.baseSize}px`,
        height: `${flight.baseSize}px`,
        transform: `translate3d(${flight.from.left}px, ${flight.from.top}px, 0) scale(${initialSx}, ${initialSy})`,
        borderRadius: `${initialRadius}px`,
      }}
    >
      {flight.imgSrc ? (
        <img alt="" className="album-artwork__image" src={flight.imgSrc} />
      ) : (
        <AlbumArtwork track={flight.track} />
      )}
    </div>,
    document.body,
  );
}
