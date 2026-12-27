import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { SystemFontFamily, SystemFontsResult } from "../../backend/systemFontsAdapter";
import { Icon } from "../../components/Icon";
import { ensureCustomFontLoaded } from "./customFontLoader";
import { buildLyricFontStack, findFontEntry, searchSystemFonts } from "./lyricFonts";

const ROW_HEIGHT = 54;
const OVERSCAN_ROWS = 3;
const FALLBACK_VIEWPORT_HEIGHT = 290;
const SPECIMEN_TEXT = "微风与潮汐 · Lyric 01";

interface PickerRow {
  readonly key: string;
  readonly family: string | null;
  readonly title: string;
  readonly subtitle: string;
  readonly fontEntry: SystemFontFamily | null;
  readonly isDefault: boolean;
}

export interface LyricFontPickerProps {
  readonly id: string;
  readonly label: string;
  readonly value: string | null;
  readonly defaultLabel: string;
  readonly fonts: readonly SystemFontFamily[];
  readonly loading: boolean;
  readonly fontsSource: SystemFontsResult["source"];
  readonly missingFamily?: string | null;
  readonly disabled?: boolean;
  readonly installing?: boolean;
  readonly onChange: (family: string | null) => void;
  readonly onPreview?: (family: string | null | undefined) => void;
  readonly onRefresh?: () => void;
  readonly onInstallFonts?: () => void;
  readonly onDeleteFont?: (font: SystemFontFamily) => void;
  readonly onOpenChange?: (open: boolean) => void;
  readonly closeSignal?: number;
}

interface PopoverGeometry {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly listMaxHeight: number;
}

function computePopoverGeometry(trigger: HTMLElement): PopoverGeometry {
  const rect = trigger.getBoundingClientRect();
  const inspector = trigger.closest<HTMLElement>(".color-lab__inspector");
  const topbar = document.querySelector<HTMLElement>(".color-lab__topbar");
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const topMin = Math.max(10, (topbar?.getBoundingClientRect().bottom ?? 0) + 8);
  const bottomMax = vh - 12;

  const inspectorRect = inspector?.getBoundingClientRect();
  const preferredWidth = inspectorRect ? Math.min(336, Math.max(268, inspectorRect.width)) : Math.min(336, Math.max(268, rect.width));
  const width = Math.min(preferredWidth, Math.max(240, vw - 24));
  const rightEdge = inspectorRect ? inspectorRect.right : rect.right;
  const left = Math.max(12, Math.min(rightEdge - width, vw - width - 12));

  // Header + search (~56px) + footer (~32px) + borders
  const chromeHeight = 96;
  const maxUsableHeight = Math.max(180, bottomMax - topMin);
  const clampedRectTop = Math.max(topMin, Math.min(rect.top, bottomMax));
  const clampedRectBottom = Math.max(topMin, Math.min(rect.bottom, bottomMax));
  const spaceBelow = bottomMax - clampedRectBottom - 6;
  const spaceAbove = clampedRectTop - topMin - 6;
  const openBelow = spaceBelow >= 290 || spaceBelow >= spaceAbove;
  const availHeight = Math.max(180, Math.min(maxUsableHeight, openBelow ? spaceBelow : spaceAbove));
  const maxPopoverHeight = Math.min(420, availHeight);
  const listMaxHeight = Math.max(84, maxPopoverHeight - chromeHeight);

  const rawTop = openBelow
    ? clampedRectBottom + 6
    : clampedRectTop - 6 - maxPopoverHeight;
  const top = Math.max(topMin, Math.min(rawTop, bottomMax - maxPopoverHeight));

  return { top, left, width, listMaxHeight };
}

function matchesDefaultRow(query: string, defaultLabel: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  return (
    defaultLabel.toLowerCase().includes(trimmed) ||
    "默认".includes(trimmed) ||
    "default".includes(trimmed)
  );
}

