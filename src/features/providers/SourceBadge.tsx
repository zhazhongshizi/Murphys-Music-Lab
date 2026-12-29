import { trackProvider } from "../../contracts/providerIdentity";
import type { ProviderId, VideoPartMetadata } from "../../contracts/providers";
import { SOURCE_LABELS } from "./DesktopProviders";
import { ProviderIcon } from "./ProviderIcon";

export function SourceMark({ source, video, label = "来源" }: { source: ProviderId; video?: VideoPartMetadata; label?: string }) {
  const title = video ? `${SOURCE_LABELS[source]} · P${video.partNumber} · ${video.partTitle}` : SOURCE_LABELS[source];
  return (
    <span className="playback-source" role="img" aria-label={`${label}：${title}`} title={title}>
      <ProviderIcon source={source} colored size={16} />
      {video && <span>P{video.partNumber}</span>}
    </span>
  );
}

export function SourceBadge({ track, icon = true }: { track: { id: string; video?: VideoPartMetadata }; icon?: boolean }) {
  const source = trackProvider(track.id);
  if (icon && source) return <SourceMark source={source} video={track.video} label="曲目来源" />;
  const label = `${source ? SOURCE_LABELS[source] : "未知来源"}${track.video ? ` · P${track.video.partNumber}` : ""}`;
  const title = track.video ? `${label} · ${track.video.partTitle}` : label;
  return <span className="provider-badge" aria-label="曲目来源" title={title}>{label}</span>;
}
