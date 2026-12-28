#[cfg(all(test, windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}

pub mod auth;
pub mod catalog;
mod commands;
pub mod cover;
pub mod custom_fonts;
mod media_budget;
mod media_cache;
pub mod credentials;
mod desktop;
pub mod device_identity;
pub mod diagnostics;
mod file_logging;
#[cfg(windows)]
mod global_shortcuts;
#[cfg(windows)]
mod game_scheduling;
#[cfg(windows)]
mod windows_app_identity;
#[cfg(windows)]
mod windows_taskbar;
pub mod library;
mod listening_analytics;
pub mod listening_stats;
pub mod local_music;
pub mod lyrics;
mod memory_tapes;
pub mod migration_guard;
pub mod multi_provider;
pub mod network_policy;
pub mod organizer;
pub mod persistence;
pub mod personal;
pub mod playback;
pub mod playback_session;
pub mod player;
#[cfg(windows)]
mod process_loopback;
pub mod provider;
pub mod queue;
mod release_smoke;
mod remote;
pub mod smart_shuffle;
pub(crate) mod smtc_artwork;
pub(crate) mod smtc_dynamic_lyrics;
pub(crate) mod spectrum;
pub mod system_fonts;
#[cfg(all(windows, not(test)))]
mod spectrum_service;
pub mod updates;

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::RecvTimeoutError,
        Arc, RwLock,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use auth::{
    AuthError, AuthQrEvent, AuthQrEventError, AuthService, QrLoginStart, QrLoginState,
    RecoveryState, AUTH_QR_PROVIDER_EVENT, AUTH_QR_RENDERER_EVENT,
};
use catalog::{CatalogArtist, CatalogError, CatalogService, CatalogSongPage};
use cover::{CoverError, CoverPayload, CoverService};
#[cfg(windows)]
use credentials::WindowsCredentialStore;
#[cfg(windows)]
use device_identity::ProviderDevicePath;
use diagnostics::{Operation, PublicError, PublicErrorKind};
use library::{LibraryError, LibraryService, PlaylistKind, PlaylistPage, WriteReceipt};
use local_music::{
    LocalMusicError, LocalMusicImportResult, LocalMusicListResult, LocalMusicService,
};
use lyrics::{LyricError, LyricService, LyricTimeline};
use organizer::{
    OrganizerError, OrganizerExecution, OrganizerPreview, OrganizerPreviewRequest, OrganizerService,
};
use persistence::{AppSettings, PersistenceError, PersistenceService, PreferredQuality};
use playback::{PlaybackController, PlaybackError, PlaybackQuality};
use playback_session::{
    LocalMusicDeleteResult, PlaybackMode, PlaybackSession, PlaybackSessionError,
    PlaybackSessionSnapshot, SessionPlayResult,
};
use player::PlayerSnapshot;
#[cfg(windows)]
use player::WindowsMediaPlayerEngine;
use provider::{ProviderSnapshot, VerifiedProviderBundle};
use queue::{QueueError, QueueService, QueueSnapshot, QueueTrack};
use serde::Serialize;
#[cfg(windows)]
use smtc_artwork::SmtcArtworkCoordinator;
#[cfg(windows)]
use smtc_dynamic_lyrics::SmtcDynamicLyricsCoordinator;
#[cfg(all(windows, not(test)))]
use spectrum_service::SpectrumService;
use tauri::{Emitter, Manager, State};

const SNAPSHOT_SCHEMA_VERSION: u16 = 1;

#[cfg(all(target_os = "windows", not(target_arch = "x86_64")))]
compile_error!("Murphy’s Music Lab currently supports only x86_64 Windows builds");

#[cfg(all(feature = "desktop-e2e", not(debug_assertions)))]
compile_error!("desktop-e2e is a debug-only test feature and must never enter a release build");