export function LyricFontPicker({
  id,
  label,
  value,
  defaultLabel,
  fonts,
  loading,
  fontsSource,
  missingFamily = null,
  disabled = false,
  installing = false,
  onChange,
  onPreview,
  onRefresh,
  onInstallFonts,
  onDeleteFont,
  onOpenChange,
  closeSignal = 0,
}: LyricFontPickerProps) {
  const uid = useId();
  const listboxId = `${uid}-listbox`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastCloseSignalRef = useRef(closeSignal);
  const wasOpenRef = useRef(false);
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);
  const [activeIndex, setActiveIndex] = useState(0);
  const [geometry, setGeometry] = useState<PopoverGeometry>({
    top: 120,
    left: 880,
    width: 300,
    listMaxHeight: FALLBACK_VIEWPORT_HEIGHT,
  });

  const selectedEntry = useMemo(() => findFontEntry(value, fonts), [value, fonts]);
  const triggerTitle = value ? (selectedEntry?.displayName ?? value) : defaultLabel;
  const triggerAlias =
    value && selectedEntry && selectedEntry.family.toLowerCase() !== selectedEntry.displayName.toLowerCase()
      ? selectedEntry.family
      : null;
  const triggerStyle: CSSProperties | undefined = value
    ? { fontFamily: buildLyricFontStack(value) }
    : undefined;

  const filteredFonts = useMemo(() => searchSystemFonts(fonts, query), [fonts, query]);

  const rows = useMemo<readonly PickerRow[]>(() => {
    const result: PickerRow[] = [];
    if (matchesDefaultRow(query, defaultLabel)) {
      result.push({
        key: "__default__",
        family: null,
        title: defaultLabel,
        subtitle: "保持原有歌词排版",
        fontEntry: null,
        isDefault: true,
      });
    }
    for (const font of filteredFonts) {
      const secondary =
        font.family.toLowerCase() !== font.displayName.toLowerCase()
          ? font.family
          : (font.aliases[0] ?? "");
      result.push({
        key: font.family.toLowerCase(),
        family: font.family,
        title: font.displayName,
        subtitle: secondary,
        fontEntry: font,
        isDefault: false,
      });
    }
    return result;
  }, [filteredFonts, query, defaultLabel]);

  const closePopover = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false);
      setQuery("");
      setScrollTop(0);
      onPreviewRef.current?.(undefined);
      if (restoreFocus) {
        queueMicrotask(() => triggerRef.current?.focus());
      }
    },
    [],
  );

  // Notify parent when open state changes (for Escape priority handling).
  useEffect(() => {
    if (wasOpenRef.current !== open) {
      wasOpenRef.current = open;
      onOpenChangeRef.current?.(open);
    }
  }, [open]);

  // Clear preview and notify closed ONLY on true unmount.
  useEffect(() => {
    return () => {
      onPreviewRef.current?.(undefined);
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        onOpenChangeRef.current?.(false);
      }
    };
  }, []);

  // Respond to parent Escape / full-size close signal.
  useEffect(() => {
    if (closeSignal === lastCloseSignalRef.current) return;
    lastCloseSignalRef.current = closeSignal;
    if (open) {
      closePopover(true);
    }
  }, [closeSignal, open, closePopover]);

  const updateGeometry = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const next = computePopoverGeometry(trigger);
    setGeometry(next);
    setViewportHeight(next.listMaxHeight);
  }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updateGeometry();
    const onResize = () => updateGeometry();
    const inspectorScroll = triggerRef.current?.closest<HTMLElement>(".color-lab__inspector-scroll");
    window.addEventListener("resize", onResize);
    inspectorScroll?.addEventListener("scroll", onResize, { passive: true });
    return () => {
      window.removeEventListener("resize", onResize);
      inspectorScroll?.removeEventListener("scroll", onResize);
    };
  }, [open, updateGeometry]);

  // Focus search input and jump scroll to current selection on open.
  useEffect(() => {
    if (!open) return;
    const targetIdx = rows.findIndex((row) =>
      value === null
        ? row.isDefault
        : row.family !== null && row.family.toLowerCase() === value.toLowerCase(),
    );
    const initialIdx = targetIdx >= 0 ? targetIdx : 0;
    setActiveIndex(initialIdx);
    const initialScroll = Math.max(0, (initialIdx - 1) * ROW_HEIGHT);
    setScrollTop(initialScroll);
    if (listRef.current) {
      listRef.current.scrollTop = initialScroll;
    }
    searchInputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Clamp activeIndex whenever rows filter changes.
  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => (rows.length === 0 ? 0 : Math.min(prev, rows.length - 1)));
  }, [open, rows.length]);

  // Dismiss on outside pointerdown.
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      closePopover(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, closePopover]);

  const ensureIndexVisible = useCallback((idx: number) => {
    const list = listRef.current;
    const viewH = list && list.clientHeight > 0 ? list.clientHeight : viewportHeight;
    const top = idx * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (list) {
      if (top < list.scrollTop) {
        list.scrollTop = top;
        setScrollTop(top);
      } else if (bottom > list.scrollTop + viewH) {
        const nextTop = Math.max(0, bottom - viewH);
        list.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    }
  }, [viewportHeight]);

  const handleSelectRow = useCallback(
    (row: PickerRow) => {
      onChange(row.family);
      closePopover(true);
    },
    [onChange, closePopover],
  );

  const handlePopoverKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        return;
      }
      if (rows.length === 0) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = Math.min(rows.length - 1, activeIndex + 1);
        setActiveIndex(next);
        ensureIndexVisible(next);
        onPreview?.(rows[next]?.family ?? undefined);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        const next = Math.max(0, activeIndex - 1);
        setActiveIndex(next);
        ensureIndexVisible(next);
        onPreview?.(rows[next]?.family ?? undefined);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        setActiveIndex(0);
        ensureIndexVisible(0);
        onPreview?.(rows[0]?.family ?? undefined);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        const last = rows.length - 1;
        setActiveIndex(last);
        ensureIndexVisible(last);
        onPreview?.(rows[last]?.family ?? undefined);
        return;
      }
      if (event.key === "Enter") {
        const row = rows[activeIndex];
        if (row) {
          event.preventDefault();
          handleSelectRow(row);
        }
      }
    },
    [activeIndex, rows, closePopover, ensureIndexVisible, handleSelectRow, onPreview],
  );

  const effectiveViewH =
    listRef.current && listRef.current.clientHeight > 0 ? listRef.current.clientHeight : viewportHeight;
  const totalHeight = rows.length * ROW_HEIGHT;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const endIdx = Math.min(
    rows.length,
    Math.ceil((scrollTop + effectiveViewH) / ROW_HEIGHT) + OVERSCAN_ROWS,
  );
  const visibleRows = rows.slice(startIdx, endIdx);
  const topPad = startIdx * ROW_HEIGHT;
  const bottomPad = Math.max(0, totalHeight - endIdx * ROW_HEIGHT);
  const importedCount = useMemo(
    () => fonts.filter((font) => font.source === "imported").length,
    [fonts],
  );
  const visibleImportedKeys = useMemo(
    () =>
      visibleRows
        .map((row) => row.fontEntry?.customId)
        .filter((id): id is string => Boolean(id))
        .join(","),
    [visibleRows],
  );

  // Lazily load FontFace bytes only for visible imported rows so long lists stay fast.
  useEffect(() => {
    if (!open || !visibleImportedKeys) return;
    const idSet = new Set(visibleImportedKeys.split(","));
    for (const font of fonts) {
      if (font.customId && idSet.has(font.customId)) {
        void ensureCustomFontLoaded(font, fonts);
      }
    }
  }, [open, visibleImportedKeys, fonts]);

  const sourceHint =
    fontsSource === "native"
      ? "本机已安装"
      : fontsSource === "error"
        ? "读取失败·预设"
        : "预设字体";

  const portalHost =
    typeof document !== "undefined"
      ? (document.getElementById("color-lab-editor") ?? document.body)
      : null;

  return (
    <div className="color-lab-font-picker">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className="color-lab-font-trigger"
        disabled={disabled}
        aria-label={`${label}字体：${triggerTitle}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        data-missing={missingFamily ? "true" : undefined}
        onClick={() => {
          if (open) closePopover(true);
          else setOpen(true);
        }}
      >
        <span className="color-lab-font-trigger__main">
          <span className="color-lab-font-trigger__name" style={triggerStyle}>
            {triggerTitle}
          </span>
          {missingFamily ? (
            <span className="color-lab-font-trigger__badge color-lab-font-trigger__badge--warn">未安装</span>
          ) : triggerAlias ? (
            <span className="color-lab-font-trigger__alias">{triggerAlias}</span>
          ) : null}
        </span>
        <span className="color-lab-font-trigger__chevron" data-open={open ? "true" : undefined} aria-hidden="true">
          <Icon name="down" size={14} />
        </span>
      </button>

      {open && portalHost
        ? createPortal(
            <div
              ref={popoverRef}
              className="color-lab-font-popover"
              role="dialog"
              aria-label={`选择${label}字体`}
              style={{
                top: `${Math.round(geometry.top)}px`,
                left: `${Math.round(geometry.left)}px`,
                width: `${Math.round(geometry.width)}px`,
                maxHeight: `${Math.round(geometry.listMaxHeight + 96)}px`,
              }}
              onKeyDown={handlePopoverKeyDown}
            >
              <div className="color-lab-font-popover__search">
                <Icon name="search" size={14} />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={query}
                  placeholder="搜索中英文字体名…"
                  aria-label={`搜索${label}字体`}
                  aria-controls={listboxId}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                    setScrollTop(0);
                    if (listRef.current) listRef.current.scrollTop = 0;
                  }}
                />
                {query ? (
                  <button
                    type="button"
                    className="color-lab-font-popover__clear"
                    aria-label="清空搜索"
                    onClick={() => {
                      setQuery("");
                      setActiveIndex(0);
                      setScrollTop(0);
                      if (listRef.current) listRef.current.scrollTop = 0;
                      searchInputRef.current?.focus();
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </div>

              <div
                ref={listRef}
                id={listboxId}
                role="listbox"
                aria-label={`${label}字体列表`}
                aria-activedescendant={rows[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined}
                className="color-lab-font-popover__list"
                style={{ maxHeight: `${Math.round(geometry.listMaxHeight)}px` }}
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
                onPointerLeave={() => onPreview?.(undefined)}
              >
                {loading ? (
                  <div className="color-lab-font-popover__empty">正在扫描本机字体…</div>
                ) : rows.length === 0 ? (
                  <div className="color-lab-font-popover__empty">未找到匹配字体</div>
                ) : (
                  <div style={{ paddingTop: `${topPad}px`, paddingBottom: `${bottomPad}px` }}>
                    {visibleRows.map((row, offset) => {
                      const idx = startIdx + offset;
                      const isSelected = row.isDefault
                        ? value === null
                        : value !== null &&
                          row.family !== null &&
                          row.family.toLowerCase() === value.toLowerCase();
                      const isActive = idx === activeIndex;
                      const isImported = row.fontEntry?.source === "imported";
                      return (
                        <div
                          key={row.key}
                          className="color-lab-font-option-row"
                          data-selected={isSelected ? "true" : undefined}
                          data-active={isActive ? "true" : undefined}
                          style={{ height: `${ROW_HEIGHT}px` }}
                          onPointerEnter={() => {
                            setActiveIndex(idx);
                            if (row.fontEntry?.customId) {
                              void ensureCustomFontLoaded(row.fontEntry, fonts);
                            }
                            onPreview?.(row.family);
                          }}
                        >
                          <button
                            id={`${listboxId}-opt-${idx}`}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            data-active={isActive ? "true" : undefined}
                            className="color-lab-font-option"
                            onClick={() => handleSelectRow(row)}
                          >
                            <div className="color-lab-font-option__top">
                              <span className="color-lab-font-option__name">{row.title}</span>
                              {isImported ? (
                                <span className="color-lab-font-option__tag">自装</span>
                              ) : null}
                              {row.subtitle && !row.isDefault ? (
                                <span className="color-lab-font-option__sub">{row.subtitle}</span>
                              ) : null}
                              {isSelected ? (
                                <span className="color-lab-font-option__check" aria-hidden="true">
                                  <Icon name="check" size={13} />
                                </span>
                              ) : null}
                            </div>
                            {row.isDefault ? (
                              <div className="color-lab-font-option__default-desc">{row.subtitle}</div>
                            ) : (
                              <div
                                className="color-lab-font-option__specimen"
                                style={{ fontFamily: buildLyricFontStack(row.family!) }}
                              >
                                {SPECIMEN_TEXT}
                              </div>
                            )}
                          </button>
                          {isImported && onDeleteFont && row.fontEntry ? (
                            <button
                              type="button"
                              className="color-lab-font-option__delete"
                              aria-label={`移除字体 ${row.title}`}
                              title="移除此自定义字体"
                              onClick={(event) => {
                                event.stopPropagation();
                                onDeleteFont(row.fontEntry!);
                              }}
                            >
                              <Icon name="trash" size={12} />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="color-lab-font-popover__foot">
                <span>
                  {query.trim()
                    ? `匹配 ${filteredFonts.length} / ${fonts.length}`
                    : `共 ${fonts.length} 款`}
                  {importedCount > 0 ? `（含 ${importedCount} 自装）` : ""}
                  {" · "}
                  {sourceHint}
                </span>
                <div className="color-lab-font-popover__foot-actions">
                  {onInstallFonts ? (
                    <button
                      type="button"
                      className="color-lab-font-popover__refresh"
                      disabled={loading || installing}
                      onClick={() => {
                        closePopover(false);
                        onInstallFonts();
                      }}
                    >
                      <span>{installing ? "安装中…" : "安装字体"}</span>
                    </button>
                  ) : null}
                  {onRefresh ? (
                    <button
                      type="button"
                      className="color-lab-font-popover__refresh"
                      disabled={loading}
                      onClick={onRefresh}
                    >
                      <Icon name="refresh" size={12} />
                      <span>重新扫描</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </div>,
            portalHost,
          )
        : null}
    </div>
  );
}
