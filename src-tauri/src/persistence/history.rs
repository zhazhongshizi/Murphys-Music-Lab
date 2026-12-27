use super::*;

impl PersistenceService {
    // Large history scans should not hold the playback writer mutex.
    fn history_reader(&self) -> Result<Connection, PersistenceError> {
        let reader = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| PersistenceError::Unavailable)?;
        configure_session(&reader)?;
        Ok(reader)
    }

    /// Historical starts are only a bootstrap estimate; the experiment records qualified listens thereafter.
    pub fn last_history_plays(&self) -> Result<Vec<(String, u64)>, PersistenceError> {
        let connection = self.history_reader()?;
        let mut query = connection
            .prepare(
                "SELECT track_id, MAX(played_at_unix_ms) FROM playback_history GROUP BY track_id",
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        let rows = query
            .query_map([], |row| {
                Ok((row.get(0)?, row.get::<_, i64>(1)?.max(0) as u64))
            })
            .map_err(|_| PersistenceError::Unavailable)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn load_playback_history(&self) -> Result<Vec<PlaybackHistoryEntry>, PersistenceError> {
        let connection = self.history_reader()?;
        let mut query = connection
            .prepare(
                "SELECT track_id, title, artist, played_at_unix_ms, album, duration_ms, cover_cache_key, media_mid, video_json FROM playback_history
             WHERE history_id IN (SELECT MAX(history_id) FROM playback_history GROUP BY track_id)
             ORDER BY played_at_unix_ms DESC, history_id DESC LIMIT 5000",
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        let rows = query
            .query_map([], |row| {
                Ok(PlaybackHistoryEntry {
                    video: read_video(row, 8)?,
                    id: row.get(0)?,
                    title: row.get(1)?,
                    artist: row.get(2)?,
                    played_at_unix_ms: row.get(3)?,
                    album: row.get(4)?,
                    duration_ms: u64::try_from(row.get::<_, i64>(5)?)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    cover_cache_key: row.get(6)?,
                    media_mid: row.get(7)?,
                })
            })
            .map_err(|_| PersistenceError::Unavailable)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn append_history(
        &self,
        track: &PersistedTrack,
        completed: bool,
    ) -> Result<(), PersistenceError> {
        track.validate()?;
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| PersistenceError::Unavailable)?;
        retain_video(&transaction, track)?;
        transaction
            .execute(
                "INSERT INTO playback_history (
                    track_id, title, artist, played_at_unix_ms, completed, album, duration_ms, cover_cache_key, media_mid, video_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    track.track_id,
                    track.title,
                    track.artist,
                    unix_time_ms()?,
                    completed,
                    track.album,
                    i64::try_from(track.duration_ms).map_err(|_| PersistenceError::InvalidData)?,
                    track.cover_cache_key,
                    track.media_mid,
                    video_json(track.video.as_ref())?,
                ],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "DELETE FROM playback_history WHERE history_id IN (
                    SELECT history_id FROM playback_history
                    ORDER BY played_at_unix_ms DESC, history_id DESC
                    LIMIT -1 OFFSET ?1
                 )",
                [MAX_HISTORY_ITEMS],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .commit()
            .map_err(|_| PersistenceError::Unavailable)
    }
}
