use super::*;

impl NativeWorker {
    pub(super) fn bind_source_events(
        &mut self,
        generation: u64,
        source: &MediaSource,
        initial_duration_ms: Option<u64>,
    ) -> Result<(), PlayerError> {
        self.remove_source_events();
        self.tokens.source = Some(SourceEventTokens::default());
        let result = self.register_source_events(generation, source, initial_duration_ms);
        if result.is_err() {
            self.remove_source_events();
        }
        result
    }

    fn register_source_events(
        &mut self,
        generation: u64,
        source: &MediaSource,
        initial_duration_ms: Option<u64>,
    ) -> Result<(), PlayerError> {
        let source_identity = SourceIdentity::new(source)?;
        self.source_tokens_mut()?.identity = Some(source_identity);

        let opened_snapshot = Arc::clone(&self.snapshot);
        let opened_events = self.events.clone();
        let opened_smtc = self.smtc.clone();
        let opened_player = self.player.clone();
        let opened_source = source_identity;
        let opened = self
            .player
            .MediaOpened(&TypedEventHandler::<MediaPlayer, IInspectable>::new(
                move |_, _| {
                    if update_source_if_current(
                        &opened_snapshot,
                        generation,
                        opened_source.is_current(&opened_player),
                        |state| {
                            state.state = PlayerState::Paused;
                            state.failure = None;
                        },
                    ) {
                        let _ = opened_smtc.SetPlaybackStatus(MediaPlaybackStatus::Paused);
                        let _ = opened_events.send(NativePlayerEvent::Opened { generation });
                        crate::file_logging::native_event("native_media_opened", generation);
                    }
                    Ok(())
                },
            ))
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.opened = Some(opened);

        let ended_snapshot = Arc::clone(&self.snapshot);
        let ended_events = self.events.clone();
        let ended_smtc = self.smtc.clone();
        let state_wake = LyricWake {
            commands: self.commands.clone(),
            generation,
            pending: Arc::new(AtomicBool::new(false)),
        };
        let ended_wake = state_wake.clone();
        let ended_player = self.player.clone();
        let ended_source = source_identity;
        let ended = self
            .player
            .MediaEnded(&TypedEventHandler::<MediaPlayer, IInspectable>::new(
                move |_, _| {
                    let source_matches = ended_source.is_current(&ended_player);
                    let ended = update_snapshot(&ended_snapshot, |state| {
                        mark_ended_if_current(state, generation, source_matches)
                    });
                    if ended {
                        let _ = ended_smtc.SetPlaybackStatus(MediaPlaybackStatus::Stopped);
                        ended_wake.request();
                        let _ = ended_events.send(NativePlayerEvent::Ended { generation });
                    }
                    Ok(())
                },
            ))
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.ended = Some(ended);

        let failed_snapshot = Arc::clone(&self.snapshot);
        let failed_events = self.events.clone();
        let failed_smtc = self.smtc.clone();
        let failed_wake = state_wake.clone();
        let failed_player = self.player.clone();
        let failed_source = source_identity;
        let failed = self
            .player
            .MediaFailed(
                &TypedEventHandler::<MediaPlayer, MediaPlayerFailedEventArgs>::new(
                    move |_, args| {
                        let native_error = args.as_ref().and_then(|args| args.Error().ok());
                        crate::file_logging::native_failure(generation, args.as_ref().and_then(|args| args.ExtendedErrorCode().ok()).map(|code| code.0));
                        #[cfg(debug_assertions)]
                        {
                            // Log only the numeric HRESULT; native error messages may contain media URLs.
                            let extended_error = args
                                .as_ref()
                                .and_then(|args| args.ExtendedErrorCode().ok())
                                .map(|code| format!("0x{:08X}", code.0 as u32))
                                .unwrap_or_else(|| "unavailable".to_owned());
                            eprintln!(
                                "[native-player] media-failed generation={generation} category={native_error:?} hresult={extended_error}"
                            );
                        }
                        let failure = match native_error {
                            Some(error) => media_player_failure(error, generation),
                            None => Some(PlayerFailure::new(
                                PlayerFailureCode::Unavailable,
                                generation,
                            )),
                        };
                        let Some(failure) = failure else {
                            return Ok(());
                        };
                        if update_source_if_current(
                            &failed_snapshot,
                            generation,
                            failed_source.is_current(&failed_player),
                            |state| {
                                state.state = PlayerState::Failed;
                                state.failure = Some(failure);
                            },
                        ) {
                            let _ = failed_smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);
                            failed_wake.request();
                            let _ = failed_events.send(NativePlayerEvent::Failed {
                                generation,
                                failure,
                            });
                        }
                        Ok(())
                    },
                ),
            )
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.failed = Some(failed);

