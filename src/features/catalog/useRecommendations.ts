import { useEffect, useMemo, useRef, useState } from "react";
import { getRecommendedPlaylists, getRecommendedSongs, type RecommendationKind } from "../../backend/catalogDiscoveryAdapter";
import {
  nativeProviderPersonalFm,
  nativeProviderRecommendPlaylists,
  nativeProviderRecommendSongs,
} from "../../backend/providersAdapter";
import { providerSessionRevision } from "../../backend/providerSessions";
import type { CatalogSong, CatalogSongPage } from "../../contracts/catalog";
import type { CatalogEntityPage } from "../../contracts/catalogBrowse";
import { MAX_CATALOG_QUEUE_ITEMS, enqueueAndPlayCatalogTrack, enqueueCatalogTrack, enqueueCatalogTracks, enqueueNextCatalogTrack, queueTrackFromCatalog } from "../player/catalogQueue";
import { nativeStartNeteaseFm, nativeStartRadar, type NeteaseFmSeed, type RadarSeed } from "../../backend/nativeQueueAdapter";
import { playerActions } from "../player/playerStore";
import {
  catalogEntityFromProviderRecommendedPlaylist,
  catalogSongFromProviderTrack,
} from "../providers/providerCatalogBridge";
import { recommendationPages } from "./recommendationPages";

export type RecommendationSource = "qqmusic" | "netease";
export type RecommendationAction = "play" | "next" | "enqueue";

function radarFeed() {
  const pages = new Map<number, CatalogSongPage>();
  const pending = new Map<number, Promise<CatalogSongPage>>();
  return {
    async read(generation: number, page: number) {
      const cached = pages.get(page);
      if (cached) return { ...cached, generation };
      let request = pending.get(page);
      if (!request) {
        request = getRecommendedSongs("radar", generation, page).then(result => {
          if (result.generation !== generation || result.page !== page) throw new Error("stale_recommendations");
          pages.set(page, result);
          return result;
        }).finally(() => { pending.delete(page); });
        pending.set(page, request);
      }
      return { ...await request, generation };
    },
    seed(): RadarSeed {
      const items = [], seen = new Set<string>();
      let sourcePage = 0, hasMore = true;
      // Keep upstream batches intact, including songs hidden by the nine-slot shelf.
      for (let number = 1; hasMore && number <= 100 && items.length < MAX_CATALOG_QUEUE_ITEMS; number++) {
        const page = pages.get(number);
        if (!page) break;
        sourcePage = number;
        hasMore = page.hasMore;
        for (const song of page.items) {
          if (seen.has(song.id)) continue;
          seen.add(song.id);
          items.push(queueTrackFromCatalog(song));
          if (items.length === MAX_CATALOG_QUEUE_ITEMS) break;
        }
      }
      return { items, sourcePage, hasMore };
    },
  };
}

function neteaseFmFeed() {
  const pages = new Map<number, CatalogSongPage>();
  const pending = new Map<number, Promise<CatalogSongPage>>();
  const seen = new Set<string>();
  return {
    async read(generation: number, page: number) {
      const cached = pages.get(page);
      if (cached) return { ...cached, generation };
      let request = pending.get(page);
      if (!request) {
        const revision = providerSessionRevision("netease");
        request = nativeProviderPersonalFm("netease").then(result => {
          if (revision !== providerSessionRevision("netease")) throw new Error("stale_recommendations");
          const items: CatalogSong[] = [];
          for (const track of result.items) {
            if (seen.has(track.id)) continue;
            seen.add(track.id);
            items.push(catalogSongFromProviderTrack(track));
          }
          const adapted: CatalogSongPage = {
            generation,
            page,
            hasMore: items.length > 0 && page < 100,
            warningCount: 0,
            items,
          };
          pages.set(page, adapted);
          return adapted;
        }).finally(() => { pending.delete(page); });
        pending.set(page, request);
      }
      return { ...await request, generation };
    },
    seed(): NeteaseFmSeed {
      const items = [], added = new Set<string>();
      for (let number = 1; number <= 100 && items.length < 100; number++) {
        const page = pages.get(number);
        if (!page) break;
        for (const song of page.items) {
          if (song.availability.status === "unavailable" || added.has(song.id)) continue;
          added.add(song.id);
          items.push(queueTrackFromCatalog(song));
          if (items.length === 100) break;
        }
      }
      return { items };
    },
  };
}

// The provider labels daily recommendations using China Standard Time.
const DAY_MS = 86_400_000;
function useRecommendationDay(daily: boolean, active: boolean) {
  const [, tick] = useState(0);
  const now = Date.now() + 8 * 3_600_000;
  const day = daily ? Math.floor(now / DAY_MS) : 0;
  useEffect(() => {
    if (!daily || !active) return;
    const timer = window.setTimeout(() => tick(n => n + 1),
      Math.max(1, (day + 1) * DAY_MS - (Date.now() + 8 * 3_600_000)));
    return () => window.clearTimeout(timer);
  }, [daily, active, day]);
  return day;
}

