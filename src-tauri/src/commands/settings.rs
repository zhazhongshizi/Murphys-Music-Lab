use crate::{
    persistence_unavailable, playback_quality_from_preferred, preferred_quality_from_playback,
    public_persistence_error, public_playback_error, AppSnapshot, AppState, PersistenceError,
    PlaybackError, PlaybackQuality, PublicError, SettingsSnapshot, SmtcDynamicLyricsSetting, State,
};

#[tauri::command]
pub(crate) fn shortcuts_control(
    app: tauri::AppHandle,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        crate::global_shortcuts::control(&app, request)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, request);
        Err("全局快捷键仅适用于 Windows 桌面版".into())
    }
}

#[tauri::command]
pub(crate) fn app_snapshot(state: State<'_, AppState>) -> AppSnapshot {
    state.snapshot()
}

#[tauri::command]
pub(crate) async fn smtc_dynamic_lyrics_set_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SmtcDynamicLyricsSetting, PublicError> {
    #[cfg(windows)]
    let enabled = state
        .smtc_dynamic_lyrics
        .as_ref()
        .map(|coordinator| coordinator.set_enabled(enabled))
        .unwrap_or(false);
    #[cfg(not(windows))]
    let enabled = {
        let _ = (enabled, state);
        false
    };
    Ok(SmtcDynamicLyricsSetting { enabled })
}

