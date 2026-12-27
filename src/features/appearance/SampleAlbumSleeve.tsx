import { memo, useId, useMemo } from "react";
import type { ColorLabSampleAlbum } from "./colorLabSamples";
import { mixHex } from "./colorMath";

function createSeededRandom(initialSeed: number): () => number {
  let seed = initialSeed >>> 0;
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export interface SampleAlbumSleeveProps {
  readonly album: ColorLabSampleAlbum;
  readonly compact?: boolean;
  readonly className?: string;
}

/**
 * Deterministic SVG sample album sleeve adapted from the design mockup.
 * Renders cleanly without any network image, canvas, or runtime animation.
 */
export const SampleAlbumSleeve = memo(function SampleAlbumSleeve({
  album,
  compact = false,
  className,
}: SampleAlbumSleeveProps) {
  const uid = useId().replaceAll(":", "");
  const skyId = `cl-sky-${uid}`;
  const paperId = `cl-paper-${uid}`;

  const artwork = useMemo(() => {
    const { index, primaryHex, accentHex } = album;
    const deep = mixHex(primaryHex, "#030A15", 0.68);
    const pale = mixHex(accentHex, "#FFF7DD", 0.54);
    const mid = mixHex(primaryHex, accentHex, 0.30);
    const rand = createSeededRandom(9182 + index);
    const moonX = [274, 325, 148, 283, 198][index % 5]!;
    const moonY = [160, 210, 170, 135, 187][index % 5]!;

    const ridges: { d: string; fill: string }[] = [];
    for (let layer = 0; layer < 6; layer += 1) {
      let path = "M -3 430";
      for (let i = -3; i <= 425; i += 6) {
        const z = i * 0.011 + layer * 0.72 + index * 1.7;
        const y =
          203 +
          layer * 29 +
          Math.sin(z) * 35 +
          Math.cos(z * 1.6) * 13 +
          Math.cos(z * 4.9) * 5 +
          rand() * 4;
        path += ` L${i} ${y.toFixed(1)}`;
      }
      path += " L425 430Z";
      ridges.push({ d: path, fill: mixHex(mid, deep, layer / 5) });
    }

    const ripples: { x: number; y: number; w: number; sw: number; op: number }[] = [];
    const trees: { x: number; y: number }[] = [];
    const snowflakes: { cx: number; cy: number; r: number }[] = [];

    if (index === 2) {
      for (let i = 0; i < 62; i += 1) {
        trees.push({ x: i * 7, y: 294 + 28 * Math.sin(i / 7) + rand() * 27 });
      }
    } else if (index === 3) {
      for (let i = 0; i < 110; i += 1) {
        snowflakes.push({ cx: rand() * 420, cy: rand() * 420, r: rand() * 1.7 + 0.4 });
      }
    } else {
      for (let j = 0; j < 44; j += 1) {
        ripples.push({
          x: rand() * 440 - 20,
          y: 286 + rand() * 110,
          w: 12 + rand() * 86,
          sw: rand() * 1.2 + 0.3,
          op: rand() * 0.35 + 0.1,
        });
      }
    }

    return {
      deep,
      pale,
      moonX,
      moonY,
      ridges,
      ripples,
      trees,
      snowflakes,
      hasLinesAndPoles: index === 1 || index === 4,
    };
  }, [album]);

  const edition = `ML — 0${album.index + 1} / 05`;

  return (
    <div className={className ? `color-lab-sleeve ${className}` : "color-lab-sleeve"}>
      <svg
        viewBox="0 0 420 420"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label={`${album.title} 示例专辑封面`}
      >
        <defs>
          <linearGradient id={skyId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={artwork.pale} />
            <stop offset="57%" stopColor={album.accentHex} />
            <stop offset="100%" stopColor={album.primaryHex} />
          </linearGradient>
          <pattern id={paperId} width="4" height="4" patternUnits="userSpaceOnUse">
            <path stroke="#fff" opacity="0.16" d="M0 1H4M2 3h.5" />
          </pattern>
        </defs>
        <rect width="420" height="420" fill={`url(#${skyId})`} />
        <circle cx={artwork.moonX} cy={artwork.moonY} r="66" fill="#fff8df" opacity="0.93" />
        {artwork.ridges.map((ridge, i) => (
          <path key={i} d={ridge.d} fill={ridge.fill} />
        ))}
        {artwork.ripples.map((line, i) => (
          <path
            key={`r-${i}`}
            d={`M${line.x.toFixed(1)} ${line.y.toFixed(1)}h${line.w.toFixed(1)}`}
            stroke={artwork.pale}
            strokeWidth={line.sw.toFixed(2)}
            opacity={line.op.toFixed(2)}
          />
        ))}
        {artwork.trees.map((t, i) => (
          <path
            key={`t-${i}`}
            d={`M${t.x} ${t.y.toFixed(1)}l-9 70h18z`}
            fill={artwork.deep}
            opacity="0.6"
          />
        ))}
        {artwork.snowflakes.map((s, i) => (
          <circle
            key={`s-${i}`}
            cx={s.cx.toFixed(1)}
            cy={s.cy.toFixed(1)}
            r={s.r.toFixed(2)}
            fill="#ffffff"
            opacity="0.72"
          />
        ))}
        {artwork.hasLinesAndPoles ? (
          <g stroke={artwork.deep} fill="none" strokeWidth="2">
            <path d="M-3 196Q133 277 265 211T430 187M-3 208Q133 289 265 223T430 199" />
            <path strokeWidth="8" d="M115 351V217m-24 6h48M350 370V184m-19 6h38" />
          </g>
        ) : null}
        <rect width="420" height="420" fill={`url(#${paperId})`} />
        {!compact ? (
          <>
            <g fill={artwork.deep}>
              <text x="27" y="42" fontFamily="Consolas, monospace" fontSize="12" letterSpacing="2.5">
                {edition}
              </text>
              <text x="25" y="84" fontSize="29" fontFamily="Georgia, serif" letterSpacing="1.5">
                {album.subtitle}
              </text>
            </g>
            <text x="28" y="393" fontSize="14" letterSpacing="5.5" fill="#ffffff">
              {album.title}
            </text>
            <g fill="none" stroke="#ffffff" opacity="0.9">
              <circle cx="376" cy="386" r="14" />
              <circle cx="376" cy="386" r="10" />
              <circle cx="376" cy="386" r="6" />
            </g>
          </>
        ) : null}
      </svg>
    </div>
  );
});
