import { useLayoutEffect, useRef, type RefObject } from "react";
import { Tooltip } from "../../components/Tooltip";
import type { OnlineProviderId } from "../../contracts/providers";
import { ProviderIcon } from "../providers/ProviderIcon";
import "./catalog-source-switch.css";

const platformNames = { qqmusic: "QQ 音乐", netease: "网易云音乐", bilibili: "Bilibili" };

export const MUSIC_SOURCES = ["qqmusic", "netease"] as const;
export const ALL_SOURCES = [...MUSIC_SOURCES, "bilibili"] as const;

// LibraryWorkspace survives the change of provider pane. Keep only the pending
// user gesture there so passive account updates never move keyboard focus.
export type SourceGesture = { from: number; keyboard: boolean };

interface SwitchProps<T extends OnlineProviderId> {
  label: string;
  sources: readonly T[];
  value: T;
  onSelect: (id: T) => void;
  gesture: RefObject<SourceGesture | null>;
}

export function CatalogSourceSwitch<T extends OnlineProviderId>({
  label, sources, value, onSelect, gesture,
}: SwitchProps<T>) {
  const active = useRef<HTMLButtonElement>(null);
  const highlight = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const pending = gesture.current;
    if (!pending) return;
    gesture.current = null;
    if (pending.keyboard) active.current?.focus({ preventScroll: true });
    if (highlight.current?.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const delta = pending.from - (active.current?.offsetLeft ?? 0);
      highlight.current.animate(
        [{ transform: `translateX(${delta}px)` }, { transform: "translateX(0)" }],
        { duration: 180, easing: "ease-out" },
      );
    }
  }, [value, gesture]);

  return (
    <nav className="catalog-source-switch" aria-label={label}>
      {sources.map(id => {
        const selected = id === value;
        const name = platformNames[id];
        const button = (
          <button
            key={id}
            type="button"
            ref={selected ? active : undefined}
            aria-label={name}
            aria-pressed={selected}
            data-source={id}
            onClick={event => {
              if (!selected) gesture.current = { from: active.current?.offsetLeft ?? 0, keyboard: event.detail === 0 };
              onSelect(id);
            }}
          >
            {selected && <span className="catalog-source-switch__highlight" ref={highlight} />}
            <ProviderIcon source={id} colored={selected} />
            {selected && <span>{name}</span>}
          </button>
        );
        return selected ? button : <Tooltip key={id} content={name}>{button}</Tooltip>;
      })}
    </nav>
  );
}
