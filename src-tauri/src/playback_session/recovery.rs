use super::*;

// Never hold a failure-state guard while waiting for the operation lock or a provider.
impl PlaybackSession {
    pub(super) fn refresh_expired_source(
        &self,
        guard: std::sync::MutexGuard<'_, ()>,
    ) -> Result<PlayerSnapshot, PlaybackSessionError> {
        let snapshot = self.playback.snapshot();
        let intent = self.play_intent.load(Ordering::SeqCst);
        if !self.active_source.lock().unwrap().is_some_and(|source| {
            source.intent == intent && source.generation == snapshot.generation
        }) {
            return Err(PlaybackSessionError::Superseded);
        }
        let current = snapshot
            .current_track
            .as_ref()
            .ok_or(PlaybackSessionError::Playback(PlaybackError::Unavailable))?;
        if intent != 0 && self.refreshing_intent.load(Ordering::SeqCst) == intent {
            self.update_resume_transport(true);
            return Ok(snapshot);
        }
        let track = self
            .queue
            .track(&current.id)
            .ok_or(PlaybackSessionError::Playback(PlaybackError::Unavailable))?;
        let quality = self.requested_quality().unwrap_or(PlaybackQuality::Auto);
        let mut refreshed = self
            .refreshed_provider_intent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *refreshed == Some(intent) {
            drop(refreshed);
            self.schedule_failed_track(intent, &track);
            return Err(PlaybackSessionError::Playback(PlaybackError::Unavailable));
        }
        *refreshed = Some(intent);
        drop(refreshed);
        self.refreshing_intent.store(intent, Ordering::SeqCst);
        *self.resume_transport.lock().unwrap() = Some((intent, true));
        drop(guard);
        let summary = TrackSummary {
            id: track.id.clone(),
            title: track.title.clone(),
            artist: track.artist.clone(),
            source: None,
        };
        let resolved = self.playback.resolve(summary.clone(), quality);
        let _guard = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ =
            self.refreshing_intent
                .compare_exchange(intent, 0, Ordering::SeqCst, Ordering::SeqCst);
        let now = self.player_snapshot_with_pending_seek();
        if self.play_intent_token() != intent
            || now.generation != snapshot.generation
            || !self.queue.with_view(|q| q.index_of(&track.id).is_some())
        {
            return Err(PlaybackSessionError::Superseded);
        }
        let result = resolved
            .map_err(PlaybackSessionError::Playback)
            .and_then(|resolved| {
                let resolved = resolved.with_smtc_metadata(track.album.clone(), track.duration_ms);
                self.submit_playback(
                    intent,
                    track.clone(),
                    summary,
                    None,
                    Some(resolved),
                    Some(now.position_ms),
                    true,
                    quality,
                )
            });
        if result
            .as_ref()
            .is_err_and(|err| *err != PlaybackSessionError::Superseded)
        {
            self.schedule_failed_track(intent, &track);
        }
        Ok(result?.player)
    }
}

impl PlaybackSession {
    pub(super) fn skip_notice(&self) -> Option<PlaybackSkipNotice> {
        self.failed_tracks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .notice
            .as_ref()
            .filter(|(_, until)| Instant::now() < *until)
            .map(|(notice, _)| notice.clone())
    }

    // Called with operation held. The failed recording may differ from the
    // still-loaded native source, so advancement starts at its queue ID.
    pub(super) fn schedule_failed_track(&self, intent: u64, track: &QueueTrack) {
        if self.play_intent.load(Ordering::SeqCst) != intent {
            return;
        }
        if !self.queue.with_view(|q| q.index_of(&track.id).is_some()) {
            return;
        }
        let mut next_override = self
            .next_override
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if next_override.as_deref() == Some(track.id.as_str()) {
            *next_override = None;
        }
        drop(next_override);
        let _ = self.stop_player_locked();
        let mode = *self
            .mode
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut failed = self
            .failed_tracks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.play_intent.load(Ordering::SeqCst) != intent {
            return;
        }
        failed.ids.insert(track.id.clone());
        let exhausted = self
            .queue
            .with_view(|q| failed_track_next_index(q, mode, &track.id, &failed.ids).is_none());
        failed.notice = Some((
            PlaybackSkipNotice {
                title: track.title.clone(),
                exhausted,
            },
            Instant::now() + Duration::from_secs(7),
        ));
        failed.pending = (!exhausted).then(|| {
            (
                intent,
                track.id.clone(),
                Instant::now() + FAILED_TRACK_SKIP_DELAY,
            )
        });
    }

