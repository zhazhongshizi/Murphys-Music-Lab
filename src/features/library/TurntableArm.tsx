import { memo, useId } from "react";

// Keep the tonearm pivot and graduations aligned with the platter at every size.
export const TurntableArm = memo(function TurntableArm() {
  const prefix = useId();
  return (
    <svg className="tt-gear" viewBox="0 0 600 480" aria-hidden="true">
      <defs>
        <linearGradient id={`${prefix}-metal`} x1="0" x2="1" y1="0" y2=".8">
          <stop stopColor="#fff"/>
          <stop offset=".29" stopColor="#93a5ac"/>
          <stop offset=".56" stopColor="#4a5968"/>
          <stop offset=".8" stopColor="#d4e2e9"/>
          <stop offset="1" stopColor="#8193a1"/>
        </linearGradient>
        <linearGradient id={`${prefix}-shaft`}>
          <stop stopColor="#202d39"/>
          <stop offset=".17" stopColor="#a8bcc7"/>
          <stop offset=".36" stopColor="#fff"/>
          <stop offset=".6" stopColor="#b3c4cb"/>
          <stop offset=".86" stopColor="#697c89"/>
          <stop offset="1" stopColor="#273441"/>
        </linearGradient>
        <linearGradient id={`${prefix}-black`}>
          <stop stopColor="#0a1018"/>
          <stop offset=".18" stopColor="#394653"/>
          <stop offset=".46" stopColor="#24323d"/>
          <stop offset=".9" stopColor="#0c141c"/>
          <stop offset="1" stopColor="#445462"/>
        </linearGradient>
        <filter id={`${prefix}-drop`} x="-60%" y="-60%" width="240%" height="240%">
          <feDropShadow dx="1.5" dy="5" stdDeviation="4" floodColor="#03070f" floodOpacity=".8"/>
        </filter>
        <g id={`${prefix}-screw`}>
          <circle r="6" fill="#13212c" stroke="#cedfeb" strokeOpacity=".38"/>
          <circle r="4" fill={`url(#${prefix}-metal)`}/>
          <path d="M-3 2L3 -2" stroke="#20303f" strokeWidth="1.6"/>
        </g>
      </defs>
      <use href={`#${prefix}-screw`} x="22" y="22"/>
      <use href={`#${prefix}-screw`} x="578" y="22"/>
      <use href={`#${prefix}-screw`} x="22" y="458"/>
      <use href={`#${prefix}-screw`} x="578" y="458"/>
      <g stroke="#dbe6e7" opacity=".74" strokeWidth="1.6">{Array.from({ length: 25 }, (_, i) => (
        <path key={i} transform={`rotate(${i * 10 - 120} 526 395)`} d={i % 6 ? "M526 349v4" : "M526 349v8"} />
      ))}</g>
        <g transform="translate(523 300)" fill="#cad9dd">
          <circle r="5" fill="#122430"/>
          <circle r="3.5" fill="#b0edc4"/>
          <circle r="7" fill="#8bffc5" opacity=".1"/>
          <text x="11" y="4" fontSize="12" fontFamily="Consolas">33⅓</text>
        </g>
        <g transform="translate(522 113)" filter={`url(#${prefix}-drop)`}>
          <circle r="48" fill="#111a25" stroke="#758492"/>
          <circle r="43" fill={`url(#${prefix}-metal)`}/>
          <circle r="38" fill={`url(#${prefix}-black)`} stroke="#091423" strokeWidth="3"/>
          <circle r="31" fill="#101922" stroke="#8ea1b2"/>
        </g>
        <g transform="translate(530 216)" filter={`url(#${prefix}-drop)`}>
          <rect x="-9" y="-26" width="19" height="52" rx="8" fill="#111920" stroke="#5d6978"/>
          <path d="M-29 0H8" stroke="#08101b" strokeWidth="13"/>
          <path d="M-29 -3H8" stroke="#8899a8" strokeWidth="3"/>
          <circle r="6" fill={`url(#${prefix}-metal)`}/>
        </g>
        <g className="tt-arm">
          <g filter={`url(#${prefix}-drop)`}>
            <g transform="translate(518 113) rotate(24)">
              <rect x="-9" y="-89" width="18" height="297" rx="5" fill={`url(#${prefix}-shaft)`}/>
              <rect x="-18" y="-82" width="36" height="39" rx="5" fill={`url(#${prefix}-black)`} stroke="#0c1420"/>
              <rect x="-18" y="-80" width="36" height="3" rx="1" fill={`url(#${prefix}-shaft)`}/>
              <rect x="-16" y="-53" width="32" height="4" fill={`url(#${prefix}-shaft)`}/>
              <rect x="-16" y="-39" width="32" height="74" rx="5" fill={`url(#${prefix}-black)`}/>
              <circle r="25" fill={`url(#${prefix}-metal)`} stroke="#10151d" strokeWidth="2"/>
              <circle r="20" fill="#2b3947" stroke="#a9b7c0"/>
              <circle r="15" fill={`url(#${prefix}-metal)`}/>
              <circle r="10" fill="#26323e"/>
              <circle r="5" fill={`url(#${prefix}-metal)`}/>
              <path d="M-8 48H8M-8 52H8M-8 188H8" stroke="#2e4151" strokeWidth="2"/>
              <rect x="-11" y="195" height="23" width="22" fill={`url(#${prefix}-black)`} rx="3"/>
              <g transform="translate(0 211) rotate(19)">
                <path d="M0 18H41L51 12" stroke="#09151c" strokeWidth="7" strokeLinecap="round"/>
                <path d="M0 16H41L51 10" stroke="#afc1c9" strokeWidth="3" strokeLinecap="round"/>
                <rect x="-11" y="35" width="22" height="23" fill="#88bcaf" rx="3"/>
                <path d="M-10 0H10L17 12V50H-17V12Z" fill={`url(#${prefix}-black)`} stroke="#050c14" strokeWidth="2"/>
                <rect x="-11" y="16" width="22" height="28" rx="3" fill="#263543"/>
                <g fill={`url(#${prefix}-metal)`}>
                  <circle cx="-7" cy="22" r="2.5"/>
                  <circle cx="7" cy="22" r="2.5"/>
                </g>
                <path stroke="#b1c8c7" strokeWidth="2.5" strokeLinecap="round" d="M-5 35v3M0 30v8M5 33v5"/>
              </g>
            </g>
          </g>
        </g>
      </svg>
  );
});
