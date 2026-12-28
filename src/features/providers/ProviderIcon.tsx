import type { ProviderId } from "../../contracts/providers";
import "./provider-icon.css";

const symbols = {
  qqmusic: <path fill="currentColor" fillRule="evenodd" d="M19.4 5.4A9.8 9.8 0 1 1 10.3 2.6c.2 1.9.9 3.7 1.7 5.3l1.6 3.5c-.8-.3-1.8-.2-2.8.1-2.6.8-4.2 2.9-3.6 4.8.6 1.9 3.3 2.5 5.7 1.5 2.4-.9 3.7-2.8 3-4.8l-1.8-5c1.7 1.1 4.2 1.7 4.5 4.2 1-1.8-.3-4-2.2-5.4-1.9-1.4-3.4-2.5-4.1-4.4a9.8 9.8 0 0 1 7.1 3Z"/>,
  netease: <path d="M16.1 2.2c-3.2-.3-5.3 2-4.5 5.3l1.9 6.6c.5 1.8-.5 3.2-2.2 3.2-1.9.1-3.4-1.4-3.4-3.4 0-3.4 4.1-6.4 7.5-6.1 4.1.3 6.1 3.5 5.6 7-.6 4.1-4.9 7.1-9.8 6.6C5.8 20.9 2 16.5 2.8 11c.6-4 3.6-7.1 7.1-7.9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>,
  bilibili: <g stroke="currentColor" fill="none" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round"><rect x="2.1" y="6.6" width="19.8" height="14.2" rx="3.8"/><path d="m6.9 2.5 4 4m6.2-4-4 4M8.2 12v3.1m7.6-3.1v3.1"/></g>,
  local: (
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="M13 16v-5l3-1" />
      <ellipse cx="11.5" cy="16" rx="1.5" ry="1" />
    </g>
  ),
};

export function ProviderIcon({ source, colored, size = 21 }: {
  source: ProviderId;
  colored: boolean;
  size?: number;
}) {
  return (
    <svg aria-hidden="true" data-brand={colored ? source : undefined}
      className="provider-icon" width={size} height={size} viewBox="0 0 24 24">
      {symbols[source]}
    </svg>
  );
}
