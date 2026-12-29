import type { ReactNode } from "react";
import discoveryCompass from "../assets/icons/discovery-compass.png";
import memoryTape from "../assets/icons/memory-tape.png";

const generatedIcons = { discovery: discoveryCompass, "memory-tape": memoryTape };
type GeneratedIconName = keyof typeof generatedIcons;

export type IconName = GeneratedIconName
  | "arrow-up-right"
  | "status-dot"
  | "back"
  | "close"
  | "cassette-add"
  | "cassette-heart"
  | "check"
  | "chevron-left"
  | "chevron-right"
  | "cloud"
  | "copy"
  | "down"
  | "edit"
  | "eject"
  | "expand"
  | "eye"
  | "heart"
  | "folder-music"
  | "grip"
  | "history"
  | "library"
  | "maximize"
  | "mini-window"
  | "minimize"
  | "more"
  | "mute"
  | "next"
  | "pause"
  | "pin"
  | "play"
  | "play-next"
  | "playlist-add"
  | "previous"
  | "queue"
  | "refresh"
  | "repeat"
  | "restore"
  | "rotate"
  | "search"
  | "sequence"
  | "settings"
  | "statistics"
  | "shuffle"
  | "trash"
  | "up"
  | "user"
  | "video"
  | "volume";

export interface IconProps {
  name: IconName;
  size?: number;
}

