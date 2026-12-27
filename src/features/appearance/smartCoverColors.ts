import {
  oklabChroma,
  oklabToRgbGamutMapped,
  rgbToHex,
  rgbToOklab,
  type Oklab,
} from "./colorMath";
import type { RgbTuple } from "./types";

export interface SmartCoverColor {
  readonly rgb: RgbTuple;
  readonly coverage: number;
  readonly chroma: number;
  readonly salience: number;
}

interface Sample {
  readonly lab: Oklab;
  readonly chroma: number;
  readonly hue: number;
}

const HUE_BINS = 36;
const CHROMA_FLOOR = 0.018;
const MIN_CLUSTER_COVERAGE = 0.015;
const MAX_COLORS = 4;

function circularDistance(a: number, b: number): number {
  const difference = Math.abs(a - b) % 360;
  return Math.min(difference, 360 - difference);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Small, deterministic hue-mode accumulator for the existing 32x32 cover sample.
 * It records coherent color families, including pale paper tints, while ignoring
 * isolated neutral noise and keeping the native palette path untouched.
 */
export class SmartCoverColorAccumulator {
  private readonly samples: Sample[] = [];
  private readonly bins = new Float64Array(HUE_BINS);
  private opaqueCount = 0;

  add(r: number, g: number, b: number): void {
    const lab = rgbToOklab([r, g, b]);
    const chroma = oklabChroma(lab);
    const hue = (Math.atan2(lab.b, lab.a) * 180 / Math.PI + 360) % 360;
    this.samples.push({ lab, chroma, hue });
    this.opaqueCount += 1;
    if (chroma < CHROMA_FLOOR) return;

    const bin = Math.floor(hue / 360 * HUE_BINS) % HUE_BINS;
    // Lower chroma colors still contribute in proportion to area, but saturated
    // pixels receive a modest prominence lift so small logos do not take over.
    const weight = Math.sqrt(clamp(chroma / 0.12, 0.12, 1));
    this.bins[bin] = this.bins[bin]! + weight;
  }

  finish(): readonly SmartCoverColor[] {
    if (this.opaqueCount === 0) return [];

    const smoothed = Array.from({ length: HUE_BINS }, (_, index) => {
      const at = (offset: number) => this.bins[(index + offset + HUE_BINS) % HUE_BINS] ?? 0;
      return at(-2) * 0.18 + at(-1) * 0.62 + at(0) + at(1) * 0.62 + at(2) * 0.18;
    });
    const peaks = smoothed
      .map((score, index) => ({ score, hue: (index + 0.5) * 360 / HUE_BINS, index }))
      .filter(({ score, index }) => score > 0 && score >= smoothed[(index + HUE_BINS - 1) % HUE_BINS]!
        && score >= smoothed[(index + 1) % HUE_BINS]!)
      .sort((a, b) => b.score - a.score || a.index - b.index);
    if (peaks.length === 0) return [];

    const selected: typeof peaks = [];
    const minimumPeakScore = peaks[0]!.score * 0.075;
    for (const peak of peaks) {
      if (peak.score < minimumPeakScore) break;
      if (selected.some((chosen) => circularDistance(chosen.hue, peak.hue) < 52)) continue;
      selected.push(peak);
      if (selected.length >= MAX_COLORS) break;
    }

    const clusters = selected.map((peak) => ({
      peak,
      count: 0,
      weight: 0,
      L: 0,
      a: 0,
      b: 0,
      chroma: 0,
    }));

    for (const sample of this.samples) {
      if (sample.chroma < CHROMA_FLOOR) continue;
      let bestIndex = -1;
      let bestDistance = 43;
      for (let index = 0; index < clusters.length; index += 1) {
        const distance = circularDistance(sample.hue, clusters[index]!.peak.hue);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = index;
        }
      }
      if (bestIndex < 0) continue;

      const cluster = clusters[bestIndex]!;
      const weight = Math.sqrt(clamp(sample.chroma / 0.12, 0.12, 1));
      cluster.count += 1;
      cluster.weight += weight;
      cluster.L += sample.lab.L * weight;
      cluster.a += sample.lab.a * weight;
      cluster.b += sample.lab.b * weight;
      cluster.chroma += sample.chroma * weight;
    }

    return clusters
      .map((cluster) => {
        const coverage = cluster.count / this.opaqueCount;
        const weight = cluster.weight;
        const lab = {
          L: cluster.L / weight,
          a: cluster.a / weight,
          b: cluster.b / weight,
        };
        const chroma = cluster.chroma / weight;
        return {
          rgb: oklabToRgbGamutMapped(lab),
          coverage,
          chroma,
          salience: coverage * Math.sqrt(clamp(chroma / 0.12, 0.12, 1)),
        } satisfies SmartCoverColor;
      })
      .filter((color) => color.coverage >= MIN_CLUSTER_COVERAGE && color.chroma >= CHROMA_FLOOR)
      .sort((a, b) => b.salience - a.salience || b.coverage - a.coverage)
      .map((color) => ({ ...color, rgb: [...color.rgb] as RgbTuple }));
  }
}

export function dominantSmartCoverColor(colors: readonly SmartCoverColor[]): string | null {
  const color = colors[0];
  return color ? rgbToHex(color.rgb) : null;
}
