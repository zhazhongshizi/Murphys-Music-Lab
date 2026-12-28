import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AcquireCoverObjectUrlOptions, CoverObjectUrlLease } from "../../backend/coverAdapter";
import { AlbumArtwork } from "./AlbumArtwork";

const { acquireCoverObjectUrlMock } = vi.hoisted(() => ({ acquireCoverObjectUrlMock: vi.fn() }));

vi.mock("../../backend/coverAdapter", () => ({
  acquireCoverObjectUrl: acquireCoverObjectUrlMock,
}));

const TRACK = {
  id: "song-1",
  title: "纸月光",
  artist: "方格岛",
  accent: "#9f9878",
  artworkVariant: "moon" as const,
  coverCacheKey: "album-mid-1",
};

function makeLease(cacheKey: string, url: string): CoverObjectUrlLease & { release: ReturnType<typeof vi.fn<() => void>> } {
  return {
    cacheKey,
    url,
    mimeType: "image/jpeg",
    release: vi.fn<() => void>(),
  };
}

describe("AlbumArtwork", () => {
  beforeEach(() => {
    acquireCoverObjectUrlMock.mockReset();
  });

  afterEach(() => cleanup());

  it("defers offscreen NetEase thumbnails and keeps the stage key independent", async () => {
    const key = "ne_" + "a".repeat(64);
    let show!: () => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) {
        show = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    try {
      acquireCoverObjectUrlMock.mockImplementation(async (id: string) => makeLease(id, "blob:" + id));
      const track = { ...TRACK, coverCacheKey: key };
      const view = render(<AlbumArtwork compact track={track} />);
      expect(acquireCoverObjectUrlMock).not.toHaveBeenCalled();
      await act(async () => show());
      expect(acquireCoverObjectUrlMock.mock.calls[0]?.[0]).toBe(key + "_300");
      await act(async () => view.rerender(<AlbumArtwork track={track} />));
      expect(acquireCoverObjectUrlMock.mock.calls[1]?.[0]).toBe(key);
      view.unmount();
      acquireCoverObjectUrlMock.mockClear();
      render(<AlbumArtwork compact track={TRACK} />);
      expect(acquireCoverObjectUrlMock).toHaveBeenCalledWith(TRACK.coverCacheKey, expect.anything());
    } finally { vi.unstubAllGlobals(); }
  });

  it("成功获取共享封面租约后显示 Blob 图片，并在卸载时释放租约", async () => {
    const lease = makeLease("album-mid-1", "blob:cover-1");
    acquireCoverObjectUrlMock.mockResolvedValue(lease);
    const view = render(<AlbumArtwork track={TRACK} />);

    expect(screen.getByRole("img", { name: "纸月光专辑封面" })).toBeInTheDocument();
    expect(await screen.findByAltText("纸月光专辑封面")).toHaveAttribute("src", "blob:cover-1");
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledWith(
      "album-mid-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(lease.release).not.toHaveBeenCalled();

    view.unmount();
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("无封面键或读取失败时保留 SVG fallback", async () => {
    const noKey = { ...TRACK, coverCacheKey: undefined };
    const view = render(<AlbumArtwork track={noKey} />);
    expect(acquireCoverObjectUrlMock).not.toHaveBeenCalled();
    expect(view.container.querySelector("svg")).toBeInTheDocument();
    view.unmount();

    acquireCoverObjectUrlMock.mockRejectedValueOnce(new Error("unavailable"));
    const failed = render(<AlbumArtwork track={TRACK} />);
    await waitFor(() => expect(failed.container.querySelector("svg")).toBeInTheDocument());
    expect(failed.container.querySelector("img")).not.toBeInTheDocument();
  });

  it("歌曲切换后取消旧请求并丢弃迟到租约，不让旧封面污染新歌曲", async () => {
    let firstSignal: AbortSignal | undefined;
    let resolveFirst!: (value: CoverObjectUrlLease) => void;
    let resolveSecond!: (value: CoverObjectUrlLease) => void;
    acquireCoverObjectUrlMock
      .mockImplementationOnce((_key: string, options?: AcquireCoverObjectUrlOptions) => {
        firstSignal = options?.signal;
        return new Promise((resolve) => { resolveFirst = resolve; });
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const view = render(<AlbumArtwork track={TRACK} />);
    const nextTrack = { ...TRACK, id: "song-2", coverCacheKey: "album-mid-2" };
    view.rerender(<AlbumArtwork track={nextTrack} />);

    expect(firstSignal?.aborted).toBe(true);
    const staleLease = makeLease("album-mid-1", "blob:stale-1");
    resolveFirst(staleLease);
    await waitFor(() => expect(staleLease.release).toHaveBeenCalledTimes(1));
    expect(screen.queryByAltText("纸月光专辑封面")).toBeNull();

    const secondLease = makeLease("album-mid-2", "blob:cover-2");
    resolveSecond(secondLease);
    expect(await screen.findByAltText("纸月光专辑封面")).toHaveAttribute("src", "blob:cover-2");
    view.unmount();
    expect(secondLease.release).toHaveBeenCalledTimes(1);
  });

  it("同曲目隐藏再恢复时保留已加载封面，不释放也不重复请求", async () => {
    const leaseA = makeLease("album-mid-1", "blob:cover-a");
    acquireCoverObjectUrlMock.mockResolvedValueOnce(leaseA);

    const view = render(<AlbumArtwork renderable track={TRACK} />);
    expect(await screen.findByAltText("纸月光专辑封面")).toHaveAttribute("src", "blob:cover-a");

    view.rerender(<AlbumArtwork renderable={false} track={TRACK} />);
    expect(screen.getByAltText("纸月光专辑封面")).toHaveAttribute("src", "blob:cover-a");
    expect(leaseA.release).not.toHaveBeenCalled();

    view.rerender(<AlbumArtwork renderable track={TRACK} />);
    expect(screen.getByAltText("纸月光专辑封面")).toHaveAttribute("src", "blob:cover-a");
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(leaseA.release).not.toHaveBeenCalled();

    view.unmount();
    expect(leaseA.release).toHaveBeenCalledTimes(1);
  });

  it("隐藏期间切歌会释放旧租约并延后获取，直到恢复可见才加载最新曲目", async () => {
    const leaseA = makeLease("album-a", "blob:cover-a");
    const leaseC = makeLease("album-c", "blob:cover-c");
    acquireCoverObjectUrlMock
      .mockResolvedValueOnce(leaseA)
      .mockResolvedValueOnce(leaseC);

    const trackA = { ...TRACK, id: "song-a", title: "曲目 A", coverCacheKey: "album-a" };
    const trackB = { ...TRACK, id: "song-b", title: "曲目 B", coverCacheKey: "album-b" };
    const trackC = { ...TRACK, id: "song-c", title: "曲目 C", coverCacheKey: "album-c" };

    const view = render(<AlbumArtwork renderable track={trackA} />);
    expect(await screen.findByAltText("曲目 A专辑封面")).toHaveAttribute("src", "blob:cover-a");
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);

    // 隐藏并切到 B、C：释放 A，清空过期图像，隐藏期间不发起 B/C 请求
    view.rerender(<AlbumArtwork renderable={false} track={trackA} />);
    expect(leaseA.release).not.toHaveBeenCalled();

    view.rerender(<AlbumArtwork renderable={false} track={trackB} />);
    expect(leaseA.release).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("img")).not.toBeInTheDocument();
    expect(view.container.querySelector("svg")).toBeInTheDocument();

    view.rerender(<AlbumArtwork renderable={false} track={trackC} />);
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);

    // 恢复可见时只获取 C
    view.rerender(<AlbumArtwork renderable track={trackC} />);
    expect(await screen.findByAltText("曲目 C专辑封面")).toHaveAttribute("src", "blob:cover-c");
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(2);
    expect(acquireCoverObjectUrlMock).toHaveBeenLastCalledWith(
      "album-c",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("在途加载期间隐藏会取消请求，图片 onError 时释放租约并回退 SVG", async () => {
    let pendingSignal: AbortSignal | undefined;
    acquireCoverObjectUrlMock.mockImplementationOnce((_key: string, options?: AcquireCoverObjectUrlOptions) => {
      pendingSignal = options?.signal;
      return new Promise(() => {});
    });

    const view = render(<AlbumArtwork renderable track={TRACK} />);
    expect(acquireCoverObjectUrlMock).toHaveBeenCalledTimes(1);
    view.rerender(<AlbumArtwork renderable={false} track={TRACK} />);
    expect(pendingSignal?.aborted).toBe(true);

    const lease = makeLease("album-mid-1", "blob:broken");
    acquireCoverObjectUrlMock.mockResolvedValueOnce(lease);
    view.rerender(<AlbumArtwork renderable track={TRACK} />);
    const img = await screen.findByAltText("纸月光专辑封面");
    fireEvent.error(img);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("svg")).toBeInTheDocument();
  });
});
