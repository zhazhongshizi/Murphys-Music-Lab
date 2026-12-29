import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { SourceBadge } from "../providers/SourceBadge";
import { PlayingBars } from "./PlayingBars";

import { Icon } from "../../components/Icon";
import { Tooltip } from "../../components/Tooltip";
import { AlbumArtwork } from "../stage/AlbumArtwork";
import {
  getCurrentTrack,
  playerActions,
  usePlayerSelector,
  type PlayerSnapshot,
} from "./playerStore";
import { useQueueDragReorder } from "./useQueueDragReorder";
import { SongArtistLinks } from "../artist/SongArtistLinks";
import { SavedQueues } from "../library/PersonalLibrary";
import { hasPlaybackTransport } from "../../backend/playbackTransport";
import { switchQueue } from "../../backend/personalAdapter";
import { nativeProviderVideoParts, ProviderAdapterError } from "../../backend/providersAdapter";
import type { Track } from "./fixtures";

const selectQueue = (snapshot: PlayerSnapshot) => snapshot.queue;
const selectNativeMode = (snapshot: PlayerSnapshot) => snapshot.nativeMode;
const selectGeneration = (snapshot: PlayerSnapshot) => snapshot.generation;

type ClearUndoState =
  | { phase: "arming"; baselineGeneration: number }
  | { phase: "ready"; clearedGeneration: number }
  | { phase: "restoring"; clearedGeneration: number }
  | { phase: "restored"; message: string }
  | { phase: "error"; message: string };

const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "summary",
  "[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(",");
const QUEUE_PAGE_SIZE = 30;

interface QueueDrawerProps {
  open: boolean;
  onClose: () => void;
  editable?: boolean;
  presentation?: "drawer" | "rhine-detail";
}

