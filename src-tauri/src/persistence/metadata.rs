use super::*;

impl PersistenceService {
    pub fn upsert_metadata(
        &self,
        entry: &MetadataCacheEntry,
        now_unix_ms: u64,
    ) -> Result<(), PersistenceError> {
        validate_cache_key(&entry.cache_key)?;
        validate_stable_id(&entry.stable_id)?;
        validate_display_text(&entry.display_name, false)?;
        validate_display_text(&entry.subtitle, true)?;
        let expiry =
            i64::try_from(entry.expires_at_unix_ms).map_err(|_| PersistenceError::InvalidData)?;
        let now = i64::try_from(now_unix_ms).map_err(|_| PersistenceError::InvalidData)?;
        if expiry <= now {
            return Err(PersistenceError::InvalidData);
        }

        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "INSERT INTO metadata_cache (
                    cache_key, kind, stable_id, display_name, subtitle,
                    expires_at_unix_ms, last_accessed_unix_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(cache_key) DO UPDATE SET
                    kind = excluded.kind,
                    stable_id = excluded.stable_id,
                    display_name = excluded.display_name,
                    subtitle = excluded.subtitle,
                    expires_at_unix_ms = excluded.expires_at_unix_ms,
                    last_accessed_unix_ms = excluded.last_accessed_unix_ms",
                params![
                    entry.cache_key,
                    entry.kind.as_db(),
                    entry.stable_id,
                    entry.display_name,
                    entry.subtitle,
                    expiry,
                    now,
                ],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "DELETE FROM metadata_cache WHERE expires_at_unix_ms <= ?1",
                [now],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "DELETE FROM metadata_cache WHERE cache_key IN (
                    SELECT cache_key FROM metadata_cache
                    ORDER BY last_accessed_unix_ms DESC, cache_key ASC
                    LIMIT -1 OFFSET ?1
                 )",
                [MAX_METADATA_CACHE_ITEMS],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .commit()
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn load_metadata(
        &self,
        cache_key: &str,
        now_unix_ms: u64,
    ) -> Result<Option<MetadataCacheEntry>, PersistenceError> {
        validate_cache_key(cache_key)?;
        let now = i64::try_from(now_unix_ms).map_err(|_| PersistenceError::InvalidData)?;
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| PersistenceError::Unavailable)?;
        let row = transaction
            .query_row(
                "SELECT kind, stable_id, display_name, subtitle, expires_at_unix_ms
                 FROM metadata_cache
                 WHERE cache_key = ?1 AND expires_at_unix_ms > ?2",
                params![cache_key, now],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| PersistenceError::Unavailable)?;
        if row.is_some() {
            transaction
                .execute(
                    "UPDATE metadata_cache SET last_accessed_unix_ms = ?2 WHERE cache_key = ?1",
                    params![cache_key, now],
                )
                .map_err(|_| PersistenceError::Unavailable)?;
        }
        transaction
            .commit()
            .map_err(|_| PersistenceError::Unavailable)?;

        row.map(|(kind, stable_id, display_name, subtitle, expiry)| {
            Ok(MetadataCacheEntry {
                cache_key: cache_key.to_owned(),
                kind: MetadataKind::from_db(&kind)?,
                stable_id,
                display_name,
                subtitle,
                expires_at_unix_ms: u64::try_from(expiry)
                    .map_err(|_| PersistenceError::InvalidData)?,
            })
        })
        .transpose()
    }
}
