import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginPlaybackSession } from "./playbackTransport";

import {
  COVER_COMMAND,
  CoverAdapterError,
  acquireCoverObjectUrl,
  getArtistImage,
  getCoverImage,
  getPlaylistImage,
  parseCoverPayload,
} from "./coverAdapter";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

function setTauriRuntime(enabled: boolean) {
  if (enabled) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
  } else {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  }
}

describe("封面 IPC 适配器", () => {
  beforeEach(() => {
    beginPlaybackSession();
    invokeMock.mockReset();
    setTauriRuntime(false);
  });

  afterEach(() => setTauriRuntime(false));

  it("在桌面端只调用 cover_get 并解码受限的图片字节", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({ mimeType: "image/jpeg", bytes: [255, 216, 255, 217] });

    await expect(getCoverImage("album-mid-1")).resolves.toMatchObject({
      mimeType: "image/jpeg",
      bytes: new Uint8Array([255, 216, 255, 217]),
    });
    expect(invokeMock).toHaveBeenCalledWith(COVER_COMMAND, { cacheKey: "album-mid-1" });
  });

  it("isolates playlist cache keys and coalesces their image requests", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({ mimeType: "image/png", bytes: [137,80,78,71] });
    await Promise.all([getPlaylistImage("pl_digest"), getPlaylistImage("pl_digest")]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(COVER_COMMAND, {cacheKey:"pl_digest",kind:"playlist"});
    await getCoverImage("pl_digest");
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("浏览器预览不访问 Tauri，且拒绝未知 MIME、越界字节和路径键", async () => {
    await expect(getCoverImage("album/mid")).rejects.toMatchObject({ code: "QMG-COVER-002" });
    await expect(getCoverImage("album-mid-1")).rejects.toMatchObject({ code: "QMG-COVER-001" });
    expect(invokeMock).not.toHaveBeenCalled();

    expect(() => parseCoverPayload({ mimeType: "image/gif", bytes: [1] })).toThrow(CoverAdapterError);
    expect(() => parseCoverPayload({ mimeType: "image/png", bytes: [256] })).toThrow(CoverAdapterError);
    expect(() => parseCoverPayload({ mimeType: "image/png", bytes: [] })).toThrow(CoverAdapterError);
  });

  it("歌手头像使用独立的受控 kind，不改变专辑封面 payload", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({ mimeType: "image/png", bytes: [137, 80, 78, 71] });

    await expect(getArtistImage("artist-mid-1")).resolves.toMatchObject({
      mimeType: "image/png",
      bytes: new Uint8Array([137, 80, 78, 71]),
    });
    expect(invokeMock).toHaveBeenCalledWith(COVER_COMMAND, {
      cacheKey: "artist-mid-1",
      kind: "artist",
    });
  });

  it("拒绝无效歌手头像缓存键且不触发 IPC", async () => {
    setTauriRuntime(true);
    await expect(getArtistImage("artist/mid")).rejects.toMatchObject({ code: "QMG-COVER-002" });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("收敛底层 IPC 错误，不把原始错误文本交给渲染层", async () => {
    setTauriRuntime(true);
    invokeMock.mockRejectedValue(new Error("Cookie=SENTINEL; filesystem path"));

    await expect(getCoverImage("album-mid-1")).rejects.toMatchObject({ code: "QMG-COVER-001" });
    try {
      await getCoverImage("album-mid-1");
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain("SENTINEL");
    }
  });
  it("合并并发读取，复用已解码字节，区分头像且失败可重新读取", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({ mimeType: "image/png", bytes: [1, 2, 3] });
    const images = await Promise.all(Array.from({ length: 20 }, () => getCoverImage("shared")));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(images.every(image => image === images[0])).toBe(true);
    expect(await getCoverImage("shared")).toBe(images[0]);
    await getArtistImage("shared");
    expect(invokeMock).toHaveBeenCalledTimes(2);
    invokeMock.mockRejectedValueOnce(new Error("temporary"));
    await expect(getCoverImage("retry")).rejects.toBeInstanceOf(CoverAdapterError);
    await expect(getCoverImage("retry")).resolves.toMatchObject({ bytes: new Uint8Array([1, 2, 3]) });
  });
  it("会话切换不会把迟到封面装入新会话缓存", async () => {
    setTauriRuntime(true);
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const old = getCoverImage("shared");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    beginPlaybackSession();
    invokeMock.mockResolvedValue({ mimeType: "image/png", bytes: [2] });
    const current = await getCoverImage("shared");
    finish({ mimeType: "image/png", bytes: [1] }); await old;
    expect(await getCoverImage("shared")).toBe(current);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
  it("二进制快速路径保留受限视图且仍拒绝空字节、超限与未知字段", () => {
    const bytes = new Uint8Array([1, 2, 3]).subarray(1);
    expect(parseCoverPayload({ mimeType: "image/png", bytes }).bytes).toBe(bytes);
    expect(parseCoverPayload({ mimeType: "image/png", bytes: bytes.buffer }).bytes.byteLength).toBe(3);
    for (const bytes of [new Uint8Array(), new ArrayBuffer(2 * 1024 * 1024 + 1)]) {
      expect(() => parseCoverPayload({ mimeType: "image/png", bytes })).toThrow(CoverAdapterError);
    }
    expect(() => parseCoverPayload({ mimeType: "image/png", bytes, cookie: "private" })).toThrow(CoverAdapterError);
  });
  it("LRU 保留最近访问封面并淘汰最早未使用封面", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({ mimeType: "image/png", bytes: [1] });
    for (let i = 0; i < 128; i++) await getCoverImage(`cover-${i}`);
    await getCoverImage("cover-0");
    await getCoverImage("cover-128");
    await getCoverImage("cover-0");
    expect(invokeMock).toHaveBeenCalledTimes(129);
    await getCoverImage("cover-1");
    expect(invokeMock).toHaveBeenCalledTimes(130);
  });
});

describe("acquireCoverObjectUrl 共享 Blob URL 资源", () => {
  let nextBlobId = 0;
  const createObjectUrlMock = vi.fn((_blob: Blob) => `blob:cover-${++nextBlobId}`);
  const revokeObjectUrlMock = vi.fn();

  beforeEach(() => {
    beginPlaybackSession();
    invokeMock.mockReset();
    setTauriRuntime(true);
    nextBlobId = 0;
    createObjectUrlMock.mockClear();
    revokeObjectUrlMock.mockClear();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrlMock });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrlMock });
  });

  afterEach(() => setTauriRuntime(false));

  it("并发消费者共享一次 IPC 与一个 Blob URL，最后一位释放后才撤销一次，且重复 release 幂等", async () => {
    let resolveIpc!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveIpc = resolve; }));

    const p1 = acquireCoverObjectUrl("shared-a");
    const p2 = acquireCoverObjectUrl("shared-a");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));

    resolveIpc({ mimeType: "image/jpeg", bytes: [255, 216, 255, 217] });
    const [lease1, lease2] = await Promise.all([p1, p2]);

    expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(lease1.url).toBe("blob:cover-1");
    expect(lease2.url).toBe("blob:cover-1");
    expect(lease1.mimeType).toBe("image/jpeg");
    expect(lease1.cacheKey).toBe("shared-a");

    // 活跃期间再次获取也复用同一个 Blob URL
    const lease3 = await acquireCoverObjectUrl("shared-a");
    expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(lease3.url).toBe("blob:cover-1");

    // 第一个消费者释放与重复释放均不撤销 URL
    lease1.release();
    lease1.release();
    expect(revokeObjectUrlMock).not.toHaveBeenCalled();

    // 第二个消费者释放仍不撤销（lease3 仍持有）
    lease2.release();
    expect(revokeObjectUrlMock).not.toHaveBeenCalled();

    // 最后一个消费者释放时撤销一次，再重复释放也不再调用
    lease3.release();
    lease3.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:cover-1");
  });

  it("入口已取消或所有等待者在解析前取消时跳过 URL.createObjectURL", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(acquireCoverObjectUrl("aborted-entry", { signal: preAborted.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();

    let resolveIpc!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveIpc = resolve; }));
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = acquireCoverObjectUrl("all-aborted", { signal: c1.signal });
    const p2 = acquireCoverObjectUrl("all-aborted", { signal: c2.signal });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));

    c1.abort();
    c2.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });

    resolveIpc({ mimeType: "image/png", bytes: [1, 2, 3] });
    await Promise.resolve();
    await Promise.resolve();
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(revokeObjectUrlMock).not.toHaveBeenCalled();
  });

  it("部分等待者取消后，其余存活等待者仍正常获取单一 Blob URL", async () => {
    let resolveIpc!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveIpc = resolve; }));
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = acquireCoverObjectUrl("partial-abort", { signal: c1.signal });
    const p2 = acquireCoverObjectUrl("partial-abort", { signal: c2.signal });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });

    resolveIpc({ mimeType: "image/png", bytes: [1, 2, 3] });
    const lease2 = await p2;
    expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
    lease2.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
  });

  it("支持 A -> B -> A 快速切换与多消费者下复用未释放的 A", async () => {
    let resolveA1!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveA1 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));

    const ctrlA1 = new AbortController();
    const pendingA1 = acquireCoverObjectUrl("track-a", { signal: ctrlA1.signal });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    ctrlA1.abort();
    await expect(pendingA1).rejects.toMatchObject({ name: "AbortError" });

    const pendingB = acquireCoverObjectUrl("track-b");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2));
    resolveB({ mimeType: "image/jpeg", bytes: [2] });
    const leaseB = await pendingB;
    leaseB.release();

    const pendingA2 = acquireCoverObjectUrl("track-a");
    resolveA1({ mimeType: "image/jpeg", bytes: [1] });
    const leaseA2 = await pendingA2;
    expect(leaseA2.cacheKey).toBe("track-a");
    expect(createObjectUrlMock).toHaveBeenCalledTimes(2);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith(leaseB.url);

    // 当另一位消费者（如调色）仍持有 track-a 时，再次切回 track-a 直接复用
    const leaseA3 = await acquireCoverObjectUrl("track-a");
    expect(leaseA3.url).toBe(leaseA2.url);
    expect(createObjectUrlMock).toHaveBeenCalledTimes(2);
    leaseA2.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
    leaseA3.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(2);
  });

  it("IPC 或 URL.createObjectURL 失败时不缓存失败，后续重试可成功", async () => {
    invokeMock.mockRejectedValueOnce(new Error("transient ipc error"));
    await expect(acquireCoverObjectUrl("retry-key")).rejects.toBeInstanceOf(CoverAdapterError);
    expect(createObjectUrlMock).not.toHaveBeenCalled();

    invokeMock.mockResolvedValueOnce({ mimeType: "image/png", bytes: [9, 8, 7] });
    createObjectUrlMock.mockImplementationOnce(() => {
      throw new Error("blob creation failed");
    });
    await expect(acquireCoverObjectUrl("retry-key")).rejects.toThrow("blob creation failed");

    const lease = await acquireCoverObjectUrl("retry-key");
    expect(lease.url).toBe("blob:cover-1");
    expect(invokeMock).toHaveBeenCalledTimes(2);
    lease.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:cover-1");
  });

  it("会话切换隔离新旧会话 URL，旧会话释放时不误删也不误撤新会话条目", async () => {
    invokeMock
      .mockResolvedValueOnce({ mimeType: "image/png", bytes: [1] })
      .mockResolvedValueOnce({ mimeType: "image/png", bytes: [2] });

    const oldLease = await acquireCoverObjectUrl("same-key");
    expect(oldLease.url).toBe("blob:cover-1");

    beginPlaybackSession();
    expect(revokeObjectUrlMock).not.toHaveBeenCalled();

    const newLease = await acquireCoverObjectUrl("same-key");
    expect(newLease.url).toBe("blob:cover-2");
    expect(createObjectUrlMock).toHaveBeenCalledTimes(2);

    // 释放旧会话租约：只撤销 blob:cover-1，不影响新会话中的 blob:cover-2
    oldLease.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:cover-1");

    const newLease2 = await acquireCoverObjectUrl("same-key");
    expect(newLease2.url).toBe("blob:cover-2");
    expect(createObjectUrlMock).toHaveBeenCalledTimes(2);

    newLease.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
    newLease2.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(2);
    expect(revokeObjectUrlMock).toHaveBeenLastCalledWith("blob:cover-2");
  });

  it("会话切换前仍在途的请求在新会话后完成时，不会污染新会话活跃表且可正常释放", async () => {
    let resolveOld!: (value: unknown) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ mimeType: "image/png", bytes: [2] });

    const oldPromise = acquireCoverObjectUrl("inflight-key");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));

    beginPlaybackSession();
    resolveOld({ mimeType: "image/png", bytes: [1] });
    const oldLease = await oldPromise;
    expect(oldLease.url).toBe("blob:cover-1");

    const newLease = await acquireCoverObjectUrl("inflight-key");
    expect(newLease.url).toBe("blob:cover-2");

    oldLease.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:cover-1");
    newLease.release();
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:cover-2");
  });
});
