import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PlaylistTurntable } from "./PlaylistTurntable";
import { getPlaylistImage } from "../../backend/coverAdapter";

vi.mock("../../backend/coverAdapter", () => ({ getPlaylistImage: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function records() {
  return ["夜航", "运动", "通勤", "新歌"].map((title, i) => ({
    title, id: String(i), count: i + 1, open: vi.fn(), play: vi.fn(), coverCacheKey: "pl_" + i,
  }));
}

it("coalesces rapid previews and keeps play and open separate from selection", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.mocked(getPlaylistImage).mockImplementation(() => new Promise(() => {}));
  const items = records();
  const { container } = render(<PlaylistTurntable items={items} busy={false} />);
  const rows = screen.getAllByRole("button", { name: "打开歌单" });
  expect(getPlaylistImage).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
  expect(rows[1]).toHaveFocus();
  expect(container.querySelector(".tt-deck")).toHaveAttribute("data-changing", "true");
  fireEvent.click(screen.getByRole("button", { name: "预览下一张唱片" }));
  fireEvent.click(screen.getByRole("button", { name: "预览下一张唱片" }));
  act(() => vi.advanceTimersByTime(100));
  expect(getPlaylistImage).not.toHaveBeenCalledWith("pl_2");
  expect(getPlaylistImage).toHaveBeenLastCalledWith("pl_3");
  expect(container.querySelectorAll(".tt-print")).toHaveLength(1);
  expect(rows[3]).toHaveAttribute("aria-current", "true");
  for (const item of items) {
    expect(item.play).not.toHaveBeenCalled();
    expect(item.open).not.toHaveBeenCalled();
  }
  fireEvent.click(screen.getByRole("button", { name: "播放全部 新歌" }));
  expect(items[3]!.play).toHaveBeenCalledOnce();
  fireEvent.click(rows[3]!);
  expect(items[3]!.open).toHaveBeenCalledOnce();
});

it("continues clockwise from the eased angle on every change and lowers the arm only after the last one", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.mocked(getPlaylistImage).mockImplementation(() => new Promise(() => {}));
  const { container, unmount } = render(<PlaylistTurntable items={records()} busy={false} />);
  const spin = container.querySelector<HTMLElement>(".tt-spin")!;
  const deck = container.querySelector(".tt-deck");
  const animate = vi.fn((_frames: Keyframe[]) => ({
    effect: { getComputedTiming: () => ({ progress: 0.5 }) }, cancel: vi.fn(),
  }));
  Object.defineProperty(spin, "animate", { value: animate });
  const next = screen.getByRole("button", { name: "预览下一张唱片" });
  fireEvent.click(next);
  act(() => vi.advanceTimersByTime(400));
  fireEvent.click(next);
  act(() => vi.advanceTimersByTime(400));
  expect(deck).toHaveAttribute("data-changing", "true");
  fireEvent.click(next);
  expect(animate.mock.calls.map(([frames]) => frames.map(frame => frame.transform))).toEqual([
    ["rotate(0deg)", "rotate(360deg)"],
    ["rotate(180deg)", "rotate(720deg)"],
    ["rotate(90deg)", "rotate(360deg)"],
  ]);
  expect(animate.mock.results[0]?.value.cancel).toHaveBeenCalledOnce();
  expect(animate.mock.results[1]?.value.cancel).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(830));
  expect(deck).toHaveAttribute("data-changing", "false");
  expect(animate).toHaveBeenCalledTimes(3);
  unmount();
  expect(animate.mock.results[2]?.value.cancel).toHaveBeenCalledOnce();
});

it("previews only a mouse hover that lasts 100 ms", () => {
  vi.useFakeTimers();
  vi.mocked(getPlaylistImage).mockImplementation(() => new Promise(() => {}));
  const { container } = render(<PlaylistTurntable items={records()} busy={false} />);
  const rows = container.querySelectorAll(".record-row");
  fireEvent.pointerEnter(rows[1]!, { pointerType: "mouse" });
  act(() => vi.advanceTimersByTime(99));
  fireEvent.pointerLeave(rows[1]!);
  fireEvent.pointerEnter(rows[2]!, { pointerType: "mouse" });
  act(() => vi.advanceTimersByTime(99));
  expect(rows[0]).toHaveAttribute("data-active", "true");
  act(() => vi.advanceTimersByTime(1));
  expect(rows[2]).toHaveAttribute("data-active", "true");
});

