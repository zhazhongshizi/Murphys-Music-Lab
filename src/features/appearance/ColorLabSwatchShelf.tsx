import { memo, useMemo, useRef, type KeyboardEvent } from "react";
import { getMaterialById, getMaterialTileBackground } from "./materials";
import { APPEARANCE_PRESETS } from "./presets";
import type { Five, PresetId } from "./types";

export interface ColorLabSwatchShelfProps {
  readonly selectedId: PresetId | null;
  readonly smartMatchedId: PresetId | null;
  readonly hoveredId: PresetId | null;
  readonly frozenStops?: Five;
  readonly smartStatusNote?: string | null;
  readonly inert?: boolean;
  readonly onSelect: (id: PresetId) => void;
  readonly onHoverStart: (id: PresetId) => void;
  readonly onHoverEnd: (id: PresetId) => void;
  readonly onClearHover: () => void;
}

/**
 * Bottom 20-card textured gradient collection shelf (2×10 on wide desktop screens).
 * Hover previews temporarily without mutating draft or writing storage; click selects/pins.
 */
export const ColorLabSwatchShelf = memo(function ColorLabSwatchShelf({
  selectedId,
  smartMatchedId,
  hoveredId,
  frozenStops,
  smartStatusNote,
  inert = false,
  onSelect,
  onHoverStart,
  onHoverEnd,
  onClearHover,
}: ColorLabSwatchShelfProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Lazily synthesize static SVG swatch grain tiles once per mount (cached globally in materials.ts).
  const swatchPlates = useMemo(
    () =>
      APPEARANCE_PRESETS.map((preset) => ({
        preset,
        material: getMaterialById(preset.defaultMaterialId),
        grainBg: getMaterialTileBackground(preset.defaultMaterialId, "dark"),
      })),
    [],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const total = swatchPlates.length;
    let cols = 10;
    if (gridRef.current && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const template = window.getComputedStyle(gridRef.current).gridTemplateColumns.trim();
      if (template && template !== "none") {
        const parsed = template.split(/\s+/).filter(Boolean).length;
        if (parsed >= 1 && parsed <= total) cols = parsed;
      }
    }

    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % total;
    else if (event.key === "ArrowLeft") next = (index - 1 + total) % total;
    else if (event.key === "ArrowDown") next = Math.min(total - 1, index + cols);
    else if (event.key === "ArrowUp") next = Math.max(0, index - cols);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = total - 1;

    if (next !== null) {
      event.preventDefault();
      buttonRefs.current[next]?.focus();
    }
  };

  return (
    <section
      className="color-lab__shelf"
      aria-label="色卡收藏"
      aria-hidden={inert ? "true" : undefined}
      inert={inert || undefined}
      onPointerLeave={onClearHover}
      onMouseLeave={onClearHover}
    >
      <div className="color-lab__shelf-head">
        <div className="color-lab__shelf-title">
          <h2>色卡收藏</h2>
          <span>20 套数字唱片主题 · 悬停临时预览，点击切换自选</span>
        </div>
        {smartStatusNote ? (
          <span className="color-lab__shelf-smart-note">{smartStatusNote}</span>
        ) : null}
      </div>
      <div
        ref={gridRef}
        className="color-lab__shelf-grid"
        role="group"
        aria-label="20 张主题色卡"
      >
        {swatchPlates.map(({ preset, material, grainBg }, index) => {
          const isSelected = selectedId === preset.id;
          const isSmartMatched = smartMatchedId === preset.id;
          const isHovered = hoveredId === preset.id;
          const displayStops = isSelected && frozenStops ? frozenStops : preset.stops;
          const ariaLabel = `${preset.id}，${preset.name}，${material.name}${isSelected ? "，已选" : ""}${isSmartMatched ? "，当前智能匹配" : ""}`;

          return (
            <button
              key={preset.id}
              ref={(el) => {
                buttonRefs.current[index] = el;
              }}
              type="button"
              className="color-lab-card"
              aria-pressed={isSelected}
              aria-label={ariaLabel}
              data-preset-id={preset.id}
              data-smart-match={isSmartMatched ? "true" : undefined}
              data-hovered={isHovered ? "true" : undefined}
              title={`${preset.id} ${preset.name} · ${material.name}`}
              onClick={() => onSelect(preset.id)}
              onPointerEnter={() => onHoverStart(preset.id)}
              onMouseEnter={() => onHoverStart(preset.id)}
              onPointerLeave={() => onHoverEnd(preset.id)}
              onMouseLeave={() => onHoverEnd(preset.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              <span
                className="color-lab-card__strip"
                style={{
                  background: `linear-gradient(135deg, ${displayStops.join(", ")})`,
                }}
              >
                <span
                  aria-hidden="true"
                  className="color-lab-card__grain"
                  style={{ background: grainBg }}
                />
                {isSmartMatched ? (
                  <span className="color-lab-card__smart-badge" aria-hidden="true">
                    智能
                  </span>
                ) : null}
                {isSelected ? (
                  <span className="color-lab-card__check" aria-hidden="true">
                    ✓
                  </span>
                ) : null}
              </span>
              <span className="color-lab-card__meta">
                <strong>{preset.id}</strong>
                <span>{preset.name}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
});
