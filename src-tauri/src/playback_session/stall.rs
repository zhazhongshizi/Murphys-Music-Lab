use super::*;
use crate::multi_provider::media_bridge::Metrics;

// Longer than the bridge's 20 s read timeout. A suspended application must
// collect a fresh window of observations after waking.
const STALL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SAMPLE_GAP: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(super) struct StallWatch {
    last: Option<Sample>,
}

struct Sample {
    generation: u64,
    position_ms: u64,
    bytes: u64,
    unchanged_since: Instant,
    observed_at: Instant,
}

impl StallWatch {
    pub(super) fn poll(
        &mut self,
        session: &PlaybackSession,
        player: &PlayerSnapshot,
        metrics: Option<&Metrics>,
        now: Instant,
    ) {
        let previous = self.last.take().filter(|s| {
            s.generation == player.generation
                && now.saturating_duration_since(s.observed_at) <= MAX_SAMPLE_GAP
        });
        let Some(metrics) = metrics else { return };
        // Only a previously playing audio source can enter a mid-track stall.
        // Leave initial loads, MV fallback, pauses and natural ends alone.
        if !(player.state == PlayerState::Playing
            || (player.state == PlayerState::Loading && previous.is_some()))
            || player.position_ms == 0
            || player
                .duration_ms
                .is_some_and(|d| d.saturating_sub(player.position_ms) <= 2_000)
            || player
                .current_track
                .as_ref()
                .is_none_or(|t| t.source.is_some())
        {
            return;
        }
        let bytes = metrics.delivered_bytes.load(Ordering::Relaxed);
        let mut since = previous
            .filter(|s| s.position_ms == player.position_ms && s.bytes == bytes)
            .map_or(now, |s| s.unchanged_since);
        if now.saturating_duration_since(since) >= STALL_TIMEOUT {
            session.recover_stalled_qq(player, metrics, bytes);
            // If a concurrent command held the operation lock, keep observing
            // buffering, but require another complete window before evaluating.
            since = now;
        }
        self.last = Some(Sample {
            generation: player.generation,
            position_ms: player.position_ms,
            bytes,
            unchanged_since: since,
            observed_at: now,
        });
    }
}

impl PlaybackSession {
    fn recover_stalled_qq(&self, stalled: &PlayerSnapshot, metrics: &Metrics, bytes: u64) {
        let Some(summary) = stalled.current_track.as_ref() else {
            return;
        };
        let generation = stalled.generation;
        let intent = self.play_intent_token();
        let still_stalled = || {
            let current = self.playback.snapshot();
            self.play_intent_token() == intent
                && current.generation == generation
                && current.position_ms == stalled.position_ms
                && matches!(current.state, PlayerState::Playing | PlayerState::Loading)
                && current
                    .current_track
                    .as_ref()
                    .is_some_and(|t| t.id == summary.id)
                && metrics.delivered_bytes.load(Ordering::Relaxed) == bytes
                && *self.active_source.lock().unwrap() == Some(ActiveSource { generation, intent })
                && self.pending_resume.lock().unwrap().is_none()
                && *self.resume_transport.lock().unwrap() != Some((intent, false))
                && !self.playback.source_account_invalid()
        };
        let (track, quality) = {
            let Ok(_guard) = self.operation.try_lock() else {
                return;
            };
            let already_attempted = *self.refreshed_provider_intent.lock().unwrap() == Some(intent);
            if already_attempted || !still_stalled() {
                return;
            }
            let Some(track) = self
                .queue
                .with_view(|q| q.index_of(&summary.id).map(|i| q.items[i].clone()))
            else {
                return;
            };
            *self.refreshed_provider_intent.lock().unwrap() = Some(intent);
            *self.resume_transport.lock().unwrap() = Some((intent, true));
            (
                track,
                self.requested_quality()
                    .unwrap_or_else(|| self.default_quality()),
            )
        };

        // Resolve without holding the transport lock. Keep the old decoder
        // until the new source is ready, and discard late results on progress
        // or a user command. No new history entry or automatic queue change.
        crate::file_logging::native_event("playback_stall_detected", generation);
        let Ok(resolved) = self.playback.resolve(summary.clone(), quality) else {
            crate::file_logging::native_event("playback_stall_resolve_failed", generation);
            return;
        };
        let _guard = self.operation.lock().unwrap();
        if !still_stalled() || !self.queue.with_view(|q| q.index_of(&summary.id).is_some()) {
            crate::file_logging::native_event("playback_stall_superseded", generation);
            return;
        }
        self.cancel_preload();
        let resolved = resolved.with_smtc_metadata(track.album.clone(), track.duration_ms);
        let result = self.submit_playback(
            intent,
            track,
            summary.clone(),
            None,
            Some(resolved),
            Some(stalled.position_ms),
            true,
            quality,
        );
        crate::file_logging::native_event(
            if result.is_ok() {
                "playback_stall_reload_submitted"
            } else {
                "playback_stall_reload_failed"
            },
            generation,
        );
    }
}
