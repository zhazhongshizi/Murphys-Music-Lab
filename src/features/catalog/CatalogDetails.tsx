import { useEffect, useRef, useState } from "react";
import { BookmarkButton } from "../library/PersonalLibrary";
import { getAlbumDetail, getAlbumSongs } from "../../backend/catalogBrowseAdapter";
import { getPlaylistSongs } from "../../backend/catalogAdapter";
import {
  ProviderAdapterError,
  nativeProviderAlbumDetail,
  nativeProviderContainer,
  nativeProviderLibraryTracks,
  nativeProviderStatus,
  nativeProviderWrite,
} from "../../backend/providersAdapter";
import { providerSessionRevision } from "../../backend/providerSessions";
import type { ArtistRef } from "../../contracts/artist";
import type { CatalogEntity } from "../../contracts/catalogBrowse";
import type { CatalogSong, CatalogSongPage } from "../../contracts/catalog";
import type { ProviderContainer, ProviderWriteRequest } from "../../contracts/providers";
import { ArtistPage } from "../artist/ArtistPage";
import { Icon } from "../../components/Icon";
import { TrackRowActions } from "../../components/TrackRowActions";
import { enqueueAndPlayCatalogTrack, enqueueCatalogTrack, enqueueNextCatalogTrack, replaceAndPlayCatalogTracks } from "../player/catalogQueue";
import { catalogSongFromProviderTrack, formatNeteaseError } from "../providers/providerCatalogBridge";
import { AlbumArtwork } from "../stage/AlbumArtwork";

const NETEASE_ALBUM_PAGE_SIZE = 20;

export function albumFromSong(song: Pick<CatalogSong, "album" | "albumId" | "albumPublishDate" | "coverCacheKey">): CatalogEntity | null {
  return song.albumId ? { kind: "album", id: song.albumId, title: song.album, publishDate: song.albumPublishDate ?? "", description: "", coverCacheKey: song.coverCacheKey } : null;
}
export function AlbumLink({ track, onOpen }: { track: Pick<CatalogSong, "album" | "albumId" | "albumPublishDate" | "coverCacheKey">; onOpen: (entity: CatalogEntity) => void }) {
  const album = albumFromSong(track);
  return album ? <button className="catalog-table__artist" type="button" aria-label={`查看专辑 ${track.album}`} onClick={() => onOpen(album)}>{track.album}</button> : <>{track.album}</>;
}
export function CatalogDetails({ entity, onBack, onPlayback, active = true }: { entity: CatalogEntity; onBack: () => void; onPlayback?: () => void; active?: boolean }) {
  const [history, setHistory] = useState<readonly CatalogEntity[]>([entity]);
  const [artistTabs, setArtistTabs] = useState<Record<string, "songs" | "albums">>({});
  const current = history.at(-1)!;
  function open(next: CatalogEntity) { setHistory(h => h.at(-1)?.kind === next.kind && h.at(-1)?.id === next.id ? h : [...h, next]); }
  function back() { if (history.length > 1) setHistory(h => h.slice(0, -1)); else onBack(); }
  return current.kind === "artist" ? <ArtistPage key={`artist:${current.id}`} artist={current} onBack={back}
    initialTab={artistTabs[current.id] ?? "songs"} onTabChange={tab => setArtistTabs(t => ({ ...t, [current.id]: tab }))}
    onOpenArtist={artist => open({ kind: "artist", ...artist })} onOpenAlbum={open} /> :
    <CollectionPage key={`${current.kind}:${current.id}`} entity={current} onBack={back} onOpen={open} onPlayback={onPlayback} active={active} />;
}