#[tauri::command]
pub(crate) fn settings_snapshot(
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, PublicError> {
    let persistence = state
        .persistence
        .as_ref()
        .ok_or_else(persistence_unavailable)?;
    persistence
        .load_settings()
        .map(|settings| SettingsSnapshot::from_settings(&settings))
        .map_err(public_persistence_error)
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum MediaCacheRequest {
    Status,
    Configure { enabled: bool, limit_mib: u32, preload_enabled: Option<bool> },
    ConfigureGameMode { enabled: bool, limit_kb_per_sec: u32 },
    Clear,
}

#[tauri::command]
pub(crate) async fn media_cache_control(
    request: MediaCacheRequest,
    state: State<'_, AppState>,
) -> Result<crate::media_cache::CacheStatus, &'static str> {
    let cache = state.media.as_ref().ok_or("media_cache_unavailable")?.cache.clone();
    let status = tauri::async_runtime::spawn_blocking(move || match request {
        MediaCacheRequest::Status => Ok(cache.status()),
        MediaCacheRequest::Configure { enabled, limit_mib, preload_enabled } => cache.configure(enabled, limit_mib, preload_enabled),
        MediaCacheRequest::ConfigureGameMode { enabled, limit_kb_per_sec } => cache.configure_game_mode(enabled, limit_kb_per_sec),
        MediaCacheRequest::Clear => Ok(cache.clear()),
    }).await.map_err(|_| "media_cache_unavailable")?;
    status.map_err(|_| "media_cache_settings_failed")
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum GameSchedulingRequest {
    Status,
    Set { enabled: bool },
}

#[tauri::command]
pub(crate) async fn game_scheduling_control(
    app: tauri::AppHandle,
    request: GameSchedulingRequest,
) -> Result<serde_json::Value, &'static str> {
    #[cfg(not(windows))]
    {
        let _ = (app, request);
        Ok(serde_json::json!({"version":0,"enabled":false,"supported":false,"renderer":"unsupported","artwork":"unsupported"}))
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let scheduling = state.game_scheduling.clone().ok_or("eco_qos_unavailable")?;
        let status = scheduling.status()?;
        let GameSchedulingRequest::Set { enabled } = request else {
            return serde_json::to_value(status).map_err(|_| "eco_qos_unavailable");
        };
        if !status.supported {
            return Err("eco_qos_unsupported");
        }
        let persistence = state.persistence.clone().ok_or("eco_qos_storage_unavailable")?;
        let artwork = state.smtc_artwork.clone();
        // Finish a committed change even if the initiating IPC caller goes away.
        tauri::async_runtime::spawn(async move {
            // Advance the queue after both saving and STA application. This
            // preserves save order even across the two execution contexts.
            let _save = scheduling.save_queue.lock().await;
            tauri::async_runtime::spawn_blocking(move || persistence.save_eco_qos(enabled))
                .await.map_err(|_| "eco_qos_save_failed")?
                .map_err(|_| "eco_qos_save_failed")?;

            let (send, receive) = tokio::sync::oneshot::channel();
            let scheduling = scheduling.clone();
            app.run_on_main_thread(move || {
                let preference = scheduling.set_saved(enabled);
                if let Some(artwork) = artwork {
                    artwork.set_eco_qos(preference);
                } else {
                    scheduling.report_artwork(preference, crate::game_scheduling::TargetStatus::Limited);
                }
                crate::game_scheduling::sync_renderer(&scheduling, preference);
                let _ = send.send(scheduling.status());
            }).map_err(|_| "eco_qos_unavailable")?;
            let status = receive.await.map_err(|_| "eco_qos_unavailable")??;
            serde_json::to_value(status).map_err(|_| "eco_qos_unavailable")
        }).await.map_err(|_| "eco_qos_unavailable")?
    }
}

#[tauri::command]
pub(crate) async fn settings_set_preferred_quality(
    preferred_quality: String,
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, PublicError> {
    let quality = PlaybackQuality::parse(&preferred_quality).map_err(public_playback_error)?;
    let preferred = preferred_quality_from_playback(quality)
        .ok_or_else(|| public_playback_error(PlaybackError::InvalidRequest))?;
    let persistence = state
        .persistence
        .clone()
        .ok_or_else(persistence_unavailable)?;
    let settings = tauri::async_runtime::spawn_blocking(move || {
        let mut settings = persistence.load_settings()?;
        settings.preferred_quality = preferred;
        persistence.save_settings(&settings)?;
        Ok::<_, PersistenceError>(settings)
    })
    .await
    .map_err(|_| persistence_unavailable())?
    .map_err(public_persistence_error)?;
    if let Some(session) = &state.playback_session {
        session.set_default_quality(playback_quality_from_preferred(settings.preferred_quality));
    }
    Ok(SettingsSnapshot::from_settings(&settings))
}

#[tauri::command]
pub(crate) async fn settings_set_live_spectrum_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, PublicError> {
    #[cfg(debug_assertions)]
    eprintln!("[spectrum] setting=requested enabled={enabled}");
    let persistence = state
        .persistence
        .clone()
        .ok_or_else(persistence_unavailable)?;
    let settings = tauri::async_runtime::spawn_blocking(move || {
        let mut settings = persistence.load_settings()?;
        settings.live_spectrum_enabled = enabled;
        persistence.save_settings(&settings)?;
        Ok::<_, PersistenceError>(settings)
    })
    .await
    .map_err(|_| persistence_unavailable())?
    .map_err(public_persistence_error)?;
    #[cfg(all(windows, not(test)))]
    if let Some(spectrum) = &state.spectrum {
        spectrum.set_enabled(enabled);
    }
    #[cfg(debug_assertions)]
    eprintln!("[spectrum] setting=confirmed enabled={enabled}");
    Ok(SettingsSnapshot::from_settings(&settings))
}

#[tauri::command]
pub(crate) async fn spectrum_set_stage_active(
    active: bool,
    reactive_material: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), PublicError> {
    let reactive_material = reactive_material.unwrap_or(false);
    #[cfg(debug_assertions)]
    eprintln!(
        "[spectrum] stage_active=requested active={active} reactive_material={reactive_material}"
    );
    #[cfg(all(windows, not(test)))]
    if let Some(spectrum) = &state.spectrum {
        let spectrum = spectrum.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            spectrum.set_consumers(active, reactive_material);
        })
        .await;
    }
    #[cfg(any(not(windows), test))]
    let _ = (active, reactive_material, state);
    Ok(())
}