/// Renderer-safe startup state. This DTO intentionally contains no credentials,
/// upstream payloads, media URLs, request headers, or filesystem paths.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    schema_version: u16,
    app_version: &'static str,
    target: TargetSnapshot,
    provider: ProviderSnapshot,
    player: PlayerSnapshot,
    extensions: ExtensionCapabilities,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct TargetSnapshot {
    os: &'static str,
    architecture: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionCapabilities {
    playlist_rename: bool,
    playlist_description_edit: bool,
}

impl AppSnapshot {
    fn bootstrap() -> Self {
        Self {
            schema_version: SNAPSHOT_SCHEMA_VERSION,
            app_version: env!("CARGO_PKG_VERSION"),
            target: TargetSnapshot {
                os: std::env::consts::OS,
                architecture: std::env::consts::ARCH,
            },
            provider: ProviderSnapshot::not_started(),
            player: PlayerSnapshot::idle(),
            extensions: ExtensionCapabilities {
                playlist_rename: false,
                playlist_description_edit: false,
            },
        }
    }
}

/// Tauri-managed boundary for state projected into the renderer.
/// Provider and player actors can replace the bootstrap projections without
/// changing the command contract or exposing their secret-bearing internals.
struct AppState {
    remote: Arc<remote::RemoteControl>,
    snapshot: RwLock<AppSnapshot>,
    provider: Option<Arc<multi_provider::qq::QqHost>>,
    registry: Arc<multi_provider::registry::ProviderRegistry>,
    netease: Option<Arc<multi_provider::netease::NeteaseService>>,
    bilibili: Option<Arc<multi_provider::bilibili::BilibiliService>>,
    auth: Option<Arc<AuthService>>,
    catalog: Option<Arc<CatalogService>>,
    library: Option<Arc<LibraryService>>,
    organizer: Option<Arc<OrganizerService>>,
    playback: Option<Arc<PlaybackController>>,
    playback_session: Option<Arc<PlaybackSession>>,
    local_music: Option<Arc<LocalMusicService>>,
    custom_fonts: Option<Arc<custom_fonts::CustomFontsService>>,
    updates: Option<Arc<updates::UpdateService>>,
    #[cfg(windows)]
    smtc_artwork: Option<Arc<SmtcArtworkCoordinator>>,
    #[cfg(windows)]
    game_scheduling: Option<Arc<game_scheduling::Scheduling>>,
    #[cfg(windows)]
    smtc_dynamic_lyrics: Option<Arc<SmtcDynamicLyricsCoordinator>>,
    lyrics: Option<Arc<LyricService>>,
    queue: Option<Arc<QueueService>>,
    persistence: Option<Arc<PersistenceService>>,
    cover: Option<Arc<CoverService>>,
    media: Option<Arc<multi_provider::media_bridge::SmoothRuntime>>,
    auth_snapshot: Arc<RwLock<AuthSnapshot>>,
    #[cfg(windows)]
    auth_event_stop: Option<Arc<AtomicBool>>,
    #[cfg(windows)]
    auth_event_thread: Option<JoinHandle<()>>,
    #[cfg(all(windows, not(test)))]
    spectrum: Option<Arc<SpectrumService>>,
}

impl AppState {
    fn bootstrap() -> Self {
        Self {
            remote: Arc::new(remote::RemoteControl::default()),
            snapshot: RwLock::new(AppSnapshot::bootstrap()),
            provider: None,
            registry: Arc::new(multi_provider::registry::ProviderRegistry::default()),
            netease: None,
            bilibili: None,
            auth: None,
            catalog: None,
            library: None,
            organizer: None,
            playback: None,
            playback_session: None,
            local_music: None,
            custom_fonts: None,
            updates: None,
            #[cfg(windows)]
            smtc_artwork: None,
            #[cfg(windows)]
            game_scheduling: None,
            #[cfg(windows)]
            smtc_dynamic_lyrics: None,
            lyrics: None,
            queue: None,
            persistence: None,
            cover: None,
            media: None,
            auth_snapshot: Arc::new(RwLock::new(AuthSnapshot::unavailable())),
            #[cfg(windows)]
            auth_event_stop: None,
            #[cfg(windows)]
            auth_event_thread: None,
            #[cfg(all(windows, not(test)))]
            spectrum: None,
        }
    }

    fn snapshot(&self) -> AppSnapshot {
        let mut snapshot = self
            .snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(provider) = &self.provider {
            snapshot.provider = provider.snapshot();
        }
        if let Some(playback) = &self.playback {
            snapshot.player = playback.snapshot();
        }
        snapshot
    }

    #[cfg(windows)]
    fn initialize(app: &tauri::AppHandle) -> Self {
        let mut state = Self::bootstrap();
        state.initialize_storage(app);
        let scheduling = state.initialize_windows_services(app);
        let business_provider = state.initialize_providers(app);
        state.initialize_playback(business_provider, scheduling);
        state
    }

    #[cfg(windows)]
    fn initialize_storage(&mut self, app: &tauri::AppHandle) {
        let budget = Arc::new(media_budget::MediaBudget::default());
        self.media = std::env::current_exe()
            .ok()
            .and_then(|executable| executable.parent().map(|root| root.join("media-cache")))
            .map(|root| {
                let cache = Arc::new(media_cache::MediaCache::open(root, budget.clone()));
                Arc::new(multi_provider::media_bridge::SmoothRuntime::new(cache))
            });
        self.cover = std::env::current_exe()
            .ok()
            .and_then(|executable| executable.parent().map(|root| root.join("cover-cache")))
            .and_then(|root| CoverService::with_budget(root, budget).ok())
            .map(Arc::new);
        self.local_music = LocalMusicService::from_current_exe().ok().map(Arc::new);
        if let (Some(data), Ok(exe)) = (application_data_directory(app), std::env::current_exe()) {
            self.custom_fonts = Some(Arc::new(custom_fonts::CustomFontsService::new(
                data.join("custom-fonts"),
            )));
            if let Some(directory) = exe.parent() {
                let updates = Arc::new(updates::UpdateService::new(
                    data.clone(),
                    directory.to_path_buf(),
                ));
                updates.schedule_startup();
                self.updates = Some(updates);
            }
            let database_path = data.join("state.sqlite3");
            let migration_required =
                migration_guard::existing_version(&database_path).is_ok_and(|version| {
                    version.is_some_and(|v| v < persistence::LOCAL_SCHEMA_VERSION)
                });
            if migration_guard::approve_application(&database_path) {
                self.queue = queue_service(app).map(Arc::new);
                self.persistence = if self.queue.is_some() {
                    persistence_service(app).map(Arc::new)
                } else {
                    None
                };
                if migration_required && self.queue.is_none() {
                    rfd::MessageDialog::new().set_title("音乐数据升级未完成")
                        .set_description("升级事务已撤销，原始数据与升级前快照保留。本次音乐数据功能暂不可用，请保留应用数据目录并检查数据库兼容性。")
                        .set_level(rfd::MessageLevel::Error).show();
                }
            }
        }
        if self.persistence.is_none() || self.queue.is_none() {
            file_logging::event("startup_storage_unavailable");
        }
    }

    #[cfg(windows)]
    fn initialize_windows_services(&mut self, app: &tauri::AppHandle) -> Arc<game_scheduling::Scheduling> {
        let scheduling = Arc::new(game_scheduling::Scheduling::new(
            app.clone(), self.persistence.as_ref().and_then(|db| db.load_eco_qos().ok()),
        ));
        self.game_scheduling = Some(scheduling.clone());
        if self.local_music.is_none() {
            file_logging::event("startup_local_music_unavailable");
        }
        #[cfg(not(test))]
        {
            let spectrum_enabled = self
                .persistence
                .as_ref()
                .and_then(|persistence| persistence.load_settings().ok())
                .is_some_and(|settings| settings.live_spectrum_enabled);
            self.spectrum = Some(Arc::new(SpectrumService::new(
                app.clone(),
                spectrum_enabled,
            )));
        }
        scheduling
    }

    #[cfg(windows)]
    fn register_node_providers(&mut self, app: &tauri::AppHandle) {
        if let (Some((root, node)), Some(data)) =
            (node_provider_paths(app), application_data_directory(app))
        {
            let runtime = multi_provider::VerifiedNode::verify(&node).ok();
            let n = runtime.as_ref().and_then(|r| multi_provider::netease::registration_with_node(&root, r).ok());
            let b = runtime.as_ref().and_then(|r| multi_provider::bilibili::registration_with_node(&root, r).ok());
            let registry = Arc::get_mut(&mut self.registry).expect("bootstrap registry ownership");
            let mut register = |r| {
                if release_smoke::active() {
                    registry.register(r, Arc::new(release_smoke::EmptyProviderStore)).is_ok()
                } else {
                    registry.register_dpapi(r, data.clone()).is_ok()
                }
            };
            let n = n.is_some_and(&mut register);
            let b = b.is_some_and(&mut register);
            if n { self.netease = Some(Arc::new(multi_provider::netease::NeteaseService::new(self.registry.clone()).with_covers(self.cover.clone()))); }
            if b {
                let service = Arc::new(multi_provider::bilibili::BilibiliService::new(self.registry.clone())
                    .with_queue(self.queue.clone()).with_covers(self.cover.clone()));
                if let Some(cover) = &self.cover {
                    let service = service.clone();
                    cover.set_bilibili_lookup(move |bvid, speculative| {
                        service.cover_url(bvid, speculative).map_err(|_| CoverError::CoverUnavailable)
                    });
                }
                self.bilibili = Some(service);
            }
            for id in [n.then_some(multi_provider::OnlineProviderId::Netease), b.then_some(multi_provider::OnlineProviderId::Bilibili)].into_iter().flatten() {
                let registry = self.registry.clone();
                std::thread::spawn(move || { let _ = registry.restore(id); });
            }
        }
    }

    #[cfg(windows)]
    fn initialize_providers(&mut self, app: &tauri::AppHandle) -> Arc<dyn provider::ProviderRequestPort> {
        let credential_store: Arc<dyn credentials::CredentialStore> = if release_smoke::active() {
            Arc::new(release_smoke::NoCredentials)
        } else {
            Arc::new(WindowsCredentialStore::new())
        };
        let qq_provider = match application_data_directory(app)
            .and_then(|root| ProviderDevicePath::prepare(&root).ok())
        {
            None => {
                file_logging::event("startup_provider_device_unavailable");
                None
            }
            Some(device_path) => match provider_root(app) {
                None => {
                    file_logging::event("startup_provider_root_unavailable");
                    None
                }
                Some(provider_root) => match VerifiedProviderBundle::verify(provider_root)
                    .and_then(|bundle| {
                        bundle
                            .launch_with_device_path(&device_path)
                            .map_err(|_| provider::ProviderBundleError::Io)
                    })
                    .map(|launch| {
                        multi_provider::qq::QqHost::new(launch, credential_store.clone())
                    }) {
                    Ok(provider) => Some(provider),
                    Err(_) => {
                        file_logging::event("startup_provider_bundle_or_launch_failed");
                        None
                    }
                },
            },
        };
        if let Some(provider) = &qq_provider {
            Arc::get_mut(&mut self.registry)
                .expect("bootstrap registry ownership")
                .attach_qq(provider.clone());
        } else {
            self
                .snapshot
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .provider = ProviderSnapshot::failed();
        }
        self.register_node_providers(app);
        if let Some(provider) = &qq_provider {
            let auth = Arc::new(
                AuthService::new(provider.clone(), credential_store)
                    .with_host(provider.clone()),
            );
            let (event_stop, event_thread) = spawn_auth_event_bridge(
                app,
                provider.clone(),
                auth.clone(),
                self.auth_snapshot.clone(),
            );
            self.auth_event_stop = Some(event_stop);
            self.auth_event_thread = event_thread;
            let business_provider: Arc<dyn provider::ProviderRequestPort> = provider.clone();
            self.catalog = Some(Arc::new(
                CatalogService::new(business_provider.clone()).with_covers(self.cover.clone()),
            ));
            let library = Arc::new(LibraryService::new(business_provider.clone()).with_covers(self.cover.clone()));
            self.library = Some(library.clone());
            if let Some(persistence) = self.persistence.clone() {
                self.organizer = Some(Arc::new(OrganizerService::new(library, persistence)));
            }
            *self
                .auth_snapshot
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                AuthSnapshot::signed_out();
            self.provider = Some(provider.clone());
            self.auth = Some(auth);
            business_provider
        } else {
            Arc::new(UnavailableProvider)
        }
    }

    #[cfg(windows)]
    fn initialize_playback(
        &mut self,
        business_provider: Arc<dyn provider::ProviderRequestPort>,
        scheduling: Arc<game_scheduling::Scheduling>,
    ) {
        let mut lyrics = LyricService::new(business_provider.clone());
        if let Some(n) = &self.netease {
            lyrics = lyrics.with_netease(n.clone());
        }
        if let Some(b) = &self.bilibili {
            lyrics = lyrics.with_bilibili(b.clone());
        }
        let lyrics = Arc::new(lyrics);
        self.lyrics = Some(lyrics.clone());
        self.playback = WindowsMediaPlayerEngine::new().ok().map(|player| {
            let mut controller =
                PlaybackController::new(business_provider.clone(), Box::new(player));
            if let Some(media) = &self.media {
                controller = controller.with_smooth(media.clone(), self.registry.clone());
            }
            if let Some(n) = &self.netease {
                controller = controller.with_netease(n.clone());
            }
            if let Some(b) = &self.bilibili { controller = controller.with_bilibili(b.clone()); }
            Arc::new(controller)
        });
        #[cfg(windows)]
        let artwork = match (&self.cover, &self.playback) {
            (Some(cover), Some(playback)) => {
                let coordinator =
                    SmtcArtworkCoordinator::new(cover.clone(), Arc::downgrade(playback), scheduling.clone());
                self.smtc_artwork = Some(coordinator.clone());
                Some(coordinator)
            }
            _ => None,
        };
        if artwork.is_none() {
            if let Some(preference) = scheduling.active_preference() {
                scheduling.report_artwork(preference, game_scheduling::TargetStatus::Limited);
            }
        }
        #[cfg(windows)]
        let dynamic_lyrics = self.playback.as_ref().map(|playback| {
            let coordinator =
                SmtcDynamicLyricsCoordinator::new(lyrics.clone(), Arc::downgrade(playback));
            self.smtc_dynamic_lyrics = Some(coordinator.clone());
            coordinator
        });
        if let (Some(queue), Some(playback)) = (&self.queue, &self.playback) {
            #[cfg(windows)]
            let artwork_port = artwork
                .as_ref()
                .map(|value| value.clone() as Arc<dyn smtc_artwork::SmtcArtworkPort>);
            #[cfg(not(windows))]
            let artwork_port = None;
            #[cfg(windows)]
            let dynamic_lyrics_port = dynamic_lyrics
                .as_ref()
                .map(|value| value.clone() as Arc<dyn smtc_dynamic_lyrics::SmtcDynamicLyricsPort>);
            #[cfg(not(windows))]
            let dynamic_lyrics_port = None;
            let default_quality = self
                .persistence
                .as_ref()
                .and_then(|persistence| persistence.load_settings().ok())
                .map(|settings| playback_quality_from_preferred(settings.preferred_quality))
                .unwrap_or(PlaybackQuality::Kbps320);
            let session = Arc::new(
                PlaybackSession::with_ports_and_local_music(
                    queue.clone(),
                    playback.clone(),
                    artwork_port,
                    dynamic_lyrics_port,
                    self.local_music.clone(),
                )
                .with_lyric_service(self.lyrics.clone())
                .with_preload_cover(self.cover.clone()),
            );
            session.set_default_quality(default_quality);
            if let Some(provider) = &self.provider {
                let weak = Arc::downgrade(&session);
                provider.set_invalidator(Arc::new(move || {
                    if let Some(session) = weak.upgrade() {
                        let intent = session.play_intent_token();
                        thread::spawn(move || {
                            let _ = session
                                .invalidate_provider_at(multi_provider::ProviderId::Qqmusic, intent);
                            session.clear_shuffle_likes();
                        });
                    }
                }));
            }
            PlaybackSession::start_auto_advance_worker(&session);
            self.playback_session = Some(session);
        }
    }
}

#[cfg(windows)]
struct UnavailableProvider;

#[cfg(windows)]
impl provider::ProviderRequestPort for UnavailableProvider {
    fn request(
        &self,
        _request: provider::ProviderRequest,
    ) -> Result<provider::ProviderReply, provider::ProviderError> {
        Err(provider::ProviderError::Unavailable)
    }
}

#[cfg(windows)]
fn spawn_auth_event_bridge(
    app: &tauri::AppHandle,
    provider: Arc<multi_provider::qq::QqHost>,
    auth: Arc<AuthService>,
    auth_snapshot: Arc<RwLock<AuthSnapshot>>,
) -> (Arc<AtomicBool>, Option<JoinHandle<()>>) {
    let stop = Arc::new(AtomicBool::new(false));
    let Ok(events) = provider.subscribe_events() else {
        return (stop, None);
    };
    let thread_stop = stop.clone();
    let app = app.clone();
    let thread = thread::Builder::new()
        .name("qqmusic-auth-events".to_owned())
        .spawn(move || {
            while !thread_stop.load(Ordering::Acquire) {
                match events.recv_timeout(Duration::from_millis(100)) {
                    Ok(multi_provider::qq::QqEvent::StatusChanged) => {
                        let snapshot = provider.auth_snapshot();
                        *auth_snapshot.write().unwrap_or_else(std::sync::PoisonError::into_inner) = snapshot;
                        let _ = app.emit_to("main", "qq_auth_changed", ());
                    }
                    Ok(multi_provider::qq::QqEvent::Child { generation, event }) if event.name == AUTH_QR_PROVIDER_EVENT => {
                        let session=event.payload.get("sessionId").and_then(serde_json::Value::as_str).unwrap_or("").to_owned();
                        if !provider.accepts(generation,&session) {continue;}
                        let public_event = match auth.apply_qr_event_at(Some(generation),event.payload) {
                            Ok(event) => event,
                            Err(error) => auth_qr_event_error(error),
                        };
                        file_logging::auth_qr_event(&public_event);
                        #[cfg(debug_assertions)]
                        {
                            let state = auth_qr_event_state(&public_event);
                            let detail = match &public_event {
                                AuthQrEvent::Error { code, .. } => {
                                    format!(",\"authCode\":\"{}\"", code)
                                }
                                _ => String::new(),
                            };
                            eprintln!(
                                "{{\"level\":\"debug\",\"code\":\"auth_qr_event_received\",\"state\":\"{}\"{} }}",
                                state, detail
                            );
                        }
                        if let AuthQrEvent::Authenticated { account, .. } = &public_event {
                            if !provider.accepts(generation,&session) {continue;}
                            *auth_snapshot
                                .write()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                                AuthSnapshot::authenticated(Some(account.clone()));
                        }
                        if let AuthQrEvent::Expired{session_id}|AuthQrEvent::Rejected{session_id}|AuthQrEvent::Error{session_id,..}=&public_event {
                            provider.cancel(generation,session_id);
                        }
                        if app.emit(AUTH_QR_RENDERER_EVENT, &public_event).is_err() {
                            file_logging::event("auth_qr_event_emit_failed");
                            #[cfg(debug_assertions)]
                            eprintln!(
                                "{{\"level\":\"debug\",\"code\":\"auth_qr_event_emit_failed\"}}"
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
        })
        .ok();
    (stop, thread)
}

#[cfg(all(windows, debug_assertions))]
fn auth_qr_event_state(event: &AuthQrEvent) -> &'static str {
    match event {
        AuthQrEvent::WaitingScan { .. } => "waitingScan",
        AuthQrEvent::WaitingConfirmation { .. } => "waitingConfirmation",
        AuthQrEvent::Authenticated { .. } => "authenticated",
        AuthQrEvent::Expired { .. } => "expired",
        AuthQrEvent::Rejected { .. } => "rejected",
        AuthQrEvent::Error { .. } => "error",
    }
}

#[cfg(windows)]
fn auth_qr_event_error(error: AuthQrEventError) -> AuthQrEvent {
    let retryable = matches!(
        error.error,
        AuthError::ProviderUnavailable | AuthError::NetworkUnavailable | AuthError::RateLimited
    );
    AuthQrEvent::Error {
        session_id: error.session_id,
        code: error.error.code().to_owned(),
        retryable,
    }
}

#[cfg(windows)]
impl Drop for AppState {
    fn drop(&mut self) {
        if let Some(stop) = &self.auth_event_stop {
            stop.store(true, Ordering::Release);
        }
        if let Some(thread) = self.auth_event_thread.take() {
            let _ = thread.join();
        }
        #[cfg(not(test))]
        self.spectrum.take();
        self.playback_session.take();
        self.smtc_dynamic_lyrics.take();
        self.smtc_artwork.take();
        self.playback.take();
        self.lyrics.take();
        let _ = self.registry.shutdown();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthSnapshot {
    state: AuthPublicState,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<auth::PublicAccount>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicLogoutResult {
    upstream_revoked: bool,
    cover_cache_cleared: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SmtcDynamicLyricsSetting {
    enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    pub preferred_quality: String,
    pub live_spectrum_enabled: bool,
    pub mv_fallback_enabled: bool,
}

impl SettingsSnapshot {
    fn from_settings(settings: &AppSettings) -> Self {
        Self {
            preferred_quality: match settings.preferred_quality {
                PreferredQuality::Flac => "flac",
                PreferredQuality::High320 => "320k",
                PreferredQuality::Standard128 => "128k",
            }
            .to_owned(),
            live_spectrum_enabled: settings.live_spectrum_enabled,
            mv_fallback_enabled: settings.mv_fallback_enabled,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum AuthPublicState {
    Unavailable,
    SignedOut,
    Authenticated,
}

impl AuthSnapshot {
    fn unavailable() -> Self {
        Self {
            state: AuthPublicState::Unavailable,
            account: None,
        }
    }

    fn signed_out() -> Self {
        Self {
            state: AuthPublicState::SignedOut,
            account: None,
        }
    }

    fn authenticated(account: Option<auth::PublicAccount>) -> Self {
        Self {
            state: AuthPublicState::Authenticated,
            account,
        }
    }
}

async fn run_auth_blocking<T>(
    operation: impl FnOnce() -> Result<T, AuthError> + Send + 'static,
) -> Result<T, PublicError>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| provider_unavailable())?
        .map_err(public_auth_error)
}

async fn run_session_blocking<T>(
    operation: impl FnOnce() -> Result<T, PlaybackSessionError> + Send + 'static,
) -> Result<T, PublicError>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| playback_unavailable())?
        .map_err(public_session_error)
}

async fn run_queue_blocking<T>(
    operation: impl FnOnce() -> Result<T, QueueError> + Send + 'static,
) -> Result<T, PublicError>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| queue_unavailable())?
        .map_err(public_queue_error)
}

async fn run_library_blocking<T>(
    operation: impl FnOnce() -> Result<T, LibraryError> + Send + 'static,
) -> Result<T, PublicError>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| provider_unavailable())?
        .map_err(public_library_error)
}

async fn run_organizer_blocking<T>(
    operation: impl FnOnce() -> Result<T, OrganizerError> + Send + 'static,
) -> Result<T, PublicError>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| queue_unavailable())?
        .map_err(public_organizer_error)
}

fn authenticated_account_id(state: &AppState) -> Result<String, PublicError> {
    state
        .auth_snapshot
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .account
        .as_ref()
        .map(|account| account.music_id.clone())
        .ok_or_else(|| {
            PublicError::new(
                PublicErrorKind::AuthenticationRequired,
                Operation::LibraryWrite,
            )
        })
}

fn provider_unavailable() -> PublicError {
    PublicError::new(
        PublicErrorKind::ProviderUnavailable,
        Operation::Authentication,
    )
}

fn playback_unavailable() -> PublicError {
    PublicError::new(PublicErrorKind::PlaybackUnavailable, Operation::Playback)
}

fn queue_unavailable() -> PublicError {
    PublicError::new(
        PublicErrorKind::LocalStateUnavailable,
        Operation::Persistence,
    )
}

fn persistence_unavailable() -> PublicError {
    PublicError::new(
        PublicErrorKind::LocalStateUnavailable,
        Operation::Persistence,
    )
}

fn public_persistence_error(error: PersistenceError) -> PublicError {
    let kind = match error {
        PersistenceError::InvalidData | PersistenceError::LimitExceeded => {
            PublicErrorKind::InvalidRequest
        }
        PersistenceError::Unavailable | PersistenceError::IncompatibleSchema => {
            PublicErrorKind::LocalStateUnavailable
        }
    };
    PublicError::new(kind, Operation::Persistence)
}

fn cover_unavailable() -> PublicError {
    PublicError::new(
        PublicErrorKind::LocalStateUnavailable,
        Operation::CatalogRead,
    )
}

fn public_cover_error(error: CoverError) -> PublicError {
    let kind = match error {
        CoverError::InvalidKey => PublicErrorKind::InvalidRequest,
        CoverError::NetworkUnavailable => PublicErrorKind::NetworkUnavailable,
        CoverError::CacheUnavailable => PublicErrorKind::LocalStateUnavailable,
        CoverError::UnsafeUrl
        | CoverError::RedirectRejected
        | CoverError::CoverUnavailable
        | CoverError::UnsupportedImage
        | CoverError::ImageTooLarge => PublicErrorKind::ProviderUnavailable,
    };
    PublicError::new(kind, Operation::CatalogRead)
}

fn public_queue_error(error: QueueError) -> PublicError {
    let kind = match error {
        QueueError::InvalidItem | QueueError::InvalidIndex | QueueError::LimitExceeded => {
            PublicErrorKind::InvalidRequest
        }
        QueueError::PersistenceUnavailable => PublicErrorKind::LocalStateUnavailable,
    };
    PublicError::new(kind, Operation::Persistence)
}

fn public_radar_error(error: playback_session::RadarError) -> PublicError {
    match error {
        playback_session::RadarError::Catalog(error) => public_catalog_error(error),
        playback_session::RadarError::Provider(error) => {
            use multi_provider::{protocol::Error as ProviderError, ErrorCode};
            let kind = match error {
                ProviderError::Upstream(
                    ErrorCode::AuthenticationRequired | ErrorCode::CredentialInvalid,
                )
                | ProviderError::Stale => PublicErrorKind::AuthenticationRequired,
                ProviderError::Upstream(ErrorCode::NetworkUnavailable | ErrorCode::RateLimited)
                | ProviderError::Timeout => PublicErrorKind::NetworkUnavailable,
                ProviderError::Upstream(ErrorCode::UpstreamSchemaChanged)
                | ProviderError::Schema
                | ProviderError::Frame => PublicErrorKind::UpstreamSchemaChanged,
                ProviderError::Context => PublicErrorKind::InvalidRequest,
                _ => PublicErrorKind::ProviderUnavailable,
            };
            PublicError::new(kind, Operation::CatalogRead)
        }
        playback_session::RadarError::Session(error) => public_session_error(error),
        playback_session::RadarError::Empty => public_catalog_error(CatalogError::Unavailable),
    }
}

fn public_session_error(error: PlaybackSessionError) -> PublicError {
    match error {
        PlaybackSessionError::InvalidMode => {
            PublicError::new(PublicErrorKind::InvalidRequest, Operation::Playback)
        }
        PlaybackSessionError::Superseded => {
            PublicError::new(PublicErrorKind::PlaybackUnavailable, Operation::Playback)
        }
        PlaybackSessionError::Queue(error) => public_queue_error(error),
        PlaybackSessionError::Playback(error) => public_playback_error(error),
        PlaybackSessionError::LocalMusic(error) => public_local_music_error(error),
    }
}

fn public_lyric_error(error: LyricError) -> PublicError {
    let kind = match error {
        LyricError::InvalidRequest => PublicErrorKind::InvalidRequest,
        LyricError::ProviderUnavailable => PublicErrorKind::ProviderUnavailable,
        LyricError::NetworkUnavailable => PublicErrorKind::NetworkUnavailable,
        LyricError::UpstreamUnavailable => PublicErrorKind::ProviderUnavailable,
        LyricError::AuthenticationRequired => PublicErrorKind::AuthenticationRequired,
        LyricError::Unavailable => PublicErrorKind::ProviderUnavailable,
        LyricError::UpstreamSchemaChanged => PublicErrorKind::UpstreamSchemaChanged,
    };
    PublicError::new(kind, Operation::CatalogRead)
}

fn public_catalog_error(error: CatalogError) -> PublicError {
    let kind = match error {
        CatalogError::InvalidRequest => PublicErrorKind::InvalidRequest,
        CatalogError::ProviderUnavailable => PublicErrorKind::ProviderUnavailable,
        CatalogError::NetworkUnavailable => PublicErrorKind::NetworkUnavailable,
        CatalogError::AuthenticationRequired => PublicErrorKind::AuthenticationRequired,
        CatalogError::Unavailable => PublicErrorKind::ProviderUnavailable,
        CatalogError::UpstreamSchemaChanged => PublicErrorKind::UpstreamSchemaChanged,
    };
    PublicError::new(kind, Operation::CatalogRead)
}

fn public_library_error(error: LibraryError) -> PublicError {
    let kind = match error {
        LibraryError::InvalidRequest => PublicErrorKind::InvalidRequest,
        LibraryError::ProviderUnavailable | LibraryError::Unavailable => {
            PublicErrorKind::ProviderUnavailable
        }
        LibraryError::NetworkUnavailable => PublicErrorKind::NetworkUnavailable,
        LibraryError::AuthenticationRequired => PublicErrorKind::AuthenticationRequired,
        LibraryError::WriteRejected => PublicErrorKind::AccessDenied,
        LibraryError::OutcomeUnknown => PublicErrorKind::WriteOutcomeUnknown,
        LibraryError::UpstreamSchemaChanged => PublicErrorKind::UpstreamSchemaChanged,
    };
    PublicError::new(kind, Operation::LibraryWrite)
}

fn public_organizer_error(error: OrganizerError) -> PublicError {
    let kind = match error {
        OrganizerError::InvalidRequest | OrganizerError::PlanUnavailable => {
            PublicErrorKind::InvalidRequest
        }
        OrganizerError::AuthenticationRequired | OrganizerError::PlanAccountChanged => {
            PublicErrorKind::AuthenticationRequired
        }
        OrganizerError::PlaylistUnavailable => PublicErrorKind::ProviderUnavailable,
        OrganizerError::PlanExpired => PublicErrorKind::OrganizerPlanExpired,
        OrganizerError::PlanDrifted => PublicErrorKind::OrganizerPlanDrifted,
        OrganizerError::WriteRejected => PublicErrorKind::AccessDenied,
        OrganizerError::OutcomeUnknown => PublicErrorKind::WriteOutcomeUnknown,
        OrganizerError::PersistenceUnavailable => PublicErrorKind::LocalStateUnavailable,
    };
    PublicError::new(kind, Operation::LibraryWrite)
}

fn public_playback_error(error: PlaybackError) -> PublicError {
    if matches!(error,PlaybackError::PreviewOnly|PlaybackError::VerificationRequired) {
        return PublicError {code:error.code(),retryable:false,operation:Operation::Playback,correlation_id:uuid::Uuid::new_v4().to_string(),user_message:if error==PlaybackError::PreviewOnly {"该歌曲仅提供试听，暂不能完整播放"} else {"平台要求完成验证，请在官方客户端处理后重试"}};
    }
    let kind = match error {
        PlaybackError::InvalidRequest => PublicErrorKind::InvalidRequest,
        PlaybackError::ProviderUnavailable => PublicErrorKind::PlaybackUnavailable,
        PlaybackError::NativePlayerUnavailable => PublicErrorKind::NativePlayerUnavailable,
        PlaybackError::NetworkUnavailable => PublicErrorKind::NetworkUnavailable,
        PlaybackError::AuthenticationRequired => PublicErrorKind::AuthenticationRequired,
        PlaybackError::EntitlementDenied => PublicErrorKind::PlaybackEntitlementDenied,
        PlaybackError::PreviewOnly | PlaybackError::VerificationRequired => PublicErrorKind::PlaybackUnavailable,
        PlaybackError::DeviceLimit => PublicErrorKind::PlaybackDeviceLimit,
        PlaybackError::Unavailable => PublicErrorKind::PlaybackUnavailable,
        PlaybackError::UnsafeMediaUrl => PublicErrorKind::UnsafeMediaUrl,
        PlaybackError::LocalFileMissing => PublicErrorKind::LocalMusicFileMissing,
        PlaybackError::LocalCodecUnavailable => PublicErrorKind::LocalMusicCodecUnavailable,
        PlaybackError::UpstreamSchemaChanged => PublicErrorKind::UpstreamSchemaChanged,
    };
    PublicError::new(kind, Operation::Playback)
}

fn local_music_unavailable() -> PublicError {
    PublicError::new(
        PublicErrorKind::LocalMusicStorageUnavailable,
        Operation::LocalMusic,
    )
}

fn public_local_music_error(error: LocalMusicError) -> PublicError {
    let kind = match error {
        LocalMusicError::StorageUnavailable => PublicErrorKind::LocalMusicStorageUnavailable,
        LocalMusicError::CodecUnavailable => PublicErrorKind::LocalMusicCodecUnavailable,
        LocalMusicError::FileMissing => PublicErrorKind::LocalMusicFileMissing,
        LocalMusicError::InvalidTrackId
        | LocalMusicError::InvalidFile
        | LocalMusicError::UnsupportedFormat
        | LocalMusicError::FileTooLarge
        | LocalMusicError::MetadataUnreadable
        | LocalMusicError::CopyFailed
        | LocalMusicError::StorageConflict => PublicErrorKind::InvalidRequest,
        LocalMusicError::DeleteFailed => PublicErrorKind::LocalMusicDeleteFailed,
        LocalMusicError::OutcomeUnknown => PublicErrorKind::LocalMusicOutcomeUnknown,
    };
    PublicError::new(kind, Operation::LocalMusic)
}

fn public_auth_error(error: AuthError) -> PublicError {
    let kind = match error {
        AuthError::NetworkUnavailable | AuthError::RateLimited => {
            PublicErrorKind::NetworkUnavailable
        }
        AuthError::AccountRestricted | AuthError::DeviceLimit => PublicErrorKind::AccessDenied,
        AuthError::CredentialUnavailable => PublicErrorKind::SecureStorageUnavailable,
        AuthError::CredentialInvalid => PublicErrorKind::AuthenticationRequired,
        AuthError::UpstreamSchemaChanged | AuthError::InvalidResponse => {
            PublicErrorKind::UpstreamSchemaChanged
        }
        AuthError::ProviderUnavailable => PublicErrorKind::ProviderUnavailable,
        AuthError::ProviderRejected | AuthError::SessionNotFound => PublicErrorKind::InvalidRequest,
    };
    PublicError::new(kind, Operation::Authentication)
}

#[cfg(windows)]
fn provider_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    if release_smoke::active() {
        return Some(std::env::current_exe().ok()?.parent()?.join("provider"));
    }
    if cfg!(debug_assertions) {
        let development =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../provider/dist/qqmusic-provider");
        if development.is_dir() {
            return Some(development);
        }
    }
    app.path()
        .resource_dir()
        .ok()
        .map(|root| root.join("provider"))
}

#[cfg(windows)]
fn node_provider_paths(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf)> {
    if release_smoke::active() {
        let root = std::env::current_exe().ok()?.parent()?.to_path_buf();
        let node = root.join("node/node.exe");
        return (node.is_file()
            && root.join("providers/node/netease/main.mjs").is_file()
            && root.join("providers/node/bilibili/main.mjs").is_file())
            .then_some((root, node));
    }
    let mut roots = Vec::new();
    if cfg!(debug_assertions) {
        if let Some(dev_root) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent() {
            roots.push(dev_root.to_path_buf());
        }
    }
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
    {
        roots.push(exe_dir);
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        roots.push(resource_dir);
    }
    for root in roots {
        if !root.join("providers/node/netease/main.mjs").is_file() && !root.join("providers/node/bilibili/main.mjs").is_file() {
            continue;
        }
        for node_rel in [
            "output/node-24.22.2/bundled/node-v24.22.2-win-x64/node.exe",
            "node/node.exe",
        ] {
            let node = root.join(node_rel);
            if node.is_file() {
                return Some((root, node));
            }
        }
    }
    None
}

#[cfg(windows)]
fn application_data_directory(app: &tauri::AppHandle) -> Option<PathBuf> {
    if release_smoke::active() {
        release_smoke::data_directory()
    } else {
        app.path().app_data_dir().ok()
    }
}

#[cfg(windows)]
fn queue_service(app: &tauri::AppHandle) -> Option<QueueService> {
    let root = application_data_directory(app)?;
    fs::create_dir_all(&root).ok()?;
    let mut queue = QueueService::open(&root.join("state.sqlite3")).ok()?;
    queue.shuffle_path = std::env::current_exe()
        .ok()?
        .parent()?
        .join("smart-shuffle.sqlite3");
    Some(queue)
}

#[cfg(windows)]
fn persistence_service(app: &tauri::AppHandle) -> Option<PersistenceService> {
    let root = application_data_directory(app)?;
    fs::create_dir_all(&root).ok()?;
    PersistenceService::open(&root.join("state.sqlite3")).ok()
}

fn playback_quality_from_preferred(quality: PreferredQuality) -> PlaybackQuality {
    match quality {
        PreferredQuality::Flac => PlaybackQuality::Flac,
        PreferredQuality::High320 => PlaybackQuality::Kbps320,
        PreferredQuality::Standard128 => PlaybackQuality::Kbps128,
    }
}

fn preferred_quality_from_playback(quality: PlaybackQuality) -> Option<PreferredQuality> {
    match quality {
        PlaybackQuality::Flac => Some(PreferredQuality::Flac),
        PlaybackQuality::Kbps320 => Some(PreferredQuality::High320),
        PlaybackQuality::Kbps128 => Some(PreferredQuality::Standard128),
        PlaybackQuality::Auto => None,
    }
}

pub fn run() {
    let mut context = tauri::generate_context!();
    let smoke_acl = release_smoke::active()
        .then(|| release_smoke::provider_acl_report(context.runtime_authority_mut()));
    if release_smoke::active() {
        // Give the isolated copy its own single-instance mutex. The user's
        // running application must never receive this check's launch event.
        context.config_mut().identifier = format!(
            "dev.qqmusic.gui.isolated-smoke.p{}", std::process::id()
        );
    }
    #[cfg(windows)]
    for window in &mut context.config_mut().app.windows {
        window.create = false;
    }
    #[cfg(windows)]
    let shell_identity = windows_app_identity::AppIdentity::new(
        &context.config().identifier,
        context.config().product_name.as_deref().unwrap_or("Music Lab"),
        cfg!(debug_assertions),
    );
    // The process identity must precede both the first window and MediaPlayer.
    #[cfg(windows)]
    if shell_identity.set_process().is_err() {
        eprintln!("windows_app_identity_process_failed");
    }
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        desktop::show_main_window(app);
    }));
    #[cfg(feature = "desktop-e2e")]
    let builder = builder
        .plugin(tauri_plugin_wdio_webdriver::init())
        .plugin(tauri_plugin_wdio::init());

    builder
        .setup(move |app| {
            file_logging::initialize();
            #[cfg(windows)]
            {
                if !release_smoke::active() && shell_identity.ensure_shortcut().is_err() {
                    file_logging::event("windows_app_identity_shortcut_failed");
                }
                app.manage(AppState::initialize(app.handle()));
                let smoke_root = release_smoke::active().then(|| release_smoke::data_directory().ok_or("smoke directory unavailable")).transpose()?.map(|root| root.join("webview"));
                game_scheduling::build_windows(app.handle(), smoke_root.as_deref(), release_smoke::active() && !release_smoke::interactive())?;
                desktop::install_tray(app.handle())?;
                if !release_smoke::active() {
                    global_shortcuts::install(app.handle())?;
                    if windows_taskbar::install(app.handle()).is_err() {
                        file_logging::event("windows_taskbar_install_failed");
                    }
                }
                if release_smoke::active() && !release_smoke::interactive() {
                    release_smoke::schedule(
                        app.handle().clone(),
                        smoke_acl.unwrap_or_else(|| Err("compiled ACL check missing".into())),
                    );
                }
            }
            #[cfg(not(windows))]
            app.manage(AppState::bootstrap());
            file_logging::event("app_ready");
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(windows)]
            desktop::handle_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            commands::providers::provider_status,
            commands::providers::provider_login,
            commands::providers::provider_poll,
            commands::providers::provider_cancel,
            commands::providers::provider_restore,
            commands::providers::provider_check,
            commands::providers::provider_logout,
            commands::providers::provider_read,
            commands::providers::provider_write,
            commands::providers::provider_verify_write,
            commands::providers::provider_likes,
            commands::settings::shortcuts_control,
            file_logging::logging_status,
            file_logging::logging_set_enabled,
            file_logging::logging_frontend_error,
            commands::remote::remote_status,
            commands::remote::remote_set_enabled,
            commands::playback::playback_history,
            commands::personal::personal_library,
            commands::playback::smart_shuffle_status,
            commands::playback::smart_shuffle_set_enabled,
            commands::settings::app_snapshot,
            commands::auth::auth_status,
            commands::auth::auth_recover,
            commands::auth::auth_qr_start,
            commands::auth::auth_qr_poll,
            commands::auth::auth_qr_cancel,
            commands::auth::auth_logout,
            commands::catalog::cover_get,
            commands::playback::player_snapshot,
            commands::playback::player_play,
            commands::playback::player_pause,
            commands::playback::player_stop,
            commands::playback::player_seek,
            commands::playback::player_set_volume,
            commands::playback::player_set_muted,
            commands::catalog::lyrics_get,
            commands::settings::smtc_dynamic_lyrics_set_enabled,
            commands::catalog::catalog_search_songs,
            commands::catalog::catalog_search_suggestions,
            commands::catalog::catalog_recommend_songs,
            commands::catalog::catalog_recommend_playlists,
            commands::catalog::catalog_discover_new_songs,
            commands::catalog::catalog_playlist_songs,
            commands::catalog::catalog_artist_detail,
            commands::catalog::catalog_song_artists,
            commands::catalog::catalog_artist_songs,
            commands::catalog::catalog_search_entities,
            commands::catalog::catalog_album_detail,
            commands::catalog::catalog_album_songs,
            commands::catalog::catalog_artist_albums,
            commands::library::library_playlists,
            commands::library::library_liked_songs,
            commands::library::library_create_playlist,
            commands::library::library_delete_playlist,
            commands::library::library_add_songs,
            commands::library::library_remove_songs,
            commands::library::library_set_liked,
            commands::library::library_set_favorite_playlist,
            commands::local_music::local_music_list,
            commands::local_music::local_music_catalog,
            commands::local_music::local_music_import,
            commands::local_music::local_music_delete,
            commands::library::organizer_preview,
            commands::library::organizer_execute,
            commands::playback::queue_snapshot,
            commands::playback::queue_replace,
            commands::playback::queue_enqueue,
            commands::playback::queue_enqueue_many,
            commands::playback::radar_start,
            commands::playback::netease_fm_start,
            commands::playback::queue_enqueue_next,
            commands::playback::playback_set_mv_lyric_offset,
            commands::settings::settings_set_mv_fallback_enabled,
            commands::playback::queue_remove,
            commands::playback::queue_move,
            commands::playback::queue_play,
            commands::settings::settings_snapshot,
            commands::settings::media_cache_control,
            commands::settings::game_scheduling_control,
            commands::updates::updates_control,
            commands::settings::settings_set_preferred_quality,
            commands::settings::settings_set_live_spectrum_enabled,
            commands::settings::system_fonts_list,
            commands::settings::custom_fonts_list,
            commands::settings::custom_fonts_import,
            commands::settings::custom_font_bytes,
            commands::settings::custom_font_delete,
            commands::settings::spectrum_set_stage_active,
            commands::playback::playback_change_quality,
            commands::playback::playback_session_snapshot,
            commands::playback::playback_set_mode,
            commands::playback::queue_preview_next,
            commands::playback::queue_next,
            commands::playback::queue_previous,
            desktop::tray_menu_action
        ])
        .build(context)
        .expect("failed to build Murphy’s Music Lab")
        .run(|_app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                #[cfg(windows)]
                game_scheduling::shutdown();
                #[cfg(windows)]
                if let Some(state) = _app.try_state::<AppState>() {
                    if let Some(media) = &state.media { media.cache.checkpoint(); }
                }
                file_logging::event("app_exit");
            }
            #[cfg(windows)]
            if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
                if !release_smoke::active() && desktop::should_prevent_exit(code) {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_snapshot_is_stable_and_redacted() {
        let snapshot = AppState::bootstrap().snapshot();

        assert_eq!(snapshot.schema_version, SNAPSHOT_SCHEMA_VERSION);
        assert_eq!(snapshot.provider, ProviderSnapshot::not_started());
        assert_eq!(snapshot.player, PlayerSnapshot::idle());
        assert!(!snapshot.extensions.playlist_rename);
        assert!(!snapshot.extensions.playlist_description_edit);

        let value = serde_json::to_value(snapshot).expect("snapshot must serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
                "appVersion": env!("CARGO_PKG_VERSION"),
                "target": {
                    "os": std::env::consts::OS,
                    "architecture": std::env::consts::ARCH,
                },
                "provider": {
                    "protocolVersion": provider::PROVIDER_PROTOCOL_VERSION,
                    "state": "notStarted",
                },
                "player": {
                    "state": "idle",
                    "generation": 0,
                    "positionMs": 0,
                    "durationMs": null,
                    "volume": 1.0,
                    "muted": false,
                    "currentTrack": null,
                    "failure": null,
                },
                "extensions": {
                    "playlistRename": false,
                    "playlistDescriptionEdit": false,
                },
            })
        );
    }

    #[test]
    fn bootstrap_snapshot_uses_camel_case_wire_names() {
        let value = serde_json::to_value(AppState::bootstrap().snapshot())
            .expect("snapshot must serialize");

        assert_eq!(value["schemaVersion"], SNAPSHOT_SCHEMA_VERSION);
        assert_eq!(value["provider"]["state"], "notStarted");
        assert_eq!(value["player"]["state"], "idle");
        assert_eq!(value["extensions"]["playlistRename"], false);
    }

    #[test]
    fn settings_snapshot_is_strict_camel_case_and_defaults_spectrum_off() {
        let value = serde_json::to_value(SettingsSnapshot::from_settings(&AppSettings::default()))
            .expect("settings snapshot must serialize");

        assert_eq!(
            value,
            serde_json::json!({
                "preferredQuality": "320k",
                "liveSpectrumEnabled": false,
                "mvFallbackEnabled": true,
            })
        );
    }

    #[test]
    fn credential_sentinel_never_enters_sqlite_or_wal() {
        use crate::credentials::{CredentialStore, MemoryCredentialStore, SecretBlob};
        use crate::persistence::{PersistedTrack, PersistenceService};
        use std::fs;
        use uuid::Uuid;

        let root = std::env::temp_dir().join(format!("qqmusic-gui-boundary-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create boundary test root");
        let persistence =
            PersistenceService::open(&root.join("state.sqlite3")).expect("open persistence");
        persistence
            .replace_queue(&[PersistedTrack {
                video: None,
                track_id: "fixture-track".to_owned(),
                media_mid: None,
                title: "纸月光".to_owned(),
                artist: "林间电台".to_owned(),
                album: "温室唱片".to_owned(),
                duration_ms: 234_567,
                cover_cache_key: Some("cover_fixture".to_owned()),
            }])
            .expect("persist non-secret queue");

        let sentinel = b"Cookie=SENTINEL_COOKIE;qqmusic_key=SENTINEL_KEY";
        let credential_store = MemoryCredentialStore::default();
        credential_store
            .replace(&SecretBlob::new(sentinel.to_vec()).expect("sentinel secret"))
            .expect("store sentinel only in credential backend");
        assert_eq!(
            credential_store
                .read()
                .expect("read sentinel")
                .expect("stored sentinel")
                .payload(),
            sentinel
        );

        for entry in fs::read_dir(&root).expect("list SQLite files") {
            let path = entry.expect("SQLite file entry").path();
            if !path.is_file() {
                continue;
            }
            let bytes = fs::read(&path).expect("read SQLite boundary file");
            assert!(
                !bytes
                    .windows(sentinel.len())
                    .any(|window| window == sentinel),
                "credential sentinel leaked into local state file"
            );
            assert!(!bytes.windows(15).any(|window| window == b"SENTINEL_COOKIE"));
            assert!(!bytes.windows(12).any(|window| window == b"SENTINEL_KEY"));
        }

        drop(persistence);
        let _ = fs::remove_dir_all(root);
    }
}