export function Icon({ name, size = 20 }: IconProps) {
  if (name === "discovery" || name === "memory-tape") {
    // GPT Image glyphs use white on black; luminance masks retain currentColor.
    const maskImage = `url("${generatedIcons[name]}")`;
    return (
      <span
        aria-hidden="true"
        className="icon icon--generated"
        style={{
          display: "inline-block", width: size, height: size, backgroundColor: "currentColor",
          maskImage, maskMode: "luminance", maskSize: "contain", maskPosition: "center", maskRepeat: "no-repeat",
          WebkitMaskImage: maskImage, WebkitMaskSize: "contain", WebkitMaskPosition: "center", WebkitMaskRepeat: "no-repeat",
        }}
      />
    );
  }

  const paths: Record<Exclude<IconName, GeneratedIconName>, ReactNode> = {
    "arrow-up-right": <path d="M5 19 19 5M6 5h13v13" />,
    "status-dot": <circle cx="12" cy="12" r="8" fill="currentColor" stroke="none" />,
    back: <path d="m15 18-6-6 6-6M9 12h11" />,
    close: <path d="M6 6l12 12M18 6 6 18" />,
    "cassette-add": <><path d="M11 17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5M9.8 9h4.4M17.5 14v7M14 17.5h7" /><circle cx="8" cy="9" r="1.8" /><circle cx="16" cy="9" r="1.8" /></>,
    "cassette-heart": <><path d="M10.5 17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5M9.8 9h4.4" /><circle cx="8" cy="9" r="1.8" /><circle cx="16" cy="9" r="1.8" /><path d="m17.5 21.3-3.4-3.3a2.2 2.2 0 0 1 3.1-3.1l.3.3.3-.3a2.2 2.2 0 0 1 3.1 3.1Z" fill="currentColor" strokeWidth="1.2" /></>,
    check: <path d="m5 12.5 4.5 4.5L19 7" />,
    "chevron-left": <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />,
    "chevron-right": <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />,
    cloud: <path d="M17.5 19H7a4.5 4.5 0 0 1-.4-8.98A6 6 0 0 1 18.2 8.6 4 4 0 0 1 17.5 19Z" />,
    copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
    down: <path d="m8 10 4 4 4-4" />,
    edit: <path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />,
    eject: <path d="m12 6 7 8H5l7-8ZM5 18h14" />,
    expand: <path d="M15 3h6v6M9 21H3v-6M21 3l-6.8 6.8M3 21l6.8-6.8" />,
    eye: <><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="2.5" /></>,
    heart: <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z" />,
    "folder-music": <><path d="M21 18V8a2 2 0 0 0-2-2h-7l-2-2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2ZM11 15v-5l6-1v5M11 10l6-1" /><ellipse cx="9.5" cy="15.5" rx="1.5" ry="1" /><ellipse cx="15.5" cy="14.5" rx="1.5" ry="1" /></>,
    grip: <><circle cx="9" cy="6" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="6" r="1.2" fill="currentColor" stroke="none" /><circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="9" cy="18" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="18" r="1.2" fill="currentColor" stroke="none" /></>,
    history: <path d="M3 3v6h6M3.6 8.5a9 9 0 1 1-.2 7M12 7v5l4 2.5" />,
    library: <path d="M4 4h4v16H4zM10 4h4v16h-4zM16.5 5.5l3-1 4.2 14.2-3 1z" />,
    maximize: <path d="M6 6h12v12H6z" />,
    "mini-window": <><rect x="3" y="4" width="18" height="16" rx="2.5" /><rect x="12" y="12.5" width="6.5" height="5" rx="1" /></>,
    minimize: <path d="M5 12h14" />,
    more: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />,
    mute: <path d="M11 5 6 9H2v6h4l5 4V5ZM19 9l-6 6M13 9l6 6" />,
    next: <path d="m6 5 10 7L6 19V5ZM18 5v14" />,
    pause: <path d="M8 5v14M16 5v14" strokeWidth="3" />,
    pin: <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z" />,
    play: <path d="m7 5 11 7-11 7V5Z" />,
    "play-next": <path d="M7 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 3-1.7l14 8a2 2 0 0 1 0 3.4l-2 1.1M12 13.5v8M8 17.5h8" />,
    "playlist-add": <><path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-3.6L6 21V4.5Z" /><path d="M12.2 12.8V7.6l2.8-.8" /><circle cx="10.8" cy="12.8" r="1.4" /></>,
    previous: <path d="m18 5-10 7 10 7V5ZM6 5v14" />,
    queue: <path d="M4 6h11M4 11h11M4 16h7M19 14v6M16 17h6" />,
    refresh: <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4.5h-4.5" />,
    repeat: <path d="m17 2 4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3" />,
    restore: <path d="M9 5h10v10M5 9h10v10H5z" />,
    rotate: <path d="M4.5 11A7.5 7.5 0 0 1 18.5 7M19 4v3.5h-3.5M19.5 13A7.5 7.5 0 0 1 5.5 17M5 20v-3.5h3.5" />,
    search: <path d="m21 21-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z" />,
    sequence: <path d="M4 7h15M16 4l3 3-3 3M4 17h15M16 14l3 3-3 3" />,
    settings: <><path d="m9.5 3-.6 2.3-1.5.9L5 5.6 2.5 10l1.8 1.7v1.6L2.5 15 5 19.4l2.4-.6 1.5.9.6 2.3h5l.6-2.3 1.5-.9 2.4.6 2.5-4.4-1.8-1.7v-1.6l1.8-1.7L19 5.6l-2.4.6-1.5-.9-.6-2.3Z" /><circle cx="12" cy="12.5" r="3.2" /></>,
    statistics: <path d="M5 20V12M12 20V4M19 20V8" strokeWidth="2.2" />,
    shuffle: <path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />,
    trash: <path d="M4 7h16M9 11v6M15 11v6M6 7l1 14h10l1-14M9 7V4h6v3" />,
    up: <path d="m8 14 4-4 4 4" />,
    user: <path d="M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z" />,
    video: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m10 9.5 5 2.5-5 2.5v-5Z" /></>,
    volume: <path d="M11 5 6 9H2v6h4l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" />,
  };

  return (
    <svg
      aria-hidden="true"
      className="icon"
      style={name === "arrow-up-right" || name === "status-dot" ? { verticalAlign: "middle" } : undefined}
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
    >
      <g
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      >
        {paths[name]}
      </g>
    </svg>
  );
}