/** Shared requests and queue semantics; presentation belongs to each mode. */
export function useRecommendations({ source = "qqmusic", kind, accountKey, active = true, pageSize, fillPage = false }: {
  source?: RecommendationSource; kind: RecommendationKind; accountKey: string; active?: boolean; pageSize?: number; fillPage?: boolean;
}) {
  const isNetease = source === "netease";
  const day = useRecommendationDay(isNetease && kind === "guess", active);
  const context = `${day}:${source}:${accountKey}:${kind}:${pageSize ?? "upstream"}:${fillPage}`;
  const [pagination, setPagination] = useState({ context, number: 1 });
  const pageNumber = pagination.context === context ? pagination.number : 1;
  const [retry, setRetry] = useState(0);
  const qqRadar = useMemo(() => !isNetease && kind === "radar" ? radarFeed() : null, [isNetease, kind, accountKey, retry]);
  const neteaseFm = useMemo(() => isNetease && kind === "radar" ? neteaseFmFeed() : null, [isNetease, kind, accountKey, retry]);
  const [dailyDate, setDailyDate] = useState<{ key: string; value: string }>({ key: "", value: "" });
  const generation = useRef(0);

  async function readUpstream(epoch: number, page: number): Promise<CatalogSongPage | CatalogEntityPage> {
    if (!isNetease) {
      return qqRadar
        ? qqRadar.read(epoch, page)
        : kind === "playlists"
          ? getRecommendedPlaylists(epoch, page)
          : getRecommendedSongs(kind, epoch, page);
    }
    const revision = providerSessionRevision("netease");
    if (neteaseFm) {
      return neteaseFm.read(epoch, page);
    }
    if (kind === "playlists") {
      const result = await nativeProviderRecommendPlaylists("netease", page, pageSize ?? 20);
      if (revision !== providerSessionRevision("netease")) throw new Error("stale_recommendations");
      return {
        generation: epoch,
        page: result.page,
        hasMore: result.hasMore,
        ...(result.total !== null ? { total: result.total } : {}),
        warningCount: 0,
        items: result.items.map(catalogEntityFromProviderRecommendedPlaylist),
      };
    }
    const result = await nativeProviderRecommendSongs("netease");
    if (revision !== providerSessionRevision("netease")) throw new Error("stale_recommendations");
    if (epoch !== generation.current) throw new Error("stale_recommendations");
    setDailyDate({ key: `${context}:${retry}`, value: result.date });
    return {
      generation: epoch,
      page: 1,
      hasMore: false,
      total: result.items.length,
      warningCount: 0,
      items: result.items.map(catalogSongFromProviderTrack),
    };
  }

  const paged = useMemo(() => pageSize ? recommendationPages(async (epoch, page) => {
    if (fillPage && generation.current !== epoch) throw new Error("stale_recommendations");
    const result = await readUpstream(epoch, page);
    return kind === "guess" ? { ...result, hasMore: false } : result;
  }, pageSize, fillPage) : null, [source, kind, accountKey, day, retry, pageSize, qqRadar, neteaseFm, fillPage]);
  const key = `${context}:${pageNumber}:${retry}`;
  const [state, setState] = useState<{ key: string; page?: CatalogSongPage | CatalogEntityPage; error?: boolean }>({ key: "" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ key: "", text: "" });
  const pending = useRef(false);
  const mounted = useRef(false);
  const current = useRef({ key, active, state });
  current.current = { key, active, state };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const epoch = ++generation.current;
    // A hidden shelf remains mounted so details/back preserve its loaded page.
    if (!active || current.current.state.key === key) return;
    const neteaseRevision = isNetease ? providerSessionRevision("netease") : null;
    let alive = true;
    const request = paged ? paged(pageNumber, epoch) : readUpstream(epoch, pageNumber);
    void request.then(page => {
      if (!alive || epoch !== generation.current || page.generation !== epoch) return;
      if (neteaseRevision !== null && neteaseRevision !== providerSessionRevision("netease")) return;
      setState({ key, page });
    }).catch(() => {
      if (!alive || epoch !== generation.current) return;
      if (neteaseRevision !== null && neteaseRevision !== providerSessionRevision("netease")) return;
      setState({ key, error: true });
    });
    return () => { alive = false; generation.current++; };
  }, [key, kind, pageNumber, active, paged, qqRadar, neteaseFm, isNetease]);
  async function act(song: CatalogSong, action: RecommendationAction) {
    if (pending.current || !current.current.active) return false;
    if (isNetease && song.availability.status === "unavailable") {
      setMessage({ key, text: "该歌曲当前不可播放" });
      return false;
    }
    pending.current = true; setBusy(true); setMessage({ key, text: "" });
    const epoch = generation.current;
    const neteaseRevision = isNetease ? providerSessionRevision("netease") : null;
    const isCurrent = () =>
      mounted.current &&
      current.current.active &&
      current.current.key === key &&
      epoch === generation.current &&
      (neteaseRevision === null || neteaseRevision === providerSessionRevision("netease"));
    try {
      if (action === "play") await enqueueAndPlayCatalogTrack(song);
      else if (action === "next") await enqueueNextCatalogTrack(song);
      else await enqueueCatalogTrack(song);
      if (isCurrent()) { setMessage({ key, text: action === "play" ? `正在播放：${song.title}` : action === "next" ? `下一首播放：${song.title}` : `已加入队列：${song.title}` }); return true; }
      return false;
    } catch { if (isCurrent()) setMessage({ key, text: "操作失败，请重试" }); return false; }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  async function actAll() {
    const loaded = current.current.state;
    if (pending.current || !current.current.active || kind === "playlists" ||
        loaded.key !== key || !loaded.page?.items.length) return false;
    pending.current = true; setBusy(true);
    setMessage({
      key,
      text: kind === "radar"
        ? (isNetease ? "正在读取首批私人 FM…" : "正在读取首批雷达推荐…")
        : (isNetease ? "正在读取全部每日推荐…" : "正在读取全部推荐…"),
    });
    const epoch = generation.current;
    const neteaseRevision = isNetease ? providerSessionRevision("netease") : null;
    const isCurrent = () =>
      mounted.current &&
      current.current.active &&
      current.current.key === key &&
      epoch === generation.current &&
      (neteaseRevision === null || neteaseRevision === providerSessionRevision("netease"));
    const songs: CatalogSong[] = [], seen = new Set<string>();
    let hasMore = true, queueAttempted = false;
    try {
      if (qqRadar) {
        queueAttempted = true;
        const session = await nativeStartRadar(qqRadar.seed());
        if (!isCurrent()) return false;
        await playerActions.hydrateNativeSession(session);
        if (!isCurrent()) return false;
        setMessage({ key, text: `已载入 ${session.queue.items.length} 首雷达推荐并开始播放` });
        return true;
      }
      if (neteaseFm) {
        queueAttempted = true;
        const session = await nativeStartNeteaseFm(neteaseFm.seed());
        if (!isCurrent()) return false;
        await playerActions.hydrateNativeSession(session);
        if (!isCurrent()) return false;
        setMessage({ key, text: `已载入 ${session.queue.items.length} 首私人 FM 并开始播放` });
        return true;
      }
      // Read from the shelf cache, including overflow beyond its nine visible tapes.
      // Finish reading before changing the queue so a failed page cannot clear it.
      for (let number = 1; hasMore && songs.length < MAX_CATALOG_QUEUE_ITEMS; number++) {
        if (!isCurrent()) return false;
        const result = (paged ? await paged(number, epoch) : number === pageNumber ? loaded.page :
          await readUpstream(epoch, number)) as CatalogSongPage;
        if (!isCurrent()) return false;
        if (paged && result.generation !== epoch) throw new Error("stale_recommendations");
        for (const song of result.items) {
          if (isNetease && song.availability.status === "unavailable") continue;
          if (!seen.has(song.id) && songs.length < MAX_CATALOG_QUEUE_ITEMS) {
            seen.add(song.id); songs.push(song);
          }
        }
        hasMore = result.hasMore && paged !== null;
      }
      if (!isCurrent()) return false;
      if (!songs.length) { setMessage({ key, text: "没有可加入的推荐歌曲" }); return false; }
      queueAttempted = true;
      await enqueueCatalogTracks(songs);
      if (!isCurrent()) return false;
      setMessage({ key, text: `已将${hasMore ? "前" : "全部"} ${songs.length} 首推荐加入播放列表` });
      return true;
    } catch {
      if (isCurrent()) setMessage({
        key,
        text: kind === "radar"
          ? (isNetease ? "私人 FM 未能启动，请检查播放器与登录状态后重试" : "雷达播放未能启动，请检查播放器后重试")
          : !queueAttempted
            ? "读取全部推荐失败，播放列表未改动，请重试"
            : "操作失败，请检查播放列表后重试",
      });
      return false;
    } finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  return {
    page: state.key === key ? state.page : undefined,
    error: state.key === key && !!state.error,
    dailyDate: dailyDate.key === `${context}:${retry}` ? dailyDate.value : "",
    pageNumber, busy, notice: message.key === key ? message.text : "", act, actAll,
    refresh: () => {
      if (!active || pending.current) return;
      setMessage({ key, text: "" });
      if (qqRadar || neteaseFm) setPagination({ context, number: 1 });
      setRetry(value => value + 1);
    },
    goToPage: (number: number) => { if (active && !pending.current) setPagination({ context, number }); },
  };
}
