import { useLayoutEffect, useRef, type RefObject } from "react";
import { Tooltip } from "../../components/Tooltip";
import type { OnlineProviderId } from "../../contracts/providers";
import "./catalog-source-switch.css";

const platforms = {
  qqmusic: {
    name: "QQ 音乐",
    icon: <path fill="currentColor" fillRule="evenodd" d="M19.4 5.4A9.8 9.8 0 1 1 10.3 2.6c.2 1.9.9 3.7 1.7 5.3l1.6 3.5c-.8-.3-1.8-.2-2.8.1-2.6.8-4.2 2.9-3.6 4.8.6 1.9 3.3 2.5 5.7 1.5 2.4-.9 3.7-2.8 3-4.8l-1.8-5c1.7 1.1 4.2 1.7 4.5 4.2 1-1.8-.3-4-2.2-5.4-1.9-1.4-3.4-2.5-4.1-4.4a9.8 9.8 0 0 1 7.1 3Z"/>,
  },
  netease: {
    name: "网易云音乐",
    icon: <path d="M16.1 2.2c-3.2-.3-5.3 2-4.5 5.3l1.9 6.6c.5 1.8-.5 3.2-2.2 3.2-1.9.1-3.4-1.4-3.4-3.4 0-3.4 4.1-6.4 7.5-6.1 4.1.3 6.1 3.5 5.6 7-.6 4.1-4.9 7.1-9.8 6.6C5.8 20.9 2 16.5 2.8 11c.6-4 3.6-7.1 7.1-7.9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>,
  },
  bilibili: {
    name: "Bilibili",
    icon: <g stroke="currentColor" fill="none" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round"><rect x="2.1" y="6.6" width="19.8" height="14.2" rx="3.8"/><path d="m6.9 2.5 4 4m6.2-4-4 4M8.2 12v3.1m7.6-3.1v3.1"/></g>,
  },
};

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
        const { name, icon } = platforms[id];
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
            <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24">{icon}</svg>
            {selected && <span>{name}</span>}
          </button>
        );
        return selected ? button : <Tooltip key={id} content={name}>{button}</Tooltip>;
      })}
    </nav>
  );
}
