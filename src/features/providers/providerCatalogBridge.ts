import type { CatalogSong } from "../../contracts/catalog";
import type { CatalogEntity } from "../../contracts/catalogBrowse";
import { providerErrorMessages } from "../../contracts/providerErrors";
import type {
  ProviderAlbum,
  ProviderArtist,
  ProviderRecommendedPlaylist,
  ProviderTrack,
} from "../../contracts/providers";
import { ProviderAdapterError } from "../../backend/providersAdapter";

export function isNeteaseEntityId(id: string): boolean {
  return (
    id.startsWith("netease:artist:") ||
    id.startsWith("netease:album:") ||
    id.startsWith("netease:playlist:")
  );
}

export function catalogSongFromProviderTrack(track: ProviderTrack): CatalogSong {
  const playable = track.availability === "unknown";
  return {
    providerId: track.providerId,
    id: track.id,
    ...(track.coverCacheKey ? { coverCacheKey: track.coverCacheKey } : {}),
    title: track.title,
    subtitle: "",
    artists: track.artists?.length ? track.artists : [{ id: "0", name: track.artist }],
    artist: track.artist,
    album: track.album,
    ...(track.albumId ? { albumId: track.albumId } : {}),
    durationMs: track.durationMs,
    // Catalog metadata cannot attest to the negotiated playback quality.
    qualityCandidates: [],
    availability: {
      status: playable ? "unknown" : "unavailable",
      requiresSubscription: false,
    },
  };
}

export function catalogEntityFromProviderArtist(artist: ProviderArtist): CatalogEntity {
  return {
    kind: "artist",
    id: artist.id,
    name: artist.name,
    description: artist.description,
    ...(artist.avatarCacheKey ? { avatarCacheKey: artist.avatarCacheKey } : {}),
  };
}

export function catalogEntityFromProviderAlbum(album: ProviderAlbum): CatalogEntity {
  return {
    kind: "album",
    id: album.id,
    title: album.title,
    publishDate: album.publishDate,
    description: album.description,
    ...(album.coverCacheKey ? { coverCacheKey: album.coverCacheKey } : {}),
  };
}

export function catalogEntityFromProviderRecommendedPlaylist(
  playlist: ProviderRecommendedPlaylist,
): CatalogEntity {
  return {
    kind: "playlist",
    id: playlist.id,
    title: playlist.title,
    description: playlist.description,
    songCount: playlist.itemCount,
    listenCount: playlist.playCount,
    ...(playlist.coverCacheKey ? { coverCacheKey: playlist.coverCacheKey } : {}),
  };
}

export function formatNeteaseError(error: unknown, fallback: string): string {
  if (error instanceof ProviderAdapterError && error.upstreamCode) {
    return providerErrorMessages[error.upstreamCode];
  }
  return fallback;
}
