import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../backend/providersAdapter";
import { installPlaybackTransport } from "../../backend/playbackTransport";
import { nativeQueueEnqueue, nativeQueueEnqueueMany, nativeQueuePlay, nativeQueueReplace, nativeStartNeteaseFm } from "../../backend/nativeQueueAdapter";
import type {
  ProviderAlbum,
  ProviderArtist,
  ProviderContainer,
  ProviderPage,
  ProviderRecommendedPlaylist,
  ProviderSnapshot,
  ProviderSuggestions,
  ProviderTrack,
} from "../../contracts/providers";
import constants from "../../../contracts/protocol-v2.constants.json";
import { useRecommendations } from "../catalog/useRecommendations";
import { DesktopProviders, SourceNavigation } from "./DesktopProviders";
import { ProviderWorkspace } from "./ProviderWorkspace";
import LibraryWorkspace from "../library/LibraryWorkspace";
import { ArchiveDiscovery } from "../rhine/DiscoveryRackPanel";
import { PersonalLibrary } from "../library/BookmarkLibrary";
import { playerActions, resetPlayerFixture } from "../player/playerStore";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

vi.mock("../../backend/providersAdapter", async original => ({
  ...await original<typeof import("../../backend/providersAdapter")>(),
  nativeProviderStatus: vi.fn(),
  nativeProviderSearchSuggest: vi.fn(),
  nativeProviderSearchSongs: vi.fn(),
  nativeProviderSearchArtists: vi.fn(),
  nativeProviderSearchAlbums: vi.fn(),
  nativeProviderSearchPlaylists: vi.fn(),
  nativeProviderArtistDetail: vi.fn(),
  nativeProviderArtistSongs: vi.fn(),
  nativeProviderArtistAlbums: vi.fn(),
  nativeProviderAlbumDetail: vi.fn(),
  nativeProviderDiscoverNewSongs: vi.fn(),
  nativeProviderRecommendSongs: vi.fn(),
  nativeProviderRecommendPlaylists: vi.fn(),
  nativeProviderPersonalFm: vi.fn(),
  nativeProviderLibraryContainers: vi.fn(),
  nativeProviderLibraryTracks: vi.fn(),
  nativeProviderLibraryLikes: vi.fn(),
  nativeProviderContainer: vi.fn(),
  nativeProviderEnqueueTracks: vi.fn(),
  nativeProviderWrite: vi.fn(),
}));

vi.mock("../../backend/nativeQueueAdapter", async original => ({
  ...await original<typeof import("../../backend/nativeQueueAdapter")>(),
  nativeQueueEnqueue: vi.fn(),
  nativeQueueEnqueueMany: vi.fn(),
  nativeQueueReplace: vi.fn(),
  nativeQueuePlay: vi.fn(),
  nativeStartNeteaseFm: vi.fn(),
}));