        let session = self
            .player
            .PlaybackSession()
            .map_err(|_| PlayerError::NativeFailure)?;
        let state_snapshot = Arc::clone(&self.snapshot);
        let state_smtc = self.smtc.clone();
        let state_player = self.player.clone();
        let state_source = source_identity;
        let state_changed = session
            .PlaybackStateChanged(
                &TypedEventHandler::<MediaPlaybackSession, IInspectable>::new(move |sender, _| {
                    if let Some(sender) = sender.as_ref() {
                        if let Ok(playback_state) = sender.PlaybackState() {
                            let source_matches = state_source.is_current(&state_player);
                            let public_state = update_snapshot(&state_snapshot, |state| {
                                if !event_belongs_to_current_source(
                                    generation,
                                    state.generation,
                                    source_matches,
                                ) {
                                    return None;
                                }
                                state.state = match playback_state {
                                    MediaPlaybackState::Opening | MediaPlaybackState::Buffering => {
                                        PlayerState::Loading
                                    }
                                    MediaPlaybackState::Playing => PlayerState::Playing,
                                    MediaPlaybackState::Paused => PlayerState::Paused,
                                    _ if state.current_track.is_none() => PlayerState::Idle,
                                    _ => state.state,
                                };
                                Some(state.state)
                            });
                            if let Some(public_state) = public_state {
                                let _ = state_smtc.SetPlaybackStatus(smtc_status(public_state));
                                state_wake.request();
                            }
                        }
                    }
                    Ok(())
                }),
            )
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.state_changed = Some(state_changed);

        let position_snapshot = Arc::clone(&self.snapshot);
        let position_player = self.player.clone();
        let position_smtc = self.smtc.clone();
        let position_timeline_gate = Arc::clone(&self.timeline_gate);
        let position_source = source_identity;
        let position_changed = session
            .PositionChanged(
                &TypedEventHandler::<MediaPlaybackSession, IInspectable>::new(move |sender, _| {
                    if let Some(sender) = sender.as_ref() {
                        if let Ok(position) = sender.Position() {
                            if let Some((position_ms, duration_ms)) = sample_position_if_current(
                                &position_snapshot,
                                generation,
                                position_source.is_current(&position_player),
                                ticks_to_milliseconds(position.Duration),
                            ) {
                                let _ = publish_smtc_timeline(
                                    &position_smtc,
                                    &position_timeline_gate,
                                    generation,
                                    position_ms,
                                    duration_ms.or(initial_duration_ms),
                                    false,
                                );
                            }
                        }
                    }
                    Ok(())
                }),
            )
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.position_changed = Some(position_changed);

