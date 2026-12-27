use super::*;

// Resolve without the operation lock. Only submit under the lock after checking the intent.
impl PlaybackSession {
    pub(super) fn play_selected(
        &self,
        intent: u64,
        track: QueueTrack,
        quality: PlaybackQuality,
    ) -> Result<SessionPlayResult, PlaybackSessionError> {
        self.play_selected_with_resume(intent, track, quality, None, true, true)
    }

    pub(super) fn play_selected_with_resume(
        &self,
        intent: u64,
        track: QueueTrack,
        quality: PlaybackQuality,
        resume_ms: Option<u64>,
        append_history: bool,
        resume_play: bool,
    ) -> Result<SessionPlayResult, PlaybackSessionError> {
        let (playback, requested_quality) = self.load_selected(
            intent,
            &track,
            quality,
            resume_ms,
            append_history,
            resume_play,
        )?;
        Ok(SessionPlayResult {
            queue: self.queue.snapshot(),
            playback,
            requested_quality: quality_wire(requested_quality).to_owned(),
        })
    }

    // Only callers returning a full SessionPlayResult need to clone the queue.
    pub(super) fn load_selected(
        &self,
        intent: u64,
        track: &QueueTrack,
        quality: PlaybackQuality,
        resume_ms: Option<u64>,
        append_history: bool,
        resume_play: bool,
    ) -> Result<(PlaybackLoadResult, PlaybackQuality), PlaybackSessionError> {
        let result = self.try_load_selected(
            intent,
            track,
            quality,
            resume_ms,
            append_history,
            resume_play,
        );
        if result.as_ref().is_err_and(song_cannot_play) {
            let _operation = self
                .operation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.schedule_failed_track(intent, track);
        }
        result
    }

    fn try_load_selected(
        &self,
        intent: u64,
        track: &QueueTrack,
        quality: PlaybackQuality,
        resume_ms: Option<u64>,
        append_history: bool,
        resume_play: bool,
    ) -> Result<(PlaybackLoadResult, PlaybackQuality), PlaybackSessionError> {
        let requested_quality = if matches!(
            crate::multi_provider::identity::track_provider(&track.id),
            Ok(crate::multi_provider::ProviderId::Netease
                | crate::multi_provider::ProviderId::Bilibili)
        ) {
            if quality == PlaybackQuality::Auto {
                *self.default_quality.read().unwrap()
            } else {
                quality
            }
        } else {
            self.resolve_quality(quality)
        };
        let summary = TrackSummary {
            source: None,
            id: track.id.clone(),
            title: track.title.clone(),
            artist: track.artist.clone(),
        };
        let local_file = if track.id.starts_with("local_") {
            LocalTrackId::parse(&track.id).map_err(map_local_music_error)?;
            let local_music = self
                .local_music
                .as_ref()
                .ok_or(PlaybackSessionError::Playback(
                    PlaybackError::LocalFileMissing,
                ))?;
            let path = local_music
                .resolve_media_file(&track.id)
                .map_err(map_local_music_error)?;
            Some(
                LocalMediaFile::new(path)
                    .map_err(|_| PlaybackSessionError::Playback(PlaybackError::LocalFileMissing))?,
            )
        } else {
            None
        };
        let preload = self.take_preload(&track.id, requested_quality);
        let resolved = if local_file.is_none() {
            let resolved = self
                .playback
                .resolve(summary.clone(), requested_quality)
                .map_err(PlaybackSessionError::Playback)?
                .with_smtc_metadata(track.album.clone(), track.duration_ms);
            if let Some((bridge, prior)) = resolved.bridge().zip(preload) {
                bridge.hold_prior(prior);
            }
            Some(resolved)
        } else {
            None
        };
        let playback = {
            let _operation = self
                .operation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.submit_playback(
                intent,
                track.clone(),
                summary,
                local_file,
                resolved,
                resume_ms,
                resume_play,
                requested_quality,
            )?
        };
        // Playback has already started. History persistence is deliberately best-effort.
        if append_history {
            let _ = self.queue.append_history(track);
        }
        Ok((playback, requested_quality))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn submit_playback(
        &self,
        intent: u64,
        track: QueueTrack,
        summary: TrackSummary,
        local_file: Option<LocalMediaFile>,
        resolved: Option<crate::playback::ResolvedPlayback>,
        resume_ms: Option<u64>,
        resume_play: bool,
        requested_quality: PlaybackQuality,
    ) -> Result<PlaybackLoadResult, PlaybackSessionError> {
        if self.play_intent.load(Ordering::SeqCst) != intent {
            return Err(PlaybackSessionError::Superseded);
        }
        if let Ok(provider) = crate::multi_provider::identity::track_provider(&track.id) {
            if self
                .invalidated_provider_intents
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&provider)
                .is_some_and(|invalidated| intent <= *invalidated)
            {
                return Err(PlaybackSessionError::Playback(
                    PlaybackError::AuthenticationRequired,
                ));
            }
        }
        let resume_play = self
            .resume_transport
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .filter(|(current, _)| *current == intent)
            .map(|(_, play)| play)
            .unwrap_or(resume_play);
        let playback = match (local_file, resolved) {
            (Some(file), None) => self.playback.load_local_with_transport(
                file,
                summary,
                track.album.clone(),
                track.duration_ms,
                resume_ms.is_none() && resume_play,
            ),
            (None, Some(resolved)) => self
                .playback
                .load_with_transport(resolved, resume_ms.is_none() && resume_play),
            _ => Err(PlaybackError::InvalidRequest),
        }
        .map_err(PlaybackSessionError::Playback)?;
        *self
            .requested_quality
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            (!track.id.starts_with("local_")).then_some(requested_quality);
        *self
            .active_source
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(ActiveSource {
            generation: playback.player.generation,
            intent,
        });
        *self
            .pending_resume
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            resume_ms.map(|position_ms| PendingResume {
                generation: playback.player.generation,
                intent,
                position_ms,
                resume_play,
            });
        let is_local = track.id.starts_with("local_");
        let offset = if playback.quality == "qq-mv" {
            self.queue.mv_lyric_offset(&track.id).unwrap_or(0)
        } else {
            0
        };
        *self
            .mv_lyric_offset
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = offset;
        if let Some(lyrics) = &self.lyrics {
            lyrics.set_mv_offset(track.id.clone(), playback.player.generation, offset);
        }
        let mut next_override = self
            .next_override
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if next_override.as_deref() == Some(track.id.as_str()) {
            *next_override = None;
        }
        drop(next_override);
        if let Some(artwork) = &self.artwork {
            if is_local {
                artwork.clear();
            } else {
                artwork.request(playback.player.generation, track.cover_cache_key.clone());
            }
        }
        if let Some(dynamic_lyrics) = &self.dynamic_lyrics {
            if is_local {
                dynamic_lyrics.clear();
            } else {
                dynamic_lyrics.request(track.id.clone(), playback.player.generation);
            }
        }
        Ok(playback)
    }

    pub(super) fn resolve_quality(&self, quality: PlaybackQuality) -> PlaybackQuality {
        match quality {
            PlaybackQuality::Auto => self.default_quality(),
            quality => quality,
        }
    }
}
