import type { MaterialId, MaterialSpec } from "./types";

/**
 * 20 independent static surface texture specifications.
 * Reference attribution: color/material themes inspired by @heydamir (20 textured gradients),
 * independently synthesized as deterministic static SVG tile plates.
 */
export const MATERIAL_SPECS: readonly MaterialSpec[] = Object.freeze([
  { id: "hatching", seed: 1, name: "斜排线", englishName: "hatching", paramText: "周期 11 px", tileSize: 132, category: "lines", densityFactor: 0.9, reactiveTip: "低频推动斜线间的光带，高频点亮线尖。" },
  { id: "flow-lines", seed: 2, name: "流线", englishName: "flow lines", paramText: "间距 12 px", tileSize: 144, category: "lines", densityFactor: 0.9, reactiveTip: "中频牵引曲线，低音把流线推向两侧。" },
  { id: "film-grain", seed: 3, name: "胶片颗粒", englishName: "film grain", paramText: "明度幅度 5%", tileSize: 128, category: "grain", densityFactor: 0.65, reactiveTip: "高频唤醒细小银盐颗粒，低音改变颗粒明暗。" },
  { id: "digits", seed: 4, name: "数字阵列", englishName: "digits", paramText: "单元 16 px", tileSize: 160, category: "glyph", densityFactor: 0.55, reactiveTip: "中高频刷新数字，低频推动纵向读数。" },
  { id: "ring-halftone", seed: 5, name: "环形网点", englishName: "ring halftone", paramText: "单元 13 px", tileSize: 156, category: "screen", densityFactor: 0.85, reactiveTip: "低音从圆心向四周扩散，圆环随拍点张开。" },
  { id: "engraving", seed: 6, name: "雕版线", englishName: "engraving", paramText: "3 层，间距 9 px", tileSize: 144, category: "lines", densityFactor: 0.78, reactiveTip: "高低频分别照亮两组交错的刻线。" },
  { id: "triangle-dots", seed: 7, name: "三角点阵", englishName: "triangle dots", paramText: "单元 18 px", tileSize: 144, category: "screen", densityFactor: 0.85, reactiveTip: "鼓点翻转三角形，高频沿对角线传递。" },
  { id: "led-matrix", seed: 8, name: "发光点阵", englishName: "LED matrix", paramText: "节距 13 px", tileSize: 156, category: "screen", densityFactor: 0.8, reactiveTip: "低频点亮灯阵，中高频控制光晕的宽度。" },
  { id: "hex-dots", seed: 9, name: "六角点阵", englishName: "hex dots", paramText: "节距 13 px", tileSize: 156, category: "screen", densityFactor: 0.85, reactiveTip: "鼓点沿六个方向传递，逐圈点亮蜂巢。" },
  { id: "fluted-glass", seed: 10, name: "长虹玻璃", englishName: "fluted glass", paramText: "棱宽 14 px", tileSize: 140, category: "glass", densityFactor: 0.9, reactiveTip: "中频移动玻璃的折光，低音拓宽高光。" },
  { id: "wave-lines", seed: 11, name: "波浪线", englishName: "wave lines", paramText: "节距 14 px", tileSize: 168, category: "lines", densityFactor: 1.0, reactiveTip: "低音抬起波峰，中高频在波面上叠出细纹。" },
  { id: "contour-bands", seed: 12, name: "等高色带", englishName: "contour bands", paramText: "明度步长 5.5%", tileSize: 170, category: "glass", densityFactor: 0.65, reactiveTip: "中低频带动色带起伏，高频勾亮边缘。" },
  { id: "ascii", seed: 13, name: "字符网", englishName: "ascii", paramText: "字符序列 .:-=+*#%@", tileSize: 168, category: "glyph", densityFactor: 0.55, reactiveTip: "中频改变字符密度，高频扫出更亮的字形。" },
  { id: "braille", seed: 14, name: "盲文点阵", englishName: "braille", paramText: "点距 7 px", tileSize: 168, category: "screen", densityFactor: 0.82, reactiveTip: "高频触发点位切换，中频推动成组的点阵。" },
  { id: "mezzotint", seed: 15, name: "美柔汀", englishName: "mezzotint", paramText: "颗粒 4 px", tileSize: 128, category: "grain", densityFactor: 0.72, reactiveTip: "中频推动浓淡变化，低音加深颗粒阴影。" },
  { id: "diamond-dots", seed: 16, name: "菱形点阵", englishName: "diamond dots", paramText: "单元 13 px", tileSize: 156, category: "screen", densityFactor: 0.85, reactiveTip: "低音把菱形撑开，亮度沿斜向交错传播。" },
  { id: "bayer-dither", seed: 17, name: "有序抖色", englishName: "Bayer dither", paramText: "8×8 矩阵，单元 5 px", tileSize: 160, category: "grain", densityFactor: 0.75, reactiveTip: "低频调制明暗阈值，中频带动有序色阶。" },
  { id: "pixel-dither", seed: 18, name: "像素抖色", englishName: "pixel dither", paramText: "单元 10 px", tileSize: 160, category: "grain", densityFactor: 0.72, reactiveTip: "低音推动像素起伏，高频点亮零散像素。" },
  { id: "crt-scanlines", seed: 19, name: "显像管扫描线", englishName: "CRT scanlines", paramText: "三色组 18 px", tileSize: 144, category: "glyph", densityFactor: 0.52, reactiveTip: "低频增亮扫描带，高频带动三色余辉。" },
  { id: "halftone", seed: 20, name: "半调网屏", englishName: "halftone", paramText: "网距 14 px，45°", tileSize: 140, category: "screen", densityFactor: 0.82, reactiveTip: "低音放大网点，形成层叠的印刷光影。" },
]);