        let duration_snapshot = Arc::clone(&self.snapshot);
        let duration_player = self.player.clone();
        let duration_smtc = self.smtc.clone();
        let duration_timeline_gate = Arc::clone(&self.timeline_gate);
        let duration_source = source_identity;
        let duration_changed = session
            .NaturalDurationChanged(
                &TypedEventHandler::<MediaPlaybackSession, IInspectable>::new(move |sender, _| {
                    if let Some(sender) = sender.as_ref() {
                        if let Ok(duration) = sender.NaturalDuration() {
                            let duration_ms = ticks_to_milliseconds(duration.Duration);
                            let accepted = update_source_if_current(
                                &duration_snapshot,
                                generation,
                                duration_source.is_current(&duration_player),
                                |state| {
                                    state.duration_ms = Some(duration_ms);
                                },
                            );
                            if accepted {
                                let position_ms = sender
                                    .Position()
                                    .map(|position| ticks_to_milliseconds(position.Duration))
                                    .unwrap_or(0);
                                let _ = publish_smtc_timeline(
                                    &duration_smtc,
                                    &duration_timeline_gate,
                                    generation,
                                    position_ms,
                                    Some(duration_ms),
                                    false,
                                );
                            }
                        }
                    }
                    Ok(())
                }),
            )
            .map_err(|_| PlayerError::NativeFailure)?;
        self.source_tokens_mut()?.duration_changed = Some(duration_changed);
        Ok(())
    }

    fn source_tokens_mut(&mut self) -> Result<&mut SourceEventTokens, PlayerError> {
        self.tokens
            .source
            .as_mut()
            .ok_or(PlayerError::NativeFailure)
    }

    pub(super) fn remove_source_events(&mut self) {
        let Some(tokens) = self.tokens.source.take() else {
            return;
        };
        if let Ok(session) = self.player.PlaybackSession() {
            if let Some(token) = tokens.state_changed {
                let _ = session.RemovePlaybackStateChanged(token);
            }
            if let Some(token) = tokens.position_changed {
                let _ = session.RemovePositionChanged(token);
            }
            if let Some(token) = tokens.duration_changed {
                let _ = session.RemoveNaturalDurationChanged(token);
            }
        }
        if let Some(token) = tokens.opened {
            let _ = self.player.RemoveMediaOpened(token);
        }
        if let Some(token) = tokens.ended {
            let _ = self.player.RemoveMediaEnded(token);
        }
        if let Some(token) = tokens.failed {
            let _ = self.player.RemoveMediaFailed(token);
        }
    }
}

pub(super) fn update_if_current(
    snapshot: &Arc<RwLock<PlayerSnapshot>>,
    generation: u64,
    update: impl FnOnce(&mut PlayerSnapshot),
) -> bool {
    update_snapshot(snapshot, |state| {
        if state.generation != generation {
            return false;
        }
        update(state);
        true
    })
}

pub(super) fn event_belongs_to_current_source(
    event_generation: u64,
    current_generation: u64,
    source_matches: bool,
) -> bool {
    event_generation == current_generation && source_matches
}

pub(super) fn artwork_epoch_is_current(event_epoch: u64, current_epoch: u64) -> bool {
    event_epoch >= current_epoch
}

pub(super) fn lyrics_epoch_is_current(event_epoch: u64, current_epoch: u64) -> bool {
    event_epoch >= current_epoch
}

pub(super) fn update_source_if_current(
    snapshot: &Arc<RwLock<PlayerSnapshot>>,
    generation: u64,
    source_matches: bool,
    update: impl FnOnce(&mut PlayerSnapshot),
) -> bool {
    update_snapshot(snapshot, |state| {
        if !event_belongs_to_current_source(generation, state.generation, source_matches) {
            return false;
        }
        update(state);
        true
    })
}

pub(super) fn mark_ended_if_current(
    state: &mut PlayerSnapshot,
    generation: u64,
    source_matches: bool,
) -> bool {
    if !event_belongs_to_current_source(generation, state.generation, source_matches)
        || state.current_track.is_none()
        || state.state == PlayerState::Loading
    {
        return false;
    }
    let belongs_to_current_source = state.duration_ms.map_or(state.position_ms > 0, |duration| {
        state.position_ms >= duration.saturating_sub(2_000)
    });
    if !belongs_to_current_source {
        return false;
    }
    state.state = PlayerState::Ended;
    true
}

pub(super) fn sample_position_if_current(
    snapshot: &Arc<RwLock<PlayerSnapshot>>,
    generation: u64,
    source_matches: bool,
    position_ms: u64,
) -> Option<(u64, Option<u64>)> {
    // Copy both scalars under the same lock. Shell calls can block or re-enter
    // the player and must never retain a snapshot guard.
    update_snapshot(snapshot, |state| {
        if !event_belongs_to_current_source(generation, state.generation, source_matches) {
            return None;
        }
        state.position_ms = position_ms;
        Some((position_ms, state.duration_ms))
    })
}

pub(super) fn try_start_position_sample(in_flight: &AtomicBool) -> bool {
    in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}
