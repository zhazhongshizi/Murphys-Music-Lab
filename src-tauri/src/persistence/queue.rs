use super::*;

impl PersistenceService {
    pub(crate) fn update_queue_title(
        &self,
        id: &str,
        previous: &str,
        title: &str,
    ) -> Result<(), PersistenceError> {
        let updated = self
            .connection()?
            .execute(
                "UPDATE queue_items SET title = ?3 WHERE track_id = ?1 AND title = ?2",
                params![id, previous, title],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        if updated != 1 {
            return Err(PersistenceError::InvalidData);
        }
        Ok(())
    }

    pub fn save_queue_selection(&self, id: &str) -> Result<(), PersistenceError> {
        validate_stable_id(id)?;
        self.connection()?
            .execute(
                "UPDATE playback_resume SET selected_track_id = ?1 WHERE singleton_id = 1",
                [id],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        Ok(())
    }

    pub fn replace_queue(&self, tracks: &[PersistedTrack]) -> Result<(), PersistenceError> {
        self.replace_queue_selected(tracks, tracks.first().map(|track| track.track_id.as_str()))
    }

    pub fn replace_queue_selected(
        &self,
        tracks: &[PersistedTrack],
        selected: Option<&str>,
    ) -> Result<(), PersistenceError> {
        self.replace_queue_checkpoint(tracks, selected, None)
    }

    pub(crate) fn replace_queue_checkpoint(
        &self,
        tracks: &[PersistedTrack],
        selected: Option<&str>,
        previous: Option<&str>,
    ) -> Result<(), PersistenceError> {
        self.save_queue_range(0, tracks, tracks.len(), selected, previous)
    }

    pub(crate) fn save_queue_range(
        &self,
        start: usize,
        tracks: &[PersistedTrack],
        total: usize,
        selected: Option<&str>,
        previous: Option<&str>,
    ) -> Result<(), PersistenceError> {
        if total > MAX_QUEUE_ITEMS || start.saturating_add(tracks.len()) > total {
            return Err(PersistenceError::LimitExceeded);
        }
        for track in tracks {
            track.validate()?;
        }

        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| PersistenceError::Unavailable)?;
        if let Some(previous) = previous {
            transaction.execute("INSERT INTO personal_items(kind, id, title, payload) VALUES ('previous', 'previous', '', ?1) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload", [previous])
                .map_err(|_| PersistenceError::Unavailable)?;
        }
        transaction
            .execute(
                "UPDATE playback_resume SET selected_track_id = ?1 WHERE singleton_id = 1",
                [selected],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "DELETE FROM queue_items WHERE position >= ?1",
                [total as i64],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        {
            let mut statement = transaction
                .prepare_cached(
                    "INSERT INTO queue_items (
                        position, track_id, title, artist, album, duration_ms, cover_cache_key,
                        media_mid, video_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(position) DO UPDATE SET
                        track_id=excluded.track_id, title=excluded.title, artist=excluded.artist,
                        album=excluded.album, duration_ms=excluded.duration_ms,
                        cover_cache_key=excluded.cover_cache_key, media_mid=excluded.media_mid,
                        video_json=excluded.video_json",
                )
                .map_err(|_| PersistenceError::Unavailable)?;
            for (position, track) in tracks.iter().enumerate() {
                retain_video(&transaction, track)?;
                let position =
                    i64::try_from(start + position).map_err(|_| PersistenceError::LimitExceeded)?;
                let duration_ms =
                    i64::try_from(track.duration_ms).map_err(|_| PersistenceError::InvalidData)?;
                statement
                    .execute(params![
                        position,
                        track.track_id,
                        track.title,
                        track.artist,
                        track.album,
                        duration_ms,
                        track.cover_cache_key,
                        track.media_mid,
                        video_json(track.video.as_ref())?,
                    ])
                    .map_err(|_| PersistenceError::Unavailable)?;
            }
        }
        transaction
            .commit()
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn load_queue(&self) -> Result<Vec<PersistedTrack>, PersistenceError> {
        let connection = self.connection()?;
        let mut statement = connection
            .prepare(
                "SELECT track_id, title, artist, album, duration_ms, cover_cache_key, media_mid, video_json
                 FROM queue_items ORDER BY position ASC",
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        let rows = statement
            .query_map([], |row| {
                let duration_ms = row.get::<_, i64>(4)?;
                Ok(PersistedTrack {
                    video: read_video(row, 7)?,
                    track_id: row.get(0)?,
                    media_mid: row.get(6)?,
                    title: row.get(1)?,
                    artist: row.get(2)?,
                    album: row.get(3)?,
                    duration_ms: u64::try_from(duration_ms)
                        .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(4, duration_ms))?,
                    cover_cache_key: row.get(5)?,
                })
            })
            .map_err(|_| PersistenceError::Unavailable)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| PersistenceError::Unavailable)
    }
}