    pub(super) fn advance_after_failure(&self) {
        let prepared = {
            let _operation = self
                .operation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut failed = self
                .failed_tracks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some((intent, id, due)) = failed.pending.as_ref() else {
                return;
            };
            if Instant::now() < *due {
                return;
            }
            let (intent, id) = (*intent, id.clone());
            failed.pending = None;
            if self.play_intent.load(Ordering::SeqCst) != intent {
                return;
            }
            let mode = *self
                .mode
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Ok(Some(track)) = self
                .queue
                .select_with(|q| failed_track_next_index(q, mode, &id, &failed.ids))
            else {
                if let Some((notice, until)) = &mut failed.notice {
                    notice.exhausted = true;
                    *until = Instant::now() + Duration::from_secs(7);
                }
                return;
            };
            failed.resolving = true;
            (intent, track)
        };
        // Keep this intent across the chain. Manual playback/stop supersedes it;
        // successfully loading a file does not reset the visited recordings.
        let result = self.load_selected(
            prepared.0,
            &prepared.1,
            PlaybackQuality::Auto,
            None,
            true,
            true,
        );
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.play_intent.load(Ordering::SeqCst) == prepared.0 {
            let mut failed = self
                .failed_tracks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            failed.resolving = false;
            if result.as_ref().is_err_and(|error| {
                !song_cannot_play(error) && *error != PlaybackSessionError::Superseded
            }) {
                failed.notice = Some((
                    PlaybackSkipNotice {
                        title: prepared.1.title,
                        exhausted: true,
                    },
                    Instant::now() + Duration::from_secs(7),
                ));
            }
        }
    }
}

impl PlaybackSession {
    pub(super) fn handle_native_events(&self) {
        if self.playback.source_account_invalid() {
            let _ = self.stop();
        }
        while let Some(event) = self.playback.try_native_event() {
            match event {
                NativePlayerEvent::TransportPlay => {
                    let _ = self.play();
                }
                NativePlayerEvent::TransportPause => {
                    let _ = self.pause();
                }
                NativePlayerEvent::TransportStop => {
                    let _ = self.stop();
                }
                NativePlayerEvent::TransportNext => {
                    let _ = self.next();
                }
                NativePlayerEvent::TransportPrevious => {
                    let _ = self.previous();
                }
                NativePlayerEvent::Failed {
                    generation,
                    failure,
                } if failure.code == PlayerFailureCode::Network => {
                    self.recover_network_failure(generation);
                }
                NativePlayerEvent::Failed {
                    generation,
                    failure,
                } if matches!(
                    failure.code,
                    PlayerFailureCode::Decoding
                        | PlayerFailureCode::Unsupported
                        | PlayerFailureCode::Unavailable
                ) =>
                {
                    self.skip_unplayable_source(generation);
                }
                NativePlayerEvent::Opened { generation } => {
                    self.resume_opened_source(generation);
                }
                NativePlayerEvent::Ended { .. } | NativePlayerEvent::Failed { .. } => {}
            }
        }
    }