export function QueueDrawer({ open, onClose, editable = true, presentation = "drawer" }: QueueDrawerProps) {
  const queue = usePlayerSelector(selectQueue);
  const currentTrack = usePlayerSelector(getCurrentTrack);
  const nativeMode = usePlayerSelector(selectNativeMode);
  const generation = usePlayerSelector(selectGeneration);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [rhinePage, setRhinePage] = useState(1);
  const [rendered, setRendered] = useState(open);
  const [clearUndo, setClearUndo] = useState<ClearUndoState | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const queueListRef = useRef<HTMLOListElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const wasRhineOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const previousListViewRef = useRef({ page: 1, query: "" });
  const filteredQueue = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    return queue.map((track, index) => ({ track, index })).filter(({ track }) =>
      !query || `${track.title}\n${track.artist}\n${track.album}`.toLocaleLowerCase().includes(query));
  }, [queue, searchQuery]);
  const pageCount = Math.max(1, Math.ceil(filteredQueue.length / QUEUE_PAGE_SIZE));
  const currentPage = Math.min(rhinePage, pageCount);
  const [pageDraft, setPageDraft] = useState(() => String(currentPage));
  useEffect(() => {
    setPageDraft(String(currentPage));
  }, [currentPage]);
  function commitPageDraft(raw = pageDraft) {
    const trimmed = raw.trim();
    if (!trimmed) {
      setPageDraft(String(currentPage));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(currentPage));
      return;
    }
    const clamped = Math.max(1, Math.min(pageCount, parsed));
    setRhinePage(clamped);
    setPageDraft(String(clamped));
  }
  const pageOffset = (currentPage - 1) * QUEUE_PAGE_SIZE;
  const visibleQueue = useMemo(() => filteredQueue.slice(pageOffset, pageOffset + QUEUE_PAGE_SIZE), [filteredQueue, pageOffset]);
  const checkedVideoIds = useRef(new Set<string>());
  const confirmedMultipart = useRef(new WeakSet<Track>());
  useEffect(() => {
    if (!open) {
      checkedVideoIds.current.clear();
      return;
    }
    if (!nativeMode || !hasPlaybackTransport()) return;
    let cancelled = false;
    async function checkLegacyTitles() {
      for (const { track } of visibleQueue) {
        if (cancelled) return;
        const video = track.video;
        if (video?.partNumber !== 1 || track.title !== video.partTitle || track.title === video.title ||
            confirmedMultipart.current.has(track) || checkedVideoIds.current.has(track.id)) continue;
        checkedVideoIds.current.add(track.id);
        try {
          // The host reconciles the saved title only after checking the complete part count and CID.
          const page = await nativeProviderVideoParts(track.id.split(":")[2]!, 1, 1);
          if (page.hasMore && page.items[0]?.id === track.id) confirmedMultipart.current.add(track);
        } catch (error) {
          if (!(error instanceof ProviderAdapterError &&
              (error.upstreamCode === "media_unavailable" || error.upstreamCode === "entitlement_denied"))) return;
        }
      }
    }
    void checkLegacyTitles();
    return () => { cancelled = true; };
  }, [open, nativeMode, visibleQueue]);
  const dragItemIds = useMemo(() => visibleQueue.map(({ track }) => track.id), [visibleQueue]);
  const drag = useQueueDragReorder({
    disabled: !editable || queue.length < 2 || !!searchQuery.trim(),
    itemIds: dragItemIds,
    indexOffset: pageOffset,
    onMove: (trackId, targetIndex) => playerActions.moveTrackTo(
      trackId,
      Math.min(targetIndex + pageOffset, queue.length - 1),
    ),
    scrollContainerRef: dialogRef,
  });
  const dragTrack = drag.dragView
    ? queue.find((track) => track.id === drag.dragView?.trackId) ?? null
    : null;

  useEffect(() => {
    if (open) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      wasOpenRef.current = true;
      if (presentation === "drawer") closeButtonRef.current?.focus();
      else dialogRef.current?.focus();
      return;
    }

    if (wasOpenRef.current) {
      returnFocusRef.current?.focus();
      returnFocusRef.current = null;
      wasOpenRef.current = false;
    }
  }, [open, presentation]);

  useEffect(() => {
    if (!open) {
      wasRhineOpenRef.current = false;
      return;
    }
    if (wasRhineOpenRef.current) return;
    wasRhineOpenRef.current = true;
    if (searchQuery.trim()) return;
    const currentIndex = currentTrack
      ? queue.findIndex((track) => track.id === currentTrack.id)
      : -1;
    setRhinePage(currentIndex >= 0
      ? Math.floor(currentIndex / QUEUE_PAGE_SIZE) + 1
      : 1);
  }, [currentTrack?.id, open, presentation, queue, searchQuery]);

  useEffect(() => {
    setRhinePage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  useEffect(() => {
    const previous = previousListViewRef.current;
    if (
      open
      && (previous.page !== currentPage || previous.query !== searchQuery)
    ) {
      queueListRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    }
    previousListViewRef.current = { page: currentPage, query: searchQuery };
  }, [currentPage, open, presentation, searchQuery]);

  function onDialogKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key !== "Tab" || presentation !== "drawer") return;

    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [],
    ).filter((element) => !element.hidden && element.getAttribute("aria-hidden") !== "true"
      && (!element.closest("details:not([open])") || element.tagName === "SUMMARY"));
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) {
      event.preventDefault();
      dialogRef.current?.focus();
      return;
    }

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!clearUndo) return;
    if (!open || !nativeMode) {
      setClearUndo(null);
      return;
    }
    if (clearUndo.phase === "arming") {
      if (queue.length === 0) {
        setClearUndo({ phase: "ready", clearedGeneration: generation });
      } else if (generation !== clearUndo.baselineGeneration) {
        setClearUndo(null);
      }
      return;
    }
    if (clearUndo.phase === "ready" && (queue.length > 0 || generation !== clearUndo.clearedGeneration)) {
      setClearUndo(null);
    }
  }, [clearUndo, queue.length, generation, nativeMode, open]);

  useEffect(() => {
    if (!clearUndo) return;
    const timeoutMs = clearUndo.phase === "arming"
      ? 5000
      : clearUndo.phase === "ready"
        ? 8000
        : clearUndo.phase === "restored"
          ? 5000
          : null;
    if (timeoutMs === null) return;
    const timer = window.setTimeout(() => {
      setClearUndo(null);
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [clearUndo]);

  function handleClearQueue() {
    if (queue.length === 0) return;
    if (nativeMode) {
      setClearUndo({ phase: "arming", baselineGeneration: generation });
    } else {
      setClearUndo(null);
    }
    playerActions.clearQueue();
  }

  async function handleUndoClear() {
    if (clearUndo?.phase !== "ready") return;
    setClearUndo({ phase: "restoring", clearedGeneration: clearUndo.clearedGeneration });
    try {
      await switchQueue();
      if (mountedRef.current) {
        setClearUndo({ phase: "restored", message: "已恢复队列，点击播放继续" });
      }
    } catch {
      if (mountedRef.current) {
        setClearUndo({ phase: "error", message: "未能恢复队列，请检查本地存储或从已存队列切换。" });
      }
    }
  }

  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (presentation !== "drawer" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), 180);
    return () => window.clearTimeout(timer);
  }, [open, presentation, rendered]);

  const reducedMotion = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const closing = !open && rendered && presentation === "drawer" && !reducedMotion;
  if (!open && !closing) return null;

  const canDrag = editable && queue.length >= 2 && !searchQuery.trim();
  const clearUndoBanner = clearUndo && clearUndo.phase !== "arming" ? (
    <div
      className={clearUndo.phase === "error" ? "queue-drawer__undo queue-drawer__undo--error" : "queue-drawer__undo"}
      role="status"
    >
      {clearUndo.phase === "ready" || clearUndo.phase === "restoring" ? (
        <>
          <span>已清空播放队列</span>
          <button
            disabled={clearUndo.phase === "restoring"}
            onClick={() => void handleUndoClear()}
            type="button"
          >
            撤销
          </button>
          <button onClick={() => setClearUndo(null)} type="button">
            关闭
          </button>
        </>
      ) : (
        <>
          <span>{clearUndo.message}</span>
          <button onClick={() => setClearUndo(null)} type="button">
            关闭
          </button>
        </>
      )}
    </div>
  ) : null;

  const queueList = queue.length === 0 ? (
    <div className="queue-list__empty" role="status">
      <strong>播放队列为空</strong>
      <span>从歌曲或歌单中添加歌曲后会显示在这里。</span>
    </div>
  ) : visibleQueue.length === 0 ? (
    <p className="rhine-search-empty" role="status">播放队列中没有匹配的歌曲。</p>
  ) : (
    <ol className={presentation === "rhine-detail" ? "queue-list rhine-queue-list rhine-songs" : "queue-list"} ref={queueListRef}>
      {visibleQueue.map(({ track, index }, visibleIndex) => {
        const active = track.id === currentTrack?.id;
        const dragging = drag.dragView?.trackId === track.id;
        const indicatorBefore = drag.dragView?.indicatorTrackId === track.id
          && drag.dragView.indicatorEdge === "before";
        const indicatorAfter = drag.dragView?.indicatorTrackId === track.id
          && drag.dragView.indicatorEdge === "after";
        const itemClassName = [
          "queue-list__item",
          canDrag ? "queue-list__item--draggable" : "",
          active ? "queue-list__item--active" : "",
          dragging ? "queue-list__item--dragging" : "",
          indicatorBefore ? "queue-list__item--drop-before" : "",
          indicatorAfter ? "queue-list__item--drop-after" : "",
        ].filter(Boolean).join(" ");
        return (
          <li
            className={itemClassName}
            data-playing={active}
            data-queue-track-id={track.id}
            key={track.id}
            onClickCapture={drag.onClickCapture}
            onDragStart={(event) => event.preventDefault()}
            onPointerDown={(event) => drag.onPointerDown(
              event,
              track.id,
              track.title,
              visibleIndex,
            )}
          >
            {canDrag ? (
              <span aria-hidden="true" className="queue-list__drag-handle" data-queue-drag-handle="true">
                <Icon name="grip" size={14} />
              </span>
            ) : null}
            <AlbumArtwork compact track={track} />
            <div className="queue-list__info">
            <button
              aria-current={active ? "true" : undefined}
              className="queue-list__track"
              onClick={async () => {
                const started = await playerActions.playTrack(track.id);
                if (started && presentation === "rhine-detail") onClose();
              }}
              type="button"
            >
              <span className="queue-list__index">{active ? <PlayingBars /> : String(index + 1).padStart(2, "0")}</span>
              <span className="source-title">
                <strong>{track.title}</strong>
                <SourceBadge track={track} />
              </span>
            </button>
            <small><SongArtistLinks track={track} /> · {presentation === "rhine-detail" ? track.album || track.actualQuality : track.actualQuality}</small>
            </div>
            <div className="queue-list__actions" hidden={!editable}>
              <Tooltip content="上移">
                <button
                  aria-label={`上移《${track.title}》`}
                  className="mini-button queue-list__move"
                  disabled={index === 0}
                  onClick={() => playerActions.moveTrack(track.id, -1)}
                  type="button"
                >
                  <Icon name="up" size={16} />
                </button>
              </Tooltip>
              <Tooltip content="下移">
                <button
                  aria-label={`下移《${track.title}》`}
                  className="mini-button queue-list__move"
                  disabled={index === queue.length - 1}
                  onClick={() => playerActions.moveTrack(track.id, 1)}
                  type="button"
                >
                  <Icon name="down" size={16} />
                </button>
              </Tooltip>
              <Tooltip content="从队列移除">
                <button
                  aria-label={`从队列移除《${track.title}》`}
                  className="mini-button mini-button--danger"
                  disabled={!nativeMode && queue.length <= 1}
                  onClick={() => playerActions.removeTrack(track.id)}
                  type="button"
                >
                  <Icon name="trash" size={16} />
                </button>
              </Tooltip>
            </div>
          </li>
        );
      })}
    </ol>
  );
  const dragPreview = dragTrack ? createPortal(
    <div aria-hidden="true" className="queue-drag-preview" ref={drag.previewRef}>
      <AlbumArtwork compact track={dragTrack} />
      <span>
        <strong>{dragTrack.title}</strong>
        <small>{dragTrack.artist} · {dragTrack.actualQuality}</small>
      </span>
    </div>,
    document.body,
  ) : null;

  if (presentation === "rhine-detail") {
    return <>
      <section
        aria-labelledby="player-queue-title"
        aria-label="播放队列详情"
        className="rhine-document rhine-playlist-document rhine-queue-document"
        id="player-queue-dialog"
        onKeyDown={onDialogKeyDown}
        ref={dialogRef}
        role="region"
        tabIndex={-1}
      >
        <button className="rhine-back" onClick={onClose} type="button"><Icon name="back" size={16} />返回磁带机</button>
        <div className="rhine-queue-document__heading">
          <div><p className="rhine-eyebrow">UP NEXT / LOCAL QUEUE</p><h2 id="player-queue-title">播放队列</h2></div>
          <button
            aria-label="清空播放队列"
            className="queue-drawer__clear icon-button--danger"
            disabled={queue.length === 0}
            hidden={!editable}
            onClick={handleClearQueue}
            type="button"
          ><Icon name="trash" size={15} /><span>清空</span></button>
        </div>
        <p className="rhine-queue-document__summary">{queue.length} 首 · 本地队列</p>
        {clearUndoBanner}
        {hasPlaybackTransport() && <SavedQueues compact />}
        <div className="rhine-document-actions rhine-queue-document__actions">
          <span>{queue.length} 首歌曲</span>
          <button disabled={queue.length === 0} onClick={async () => { const first = queue[0]; if (first && await playerActions.playTrack(first.id)) onClose(); }} type="button">播放全部</button>
        </div>
        <form className="rhine-playlist-search rhine-search-form" onSubmit={(event) => { event.preventDefault(); setRhinePage(1); setSearchQuery(searchInput.trim()); }}>
          <input aria-label="在播放队列搜索" maxLength={100} onChange={(event) => setSearchInput(event.target.value)} placeholder="在此队列搜索歌曲、歌手或专辑" type="search" value={searchInput} />
          <button disabled={!searchInput.trim()} type="submit">搜索</button>
          {searchQuery && <button onClick={() => { setSearchInput(""); setSearchQuery(""); setRhinePage(1); }} type="button">清除</button>}
        </form>
        {searchQuery && <p className="rhine-search-count" role="status">“{searchQuery}” · {filteredQueue.length} 首匹配</p>}
        <p className="rhine-queue-document__current" role="status">{currentTrack ? `正在播放：${currentTrack.title} · ${currentTrack.artist}` : "当前没有正在播放的歌曲"}</p>
        {queueList}
        {queue.length > 0 && <nav aria-label="播放队列分页" className="rhine-pages">
          <button disabled={currentPage <= 1} onClick={() => setRhinePage((page) => Math.max(1, page - 1))} type="button">上一页</button>
          <span>第 {currentPage} / {pageCount} 页 · 共 {filteredQueue.length} 首</span>
          <button disabled={currentPage >= pageCount} onClick={() => setRhinePage((page) => Math.min(pageCount, page + 1))} type="button">下一页</button>
        </nav>}
        {dragPreview}
        <p aria-live="polite" className="sr-only">{drag.announcement}</p>
        <p className="queue-drawer__hint">拖动左侧手柄或长按歌曲可排序；也可使用按钮精确移动。</p>
      </section>
    </>;
  }

  return (
    <>
      <div aria-hidden="true" className="queue-scrim" data-closing={closing} onClick={onClose} />
      <section
        aria-hidden={closing || undefined}
        aria-labelledby="player-queue-title"
        aria-modal="true"
        className="queue-drawer"
        data-closing={closing}
        id="player-queue-dialog"
        inert={closing}
        onKeyDown={onDialogKeyDown}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="queue-drawer__header">
          <div>
            <span className="section-label">UP NEXT</span>
            <h2 id="player-queue-title">播放队列</h2>
          </div>
          <div className="queue-drawer__header-actions">
            <Tooltip content="关闭播放队列" side="bottom">
              <button
                aria-label="关闭播放队列"
                className="icon-button icon-button--quiet"
                onClick={onClose}
                ref={closeButtonRef}
                type="button"
              >
                <Icon name="close" />
              </button>
            </Tooltip>
            <button
              hidden={!editable}
              aria-label="清空播放队列"
              className="queue-drawer__clear icon-button--danger"
              disabled={queue.length === 0}
              onClick={handleClearQueue}
              type="button"
            >
              <Icon name="trash" size={15} />
              <span>清空</span>
            </button>
          </div>
        </header>
        <p className="queue-drawer__summary">{queue.length} 首 · 本地队列</p>
        {clearUndoBanner}
        {hasPlaybackTransport() && <SavedQueues compact />}
        {queueList}
        {pageCount > 1 && (
          <nav className="queue-drawer__pages" aria-label="队列分页">
            <Tooltip content="上一页">
              <button
                type="button"
                className="queue-drawer__page-btn"
                aria-label="上一页"
                disabled={currentPage <= 1}
                onClick={() => setRhinePage((page) => Math.max(1, page - 1))}
              >
                <Icon name="chevron-left" size={16} />
              </button>
            </Tooltip>
            <form
              className="queue-drawer__page-jump"
              onSubmit={(event) => {
                event.preventDefault();
                commitPageDraft();
              }}
            >
              <span className="queue-drawer__page-text" aria-hidden="true">第</span>
              <input
                aria-label="跳转页码"
                className="queue-drawer__page-input"
                inputMode="numeric"
                pattern="[0-9]*"
                type="text"
                value={pageDraft}
                style={{ width: `${Math.max(2, String(pageCount).length) + 1.6}ch` }}
                onChange={(event) => {
                  setPageDraft(event.target.value.replace(/\D+/g, "").slice(0, 5));
                }}
                onFocus={(event) => event.currentTarget.select()}
                onBlur={() => commitPageDraft()}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && pageDraft !== String(currentPage)) {
                    event.preventDefault();
                    event.stopPropagation();
                    setPageDraft(String(currentPage));
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    const next = Math.min(pageCount, currentPage + 1);
                    setRhinePage(next);
                    setPageDraft(String(next));
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    const next = Math.max(1, currentPage - 1);
                    setRhinePage(next);
                    setPageDraft(String(next));
                  }
                }}
              />
              <span className="queue-drawer__page-text">/ {pageCount} 页</span>
            </form>
            <Tooltip content="下一页">
              <button
                type="button"
                className="queue-drawer__page-btn"
                aria-label="下一页"
                disabled={currentPage >= pageCount}
                onClick={() => setRhinePage((page) => Math.min(pageCount, page + 1))}
              >
                <Icon name="chevron-right" size={16} />
              </button>
            </Tooltip>
          </nav>
        )}
        {dragPreview}
        <p aria-live="polite" className="sr-only">
          {drag.announcement}
        </p>
        <p className="queue-drawer__hint">
          {!editable ? "点击歌曲可在电脑上播放；队列整理请在电脑端完成。" : nativeMode ? "拖动左侧手柄或长按歌曲可排序，顺序会保存在本地。" : "拖动左侧手柄或长按歌曲可排序；也可使用按钮精确移动。"}
        </p>
      </section>
    </>
  );
}
