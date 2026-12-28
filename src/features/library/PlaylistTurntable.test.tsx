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
  act(() => vi.advanceTimersByTime(900));
  act(() => vi.advanceTimersByTime(900));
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