    fn recover_network_failure(&self, generation: u64) {
        let snapshot = self.playback.snapshot();
        if snapshot.generation != generation {
            return;
        }
        let mut handled = self
            .handled_failed_generation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *handled == Some(generation) {
            return;
        }
        *handled = Some(generation);
        drop(handled);
        let Some(failed_track_id) = snapshot
            .current_track
            .as_ref()
            .map(|track| track.id.as_str())
        else {
            return;
        };
        let Some(active) = *self
            .active_source
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        else {
            return;
        };
        if active.generation != generation
            || self.play_intent.load(Ordering::SeqCst) != active.intent
        {
            return;
        }
        let Some(track) = self.queue.track(failed_track_id) else {
            return;
        };
        let is_bridged_provider = matches!(
            crate::multi_provider::identity::track_provider(&track.id),
            Ok(crate::multi_provider::ProviderId::Netease
                | crate::multi_provider::ProviderId::Bilibili)
        );
        let quality = if is_bridged_provider || self.playback.qq_bridge_metrics().is_some() {
            let mut refreshed = self
                .refreshed_provider_intent
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *refreshed == Some(active.intent) {
                drop(refreshed);
                // A silent stall and a later native failure share the
                // same recovery budget. Do not auto-skip a QQ queue.
                if !is_bridged_provider {
                    return;
                }
                let _operation = self
                    .operation
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                self.schedule_failed_track(active.intent, &track);
                return;
            }
            *refreshed = Some(active.intent);
            self.requested_quality().unwrap_or(PlaybackQuality::Auto)
        } else {
            PlaybackQuality::Auto
        };
        let result = self.load_selected(
            active.intent,
            &track,
            quality,
            Some(snapshot.position_ms),
            false,
            true,
        );
        if is_bridged_provider
            && result.as_ref().is_err_and(|err| {
                !song_cannot_play(err) && *err != PlaybackSessionError::Superseded
            })
        {
            let _operation = self
                .operation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.schedule_failed_track(active.intent, &track);
        }
    }

    fn skip_unplayable_source(&self, generation: u64) {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let snapshot = self.playback.snapshot();
        let active = *self
            .active_source
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if snapshot.generation != generation {
            return;
        }
        let Some(active) = active.filter(|active| {
            active.generation == generation
                && active.intent == self.play_intent.load(Ordering::SeqCst)
        }) else {
            return;
        };
        let Some(track) = snapshot
            .current_track
            .as_ref()
            .and_then(|current| self.queue.track(&current.id))
        else {
            return;
        };
        self.schedule_failed_track(active.intent, &track);
    }

    fn resume_opened_source(&self, generation: u64) {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let snapshot = self.playback.snapshot();
        if snapshot.generation != generation {
            return;
        }
        let pending = {
            let mut pending = self
                .pending_resume
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match *pending {
                Some(value)
                    if value.generation == generation
                        && self.play_intent.load(Ordering::SeqCst) == value.intent =>
                {
                    pending.take()
                }
                Some(value) if value.generation <= generation => {
                    pending.take();
                    None
                }
                _ => None,
            }
        };
        if let Some(pending) = pending {
            let position = pending
                .position_ms
                .min(snapshot.duration_ms.unwrap_or(pending.position_ms));
            let _ = self.playback.seek(position);
            if pending.resume_play {
                let _ = self.playback.play();
            } else {
                let _ = self.playback.pause();
            }
        }
    }
}

fn failed_track_next_index(
    queue: QueueView<'_>,
    mode: PlaybackMode,
    id: &str,
    failed: &HashSet<String>,
) -> Option<usize> {
    let current = queue.items.iter().position(|track| track.id == id)?;
    let candidates: Vec<_> = (1..queue.items.len())
        .filter_map(|offset| {
            let index = current + offset;
            if mode == PlaybackMode::Sequence && index >= queue.items.len() {
                return None;
            }
            let index = index % queue.items.len();
            (!failed.contains(&queue.items[index].id)).then_some(index)
        })
        .collect();
    if candidates.is_empty() {
        return None;
    }
    // A failure overrides single-track repeat. Shuffle only chooses untried tracks.
    let pick = if mode == PlaybackMode::Shuffle {
        queue.generation as usize % candidates.len()
    } else {
        0
    };
    Some(candidates[pick])
}

pub(super) fn song_cannot_play(error: &PlaybackSessionError) -> bool {
    matches!(
        error,
        PlaybackSessionError::Playback(
            PlaybackError::EntitlementDenied
                | PlaybackError::PreviewOnly
                | PlaybackError::Unavailable
                | PlaybackError::LocalFileMissing
                | PlaybackError::LocalCodecUnavailable
                | PlaybackError::NativePlayerUnavailable
        )
    )
}