#[tauri::command]
pub(crate) async fn settings_set_mv_fallback_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, PublicError> {
    let persistence = state
        .persistence
        .clone()
        .ok_or_else(persistence_unavailable)?;
    let settings = tauri::async_runtime::spawn_blocking(move || {
        let mut settings = persistence.load_settings()?;
        settings.mv_fallback_enabled = enabled;
        persistence.save_settings(&settings)?;
        Ok::<_, PersistenceError>(settings)
    })
    .await
    .map_err(|_| persistence_unavailable())?
    .map_err(public_persistence_error)?;
    if let Some(playback) = &state.playback {
        playback.set_mv_fallback_enabled(enabled);
    }
    Ok(SettingsSnapshot::from_settings(&settings))
}

#[tauri::command]
pub(crate) async fn system_fonts_list(
    refresh: Option<bool>,
) -> Result<Vec<crate::system_fonts::SystemFontFamily>, PublicError> {
    let should_refresh = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_fonts::list_system_fonts(should_refresh)
    })
    .await
    .map_err(|_| {
        crate::diagnostics::PublicError::new(
            crate::diagnostics::PublicErrorKind::LocalStateUnavailable,
            crate::diagnostics::Operation::Persistence,
        )
    })?
    .map_err(|_| {
        crate::diagnostics::PublicError::new(
            crate::diagnostics::PublicErrorKind::LocalStateUnavailable,
            crate::diagnostics::Operation::Persistence,
        )
    })
}

fn custom_fonts_error() -> PublicError {
    crate::diagnostics::PublicError::new(
        crate::diagnostics::PublicErrorKind::LocalStateUnavailable,
        crate::diagnostics::Operation::Persistence,
    )
}

#[tauri::command]
pub(crate) async fn custom_fonts_list(
    state: State<'_, AppState>,
) -> Result<Vec<crate::custom_fonts::CustomFontMetadata>, PublicError> {
    let service = state.custom_fonts.clone().ok_or_else(custom_fonts_error)?;
    tauri::async_runtime::spawn_blocking(move || service.list())
        .await
        .map_err(|_| custom_fonts_error())?
        .map_err(|_| custom_fonts_error())
}

#[tauri::command]
pub(crate) async fn custom_fonts_import(
    state: State<'_, AppState>,
) -> Result<Option<crate::custom_fonts::CustomFontImportResult>, PublicError> {
    let service = state.custom_fonts.clone().ok_or_else(custom_fonts_error)?;
    tauri::async_runtime::spawn_blocking(move || service.import_selected())
        .await
        .map_err(|_| custom_fonts_error())?
        .map_err(|_| custom_fonts_error())
}

#[tauri::command]
pub(crate) async fn custom_font_bytes(
    id: String,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, PublicError> {
    let service = state.custom_fonts.clone().ok_or_else(custom_fonts_error)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || service.read_bytes(&id))
        .await
        .map_err(|_| custom_fonts_error())?
        .map_err(|err| match err {
            crate::custom_fonts::CustomFontError::InvalidId => crate::diagnostics::PublicError::new(
                crate::diagnostics::PublicErrorKind::InvalidRequest,
                crate::diagnostics::Operation::Persistence,
            ),
            _ => custom_fonts_error(),
        })?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn custom_font_delete(
    id: String,
    state: State<'_, AppState>,
) -> Result<bool, PublicError> {
    let service = state.custom_fonts.clone().ok_or_else(custom_fonts_error)?;
    tauri::async_runtime::spawn_blocking(move || service.delete(&id))
        .await
        .map_err(|_| custom_fonts_error())?
        .map_err(|err| match err {
            crate::custom_fonts::CustomFontError::InvalidId => crate::diagnostics::PublicError::new(
                crate::diagnostics::PublicErrorKind::InvalidRequest,
                crate::diagnostics::Operation::Persistence,
            ),
            _ => custom_fonts_error(),
        })
}