function delaySecondDecode(secondUrl: string) {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const revokeObjectURL = vi.fn();
  const createObjectURL = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce(secondUrl);
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  let finishDecode!: () => void;
  const decode = vi.fn().mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise<void>(resolve => { finishDecode = resolve; }));
  vi.stubGlobal("Image", class { decode = decode; });
  return { createObjectURL, revokeObjectURL, finishDecode: () => finishDecode() };
}

it("holds the last print through slow loads, ignores stale covers and fades in the decoded winner without spinning again", async () => {
  const { createObjectURL, revokeObjectURL, finishDecode } = delaySecondDecode("blob:last");
  const image = { bytes: new Uint8Array([1]), mimeType: "image/png" as const };
  let finishOld!: (value: typeof image) => void;
  vi.mocked(getPlaylistImage).mockResolvedValueOnce(image)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce(image);
  const { container, unmount } = render(<PlaylistTurntable items={records()} busy={false} />);
  const next = screen.getByRole("button", { name: "预览下一张唱片" });
  await act(async () => vi.advanceTimersByTimeAsync(250));
  fireEvent.click(next);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  fireEvent.click(next);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.querySelector(".record-caption strong")).toHaveTextContent("通勤");
  expect(container.querySelector(".tt-deck")).toHaveAttribute("data-changing", "false");
  expect(container.querySelector("img")).toHaveAttribute("src", "blob:first");
  expect(revokeObjectURL).not.toHaveBeenCalled();
  await act(async () => finishDecode());
  expect(container.querySelectorAll(".tt-print")).toHaveLength(2);
  await act(async () => finishOld(image));
  await act(async () => vi.advanceTimersByTimeAsync(210));
  expect(container.querySelector("img")).toHaveAttribute("src", "blob:last");
  expect(container.querySelector(".tt-deck")).toHaveAttribute("data-changing", "false");
  expect(createObjectURL).toHaveBeenCalledTimes(2);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:first");
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:last");
});

it("keeps the original image when reversing mid-decode and releases the abandoned image", async () => {
  const { revokeObjectURL, finishDecode } = delaySecondDecode("blob:abandoned");
  vi.mocked(getPlaylistImage).mockResolvedValue({ bytes: new Uint8Array([1]), mimeType: "image/png" });
  const { container } = render(<PlaylistTurntable items={records()} busy={false} />);
  const rows = screen.getAllByRole("button", { name: "打开歌单" });
  await act(async () => vi.advanceTimersByTimeAsync(250));
  const original = container.querySelector(".tt-print img");
  fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
  await act(async () => vi.advanceTimersByTimeAsync(150));
  fireEvent.keyDown(rows[1]!, { key: "ArrowUp" });
  await act(async () => finishDecode());
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(rows[0]).toHaveAttribute("aria-current", "true");
  expect(container.querySelector(".tt-print img")).toBe(original);
  expect(original).toHaveAttribute("src", "blob:first");
  expect(getPlaylistImage).toHaveBeenCalledTimes(2);
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:abandoned");
});

it("skips animation for reduced motion and releases a previous cover after selection", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL });
  vi.mocked(getPlaylistImage).mockResolvedValueOnce({ bytes: new Uint8Array([1]), mimeType: "image/png" })
    .mockRejectedValueOnce(new Error("offline"));
  const { container } = render(<PlaylistTurntable items={records()} busy={false} />);
  await act(async () => {});
  expect(container.querySelector("img")).toHaveAttribute("src", "blob:test");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "预览下一张唱片" })); });
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
  expect(container.querySelector(".tt-deck")).toHaveAttribute("data-changing", "false");
  expect(container.querySelector(".tt-print svg")).toBeInTheDocument();
  expect(container.querySelector("img")).toBeNull();
});