function CollectionPage({ entity, onBack, onOpen, onPlayback, active }: {
  entity: Exclude<CatalogEntity, { kind: "artist" }>; onBack: () => void; onOpen: (entity: CatalogEntity) => void; onPlayback?: () => void; active: boolean;
}) {
  const isNeteaseAlbum = entity.kind === "album" && entity.id.startsWith("netease:album:");
  const isNeteasePlaylist = entity.kind === "playlist" && entity.id.startsWith("netease:playlist:");
  const isNetease = isNeteaseAlbum || isNeteasePlaylist;
  const [detail, setDetail] = useState(entity);
  const [albumArtists, setAlbumArtists] = useState<readonly ArtistRef[]>([]);
  const [albumTracks, setAlbumTracks] = useState<readonly CatalogSong[] | null>(null);
  const [neteaseContainer, setNeteaseContainer] = useState<ProviderContainer | null>(null);
  const [neteaseAccountId, setNeteaseAccountId] = useState<string | null>(null);
  const [pendingSubscribe, setPendingSubscribe] = useState<ProviderWriteRequest | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [page, setPage] = useState<CatalogSongPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const alive = useRef(true);
  const currentActive = useRef(active); currentActive.current = active;
  useEffect(() => { if (!active) generation.current++; }, [active]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);

  async function loadTracksPage(number: number, epoch: number): Promise<CatalogSongPage> {
    if (isNeteasePlaylist) {
      const result = await nativeProviderLibraryTracks("netease", entity.id, number, 20);
      return {
        generation: epoch,
        page: result.page,
        hasMore: result.hasMore,
        ...(result.total !== null ? { total: result.total } : {}),
        warningCount: 0,
        items: result.items.map(catalogSongFromProviderTrack),
      };
    }
    return entity.kind === "album" ? getAlbumSongs(entity.id, epoch, number, 20) : getPlaylistSongs(entity.id, epoch, number, 20);
  }

  useEffect(() => {
    if (!isNeteaseAlbum) return;
    const epoch = ++generation.current;
    const revision = providerSessionRevision("netease");
    let mounted = true;
    setAlbumTracks(null);
    setPage(null);
    setError(null);
    setPageNumber(1);
    void nativeProviderAlbumDetail("netease", entity.id).then(result => {
      if (!mounted || epoch !== generation.current || revision !== providerSessionRevision("netease")) return;
      const tracks = result.tracks.map(catalogSongFromProviderTrack);
      setDetail({
        kind: "album",
        id: result.album.id,
        title: result.album.title,
        publishDate: result.album.publishDate,
        description: result.album.description,
        ...(result.album.coverCacheKey ? { coverCacheKey: result.album.coverCacheKey } : {}),
      });
      setAlbumArtists(result.album.artists);
      setAlbumTracks(tracks);
    }).catch(err => {
      if (!mounted || epoch !== generation.current || revision !== providerSessionRevision("netease")) return;
      setError(formatNeteaseError(err, "专辑读取失败"));
    });
    return () => { mounted = false; };
  }, [isNeteaseAlbum, entity.id, retry]);

  useEffect(() => {
    if (!isNeteaseAlbum || !albumTracks) return;
    const offset = (pageNumber - 1) * NETEASE_ALBUM_PAGE_SIZE;
    const items = albumTracks.slice(offset, offset + NETEASE_ALBUM_PAGE_SIZE);
    setPage({
      generation: generation.current,
      page: pageNumber,
      hasMore: offset + NETEASE_ALBUM_PAGE_SIZE < albumTracks.length,
      total: albumTracks.length,
      warningCount: 0,
      items,
    });
  }, [isNeteaseAlbum, albumTracks, pageNumber]);

  useEffect(() => {
    if (!isNeteasePlaylist) return;
    const revision = providerSessionRevision("netease");
    let mounted = true;
    setNeteaseContainer(null);
    setPendingSubscribe(null);
    void Promise.all([
      nativeProviderContainer("netease", entity.id),
      nativeProviderStatus("netease").catch(() => null),
    ]).then(([container, snapshot]) => {
      if (!mounted || revision !== providerSessionRevision("netease")) return;
      setNeteaseContainer(container);
      setNeteaseAccountId(snapshot?.state === "ready" ? snapshot.account.id : null);
      setDetail(prev => prev.kind === "playlist" ? {
        ...prev,
        title: container.title,
        description: container.description,
        songCount: container.itemCount,
      } : prev);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [isNeteasePlaylist, entity.id, retry]);

  useEffect(() => {
    if (entity.kind !== "album" || isNeteaseAlbum) return;
    let mounted = true;
    void getAlbumDetail(entity.id).then(album => { if (mounted) setDetail({ kind: "album", ...album }); })
      .catch(() => { if (mounted) setNotice("专辑资料暂未能读取，仍可浏览歌曲。"); });
    return () => { mounted = false; };
  }, [entity.kind, entity.id, isNeteaseAlbum, retry]);

  useEffect(() => {
    if (isNeteaseAlbum) return;
    const epoch = ++generation.current;
    const revision = isNeteasePlaylist ? providerSessionRevision("netease") : null;
    setPage(null); setError(null);
    let mounted = true;
    void loadTracksPage(pageNumber, epoch).then(result => {
      if (!mounted || epoch !== generation.current || result.generation !== epoch) return;
      if (revision !== null && revision !== providerSessionRevision("netease")) return;
      setPage(result);
    }).catch(err => {
      if (!mounted || epoch !== generation.current) return;
      if (revision !== null && revision !== providerSessionRevision("netease")) return;
      setError(isNeteasePlaylist ? formatNeteaseError(err, "歌曲读取失败") : "歌曲读取失败");
    });
    return () => { mounted = false; };
  }, [entity.kind, entity.id, pageNumber, retry, isNeteaseAlbum, isNeteasePlaylist]);

  async function act(song: CatalogSong, action: "play" | "next" | "enqueue") {
    if (pending.current || !currentActive.current) return;
    if (isNetease && song.availability.status === "unavailable") {
      setNotice("该歌曲当前不可播放");
      return;
    }
    pending.current = true; setBusy(true); setNotice("");
    const epoch = generation.current;
    try {
      if (action === "play") await enqueueAndPlayCatalogTrack(song);
      else if (action === "next") await enqueueNextCatalogTrack(song);
      else await enqueueCatalogTrack(song);
      if (alive.current && epoch === generation.current) setNotice(action === "play" ? `正在播放：${song.title}` : action === "next" ? `下一首播放：${song.title}` : `已加入队列：${song.title}`);
      if (action === "play" && alive.current && currentActive.current && epoch === generation.current) onPlayback?.();
    } catch { if (alive.current && epoch === generation.current) setNotice(action === "play" ? "播放失败，原因显示在播放器" : "加入队列失败，请重试"); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }

  async function toggleNeteaseSubscribe(verifyOnly = false) {
    if (!isNeteasePlaylist || !neteaseContainer || !neteaseAccountId || pending.current) return;
    const targetSubscribed = !(neteaseContainer.subscribed === true);
    const request: ProviderWriteRequest = verifyOnly && pendingSubscribe
      ? pendingSubscribe
      : {
          providerId: "netease",
          accountId: neteaseAccountId,
          operation: { kind: "setSubscribed", containerId: entity.id, subscribed: targetSubscribed },
        };
    const revision = providerSessionRevision("netease");
    pending.current = true;
    setBusy(true);
    setNotice(verifyOnly ? "正在只读核对收藏状态…" : "");
    try {
      const receipt = await nativeProviderWrite(request, verifyOnly);
      if (!alive.current || revision !== providerSessionRevision("netease")) return;
      if (receipt.status === "applied") {
        setPendingSubscribe(null);
        const refreshed = await nativeProviderContainer("netease", entity.id).catch(() => null);
        if (!alive.current || revision !== providerSessionRevision("netease")) return;
        if (refreshed) {
          setNeteaseContainer(refreshed);
        } else {
          setNeteaseContainer(prev => prev ? { ...prev, subscribed: request.operation.kind === "setSubscribed" ? request.operation.subscribed : prev.subscribed } : prev);
        }
        setNotice(request.operation.kind === "setSubscribed" && request.operation.subscribed ? "已收藏该网易云歌单" : "已取消收藏该网易云歌单");
      } else {
        setPendingSubscribe(request);
        setNotice("收藏结果待核对，已锁定当前操作，请先只读核对结果，不会自动重发");
      }
    } catch (err) {
      if (!alive.current || revision !== providerSessionRevision("netease")) return;
      if (!verifyOnly && err instanceof ProviderAdapterError && err.upstreamCode === "outcome_unknown") {
        setPendingSubscribe(request);
      }
      setNotice(formatNeteaseError(err, "收藏状态更新失败"));
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function playAll() {
    if (pending.current || !currentActive.current || !page?.items.length) return;
    const epoch = generation.current;
    const revision = isNetease ? providerSessionRevision("netease") : null;
    const isCurrent = () =>
      alive.current &&
      currentActive.current &&
      generation.current === epoch &&
      (revision === null || revision === providerSessionRevision("netease"));
    pending.current = true; setBusy(true); setNotice("正在准备播放…");
    const songs: CatalogSong[] = []; const seen = new Set<string>();
    let skippedUnavailable = 0;
    let hasMore = false;
    try {
      if (isNeteaseAlbum && albumTracks) {
        for (const song of albumTracks) {
          if (seen.has(song.id)) continue;
          seen.add(song.id);
          if (song.availability.status === "unavailable") {
            skippedUnavailable += 1;
            continue;
          }
          songs.push(song);
          if (songs.length === 1000) break;
        }
      } else {
        hasMore = true;
        for (let n = 1; n <= 100 && hasMore && songs.length < 1000; n++) {
          if (!isCurrent()) return;
          const result = n === 1 && page.page === 1 ? page : await loadTracksPage(n, epoch);
          if (!isCurrent()) return;
          for (const song of result.items) {
            if (!seen.has(song.id)) {
              seen.add(song.id);
              if (isNetease && song.availability.status === "unavailable") {
                skippedUnavailable += 1;
                continue;
              }
              songs.push(song);
              if (songs.length === 1000) break;
            }
          }
          hasMore = result.hasMore;
        }
      }
      if (!isCurrent()) return;
      if (!songs.length) { setNotice("没有可播放的歌曲"); return; }
      const result = await replaceAndPlayCatalogTracks(songs, "preserve", isCurrent);
      const skippedText = skippedUnavailable > 0 ? `（已跳过 ${skippedUnavailable} 首不可播放歌曲）` : "";
      if (isCurrent()) setNotice(hasMore || result?.truncated ? `已载入前 ${songs.length} 首并开始播放${skippedText}` : `已载入 ${songs.length} 首并开始播放${skippedText}`);
      if (result && isCurrent()) onPlayback?.();
    } catch { if (isCurrent()) setNotice("播放全部失败，请检查播放器与队列"); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }

  const canSubscribeNetease = Boolean(
    isNeteasePlaylist &&
      neteaseAccountId &&
      neteaseContainer &&
      neteaseContainer.allowedActions.includes("playlist.subscribe") &&
      neteaseContainer.allowedActions.includes("playlist.unsubscribe"),
  );
  const neteaseSubscribed = neteaseContainer?.subscribed === true;

  return <section className="catalog-detail-page" aria-label={entity.kind === "album" ? "专辑详情" : "歌单详情"}>
    <header className="catalog-detail-hero"><button type="button" className="text-button" onClick={onBack}><Icon name="back" size={16} />返回上一页</button>
      {(detail.kind === "album" || (detail.kind === "playlist" && detail.coverCacheKey)) && <AlbumArtwork track={{ id: detail.id, title: detail.title, artist: "", coverCacheKey: detail.coverCacheKey, accent: "#789575", artworkVariant: "fern" }} />}
      <div><span className="section-label">{entity.kind === "album" ? "ALBUM RECORD" : "PLAYLIST RECORD"}</span><h1>{detail.title}</h1>
        {albumArtists.length > 0 && <p>{albumArtists.map((artist, index) => <span key={`${artist.id}:${index}`}>
          {index > 0 && " / "}
          {artist.id !== "0" ? <button className="catalog-table__artist" type="button" onClick={() => onOpen({ kind: "artist", ...artist })}>{artist.name}</button> : artist.name}
        </span>)}</p>}
        <p>{detail.kind === "album" ? detail.publishDate || "发行日期未知" : `${detail.songCount} 首歌曲${isNeteasePlaylist && neteaseContainer ? ` · ${neteaseContainer.ownership === "created" ? "自建歌单" : neteaseSubscribed ? "已收藏" : "未收藏"}` : ""}`}</p>
        {detail.kind === "album" && <BookmarkButton kind="album" id={detail.id} title={detail.title} coverCacheKey={detail.coverCacheKey} />}
        <button type="button" className="text-button text-button--primary" disabled={busy || !page?.items.length} onClick={() => void playAll()}><Icon name="play" size={16} />播放全部</button>
        {canSubscribeNetease && !pendingSubscribe && <button type="button" className="text-button" disabled={busy} onClick={() => void toggleNeteaseSubscribe(false)}>{neteaseSubscribed ? "取消收藏歌单" : "收藏歌单"}</button>}
        {canSubscribeNetease && pendingSubscribe && <button type="button" className="text-button" disabled={busy} onClick={() => void toggleNeteaseSubscribe(true)}>只读核对收藏状态</button>}
      </div>
    </header>
    {detail.description && <details className="catalog-biography"><summary>{entity.kind === "album" ? "专辑简介" : "歌单简介"}</summary><p>{detail.description}</p></details>}
    <p className="catalog-detail-notice" role="status">{notice}</p>
    {error ? <p role="alert">{error} <button type="button" onClick={() => setRetry(r => r + 1)}>重试</button></p> : !page ? <p role="status">正在读取歌曲…</p> : <>
      {!!page.warningCount && <p>已显示可用内容，{page.warningCount} 项歌曲暂未能读取。</p>}
      {!page.items.length && <p>暂时没有歌曲</p>}
      <ol className="catalog-detail-songs" start={(pageNumber - 1) * 20 + 1}>{page.items.map(song => {
        const unavailable = isNetease && song.availability.status === "unavailable";
        return <li key={song.id}>
          <div><strong>{song.title}{unavailable ? "（不可播放）" : ""}</strong><small>{song.artists.map((artist, i) => <span key={`${artist.id}:${i}`}>
            {i > 0 && " / "}{artist.id === "0" ? artist.name : <button type="button" onClick={() => onOpen({ kind: "artist", ...artist })}>{artist.name}</button>}
          </span>)} · {song.albumId ? <button type="button" onClick={() => { const album = albumFromSong(song); if (album) onOpen(album); }}>{song.album}</button> : song.album}</small></div>
          <TrackRowActions className="catalog-detail-song-actions" title={song.title} disabled={busy || unavailable} onPlay={() => void act(song, "play")} onNext={() => void act(song, "next")} onEnqueue={() => void act(song, "enqueue")} />
        </li>;
      })}</ol>
      <nav className="catalog-browse-pages" aria-label="详情歌曲分页"><button type="button" disabled={busy || pageNumber === 1} onClick={() => setPageNumber(p => p - 1)}>上一页</button><span>第 {pageNumber} 页{page.total !== undefined ? ` · ${page.total} 首` : ""}</span><button type="button" disabled={busy || !page.hasMore || pageNumber >= 100} onClick={() => setPageNumber(p => p + 1)}>下一页</button></nav>
    </>}
  </section>;
}