vi.mock("../player/playerStore", async original => {
  const mod = await original<typeof import("../player/playerStore")>();
  return {
    ...mod,
    playerActions: {
      ...mod.playerActions,
      hydrateNative: vi.fn(),
      hydrateNativeSession: vi.fn(),
      playTrack: vi.fn().mockResolvedValue(true),
      refreshProviderLikes: vi.fn(),
    },
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { resolve, reject, promise };
}

const READY_NETEASE: Extract<ProviderSnapshot, { state: "ready" }> = {
  providerId: "netease",
  state: "ready",
  account: { providerId: "netease", id: "42", displayName: "网易测试号" },
  persistence: "saved",
  capabilities: constants.capabilities.netease as ProviderSnapshot["capabilities"],
};

const READY_BILIBILI: Extract<ProviderSnapshot, { state: "ready" }> = {
  providerId: "bilibili",
  state: "ready",
  account: { providerId: "bilibili", id: "84", displayName: "B站测试号" },
  persistence: "saved",
  capabilities: constants.capabilities.bilibili as ProviderSnapshot["capabilities"],
};

const ARTIST_A: ProviderArtist = {
  providerId: "netease",
  id: "netease:artist:6452",
  name: "同名歌手",
  description: "第一位歌手简介",
  avatarCacheKey: "ne_artist_6452",
};

const ARTIST_B: ProviderArtist = {
  providerId: "netease",
  id: "netease:artist:6453",
  name: "同名歌手",
  description: "第二位歌手简介",
};

const ALBUM_1: ProviderAlbum = {
  providerId: "netease",
  id: "netease:album:34501",
  title: "夜航专辑",
  artist: "同名歌手",
  artists: [{ id: "netease:artist:6452", name: "同名歌手" }],
  publishDate: "2024-01-01",
  description: "专辑说明",
  trackCount: 2,
  coverCacheKey: "ne_album_34501",
};

const TRACK_1: ProviderTrack = {
  providerId: "netease",
  id: "netease:track:101",
  title: "夜航曲一",
  artist: "同名歌手 / 客串歌手",
  artists: [
    { id: "netease:artist:6452", name: "同名歌手" },
    { id: "netease:artist:6453", name: "客串歌手" },
  ],
  creatorKind: "artist",
  album: "夜航专辑",
  albumId: "netease:album:34501",
  durationMs: 210_000,
  availability: "unknown",
  coverCacheKey: "ne_album_34501",
};

const TRACK_UNAVAILABLE: ProviderTrack = {
  ...TRACK_1,
  id: "netease:track:102",
  title: "灰显曲目",
  availability: "unavailable",
};

const REC_PLAYLIST: ProviderRecommendedPlaylist = {
  providerId: "netease",
  id: "netease:playlist:9001",
  title: "编辑推荐歌单",
  description: "精选推荐",
  itemCount: 2,
  playCount: 54321,
  coverCacheKey: "ne_pl_9001",
};

const SYSTEM_PLAYLIST: ProviderContainer = {
  providerId: "netease",
  id: "netease:playlist:1",
  kind: "playlist",
  ownership: "created",
  owner: { providerId: "netease", id: "42" },
  title: "我喜欢的音乐",
  description: "",
  itemCount: 10,
  allowedActions: ["playlist.addTracks", "playlist.removeTracks"],
  system: true,
};

const USER_PLAYLIST: ProviderContainer = {
  providerId: "netease",
  id: "netease:playlist:7",
  kind: "playlist",
  ownership: "created",
  owner: { providerId: "netease", id: "42" },
  title: "通勤歌单",
  description: "",
  itemCount: 2,
  allowedActions: ["playlist.addTracks", "playlist.removeTracks", "playlist.delete"],
};

const FOREIGN_PLAYLIST: ProviderContainer = {
  providerId: "netease",
  id: "netease:playlist:9001",
  kind: "playlist",
  ownership: "collected",
  owner: { providerId: "netease", id: "999" },
  title: "编辑推荐歌单",
  description: "精选推荐",
  itemCount: 2,
  allowedActions: ["playlist.subscribe", "playlist.unsubscribe"],
  subscribed: false,
};

const page = <T,>(items: T[], hasMore = false, n = 1): ProviderPage<T> => ({
  page: n,
  items,
  total: items.length,
  hasMore,
});

let personalCollections = {
  queues: [] as { name: string; count: number }[],
  bookmarks: [] as { kind: "album" | "artist"; id: string; title: string; coverCacheKey?: string | null; pinned?: boolean }[],
  hasPrevious: false,
};

function handlePersonalLibrary(payload?: Record<string, unknown>) {
  const req = (payload?.request ?? {}) as Record<string, unknown>;
  if (req.action === "bookmark") {
    if (req.saved) {
      personalCollections = {
        ...personalCollections,
        bookmarks: [
          ...personalCollections.bookmarks.filter(b => !(b.kind === req.kind && b.id === req.id)),
          {
            kind: req.kind as "album" | "artist",
            id: String(req.id),
            title: String(req.title),
            coverCacheKey: req.coverCacheKey ? String(req.coverCacheKey) : null,
          },
        ],
      };
    } else {
      personalCollections = {
        ...personalCollections,
        bookmarks: personalCollections.bookmarks.filter(b => !(b.kind === req.kind && b.id === req.id)),
      };
    }
  }
  return personalCollections;
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  personalCollections = { queues: [], bookmarks: [], hasPrevious: false };
  installPlaybackTransport(null);
  invokeMock.mockImplementation(async (command: string, payload?: Record<string, unknown>) => {
    if (command === "personal_library") return handlePersonalLibrary(payload);
    throw new Error(`unmocked_command:${command}`);
  });
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  vi.mocked(api.nativeProviderStatus).mockImplementation(async id =>
    id === "netease" ? READY_NETEASE : READY_BILIBILI,
  );
  vi.mocked(api.nativeProviderSearchSuggest).mockResolvedValue({ keyword: "夜航", items: ["夜航星", "夜航专辑"] });
  vi.mocked(api.nativeProviderSearchSongs).mockResolvedValue(page([TRACK_1]));
  vi.mocked(api.nativeProviderSearchArtists).mockResolvedValue(page([ARTIST_A, ARTIST_B]));
  vi.mocked(api.nativeProviderSearchAlbums).mockResolvedValue(page([ALBUM_1]));
  vi.mocked(api.nativeProviderSearchPlaylists).mockResolvedValue(page([FOREIGN_PLAYLIST]));
  vi.mocked(api.nativeProviderArtistDetail).mockImplementation(async (_id, artistId) =>
    artistId === ARTIST_B.id ? ARTIST_B : ARTIST_A,
  );
  vi.mocked(api.nativeProviderArtistSongs).mockResolvedValue(page([TRACK_1, TRACK_UNAVAILABLE]));
  vi.mocked(api.nativeProviderArtistAlbums).mockResolvedValue(page([ALBUM_1]));
  vi.mocked(api.nativeProviderAlbumDetail).mockResolvedValue({
    album: ALBUM_1,
    tracks: [TRACK_1, TRACK_UNAVAILABLE],
  });
  vi.mocked(api.nativeProviderDiscoverNewSongs).mockResolvedValue(page([TRACK_1, TRACK_UNAVAILABLE]));
  vi.mocked(api.nativeProviderRecommendSongs).mockResolvedValue({
    date: "2026-12-28",
    page: 1,
    hasMore: false,
    total: 2,
    items: [TRACK_1, TRACK_UNAVAILABLE],
  });
  vi.mocked(api.nativeProviderRecommendPlaylists).mockResolvedValue(page([REC_PLAYLIST]));
  vi.mocked(api.nativeProviderPersonalFm).mockResolvedValue(page([TRACK_1], true));
  vi.mocked(api.nativeProviderLibraryContainers).mockResolvedValue(page([SYSTEM_PLAYLIST, USER_PLAYLIST]));
  vi.mocked(api.nativeProviderLibraryTracks).mockResolvedValue(page([TRACK_1, TRACK_UNAVAILABLE]));
  vi.mocked(api.nativeProviderContainer).mockResolvedValue(FOREIGN_PLAYLIST);
  vi.mocked(api.nativeProviderWrite).mockResolvedValue({ status: "applied", affectedCount: null });
  vi.mocked(nativeQueueEnqueue).mockResolvedValue({ generation: 1, selectedIndex: 0, items: [api.providerTrackToQueueTrack(TRACK_1)] });
  vi.mocked(nativeQueueEnqueueMany).mockResolvedValue({ generation: 1, selectedIndex: 0, items: [api.providerTrackToQueueTrack(TRACK_1)] });
  vi.mocked(nativeQueueReplace).mockImplementation(async items => ({ generation: 2, selectedIndex: 0, items }));
  vi.mocked(nativeQueuePlay).mockResolvedValue(null);
  vi.mocked(nativeStartNeteaseFm).mockResolvedValue({
    mode: "sequence",
    requestedQuality: "320k",
    queue: { generation: 3, selectedIndex: 0, items: [api.providerTrackToQueueTrack(TRACK_1)] },
    player: {
      state: "playing",
      generation: 1,
      positionMs: 0,
      durationMs: TRACK_1.durationMs,
      volume: 0.8,
      muted: false,
      currentTrack: { id: TRACK_1.id, title: TRACK_1.title, artist: TRACK_1.artist },
      failure: null,
    },
  });
});

afterEach(() => {
  cleanup();
  resetPlayerFixture();
  vi.useRealTimers();
  installPlaybackTransport(null);
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("NetEase QQ-parity A1-C1", () => {
  it("A1: Normal and Rhine search inputs fetch NetEase suggestions and discard stale replies when cleared or switching source", async () => {
    const stale = deferred<ProviderSuggestions>();
    vi.mocked(api.nativeProviderSearchSuggest).mockReturnValueOnce(stale.promise);

    render(
      <DesktopProviders>
        <SourceNavigation />
        <ProviderWorkspace variant="default" source="netease" onAccount={() => {}} />
      </DesktopProviders>,
    );
    const input = await screen.findByLabelText("搜索关键词");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "夜航" } });
    await waitFor(() => expect(api.nativeProviderSearchSuggest).toHaveBeenCalledWith("netease", "夜航"), { timeout: 1000 });

    // Clear input before stale reply resolves -> must NOT display stale suggestions
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      stale.resolve({ keyword: "夜航", items: ["迟到联想"] });
    });
    expect(screen.queryByRole("option", { name: "迟到联想" })).not.toBeInTheDocument();

    // Rhine mode also provides suggestions
    cleanup();
    render(
      <DesktopProviders>
        <ProviderWorkspace variant="rhine" source="netease" initialSection="search" onAccount={() => {}} />
      </DesktopProviders>,
    );
    const rhineInput = await screen.findByLabelText("搜索关键词");
    fireEvent.focus(rhineInput);
    fireEvent.change(rhineInput, { target: { value: "夜航" } });
    expect(await screen.findByRole("option", { name: "夜航星" })).toBeInTheDocument();
  });

  it("A2, A3, A4: Artist & Album search distinguish same-name artists by ID, show bio/albums/ordered tracks, skip unavailable, and restore list on back", async () => {
    render(
      <DesktopProviders>
        <ProviderWorkspace variant="default" source="netease" onAccount={() => {}} />
      </DesktopProviders>,
    );
    await screen.findByRole("heading", { name: "网易云 · 网易测试号" });

    // Artist search (A2) -> open second same-name artist by real ID (A3)
    fireEvent.click(screen.getByRole("button", { name: "歌手搜索" }));
    fireEvent.change(screen.getByLabelText("搜索关键词"), { target: { value: "同名" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索此来源" }));
    const artistCards = await screen.findAllByRole("button", { name: /同名歌手/ });
    expect(artistCards).toHaveLength(2);
    fireEvent.click(artistCards[1]!);

    await screen.findByText("第二位歌手简介");
    expect(api.nativeProviderArtistDetail).toHaveBeenCalledWith("netease", "netease:artist:6453");
    expect(api.nativeProviderArtistSongs).toHaveBeenCalledWith("netease", "netease:artist:6453", 1, 30);

    // Switch to Artist Albums tab -> open Album detail (A4)
    fireEvent.click(screen.getByRole("button", { name: "专辑" }));
    const albumBtn = await screen.findByRole("button", { name: /夜航专辑/ });
    fireEvent.click(albumBtn);

    await screen.findByText("2024-01-01");
    expect(await screen.findByText(/灰显曲目（不可播放）/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "播放全部" }));
    await waitFor(() =>
      expect(nativeQueueReplace).toHaveBeenCalledExactlyOnceWith([api.providerTrackToQueueTrack(TRACK_1)]),
    );
    await screen.findByText(/已跳过 1 首不可播放歌曲/);

    // Back twice -> restores the NetEase artist search list without refetching
    fireEvent.click(screen.getByRole("button", { name: "返回上一页" }));
    await screen.findByText("第二位歌手简介");
    fireEvent.click(screen.getByRole("button", { name: "返回上一页" }));
    expect(screen.getAllByRole("button", { name: /同名歌手/ })).toHaveLength(2);
    expect(api.nativeProviderSearchArtists).toHaveBeenCalledTimes(1);
  });

  it("A5: Local bookmarks coexist for QQ and NetEase artists/albums without triggering any cloud write", async () => {
    personalCollections = {
      queues: [],
      bookmarks: [
        { kind: "artist", id: "qq_artist_1", title: "QQ 老书签" },
        { kind: "album", id: "netease:album:34501", title: "夜航专辑", coverCacheKey: "ne_album_34501" },
      ],
      hasPrevious: false,
    };
    installPlaybackTransport(invokeMock);
    render(<PersonalLibrary />);
    expect(await screen.findByRole("img", { name: "来源：QQ 音乐" })).toHaveAttribute("title", "QQ 音乐");
    expect(screen.getByRole("img", { name: "来源：网易云" })).toHaveAttribute("title", "网易云");

    fireEvent.click(screen.getByRole("button", { name: /夜航专辑.*网易云/ }));
    await screen.findByText("2024-01-01");
    expect(api.nativeProviderAlbumDetail).toHaveBeenCalledWith("netease", "netease:album:34501");
    expect(api.nativeProviderWrite).not.toHaveBeenCalled();
  });

  it("invalidates a mounted daily shelf at midnight in China and on account changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T15:59:59Z"));
    const { result, rerender } = renderHook((accountKey: string) =>
      useRecommendations({ source: "netease", kind: "guess", accountKey, pageSize: 9 }),
      { initialProps: "authenticated:1" });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.dailyDate).toBe("2026-12-28");
    vi.mocked(api.nativeProviderRecommendSongs).mockResolvedValue({ ...page([TRACK_1]), date: "2026-12-29" });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.dailyDate).toBe("2026-12-29");
    rerender("authenticated:2");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.nativeProviderRecommendSongs).toHaveBeenCalledTimes(3);
  });

  it("B1, B2, B3, B4: Normal Discover supports NetEase New Songs, Daily Recommend, Recommended Playlists with real subscription, and Personal FM", async () => {
    render(
      <DesktopProviders>
        <LibraryWorkspace
          authRecovering={false}
          authSnapshot={{ state: "signedOut" }}
          initialSection="discover"
          onBack={() => {}}
        />
      </DesktopProviders>,
    );
    const discoverNav = within(screen.getByRole("navigation", { name: "发现音乐来源" }));
    fireEvent.click(discoverNav.getByRole("button", { name: "网易云音乐" }));

    // B1: Normal New Songs (no area filter)
    await screen.findByRole("button", { name: /^夜航曲一/ });
    expect(api.nativeProviderDiscoverNewSongs).toHaveBeenCalledWith("netease");

    // B2: Daily Recommend with date & account
    fireEvent.click(screen.getByRole("button", { name: "每日推荐" }));
    await screen.findByText(/网易云音乐每日推荐 · 2026-12-28 · 当前账号/);
    fireEvent.click(screen.getByRole("button", { name: "全部添加进播放列表中" }));
    await waitFor(() =>
      expect(nativeQueueEnqueueMany).toHaveBeenCalledExactlyOnceWith([api.providerTrackToQueueTrack(TRACK_1)]),
    );

    // B4: Personal FM starts native FM lifecycle
    fireEvent.click(screen.getByRole("button", { name: "私人 FM" }));
    await screen.findByRole("button", { name: "播放私人 FM" });
    fireEvent.click(screen.getByRole("button", { name: "播放私人 FM" }));
    await waitFor(() =>
      expect(nativeStartNeteaseFm).toHaveBeenCalledExactlyOnceWith({
        items: [api.providerTrackToQueueTrack(TRACK_1)],
      }),
    );
    expect(playerActions.hydrateNativeSession).toHaveBeenCalled();

    // B3: Recommended playlists not blanket-marked collected; real subscribed state drives toggle
    fireEvent.click(screen.getByRole("button", { name: "推荐歌单" }));
    const plCard = await screen.findByRole("button", { name: /编辑推荐歌单/ });
    fireEvent.click(plCard);
    await screen.findByText(/未收藏/);
    const subBtn = await screen.findByRole("button", { name: "收藏歌单" });
    vi.mocked(api.nativeProviderContainer).mockResolvedValueOnce({ ...FOREIGN_PLAYLIST, subscribed: true });
    fireEvent.click(subBtn);
    await waitFor(() =>
      expect(api.nativeProviderWrite).toHaveBeenCalledWith(
        {
          providerId: "netease",
          accountId: "42",
          operation: { kind: "setSubscribed", containerId: "netease:playlist:9001", subscribed: true },
        },
        false,
      ),
    );
    await screen.findByRole("button", { name: "取消收藏歌单" });
  });

  it("B2, B3, B4 (Rhine): Rhine Discovery hides New Songs tab and labels Daily Recommend, Personal FM, Recommended Playlists", async () => {
    render(
      <ArchiveDiscovery
        source="netease"
        active
        accountKey="authenticated:42:1"
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "新歌" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "每日推荐" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "私人 FM" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "推荐歌单" })).toBeInTheDocument();
    await screen.findByText(/每日推荐 · 2026-12-28 · 当前账号/);

    fireEvent.click(screen.getByRole("button", { name: "私人 FM" }));
    const fmButton = await screen.findByRole("button", { name: "播放私人 FM" });
    await waitFor(() => expect(fmButton).toBeEnabled());
    fireEvent.click(fmButton);
    await waitFor(() => expect(nativeStartNeteaseFm).toHaveBeenCalledTimes(1));
  });

  it("C1: NetEase created playlists support create, two-step delete, system playlist exclusion, and read-only verify on pending", async () => {
    render(
      <DesktopProviders>
        <ProviderWorkspace variant="default" source="netease" initialSection="created" onAccount={() => {}} />
      </DesktopProviders>,
    );
    await screen.findByRole("heading", { name: "通勤歌单" });

    // System playlist (我喜欢的音乐) MUST NOT expose a delete button
    const systemCard = screen.getByRole("heading", { name: "我喜欢的音乐" }).closest("article")!;
    expect(within(systemCard).getByText(/系统歌单/)).toBeInTheDocument();
    expect(within(systemCard).queryByRole("button", { name: /删除/ })).not.toBeInTheDocument();

    // Create playlist
    fireEvent.click(screen.getByRole("button", { name: "新建歌单" }));
    fireEvent.change(screen.getByLabelText("新建歌单"), { target: { value: "深夜电台" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() =>
      expect(api.nativeProviderWrite).toHaveBeenCalledWith(
        {
          providerId: "netease",
          accountId: "42",
          operation: { kind: "createPlaylist", name: "深夜电台" },
        },
        false,
      ),
    );
    await screen.findByText(/已只读核实目标状态/);

    // Two-step delete with verificationPending -> locked + read-only verify (never resend)
    vi.mocked(api.nativeProviderWrite)
      .mockResolvedValueOnce({ status: "verificationPending", affectedCount: null })
      .mockResolvedValueOnce({ status: "applied", affectedCount: null });

    const userCard = (await screen.findByRole("heading", { name: "通勤歌单" })).closest("article")!;
    fireEvent.click(within(userCard).getByRole("button", { name: "管理歌单 通勤歌单" }));
    fireEvent.click(within(userCard).getByRole("button", { name: "删除歌单" }));
    expect(api.nativeProviderWrite).toHaveBeenCalledTimes(1); // Not sent on first click!
    fireEvent.click(within(userCard).getByRole("button", { name: "确认删除 通勤歌单" }));

    await screen.findByText(/结果待核对，可能部分完成/);
    expect(within(userCard).getByRole("button", { name: "管理歌单 通勤歌单" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "只读核对结果" }));
    await waitFor(() =>
      expect(api.nativeProviderWrite).toHaveBeenLastCalledWith(
        {
          providerId: "netease",
          accountId: "42",
          operation: { kind: "deletePlaylist", containerId: "netease:playlist:7" },
        },
        true,
      ),
    );
    expect(api.nativeProviderWrite).toHaveBeenCalledTimes(3);
  });
});
