import type { Hex, MaterialDynamicPalette, MaterialId } from "./types";

const PI = Math.PI;
const TAU = PI * 2;
const { sin, cos, abs, pow, sqrt, floor, min, max, exp } = Math;

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function frac(x: number): number {
  return x - floor(x);
}

function hash(x: number, y = 0): number {
  return frac(sin(x * 37.16 + y * 91.311) * 43758.5453);
}

// Deterministic 8×8 Bayer threshold matrix matching the approved demo.
const BAYER_8X8 = Float32Array.from({ length: 64 }, (_, i) => {
  let d = 0;
  const order = [0, 2, 3, 1] as const;
  for (let k = 0; k < 3; k += 1) {
    d = d * 4 + order[((i >> k) & 1) + 2 * ((i >> (k + 3)) & 1)]!;
  }
  return d / 64;
});

// Deterministic 65536-entry uniform noise LUT matching the approved demo.
const RAND_LUT = Float32Array.from({ length: 65536 }, (_, i) => hash(i, 12));

const CRT_DARK_TRIAD: readonly [Hex, Hex, Hex] = ["#ff9988", "#95ffdd", "#94caff"];
const CRT_LIGHT_TRIAD: readonly [Hex, Hex, Hex] = ["#c44c40", "#2f8c6d", "#3c70b2"];

const BUCKET_COUNT = 8;

interface ScalarBucket {
  data: Float32Array;
  len: number;
  alphaSum: number;
  items: number;
}

function createBuckets(count: number, initialStrideCapacity: number): ScalarBucket[] {
  return Array.from({ length: count }, () => ({
    data: new Float32Array(initialStrideCapacity),
    len: 0,
    alphaSum: 0,
    items: 0,
  }));
}

function resetBuckets(buckets: readonly ScalarBucket[]): void {
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i]!;
    b.len = 0;
    b.alphaSum = 0;
    b.items = 0;
  }
}

function push3(bucket: ScalarBucket, a: number, b: number, c: number, alpha: number): void {
  const nextLen = bucket.len + 3;
  if (nextLen > bucket.data.length) {
    const grown = new Float32Array(Math.max(nextLen, bucket.data.length * 2));
    grown.set(bucket.data);
    bucket.data = grown;
  }
  bucket.data[bucket.len] = a;
  bucket.data[bucket.len + 1] = b;
  bucket.data[bucket.len + 2] = c;
  bucket.len = nextLen;
  bucket.alphaSum += alpha;
  bucket.items += 1;
}

function push4(
  bucket: ScalarBucket,
  a: number,
  b: number,
  c: number,
  d: number,
  alpha: number,
): void {
  const nextLen = bucket.len + 4;
  if (nextLen > bucket.data.length) {
    const grown = new Float32Array(Math.max(nextLen, bucket.data.length * 2));
    grown.set(bucket.data);
    bucket.data = grown;
  }
  bucket.data[bucket.len] = a;
  bucket.data[bucket.len + 1] = b;
  bucket.data[bucket.len + 2] = c;
  bucket.data[bucket.len + 3] = d;
  bucket.len = nextLen;
  bucket.alphaSum += alpha;
  bucket.items += 1;
}

function bucketIndex(alpha: number): number {
  const clamped = clamp01(alpha);
  const idx = floor(clamped * BUCKET_COUNT);
  return idx >= BUCKET_COUNT ? BUCKET_COUNT - 1 : idx;
}

// Reusable scratch buffers (zero per-frame heap allocations across frames).
const PRIMARY_BUCKETS = createBuckets(BUCKET_COUNT, 1536);
const SECONDARY_BUCKETS = createBuckets(BUCKET_COUNT, 768);

function flushSquareBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: readonly ScalarBucket[],
  fillStyle: string,
): void {
  ctx.fillStyle = fillStyle;
  for (let b = 0; b < buckets.length; b += 1) {
    const bucket = buckets[b]!;
    if (bucket.items === 0) continue;
    ctx.globalAlpha = clamp01(bucket.alphaSum / bucket.items);
    ctx.beginPath();
    const data = bucket.data;
    const len = bucket.len;
    for (let i = 0; i < len; i += 3) {
      const size = data[i + 2]!;
      ctx.rect(data[i]!, data[i + 1]!, size, size);
    }
    ctx.fill();
  }
}

function flushCircleBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: readonly ScalarBucket[],
  color: string,
  mode: "fill" | "stroke",
): void {
  if (mode === "fill") ctx.fillStyle = color;
  else ctx.strokeStyle = color;

  for (let b = 0; b < buckets.length; b += 1) {
    const bucket = buckets[b]!;
    if (bucket.items === 0) continue;
    ctx.globalAlpha = clamp01(bucket.alphaSum / bucket.items);
    ctx.beginPath();
    const data = bucket.data;
    const len = bucket.len;
    for (let i = 0; i < len; i += 3) {
      const x = data[i]!;
      const y = data[i + 1]!;
      const r = data[i + 2]!;
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, TAU);
    }
    if (mode === "fill") ctx.fill();
    else ctx.stroke();
  }
}

function flushPolygonBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: readonly ScalarBucket[],
  fillStyle: string,
  sides: number,
): void {
  ctx.fillStyle = fillStyle;
  for (let b = 0; b < buckets.length; b += 1) {
    const bucket = buckets[b]!;
    if (bucket.items === 0) continue;
    ctx.globalAlpha = clamp01(bucket.alphaSum / bucket.items);
    ctx.beginPath();
    const data = bucket.data;
    const len = bucket.len;
    for (let i = 0; i < len; i += 4) {
      const x = data[i]!;
      const y = data[i + 1]!;
      const rad = data[i + 2]!;
      const rot = data[i + 3]!;
      for (let side = 0; side < sides; side += 1) {
        const angle = rot + (TAU * side) / sides;
        const px = x + rad * cos(angle);
        const py = y + rad * sin(angle);
        if (side === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    }
    ctx.fill();
  }
}

// Lightweight cached offscreen ambient plate for fluted-glass prism refraction.
const FLUTED_CACHE_W = 128;
const FLUTED_CACHE_H = 64;
let flutedPlateCanvas: HTMLCanvasElement | null = null;
let flutedPlateKey = "";

function paintGlowOrb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  hex: Hex,
  alphaHex: string,
): void {
  if (typeof ctx.createRadialGradient !== "function") return;
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, `${hex}${alphaHex}`);
  g.addColorStop(1, `${hex}00`);
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

function getFlutedRefractionPlate(
  palette: MaterialDynamicPalette,
  tone: "light" | "dark",
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const key = `${tone}:${palette.backdrop}:${palette.glowPrimary}:${palette.glowVibrant}:${palette.glowAmbient}:${palette.glowTop}:${palette.ink}`;
  if (flutedPlateCanvas && flutedPlateKey === key) {
    return flutedPlateCanvas;
  }
  const canvas = flutedPlateCanvas ?? document.createElement("canvas");
  canvas.width = FLUTED_CACHE_W;
  canvas.height = FLUTED_CACHE_H;
  const gctx = canvas.getContext("2d");
  if (!gctx || typeof gctx.createLinearGradient !== "function") {
    return null;
  }
  const grad = gctx.createLinearGradient(0, 0, FLUTED_CACHE_W * 0.85, FLUTED_CACHE_H);
  grad.addColorStop(0, palette.backdrop);
  grad.addColorStop(0.5, palette.glowAmbient);
  grad.addColorStop(1, palette.backdrop);
  gctx.fillStyle = grad;
  gctx.fillRect(0, 0, FLUTED_CACHE_W, FLUTED_CACHE_H);

  paintGlowOrb(gctx, FLUTED_CACHE_W * 0.24, FLUTED_CACHE_H * 0.44, FLUTED_CACHE_W * 0.62, palette.glowPrimary, "eb");
  paintGlowOrb(gctx, FLUTED_CACHE_W * 0.88, FLUTED_CACHE_H * 0.88, FLUTED_CACHE_W * 0.58, palette.glowVibrant, "8a");
  paintGlowOrb(gctx, FLUTED_CACHE_W * 0.34, FLUTED_CACHE_H * 0.56, FLUTED_CACHE_W * 0.36, palette.ink, tone === "light" ? "24" : "30");
  paintGlowOrb(gctx, FLUTED_CACHE_W * 0.52, FLUTED_CACHE_H * 0.12, FLUTED_CACHE_W * 0.45, palette.glowTop, "66");

  flutedPlateCanvas = canvas;
  flutedPlateKey = key;
  return canvas;
}

export function clearFlutedGlassCache(): void {
  flutedPlateCanvas = null;
  flutedPlateKey = "";
}

export function computeMaterialCanvasScale(
  width: number,
  height: number,
  devicePixelRatio: number,
): number {
  const safeW = max(1, width);
  const safeH = max(1, height);
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return max(0.5, min(1.5, safeDpr, 1600 / safeW, 1200 / safeH));
}

export interface DynamicMaterialDrawParams {
  readonly materialId: MaterialId;
  readonly width: number;
  readonly height: number;
  readonly motion: number;
  readonly energy: number;
  /** Low-band energy already scaled by `energy` (0 in flow mode). */
  readonly low: number;
  /** Mid-band energy already scaled by `energy` (0 in flow mode). */
  readonly mid: number;
  /** High-band energy already scaled by `energy` (0 in flow mode). */
  readonly high: number;
  readonly tone: "light" | "dark";
  readonly palette: MaterialDynamicPalette;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled material id: ${String(value)}`);
}

/**
 * Renders one frame of any of the 20 dynamic surface materials directly into
 * the supplied Canvas 2D context. Geometry, pacing, and frequency responses
 * faithfully port `output/materials-agy-demo/material-lab.html`.
 */
export function drawDynamicMaterialFrame(
  ctx: CanvasRenderingContext2D,
  params: DynamicMaterialDrawParams,
): void {
  const { materialId, width: w, height: h, motion: t, energy, low: b, mid: m, high: hf, tone, palette } = params;
  if (w <= 0 || h <= 0) return;

  const light = tone === "light";
  const ink = palette.ink;
  const k = sqrt(clamp01(energy));
  const u = t * 0.9;
  const e = 1 + k * b * 1.7;
  const cx = w * 0.32;
  const cy = h * 0.48;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = ink;
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 1;
  ctx.lineCap = "round";

  switch (materialId) {
    case "flow-lines":
    case "wave-lines":
    case "contour-bands": {
      const isFlow = materialId === "flow-lines";
      const isBand = materialId === "contour-bands";
      const step = isFlow ? 13 : isBand ? 24 : 14;
      for (let y = -150; y < h + 150; y += step) {
        const z = y / h;
        const phi = z * 5.2;
        const pulse = sin(phi * 2 - u * 1.7);
        ctx.globalAlpha = clamp01(0.44 + 0.19 * cos(phi * 1.7 + u) + 0.18 * m * k + 0.12 * hf * k * pulse);
        ctx.lineWidth = isBand ? 7 + 4 * sin(phi + u) + 2 * b : isFlow ? 1.05 : 1.3 + 0.5 * b * k;
        ctx.beginPath();
        const env = 0.75 + 0.25 * cos(z * 7 + u * 0.41);
        let first = true;
        for (let x = -8; x < w + 10; x += 7) {
          const q = x / w;
          const r = q * 11 + phi * 0.88 - u;
          const l = sin(r * 0.61 + cos(phi - u * 0.38));
          let dy: number;
          if (isFlow) {
            dy =
              sin(q * 9 + sin(phi - u * 0.4) * 2.1 + z * 6 - u) * 26 +
              cos(q * 15 - z * 5 - u * 1.1) * 9 +
              k * (m * 17 * sin(r * 1.7) + b * 24 * l);
          } else if (isBand) {
            dy =
              35 * cos(r * 0.77) +
              16 * sin(r * 1.36 + u * 1.4) +
              k * (b * 23 * sin(r) + 12 * m * cos(2 * r));
          } else {
            dy =
              (26 + 14 * k + 32 * k * b) * l +
              (9 + k * m * 18) * sin(r * 1.6 + sin(phi * 1.8 - u * 0.23)) +
              (3 + 8 * k * hf) * cos(r * 3 + u * 1.5);
          }
          const py = y + dy * env;
          if (first) {
            ctx.moveTo(x, py);
            first = false;
          } else {
            ctx.lineTo(x, py);
          }
        }
        ctx.stroke();
      }
      break;
    }

    case "hatching":
    case "engraving": {
      const isEngraving = materialId === "engraving";
      const layers = isEngraving ? 3 : 1;
      const step = isEngraving ? 10 : 11;
      const amp = isEngraving ? 3 : 7;
      for (let j = 0; j < layers; j += 1) {
        ctx.lineWidth = j === 2 ? 0.7 : 1.2;
        for (let x = -h; x < w + h; x += step) {
          const z = x * 0.014 + u * (j === 0 ? 1 : -1);
          const g = pow(0.5 + 0.5 * sin(z), 3);
          const tipLift = !isEngraving ? k * hf * 0.16 * g * g : 0;
          ctx.globalAlpha =
            clamp01(0.21 + 0.43 * g + k * (j === 0 ? b : hf) * 0.4 * g + tipLift) *
            (j === 2 ? 0.55 : 1);
          ctx.beginPath();
          for (let y = 0; y <= h + 22; y += 22) {
            const xx = x + (j === 1 ? -y : j === 2 ? 0 : y) + k * amp * sin(y * 0.01 - u + z * 0.42) * e;
            if (y === 0) ctx.moveTo(xx, y);
            else ctx.lineTo(xx, y);
          }
          ctx.stroke();
        }
      }
      break;
    }

    case "fluted-glass": {
      const plate = getFlutedRefractionPlate(palette, tone);
      const canGrad = typeof ctx.createLinearGradient === "function";
      const canDrawImage = Boolean(plate && typeof ctx.drawImage === "function");
      const midStop = light ? "#fffcf6a1" : "#020c247a";
      for (let x = -16; x < w; x += 15) {
        const d = sin(x * 0.009 - u * 0.58) * (0.5 + m * k);
        const p = clamp01(0.34 + 0.16 * sin(x * 0.018 + u * 0.45) + 0.16 * k * b);
        if (canGrad) {
          const grad = ctx.createLinearGradient(x, 0, x + 15, 0);
          grad.addColorStop(0, ink);
          grad.addColorStop(min(0.84, max(0.06, p)), `${ink}0b`);
          grad.addColorStop(0.89, midStop);
          grad.addColorStop(1, `${ink}44`);
          ctx.fillStyle = grad;
        } else {
          ctx.fillStyle = ink;
        }
        ctx.globalAlpha = clamp01(0.4 + d * 0.32 + 0.13 * b * k);
        ctx.fillRect(x, 0, 15, h);

        if (canDrawImage && plate) {
          ctx.globalAlpha = 0.36;
          const sx = clamp01((x + 10 + d * 27) / w) * (plate.width - 6);
          ctx.drawImage(plate, sx, 0, 6, plate.height, x + p * 12, 0, 7, h);
        } else {
          ctx.globalAlpha = 0.22;
          ctx.fillStyle = palette.glowVibrant;
          ctx.fillRect(x + p * 12, 0, 7, h);
        }
      }
      break;
    }

    case "film-grain":
    case "mezzotint": {
      const isFilm = materialId === "film-grain";
      const f = floor(t * (isFilm ? 9 : 3));
      const count = isFilm
        ? min(14_000, floor((w * h) / 60))
        : min(9_000, floor((w * h) / 85));
      const ds = isFilm ? 1.45 : 3.3;
      resetBuckets(PRIMARY_BUCKETS);
      resetBuckets(SECONDARY_BUCKETS);
      const bandBoost = (isFilm ? hf : m) * k * 0.45 + b * 0.15 * k;
      const sizeBass = k * b * 0.3;

      for (let i = 0; i < count; i += 1) {
        const ix = (i + (isFilm ? f * 1783 : 0)) & 65535;
        const x = RAND_LUT[ix]! * w;
        const y = RAND_LUT[(ix + 6741) & 65535]! * h;
        const r = RAND_LUT[(i + 8281) & 65535]!;
        const v = isFilm
          ? RAND_LUT[(i + f * 393) & 65535]!
          : 0.5 + 0.5 * sin(x * 0.014 + y * 0.017 + u * 1.7 + 4 * r);
        const alpha = clamp01(0.13 + v * 0.55 + bandBoost);
        const size = ds * (0.48 + r * 0.83 + sizeBass);
        const target = r > 0.25 ? PRIMARY_BUCKETS : SECONDARY_BUCKETS;
        push3(target[bucketIndex(alpha)]!, x, y, size, alpha);
      }

      flushSquareBuckets(ctx, PRIMARY_BUCKETS, ink);
      flushSquareBuckets(ctx, SECONDARY_BUCKETS, palette.backdrop);
      break;
    }

    case "digits":
    case "ascii": {
      const isDigits = materialId === "digits";
      const chars = isDigits ? "0123456789" : ".:-=+*#%@";
      const pitch = 17;
      ctx.font = "bold 13px Consolas, monospace";
      let lastBucket = -1;

      for (let x = 0; x < w; x += pitch) {
        const phase = hash(x, 7);
        const front = frac(t * (0.08 + 0.08 * phase) + phase);
        const xNorm = x / w;
        for (let y = 0; y < h; y += pitch) {
          const v = RAND_LUT[(x * 121 + y) & 65535]!;
          const q = isDigits
            ? frac(front - y / h + 1)
            : frac(u * 0.13 + 0.7 * xNorm - 0.8 * (y / h));
          const flash = pow(1 - q, 6);
          const sample =
            RAND_LUT[
              (x * 133 + y + floor(t * (0.12 + 0.7 * v) + v * 5 + flash * 3 + k * hf * 1.5) * 237) &
                65535
            ]!;
          const alpha = clamp01(0.13 + 0.24 * v + flash * (0.52 + b * k) + hf * k * 0.17);
          const bIdx = bucketIndex(alpha);
          if (bIdx !== lastBucket) {
            ctx.globalAlpha = (bIdx + 0.5) / BUCKET_COUNT;
            lastBucket = bIdx;
          }
          const idx = floor(
            (isDigits ? sample : clamp01(sample * 0.57 + flash * 0.36 + k * m * 0.22) * 0.999) *
              chars.length,
          );
          ctx.fillText(chars[idx]!, x + 3, y + 14);
        }
      }
      break;
    }

    case "bayer-dither":
    case "pixel-dither": {
      const isBayer = materialId === "bayer-dither";
      const step = isBayer ? 6 : 11;
      const cellSize = step - 1;
      resetBuckets(PRIMARY_BUCKETS);
      const rows = h / step;
      const cols = w / step;

      for (let j = 0; j < rows; j += 1) {
        const y = j * step;
        const bayerRow = (j & 7) * 8;
        for (let i = 0; i < cols; i += 1) {
          const x = i * step;
          const v = isBayer ? BAYER_8X8[bayerRow + (i & 7)]! : RAND_LUT[(j * 121 + i) & 65535]!;
          const midWave = isBayer ? m * k * 0.14 * sin(x * 0.012 - y * 0.018 + u) : 0;
          const field =
            0.4 +
            0.19 * sin(x * 0.015 + u) +
            0.16 * cos(y * 0.026 - u * 0.72 + sin(x * 0.012 + u * 0.4) * 3) +
            b * k * 0.21 +
            hf * k * v * 0.2 +
            midWave;
          const alpha = 0.067 + 0.43 * clamp01((field - v) * 5 + 0.5);
          push3(PRIMARY_BUCKETS[bucketIndex(alpha)]!, x, y, cellSize, alpha);
        }
      }
      flushSquareBuckets(ctx, PRIMARY_BUCKETS, ink);
      break;
    }

    case "crt-scanlines": {
      const scan = frac(t * 0.11) * (h + 220) - 110;
      const triad = light ? CRT_LIGHT_TRIAD : CRT_DARK_TRIAD;
      for (let j = 0; j < 3; j += 1) {
        ctx.fillStyle = triad[j]!;
        for (let y = 0; y < h; y += 6) {
          const dy = y - scan;
          const beam = exp(-(dy * dy) / 4500);
          ctx.globalAlpha = clamp01(
            0.18 + (0.4 + k * b * 0.46) * beam + 0.084 * sin(y * 0.043 + j + u) + k * hf * 0.08,
          );
          ctx.beginPath();
          for (let x = j * 6; x < w; x += 18) {
            ctx.rect(x, y, 4.5, 4);
          }
          ctx.fill();
        }
      }
      break;
    }

    case "braille": {
      resetBuckets(PRIMARY_BUCKETS);
      const rad = 1.9 + 0.56 * b * k;
      for (let y = 0; y < h; y += 29) {
        for (let x = 0; x < w; x += 22) {
          const level = 0.5 + 0.5 * sin(x * 0.014 - y * 0.021 - u * 1.25);
          for (let i = 0; i < 6; i += 1) {
            const v = RAND_LUT[(x * 101 + y + i * 107) & 65535]!;
            const alpha = clamp01(
              0.08 +
                (0.6 + k * hf * 0.3) * clamp01((level * 0.46 + v - 0.51 + hf * k * 0.22) * 7) +
                m * 0.14 * k,
            );
            const dotX = x + 5 + (i % 2) * 7;
            const dotY = y + 5 + floor(i / 2) * 7;
            push3(PRIMARY_BUCKETS[bucketIndex(alpha)]!, dotX, dotY, rad, alpha);
          }
        }
      }
      flushCircleBuckets(ctx, PRIMARY_BUCKETS, ink, "fill");
      break;
    }

    case "ring-halftone": {
      const pitch = 15;
      resetBuckets(PRIMARY_BUCKETS);
      ctx.lineWidth = 1 + hf * k * 0.85;
      for (let j = 0; j <= h / pitch; j += 1) {
        const y = j * pitch;
        const dy = y - cy;
        for (let i = -1; i <= w / pitch; i += 1) {
          const x = i * pitch;
          const dx = x - cx;
          const r = sqrt(dx * dx + dy * dy);
          const v = 0.5 + 0.5 * cos(r * 0.033 - u * 2.1);
          const alpha = clamp01(0.22 + 0.43 * v + 0.25 * b * k);
          const rad = 3 + v * (2.6 + 1.7 * k * b);
          push3(PRIMARY_BUCKETS[bucketIndex(alpha)]!, x, y, rad, alpha);
        }
      }
      flushCircleBuckets(ctx, PRIMARY_BUCKETS, ink, "stroke");
      break;
    }

    case "triangle-dots":
    case "diamond-dots": {
      const isTri = materialId === "triangle-dots";
      const pitch = isTri ? 20 : 15;
      const sides = isTri ? 3 : 4;
      resetBuckets(PRIMARY_BUCKETS);
      for (let j = 0; j <= h / pitch; j += 1) {
        const y = j * pitch;
        for (let i = -1; i <= w / pitch; i += 1) {
          const x = i * pitch;
          const rot = isTri
            ? -0.5 * PI + 1.04 * (1 + sin(i * 0.18 + j * 0.21 - u * 1.6)) + k * m * 0.63
            : PI * 0.5 + 0.3 * sin(i * 0.17 + j * 0.14 + u);
          const a = 0.5 + 0.5 * sin(i * 0.24 + j * 0.21 - u * 1.24);
          const rad = (isTri ? 5 : 3.6) + 2.5 * a + 1.75 * b * k;
          const alpha = clamp01(0.18 + 0.44 * a + hf * k * 0.26);
          push4(PRIMARY_BUCKETS[bucketIndex(alpha)]!, x, y, rad, rot, alpha);
        }
      }
      flushPolygonBuckets(ctx, PRIMARY_BUCKETS, ink, sides);
      break;
    }

    case "led-matrix": {
      const pitch = 15;
      resetBuckets(PRIMARY_BUCKETS);
      resetBuckets(SECONDARY_BUCKETS);
      const haloRad = 5 + 1.7 * k * hf;
      for (let j = 0; j <= h / pitch; j += 1) {
        const y = j * pitch;
        const yWave = 1.8 * cos(y * 0.014 + u * 0.42);
        for (let i = -1; i <= w / pitch; i += 1) {
          const x = i * pitch;
          const v = pow(0.5 + 0.5 * sin(x * 0.015 - u + yWave), 2);
          const haloAlpha = clamp01(0.06 + 0.21 * v * (1 + k * m));
          push3(SECONDARY_BUCKETS[bucketIndex(haloAlpha)]!, x, y, haloRad, haloAlpha);
          const coreRad = 1.7 + v * 1.6 + k * b;
          const coreAlpha = clamp01(0.16 + 0.55 * v + b * k * 0.3);
          push3(PRIMARY_BUCKETS[bucketIndex(coreAlpha)]!, x, y, coreRad, coreAlpha);
        }
      }
      flushCircleBuckets(ctx, SECONDARY_BUCKETS, ink, "fill");
      flushCircleBuckets(ctx, PRIMARY_BUCKETS, ink, "fill");
      break;
    }

    case "hex-dots": {
      const pitch = 15;
      resetBuckets(PRIMARY_BUCKETS);
      for (let j = 0; j <= h / pitch; j += 1) {
        const y = j * pitch;
        const dy = y - cy;
        const absDy = abs(dy);
        const xOffset = (j & 1) * pitch * 0.5;
        for (let i = -1; i <= w / pitch; i += 1) {
          const x = i * pitch + xOffset;
          const dx = x - cx;
          const hexDist = max(abs(dx) * 0.866 + absDy * 0.5, absDy);
          const v = pow(0.5 + 0.5 * cos(hexDist * 0.046 - u * 2), 2);
          const rad = 2.1 + v * 2.1 + 1.2 * k * b;
          const alpha = clamp01(0.16 + 0.55 * v + b * k * 0.3);
          push3(PRIMARY_BUCKETS[bucketIndex(alpha)]!, x, y, rad, alpha);
        }
      }
      flushCircleBuckets(ctx, PRIMARY_BUCKETS, ink, "fill");
      break;
    }

    case "halftone": {
      const pitch = 10;
      resetBuckets(PRIMARY_BUCKETS);
      for (let j = 0; j <= h / pitch; j += 1) {
        const y = j * pitch;
        const xOffset = (j & 1) * pitch * 0.5;
        for (let i = -1; i <= w / pitch; i += 1) {
          const x = i * pitch + xOffset;
          const v =
            0.5 +
            0.25 * sin(x * 0.018 + y * 0.023 - u) +
            0.25 * cos(y * 0.024 - x * 0.037 + u * 0.84);
          const rad = 1 + v * 2.9 + 1.2 * k * b;
          const alpha = clamp01(0.16 + 0.55 * v + b * k * 0.3);
          push3(PRIMARY_BUCKETS[bucketIndex(alpha)]!, x, y, rad, alpha);
        }
      }
      flushCircleBuckets(ctx, PRIMARY_BUCKETS, ink, "fill");
      break;
    }

    default:
      assertNever(materialId);
  }

  ctx.globalAlpha = 1;
}
