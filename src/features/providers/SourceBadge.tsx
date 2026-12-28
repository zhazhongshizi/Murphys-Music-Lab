import { trackProvider } from "../../contracts/providerIdentity";
import type { VideoPartMetadata } from "../../contracts/providers";
import { SOURCE_LABELS } from "./DesktopProviders";
import { ProviderIcon } from "./ProviderIcon";

export function SourceBadge({ track, icon = false }: { track: { id: string; video?: VideoPartMetadata }; icon?: boolean }) {
  const source = trackProvider(track.id);
  const label = `${source ? SOURCE_LABELS[source] : "未知来源"}${track.video ? ` · P${track.video.partNumber}` : ""}`;
  const title = track.video ? `${label} · ${track.video.partTitle}` : label;
  if (icon && source) {
    return (
      <span className="playback-source" role="img" aria-label={`曲目来源：${title}`} title={title}>
        <ProviderIcon source={source} colored size={19} />
        {track.video && <span>P{track.video.partNumber}</span>}
      </span>
    );
  }
  return <span className="provider-badge" aria-label="曲目来源" title={title}>{label}</span>;
}
