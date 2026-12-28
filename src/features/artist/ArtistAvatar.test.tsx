import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ArtistAvatar } from "./ArtistAvatar";

const { getArtistImage } = vi.hoisted(() => ({ getArtistImage: vi.fn() }));
vi.mock("../../backend/coverAdapter", () => ({ getArtistImage }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); getArtistImage.mockReset(); });

it("defers NetEase list avatars with a thumbnail while detail and QQ keep original keys", async () => {
  const key = "ne_" + "b".repeat(64);
  let show!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      show = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  });
  getArtistImage.mockRejectedValue(new Error("fixture unavailable"));
  const artist = { id: "netease:artist:1", name: "Artist", avatarCacheKey: key };
  const view = render(<ArtistAvatar artist={artist} thumbnail />);
  expect(getArtistImage).not.toHaveBeenCalled();
  await act(async () => show());
  expect(getArtistImage).toHaveBeenCalledExactlyOnceWith(key + "_300");
  await act(async () => view.rerender(<ArtistAvatar artist={artist} />));
  expect(getArtistImage.mock.calls).toEqual([[key + "_300"], [key]]);
  await act(async () => view.rerender(<ArtistAvatar artist={{ ...artist, avatarCacheKey: "qq-avatar" }} size="compact" />));
  expect(getArtistImage.mock.calls).toEqual([[key + "_300"], [key], ["qq-avatar"]]);
});
