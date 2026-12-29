import { useSyncExternalStore } from "react";
import { getGameModeEnabledSnapshot, subscribeGameModeEnabled } from "./gameModeState";
import { usePlayerSelector } from "./playerStore";
import "./playing-bars.css";

export function PlayingBars() {
  const playing = usePlayerSelector(state => state.isPlaying && !state.playbackError);
  const gameMode = useSyncExternalStore(subscribeGameModeEnabled, getGameModeEnabledSnapshot);
  return (
    <svg className="playing-bars" aria-hidden="true" data-animated={playing && !gameMode}
      width="15" height="15" viewBox="0 0 16 16" fill="currentColor">
      <rect x="1" y="5" width="3" height="9" rx="1.5" />
      <rect x="6.5" y="1" width="3" height="13" rx="1.5" />
      <rect x="12" y="7" width="3" height="7" rx="1.5" />
    </svg>
  );
}
