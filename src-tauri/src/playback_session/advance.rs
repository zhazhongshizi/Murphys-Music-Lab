use super::*;

impl PlaybackSession {
    pub fn advance_if_ended(&self) -> Result<Option<SessionPlayResult>, PlaybackSessionError> {
        let recovering = {
            let failed = self
                .failed_tracks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            failed.pending.is_some() || failed.resolving
        };
        if recovering {
            return Ok(None);
        }
        let cached = self.playback.cached_snapshot();
        if cached.state != PlayerState::Ended
            || *self
                .handled_ended_generation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                == Some(cached.generation)
        {
            return Ok(None);
        }
        let (intent, track, ended_generation, attempt) = {
            let _operation = self
                .operation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let player = self.playback.cached_snapshot();
            if player.state != PlayerState::Ended {
                return Ok(None);
            }
            let generation = player.generation;
            let handled = self
                .handled_ended_generation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *handled == Some(generation) {
                return Ok(None);
            }
            let retry_guard = self
                .auto_advance_retry
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let now = Instant::now();
            let attempt = match *retry_guard {
                Some(retry) if retry.generation == generation => {
                    if now < retry.next_retry_at {
                        return Ok(None);
                    }
                    retry.attempts
                }
                _ => 1,
            };
            let Some(track) = self.select_next(&player, None)? else {
                drop(handled);
                drop(retry_guard);
                let mut handled = self
                    .handled_ended_generation
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *handled = Some(generation);
                return Ok(None);
            };
            drop(handled);
            drop(retry_guard);
            (self.new_play_intent(), track, generation, attempt)
        };

        crate::file_logging::natural_advance(
            ended_generation,
            self.playback.smooth_enabled(),
            self.playback.preload_enabled(),
        );
        match self.play_selected(intent, track, PlaybackQuality::Auto) {
            Ok(result) => {
                let mut handled = self
                    .handled_ended_generation
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *handled = Some(ended_generation);
                let mut retry_guard = self
                    .auto_advance_retry
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *retry_guard = None;
                Ok(Some(result))
            }
            Err(error) => {
                if self.skip_notice().is_some() {
                    *self
                        .handled_ended_generation
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(ended_generation);
                    return Err(error);
                }
                let is_transient = playback_session_error_is_transient(&error);
                if is_transient && attempt < 3 {
                    let delay = if attempt == 1 {
                        Duration::from_millis(750)
                    } else {
                        Duration::from_millis(1500)
                    };
                    let mut retry_guard = self
                        .auto_advance_retry
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    *retry_guard = Some(AutoAdvanceRetry {
                        generation: ended_generation,
                        attempts: attempt + 1,
                        next_retry_at: Instant::now() + delay,
                    });
                    eprintln!("playback_auto_advance_retry");
                    crate::file_logging::event("playback_auto_advance_retry");
                } else {
                    let mut handled = self
                        .handled_ended_generation
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    *handled = Some(ended_generation);
                    let mut retry_guard = self
                        .auto_advance_retry
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    *retry_guard = None;
                    if is_transient && attempt >= 3 {
                        eprintln!("playback_auto_advance_exhausted");
                        crate::file_logging::event("playback_auto_advance_exhausted");
                    }
                }
                Err(error)
            }
        }
    }

    pub fn start_auto_advance_worker(session: &Arc<Self>) {
        let mut worker = session
            .auto_worker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if worker.is_some() {
            return;
        }
        let weak = Arc::downgrade(session);
        let stop = Arc::clone(&session.auto_worker_stop);
        *worker = thread::Builder::new()
            .name("qqmusic-auto-advance".to_owned())
            .spawn(move || auto_advance_loop(weak, stop))
            .ok();
        if let Some(handle) = worker.as_ref() {
            session.playback.set_event_worker(handle.thread().clone());
            handle.thread().unpark();
        }
    }
}

fn auto_advance_loop(session: Weak<PlaybackSession>, stop: Arc<AtomicBool>) {
    let mut check_preload = Instant::now();
    let mut stall = stall::StallWatch::default();
    let mut interval = AUTO_ADVANCE_POLL_INTERVAL;
    while !stop.load(Ordering::Acquire) {
        thread::park_timeout(interval);
        if stop.load(Ordering::Acquire) {
            return;
        }
        let Some(session) = session.upgrade() else {
            return;
        };
        session.handle_native_events();
        session.advance_after_failure();
        let player = session.observe_shuffle_listening();
        let _ = session.advance_if_ended();
        session.poll_radar();
        // Native events and transport commands unpark this thread immediately.
        // Keep timed work for active sampling, failure deadlines and account checks.
        interval = if matches!(
            player.state,
            PlayerState::Idle | PlayerState::Paused | PlayerState::Ended | PlayerState::Failed
        ) && session
            .failed_tracks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending
            .is_none()
            && session
                .auto_advance_retry
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_none()
        {
            Duration::from_secs(2)
        } else {
            AUTO_ADVANCE_POLL_INTERVAL
        };
        if check_preload.elapsed() >= Duration::from_millis(750) {
            stall.poll(
                &session,
                &player,
                session.playback.qq_bridge_metrics().as_deref(),
                Instant::now(),
            );
            session.poll_preload();
            session.playback.log_media_traffic();
            check_preload = Instant::now();
        }
    }
}