export const MATERIAL_SOURCE_ATTRIBUTION = "色卡灵感参考 @heydamir · 20 textured gradients，纹理为本地静态矢量重建";

const MATERIAL_BY_ID = new Map<string, MaterialSpec>(
  MATERIAL_SPECS.map((spec) => [spec.id, spec]),
);

export function isValidMaterialId(value: unknown): value is MaterialId {
  return typeof value === "string" && MATERIAL_BY_ID.has(value);
}

export function getMaterialById(id: string | null | undefined): MaterialSpec {
  if (id && MATERIAL_BY_ID.has(id)) {
    return MATERIAL_BY_ID.get(id)!;
  }
  return MATERIAL_BY_ID.get("wave-lines")!;
}

export function findMaterialById(id: string | null | undefined): MaterialSpec | undefined {
  return id ? MATERIAL_BY_ID.get(id) : undefined;
}

function createPrng(initialSeed: number): () => number {
  let seed = initialSeed >>> 0;
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function buildMaterialSvg(spec: MaterialSpec, tone: "light" | "dark"): string {
  const n = spec.tileSize;
  const rand = createPrng(7919 * spec.seed);
  const fg = tone === "light" ? "#161a1d" : "#ffffff";
  const alt = tone === "light" ? "#f5f4ef" : "#131410";
  const parts: string[] = [];

  switch (spec.id) {
    case "hatching": {
      const step = 11;
      for (let i = -n; i <= n * 2; i += step) {
        parts.push(`<line x1="${i}" y1="0" x2="${i - n}" y2="${n}" stroke="${fg}" stroke-width="1"/>`);
      }
      break;
    }
    case "engraving": {
      const step = 9;
      for (let i = -n; i <= n * 2; i += step) {
        parts.push(`<line x1="${i}" y1="0" x2="${i - n}" y2="${n}" stroke="${fg}" stroke-width="1"/>`);
        parts.push(`<line x1="${i}" y1="0" x2="${i + n}" y2="${n}" stroke="${fg}" stroke-width="0.9" opacity="0.48"/>`);
        if (i >= 0 && i <= n) {
          parts.push(`<line x1="0" y1="${i}" x2="${n}" y2="${i}" stroke="${fg}" stroke-width="0.8" opacity="0.42"/>`);
        }
      }
      break;
    }
    case "flow-lines":
    case "wave-lines":
    case "contour-bands": {
      const step = spec.id === "flow-lines" ? 12 : spec.id === "wave-lines" ? 14 : 17;
      const strokeWidth = spec.id === "contour-bands" ? 6 : spec.id === "wave-lines" ? 1.5 : 1;
      const samples = 24;
      for (let j = -2; j <= n / step + 2; j += 1) {
        const coords: string[] = [];
        for (let k = 0; k <= samples; k += 1) {
          const x = (k / samples) * n;
          const p = (k / samples) * Math.PI * 2;
          const wave =
            spec.id === "wave-lines"
              ? 3 * Math.sin(2 * p) + 1.3 * Math.cos(4 * p)
              : spec.id === "flow-lines"
                ? 12 * Math.sin(p + (j * Math.PI) / 6) + 4 * Math.cos(2 * p)
                : 11 * Math.cos(p) + 8 * Math.sin(2 * p);
          const y = j * step + wave;
          coords.push(`${k === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`);
        }
        parts.push(`<path d="${coords.join(" ")}" fill="none" stroke="${fg}" stroke-width="${strokeWidth}"/>`);
      }
      break;
    }
    case "film-grain":
    case "mezzotint": {
      const size = spec.id === "film-grain" ? 1 : 3;
      const count = spec.id === "film-grain" ? 900 : 420;
      for (let i = 0; i < count; i += 1) {
        const alpha = (0.15 + rand() * 0.7).toFixed(2);
        const color = rand() > 0.48 ? fg : alt;
        const x = (rand() * n).toFixed(1);
        const y = (rand() * n).toFixed(1);
        parts.push(`<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="${color}" opacity="${alpha}"/>`);
      }
      break;
    }
    case "digits":
    case "ascii": {
      const pitch = spec.id === "digits" ? 16 : 14;
      const chars = spec.id === "digits" ? "0123456789" : ".:-=+*#%@";
      for (let y = 0; y < n; y += pitch) {
        for (let x = 0; x < n; x += pitch) {
          const ch = chars[Math.floor(rand() * chars.length)]!;
          const alpha = (0.45 + rand() * 0.55).toFixed(2);
          const escaped = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
          parts.push(
            `<text x="${x + 3}" y="${y + pitch - 3}" fill="${fg}" opacity="${alpha}" font-family="Consolas,monospace" font-weight="700" font-size="${pitch - 3}">${escaped}</text>`,
          );
        }
      }
      break;
    }
    case "ring-halftone": {
      for (let y = 0; y < n; y += 13) {
        for (let x = 0; x < n; x += 13) {
          parts.push(`<circle cx="${x + 6.5}" cy="${y + 6.5}" r="4.6" fill="none" stroke="${fg}" stroke-width="1"/>`);
        }
      }
      break;
    }
    case "triangle-dots": {
      for (let y = 0; y < n; y += 18) {
        for (let x = 0; x < n; x += 18) {
          parts.push(`<polygon points="${x + 9},${y + 3} ${x + 15},${y + 14} ${x + 3},${y + 14}" fill="${fg}"/>`);
        }
      }
      break;
    }
    case "led-matrix": {
      for (let y = 0; y < n; y += 13) {
        for (let x = 0; x < n; x += 13) {
          parts.push(`<circle cx="${x + 6.5}" cy="${y + 6.5}" r="5" fill="${fg}" opacity="0.28"/>`);
          parts.push(`<circle cx="${x + 6.5}" cy="${y + 6.5}" r="2.5" fill="${fg}"/>`);
        }
      }
      break;
    }
    case "hex-dots": {
      for (let j = 0; j * 13 < n; j += 1) {
        for (let i = -1; i * 13 <= n; i += 1) {
          const cx = i * 13 + 6 + 6.5 * (j % 2);
          const cy = j * 13 + 6;
          parts.push(`<circle cx="${cx}" cy="${cy}" r="3.5" fill="${fg}"/>`);
        }
      }
      break;
    }
    case "fluted-glass": {
      const gradId = `flute-${tone}`;
      parts.push(
        `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0">` +
          `<stop offset="0%" stop-color="${fg}" stop-opacity="0.9"/>` +
          `<stop offset="40%" stop-color="${fg}" stop-opacity="0.08"/>` +
          `<stop offset="92%" stop-color="${alt}" stop-opacity="0.54"/>` +
          `<stop offset="100%" stop-color="${fg}" stop-opacity="0.32"/>` +
          `</linearGradient></defs>`,
      );
      for (let x = 0; x < n; x += 14) {
        parts.push(`<rect x="${x}" y="0" width="14" height="${n}" fill="url(#${gradId})"/>`);
      }
      break;
    }
    case "braille": {
      for (let y = 0; y < n; y += 28) {
        for (let x = 0; x < n; x += 21) {
          for (let i = 0; i < 6; i += 1) {
            if (rand() > 0.28) {
              const cx = x + 4 + 7 * (i % 2);
              const cy = y + 4 + 7 * Math.floor(i / 2);
              parts.push(`<circle cx="${cx}" cy="${cy}" r="1.8" fill="${fg}"/>`);
            }
          }
        }
      }
      break;
    }
    case "diamond-dots": {
      for (let y = 0; y < n; y += 13) {
        for (let x = 0; x < n; x += 13) {
          const cx = x + 6;
          const cy = y + 6;
          parts.push(`<rect x="${cx - 3}" y="${cy - 3}" width="6" height="6" fill="${fg}" transform="rotate(45 ${cx} ${cy})"/>`);
        }
      }
      break;
    }
    case "bayer-dither":
    case "pixel-dither": {
      const w = spec.id === "bayer-dither" ? 5 : 10;
      const cells = Math.floor(n / w);
      for (let b = 0; b < cells; b += 1) {
        for (let a = 0; a < cells; a += 1) {
          let d = 0;
          for (let bit = 0; bit < 3; bit += 1) {
            const rowBit = (b >> bit) & 1;
            const colBit = (a >> bit) & 1;
            const stepVal = rowBit === 0 ? (colBit === 0 ? 0 : 2) : (colBit === 0 ? 3 : 1);
            d = d * 4 + stepVal;
          }
          const alpha = (spec.id === "bayer-dither" ? d / 64 : rand()).toFixed(2);
          parts.push(`<rect x="${a * w}" y="${b * w}" width="${w}" height="${w}" fill="${fg}" opacity="${alpha}"/>`);
        }
      }
      break;
    }
    case "crt-scanlines": {
      const triad = tone === "light" ? ["#c44c40", "#2f8c6d", "#3c70b2"] : ["#ff9988", "#95ffdd", "#94caff"];
      for (let y = 0; y < n; y += 6) {
        for (let x = 0; x < n; x += 18) {
          triad.forEach((color, idx) => {
            parts.push(`<rect x="${x + idx * 6}" y="${y}" width="4.5" height="4" fill="${color}"/>`);
          });
        }
      }
      break;
    }
    case "halftone": {
      for (let y = 0; y < n; y += 14) {
        for (let x = 0; x < n; x += 14) {
          parts.push(`<circle cx="${x}" cy="${y}" r="3.8" fill="${fg}"/>`);
          parts.push(`<circle cx="${x + 7}" cy="${y + 7}" r="3.8" fill="${fg}"/>`);
        }
      }
      break;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">${parts.join("")}</svg>`;
}

const tileBackgroundCache = new Map<string, string>();

/**
 * Lazily synthesizes and caches a deterministic static SVG data-URI tile for a single material & tone.
 * Never allocates timers, rAF loops, or all 20 plates upfront.
 */
export function getMaterialTileBackground(materialId: MaterialId, tone: "light" | "dark"): string {
  const key = `${materialId}:${tone}`;
  const cached = tileBackgroundCache.get(key);
  if (cached) return cached;

  const spec = getMaterialById(materialId);
  const svg = buildMaterialSvg(spec, tone);
  const encoded = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}") 0 0 / ${spec.tileSize}px ${spec.tileSize}px repeat`;
  tileBackgroundCache.set(key, encoded);
  return encoded;
}

export function clearMaterialTileCache(): void {
  tileBackgroundCache.clear();
}
