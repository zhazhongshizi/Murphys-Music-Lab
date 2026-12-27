use super::*;

impl PersistenceService {
    pub(crate) fn load_eco_qos(&self) -> Result<bool, PersistenceError> {
        self.connection()?
            .query_row(
                "SELECT enabled FROM eco_qos WHERE singleton_id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map(|setting| setting.unwrap_or(false))
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub(crate) fn save_eco_qos(&self, enabled: bool) -> Result<(), PersistenceError> {
        // A locked writer must not hold the shared connection mutex. Window
        // IPC can still read the committed settings snapshot through WAL.
        let connection = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|_| PersistenceError::Unavailable)?;
        configure_session(&connection)?;
        connection
            .execute(
                "INSERT INTO eco_qos VALUES (1, ?1)
                 ON CONFLICT(singleton_id) DO UPDATE SET enabled = excluded.enabled",
                [enabled],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), PersistenceError> {
        if settings.volume_basis_points > 10_000 {
            return Err(PersistenceError::InvalidData);
        }
        let last_position =
            i64::try_from(settings.last_position_ms).map_err(|_| PersistenceError::InvalidData)?;
        self.connection()?
            .execute(
                "INSERT INTO settings (
                    singleton_id, preferred_quality, play_mode, close_behavior,
                    reduced_motion, volume_basis_points, last_position_ms,
                    live_spectrum_enabled, updated_at_unix_ms, mv_fallback_enabled
                 ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(singleton_id) DO UPDATE SET
                    preferred_quality = excluded.preferred_quality,
                    play_mode = excluded.play_mode,
                    close_behavior = excluded.close_behavior,
                    reduced_motion = excluded.reduced_motion,
                    volume_basis_points = excluded.volume_basis_points,
                    last_position_ms = excluded.last_position_ms,
                    live_spectrum_enabled = excluded.live_spectrum_enabled,
                    mv_fallback_enabled = excluded.mv_fallback_enabled,
                    updated_at_unix_ms = excluded.updated_at_unix_ms",
                params![
                    settings.preferred_quality.as_db(),
                    settings.play_mode.as_db(),
                    settings.close_behavior.as_db(),
                    settings.reduced_motion,
                    settings.volume_basis_points,
                    last_position,
                    settings.live_spectrum_enabled,
                    unix_time_ms()?,
                    settings.mv_fallback_enabled,
                ],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }

    pub fn load_settings(&self) -> Result<AppSettings, PersistenceError> {
        let connection = self.connection()?;
        let row = connection
            .query_row(
                "SELECT preferred_quality, play_mode, close_behavior, reduced_motion,
                        volume_basis_points, last_position_ms, live_spectrum_enabled, mv_fallback_enabled
                 FROM settings WHERE singleton_id = 1",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, bool>(3)?,
                        row.get::<_, u16>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, bool>(6)?,
                        row.get::<_, bool>(7)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| PersistenceError::Unavailable)?;
        let Some((
            quality,
            mode,
            close_behavior,
            reduced_motion,
            volume,
            position,
            live_spectrum_enabled,
            mv_fallback_enabled,
        )) = row
        else {
            return Ok(AppSettings::default());
        };
        Ok(AppSettings {
            preferred_quality: PreferredQuality::from_db(&quality)?,
            play_mode: PlayMode::from_db(&mode)?,
            close_behavior: CloseBehavior::from_db(&close_behavior)?,
            reduced_motion,
            volume_basis_points: volume,
            last_position_ms: u64::try_from(position).map_err(|_| PersistenceError::InvalidData)?,
            live_spectrum_enabled,
            mv_fallback_enabled,
        })
    }

    pub fn mv_lyric_offset(&self, id: &str) -> Result<i64, PersistenceError> {
        validate_stable_id(id)?;
        self.connection()?
            .query_row(
                "SELECT offset_ms FROM mv_lyric_offsets WHERE track_id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map(|offset| offset.unwrap_or(0))
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn save_mv_lyric_offset(&self, id: &str, offset_ms: i64) -> Result<(), PersistenceError> {
        validate_stable_id(id)?;
        if !(-60_000..=60_000).contains(&offset_ms) {
            return Err(PersistenceError::InvalidData);
        }
        self.connection()?.execute("INSERT INTO mv_lyric_offsets(track_id, offset_ms) VALUES (?1, ?2) ON CONFLICT(track_id) DO UPDATE SET offset_ms = excluded.offset_ms", params![id, offset_ms])
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }

    pub fn load_playback_resume(&self) -> Result<(Option<String>, String, f32), PersistenceError> {
        self.connection()?.query_row("SELECT selected_track_id, mode, volume FROM playback_resume WHERE singleton_id = 1",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|_| PersistenceError::Unavailable)
    }

    pub fn save_playback_mode(&self, mode: &str) -> Result<(), PersistenceError> {
        self.connection()?
            .execute(
                "UPDATE playback_resume SET mode = ?1 WHERE singleton_id = 1",
                [mode],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }

    pub fn save_playback_volume(&self, volume: f32) -> Result<(), PersistenceError> {
        if !volume.is_finite() || !(0.0..=1.0).contains(&volume) {
            return Err(PersistenceError::InvalidData);
        }
        self.connection()?
            .execute(
                "UPDATE playback_resume SET volume = ?1 WHERE singleton_id = 1",
                [volume],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }
}
