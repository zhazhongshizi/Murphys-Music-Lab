import { describe, expect, it } from "vitest";
import vectors from "../../tests/fixtures/provider-v2/identities.json";
import constants from "../../contracts/protocol-v2.constants.json";
import type { Method, Request, Response } from "../../contracts/provider-v2";
import type { ProviderCapabilities, ProviderId } from "./providers";
import {
  albumProvider,
  artistProvider,
  bilibiliTrackId,
  bookmarkProvider,
  containerProvider,
  decodeTrackRef,
  neteaseAlbumId,
  neteaseArtistId,
  neteaseTrackId,
  trackProvider,
} from "./providerIdentity";

describe("multi-provider canonical identity", () => {
  it.each(vectors.tracks)("routes $id", ({ id, providerId }) => {
    expect(trackProvider(id)).toBe(providerId);
    expect(decodeTrackRef(id)).toEqual(providerId ? { id, providerId } : null);
    if (providerId) {
      expect(decodeTrackRef(id, providerId as ProviderId)).toEqual({ id, providerId });
      expect(decodeTrackRef(id, providerId === "qqmusic" ? "bilibili" : "qqmusic")).toBeNull();
    }
  });
  it.each(vectors.containers)("routes container $id", ({ id, providerId }) => {
    expect(containerProvider(id)).toBe(providerId);
    if (providerId) expect(decodeTrackRef(id)).toBeNull();
  });
  it("does not collide across platforms, parts, or round large numeric IDs", () => {
    const ids = ["123", neteaseTrackId("123"), bilibiliTrackId("BV17x411w7KC", "123"), bilibiliTrackId("BV17x411w7KC", "124")];
    expect(new Set(ids).size).toBe(4);
    expect(neteaseTrackId("9007199254740993")).toBe("netease:track:9007199254740993");
    for (const id of ["0", "01", "-1", "1\n", "1e2", "１２"]) expect(() => neteaseTrackId(id)).toThrow("invalid_track_identity");
    expect(() => bilibiliTrackId("bv17x411w7KC", "1")).toThrow();
  });
  it("routes artist, album, and bookmark identities strictly across QQ and NetEase", () => {
    expect(neteaseArtistId("6452")).toBe("netease:artist:6452");
    expect(neteaseAlbumId("34501")).toBe("netease:album:34501");
    expect(() => neteaseArtistId("0")).toThrow("invalid_artist_identity");
    expect(() => neteaseAlbumId("01")).toThrow("invalid_album_identity");
    expect(artistProvider("0025NhlN2yWrP4")).toBe("qqmusic");
    expect(artistProvider("netease:artist:6452")).toBe("netease");
    expect(artistProvider("netease:album:6452")).toBeNull();
    expect(artistProvider("local_abc")).toBeNull();
    expect(albumProvider("003RMaRI1iFoYd")).toBe("qqmusic");
    expect(albumProvider("netease:album:34501")).toBe("netease");
    expect(albumProvider("netease:artist:34501")).toBeNull();
    expect(bookmarkProvider("artist", "netease:artist:6452")).toBe("netease");
    expect(bookmarkProvider("album", "netease:album:34501")).toBe("netease");
    expect(bookmarkProvider("artist", "qq_artist_1")).toBe("qqmusic");
    expect(bookmarkProvider("artist", "netease:album:34501")).toBeNull();
    expect(bookmarkProvider("album", "netease:artist:6452")).toBeNull();
  });
  it("keeps private method maps type aligned and public capabilities usable", () => {
    // Checked by tsc: schema catalogue additions must also update the private type map.
    const names: Method[] = Object.keys(constants.methods) as (keyof typeof constants.methods)[];
    expect(new Set(names).size).toBe(42);
    expect(names).toEqual(expect.arrayContaining([
      "library.container",
      "library.likes",
      "library.verify",
      "search.suggest",
      "search.artists",
      "search.albums",
      "artist.detail",
      "artist.songs",
      "artist.albums",
      "album.detail",
      "discover.newSongs",
      "recommend.songs",
      "recommend.playlists",
      "recommend.personalFm",
      "library.createPlaylist",
      "library.deletePlaylist",
    ]));
    const request: Request = { v: 2, id: "fixture", method: "playback.resolve", params: { track: { kind: "song", songId: "123" }, preferredQuality: "auto" } };
    const response: Response<"library.addItems"> = { v: 2, id: request.id, ok: true, result: { status: "verificationPending", affectedCount: null }, warnings: [] };
    expect(response.result.status).toBe("verificationPending");
    const capabilities: ProviderCapabilities = { loginMethods: ["qr"], searchKinds: ["videos"], libraryKinds: ["created", "favorite"], writeActions: ["favorite.addVideos", "favorite.removeVideos"], lyrics: true, qualities: ["auto", "aac"] };
    expect(capabilities).toEqual(constants.capabilities.bilibili);
  });
});
