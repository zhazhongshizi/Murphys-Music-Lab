use super::*;

impl PersistenceService {
    pub fn save_organizer_plan(&self, plan: &OrganizerPlanSummary) -> Result<(), PersistenceError> {
        validate_stable_id(&plan.plan_id)?;
        validate_stable_id(&plan.source_playlist_id)?;
        if let Some(target) = &plan.target_playlist_id {
            validate_stable_id(target)?;
        }
        if plan.item_count > 10_000
            || plan.completed_count > plan.item_count
            || plan.failed_count > plan.item_count
        {
            return Err(PersistenceError::InvalidData);
        }
        let expiry =
            i64::try_from(plan.expires_at_unix_ms).map_err(|_| PersistenceError::InvalidData)?;
        let changed = self
            .connection()?
            .execute(
                "INSERT INTO organizer_plans (
                    plan_id, operation, source_playlist_id, target_playlist_id,
                    item_count, completed_count, failed_count, expires_at_unix_ms, state
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(plan_id) DO UPDATE SET
                    completed_count = excluded.completed_count,
                    failed_count = excluded.failed_count,
                    state = excluded.state
                 WHERE organizer_plans.operation = excluded.operation
                   AND organizer_plans.source_playlist_id = excluded.source_playlist_id
                   AND organizer_plans.target_playlist_id IS excluded.target_playlist_id
                   AND organizer_plans.item_count = excluded.item_count
                   AND organizer_plans.expires_at_unix_ms = excluded.expires_at_unix_ms",
                params![
                    plan.plan_id,
                    plan.operation.as_db(),
                    plan.source_playlist_id,
                    plan.target_playlist_id,
                    plan.item_count,
                    plan.completed_count,
                    plan.failed_count,
                    expiry,
                    plan.state.as_db(),
                ],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        if changed != 1 {
            return Err(PersistenceError::InvalidData);
        }
        Ok(())
    }

    pub fn save_organizer_plan_payload(
        &self,
        plan_id: &str,
        binding: &OrganizerPlanBinding,
        items: &[OrganizerPlanItem],
    ) -> Result<(), PersistenceError> {
        validate_stable_id(plan_id)?;
        validate_stable_id(&binding.account_id)?;
        validate_stable_id(&binding.source_editable_id)?;
        if let Some(target) = &binding.target_editable_id {
            validate_stable_id(target)?;
        }
        validate_hash(&binding.source_snapshot_hash)?;
        if let Some(target_hash) = &binding.target_snapshot_hash {
            validate_hash(target_hash)?;
        }
        if items.len() > 10_000 {
            return Err(PersistenceError::LimitExceeded);
        }
        for item in items {
            validate_stable_id(&item.track_id)?;
            validate_display_text(&item.title, false)?;
            validate_display_text(&item.artist, false)?;
        }
        let created_at =
            i64::try_from(binding.created_at_unix_ms).map_err(|_| PersistenceError::InvalidData)?;
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| PersistenceError::Unavailable)?;
        transaction
            .execute(
                "INSERT INTO organizer_plan_bindings (
                    plan_id, account_id, source_editable_id, target_editable_id,
                    source_snapshot_hash, target_snapshot_hash, created_at_unix_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    plan_id,
                    binding.account_id,
                    binding.source_editable_id,
                    binding.target_editable_id,
                    binding.source_snapshot_hash,
                    binding.target_snapshot_hash,
                    created_at,
                ],
            )
            .map_err(|_| PersistenceError::InvalidData)?;
        {
            let mut statement = transaction
                .prepare_cached(
                    "INSERT INTO organizer_plan_items (
                        plan_id, position, track_id, title, artist, phase
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|_| PersistenceError::Unavailable)?;
            for (position, item) in items.iter().enumerate() {
                statement
                    .execute(params![
                        plan_id,
                        i64::try_from(position).map_err(|_| PersistenceError::LimitExceeded)?,
                        item.track_id,
                        item.title,
                        item.artist,
                        item.phase.as_db(),
                    ])
                    .map_err(|_| PersistenceError::Unavailable)?;
            }
        }
        transaction
            .commit()
            .map_err(|_| PersistenceError::Unavailable)
    }

    pub fn load_organizer_plan(
        &self,
        plan_id: &str,
    ) -> Result<Option<PersistedOrganizerPlan>, PersistenceError> {
        validate_stable_id(plan_id)?;
        let connection = self.connection()?;
        let plan = connection
            .query_row(
                "SELECT p.operation, p.source_playlist_id, p.target_playlist_id,
                        p.item_count, p.completed_count, p.failed_count,
                        p.expires_at_unix_ms, p.state,
                        b.account_id, b.source_editable_id, b.target_editable_id,
                        b.source_snapshot_hash, b.target_snapshot_hash, b.created_at_unix_ms
                 FROM organizer_plans p
                 JOIN organizer_plan_bindings b ON b.plan_id = p.plan_id
                 WHERE p.plan_id = ?1",
                [plan_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, u32>(3)?,
                        row.get::<_, u32>(4)?,
                        row.get::<_, u32>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, String>(9)?,
                        row.get::<_, Option<String>>(10)?,
                        row.get::<_, String>(11)?,
                        row.get::<_, Option<String>>(12)?,
                        row.get::<_, i64>(13)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| PersistenceError::Unavailable)?;
        let Some((
            operation,
            source_playlist_id,
            target_playlist_id,
            item_count,
            completed_count,
            failed_count,
            expires_at,
            state,
            account_id,
            source_editable_id,
            target_editable_id,
            source_snapshot_hash,
            target_snapshot_hash,
            created_at,
        )) = plan
        else {
            return Ok(None);
        };
        let mut statement = connection
            .prepare(
                "SELECT track_id, title, artist, phase
                 FROM organizer_plan_items WHERE plan_id = ?1 ORDER BY position",
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        let items = statement
            .query_map([plan_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|_| PersistenceError::Unavailable)?
            .map(|row| {
                let (track_id, title, artist, phase) =
                    row.map_err(|_| PersistenceError::Unavailable)?;
                Ok(OrganizerPlanItem {
                    track_id,
                    title,
                    artist,
                    phase: OrganizerItemPhase::from_db(&phase)?,
                })
            })
            .collect::<Result<Vec<_>, PersistenceError>>()?;
        if items.len() != item_count as usize {
            return Err(PersistenceError::InvalidData);
        }
        Ok(Some(PersistedOrganizerPlan {
            summary: OrganizerPlanSummary {
                plan_id: plan_id.to_owned(),
                operation: organizer_operation_from_db(&operation)?,
                source_playlist_id,
                target_playlist_id,
                item_count,
                completed_count,
                failed_count,
                expires_at_unix_ms: u64::try_from(expires_at)
                    .map_err(|_| PersistenceError::InvalidData)?,
                state: organizer_state_from_db(&state)?,
            },
            binding: OrganizerPlanBinding {
                account_id,
                source_editable_id,
                target_editable_id,
                source_snapshot_hash,
                target_snapshot_hash,
                created_at_unix_ms: u64::try_from(created_at)
                    .map_err(|_| PersistenceError::InvalidData)?,
            },
            items,
        }))
    }

    pub fn update_organizer_item_phase(
        &self,
        plan_id: &str,
        position: usize,
        phase: OrganizerItemPhase,
    ) -> Result<(), PersistenceError> {
        validate_stable_id(plan_id)?;
        let changed = self
            .connection()?
            .execute(
                "UPDATE organizer_plan_items SET phase = ?3
                 WHERE plan_id = ?1 AND position = ?2",
                params![
                    plan_id,
                    i64::try_from(position).map_err(|_| PersistenceError::LimitExceeded)?,
                    phase.as_db(),
                ],
            )
            .map_err(|_| PersistenceError::Unavailable)?;
        if changed == 1 {
            Ok(())
        } else {
            Err(PersistenceError::InvalidData)
        }
    }
}
