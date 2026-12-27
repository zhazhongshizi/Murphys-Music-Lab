//! Lazy v1 adapter. QQ's payload and Credential Manager format stay private v1.
use super::{
    lifecycle::{Lifecycle, Persistence, Phase, StartIntent},
    protocol::Error,
    secrets::{credential_bytes, CoordinatedStore, QqStore},
    ErrorCode, OnlineProviderId, ProviderAccount,
};
use crate::{
    auth::{AuthError, PublicAccount, RecoveryState},
    credentials::{CredentialError, CredentialStore, SecretBlob},
    provider::{
        ProviderError, ProviderEvent, ProviderLaunch, ProviderRecoveryHook, ProviderRecoveryPort,
        ProviderReply, ProviderRequest, ProviderRequestPort, ProviderSnapshot, ProviderSupervisor,
        RequestSemantics, SupervisorConfig,
    },
};
use serde_json::Value;
use std::sync::{
    mpsc::{self, Receiver, Sender},
    Arc, Mutex, Weak,
};
use std::time::{Duration, Instant};
// Only a saved login can be resumed. After three attempts a fresh user action
// is required, with a cooldown even if many requests arrive together.
const RETRY_SECONDS: [u64; 3] = [2, 8, 30];
#[derive(Default)]
struct Resume {
    account: Option<PublicAccount>,
    attempts: usize,
    demand_after: Option<Instant>,
}
impl Resume {
    fn take_demand(&mut self, now: Instant) -> bool {
        if self.demand_after.is_some_and(|due| now >= due) {
            self.demand_after = None;
            return true;
        }
        false
    }
    fn backoff(&mut self, now: Instant) -> Option<Duration> {
        if let Some(&seconds) = RETRY_SECONDS.get(self.attempts) {
            self.attempts += 1;
            return Some(Duration::from_secs(seconds));
        }
        self.demand_after = Some(now + Duration::from_secs(60));
        None
    }
}
struct State {
    lifecycle: Lifecycle,
    process: Option<Arc<ProviderSupervisor>>,
    session: Option<String>,
    account: Option<PublicAccount>,
    child_generation: u64,
    accepting: bool,
    resume: Option<Resume>,
    revision: u64,
    deletions: usize,
}
pub enum QqEvent {
    Child {
        generation: u64,
        event: ProviderEvent,
    },
    StatusChanged,
}
pub struct QqHost {
    launch: ProviderLaunch,
    config: SupervisorConfig,
    state: Mutex<State>,
    secrets: CoordinatedStore,
    events: Mutex<Vec<Sender<QqEvent>>>,
    weak: Weak<QqHost>,
    startup: Mutex<()>,
    verification: Mutex<()>,
    invalidator: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}
impl QqHost {
    pub fn new(launch: ProviderLaunch, store: Arc<dyn CredentialStore>) -> Arc<Self> {
        use crate::provider::{HandshakeInfo, V1Capabilities};
        let strings = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect();
        let expected = HandshakeInfo {
            provider_name: "qqmusic-provider".into(),
            provider_version: "0.1.0".into(),
            provider_mode: "live".into(),
            implemented_methods: strings(&[
                "system.handshake",
                "system.ping",
                "auth.qr.start",
                "auth.qr.poll",
                "auth.qr.cancel",
                "auth.credential.restore",
                "auth.credential.check",
                "auth.credential.refresh",
                "auth.logout",
                "search.songs",
                "playback.resolve",
                "search.hotkeys",
                "search.complete",
                "search.artists",
                "search.albums",
                "search.playlists",
                "recommend.guess",
                "recommend.radar",
                "recommend.newSongs",
                "recommend.playlists",
                "charts.list",
                "charts.detail",
                "song.detail",
                "playlist.detail",
                "album.detail",
                "album.songs",
                "artist.detail",
                "artist.songs",
                "artist.albums",
                "lyrics.get",
                "library.playlists",
                "library.liked",
                "playlist.create",
                "playlist.delete",
                "playlist.addSongs",
                "playlist.removeSongs",
                "song.like",
                "song.unlike",
                "playlist.favorite",
                "playlist.unfavorite",
            ]),
            capabilities: V1Capabilities {
                auth_methods: strings(&["qq", "wx"]),
                search_types: strings(&["songs", "artists", "albums", "playlists"]),
                recommend_modules: strings(&["guess", "radar", "newSongs", "playlists", "charts"]),
                playlist_writes: strings(&[
                    "create",
                    "delete",
                    "addSongs",
                    "removeSongs",
                    "likeSong",
                    "unlikeSong",
                    "favoritePlaylist",
                    "unfavoritePlaylist",
                ]),
                lyric_variants: strings(&["original", "translation", "romanization"]),
                quality_candidates: strings(&["flac", "320k", "128k"]),
            },
        };
        Self::with_config(
            launch.expect_handshake(expected),
            store,
            SupervisorConfig::default(),
        )
    }
    pub fn with_config(
        launch: ProviderLaunch,
        store: Arc<dyn CredentialStore>,
        config: SupervisorConfig,
    ) -> Arc<Self> {
        Arc::new_cyclic(|weak| Self {
            launch,
            config,
            state: Mutex::new(State {
                lifecycle: Lifecycle::new(OnlineProviderId::Qqmusic),
                process: None,
                session: None,
                account: None,
                child_generation: 0,
                accepting: false,
                resume: None,
                revision: 0,
                deletions: 0,
            }),
            secrets: CoordinatedStore::new(Arc::new(QqStore(store))),
            events: Mutex::new(Vec::new()),
            weak: weak.clone(),
            startup: Mutex::new(()),
            verification: Mutex::new(()),
            invalidator: Mutex::new(None),
        })
    }
    pub fn snapshot(&self) -> ProviderSnapshot {
        self.state
            .lock()
            .unwrap()
            .process
            .as_ref()
            .map(|p| p.snapshot())
            .unwrap_or_else(ProviderSnapshot::not_started)
    }
    pub fn set_invalidator(&self, f: Arc<dyn Fn() + Send + Sync>) {
        *self.invalidator.lock().unwrap() = Some(f);
    }
    fn invalidate_session(&self) {
        if let Some(f) = self.invalidator.lock().unwrap().clone() {
            f();
        }
    }
    pub fn public_snapshot(&self) -> super::lifecycle::ProviderSnapshot {
        self.state
            .lock()
            .unwrap()
            .lifecycle
            .snapshot(super::ProviderCapabilities::qqmusic())
    }
    pub fn generation(&self) -> u64 {
        self.state.lock().unwrap().lifecycle.generation()
    }
    pub(crate) fn playback_account(&self) -> Option<(u64, String)> {
        let state = self.state.lock().unwrap();
        if !state.lifecycle.business_allowed() {
            return None;
        }
        Some((
            state.lifecycle.generation(),
            state.account.as_ref()?.music_id.clone(),
        ))
    }
    pub fn account(&self) -> Option<PublicAccount> {
        let s = self.state.lock().unwrap();
        if s.lifecycle.business_allowed() {
            s.account.clone()
        } else {
            None
        }
    }
    pub(crate) fn auth_snapshot(&self) -> crate::AuthSnapshot {
        let s = self.state.lock().unwrap();
        if s.lifecycle.business_allowed() {
            crate::AuthSnapshot::authenticated(s.account.clone())
        } else if s.resume.is_some() {
            crate::AuthSnapshot::unavailable()
        } else {
            crate::AuthSnapshot::signed_out()
        }
    }
    fn status_changed(&self) {
        self.events
            .lock()
            .unwrap()
            .retain(|tx| tx.send(QqEvent::StatusChanged).is_ok());
    }
    pub fn subscribe_events(&self) -> Result<Receiver<QqEvent>, ProviderError> {
        let (tx, rx) = mpsc::channel();
        self.events.lock().unwrap().push(tx);
        Ok(rx)
    }
    fn start(
        &self,
        intent: StartIntent,
        expected: Option<u64>,
        automatic: bool,
    ) -> Result<Arc<ProviderSupervisor>, ProviderError> {
        let _startup = self.startup.lock().unwrap();
        let (generation, old) = {
            let mut s = self.state.lock().unwrap();
            if expected.is_some_and(|g| g != s.lifecycle.generation())
                || (automatic && s.resume.is_none())
            {
                return Err(ProviderError::Cancelled);
            }
            if s.deletions != 0 {
                return Err(ProviderError::Unavailable);
            }
            if matches!(
                s.lifecycle.phase(),
                Phase::Ready | Phase::Authenticating | Phase::Restoring
            ) {
                if let Some(p) = &s.process {
                    return Ok(p.clone());
                }
            }
            let t = s
                .lifecycle
                .begin(intent, true)
                .map_err(|_| ProviderError::Unavailable)?;
            self.secrets.activate(t.generation);
            s.session = None;
            s.account = None;
            s.accepting = false;
            if intent == StartIntent::Login {
                s.resume = None;
            } else {
                s.resume.get_or_insert_with(Resume::default).demand_after = None;
            }
            (t.generation, s.process.take())
        };
        if let Some(p) = old {
            p.stop();
        }
        let process = match ProviderSupervisor::start_with_recovery(
            self.launch.clone(),
            self.config.clone(),
            Arc::new(QqRecovery(self.weak.clone())),
        ) {
            Ok(p) => Arc::new(p),
            Err(e) => {
                self.fail(generation);
                return Err(e);
            }
        };
        let events = process
            .subscribe_events()
            .inspect_err(|_| self.fail(generation))?;
        {
            let mut s = self.state.lock().unwrap();
            if s.lifecycle.generation() != generation
                || matches!(s.lifecycle.phase(), Phase::Disabled | Phase::Stopping)
            {
                drop(s);
                process.stop();
                return Err(ProviderError::Cancelled);
            }
            s.process = Some(process.clone());
        }
        if intent == StartIntent::Restore {
            self.status_changed();
        }
        let weak = self.weak.clone();
        let source = Arc::downgrade(&process);
        std::thread::spawn(move || {
            for event in events {
                let Some(host) = weak.upgrade() else { return };
                // Supervisor never forwards an old child's frames. Capture the account
                // epoch now, before enqueueing to the asynchronous renderer bridge.
                let generation = {
                    let s = host.state.lock().unwrap();
                    if event.generation != s.child_generation
                        || !s
                            .process
                            .as_ref()
                            .is_some_and(|p| source.ptr_eq(&Arc::downgrade(p)))
                    {
                        continue;
                    }
                    s.lifecycle.generation()
                };
                host.events.lock().unwrap().retain(|tx| {
                    tx.send(QqEvent::Child {
                        generation,
                        event: event.clone(),
                    })
                    .is_ok()
                });
            }
            if let Some(host) = weak.upgrade() {
                let failed = {
                    let s = host.state.lock().unwrap();
                    s.process
                        .as_ref()
                        .filter(|p| source.ptr_eq(&Arc::downgrade(p)))
                        .map(|_| s.lifecycle.generation())
                };
                if let Some(g) = failed {
                    host.fail(g);
                }
            }
        });
        Ok(process)
    }
    pub fn ticket(&self, session: Option<&str>) -> Result<u64, AuthError> {
        let s = self.state.lock().unwrap();
        if !matches!(
            s.lifecycle.phase(),
            Phase::Authenticating | Phase::Restoring | Phase::Ready
        ) || session.is_some_and(|id| s.session.as_deref() != Some(id))
        {
            return Err(AuthError::SessionNotFound);
        }
        Ok(s.lifecycle.generation())
    }
    pub fn accepts(&self, generation: u64, session: &str) -> bool {
        self.ticket(Some(session)) == Ok(generation)
    }
    pub fn accept(
        &self,
        generation: u64,
        session: &str,
        account: PublicAccount,
        credential: &Value,
    ) -> Result<(), AuthError> {
        let result = self.accept_current(generation, session, account, credential);
        if result
            .as_ref()
            .is_err_and(|e| *e != AuthError::SessionNotFound)
        {
            self.fail_when(
                generation,
                |phase| {
                    matches!(
                        phase,
                        Phase::Starting | Phase::Authenticating | Phase::Restoring
                    )
                },
                false,
            );
        }
        result
    }
    fn accept_current(
        &self,
        generation: u64,
        session: &str,
        account: PublicAccount,
        credential: &Value,
    ) -> Result<(), AuthError> {
        let public = ProviderAccount {
            provider_id: OnlineProviderId::Qqmusic,
            id: account.music_id.clone(),
            display_name: String::new(),
        };
        {
            let mut s = self.state.lock().unwrap();
            if s.lifecycle.generation() != generation || s.session.as_deref() != Some(session) {
                return Err(AuthError::SessionNotFound);
            }
            if s.lifecycle.phase() == Phase::Ready {
                return if s.account.as_ref() == Some(&account) {
                    Ok(())
                } else {
                    Err(AuthError::InvalidResponse)
                };
            }
            if s.lifecycle.phase() != Phase::Authenticating {
                return Err(AuthError::SessionNotFound);
            }
            if s.accepting {
                return Err(AuthError::SessionNotFound);
            }
            s.accepting = true;
            s.lifecycle
                .validate_account(&public)
                .map_err(|_| AuthError::InvalidResponse)?;
        }
        let b = credential_bytes(credential).map_err(|_| AuthError::InvalidResponse)?;
        let prepared = self.secrets.prepare(generation, &b);
        let mut s = self.state.lock().unwrap();
        if s.lifecycle.generation() != generation || s.lifecycle.phase() != Phase::Authenticating {
            return Err(AuthError::SessionNotFound);
        }
        s.lifecycle
            .validate_account(&public)
            .map_err(|_| AuthError::InvalidResponse)?;
        let persistence = match prepared {
            Ok(p) => match self.secrets.commit(generation, p) {
                Ok(()) => Persistence::Saved,
                Err(Error::Stale) => return Err(AuthError::SessionNotFound),
                Err(_) => Persistence::SessionOnly,
            },
            Err(Error::Stale) => return Err(AuthError::SessionNotFound),
            Err(_) => Persistence::SessionOnly,
        };
        s.lifecycle
            .authenticated(generation, public, persistence)
            .map_err(|_| AuthError::InvalidResponse)?;
        s.resume = (persistence == Persistence::Saved).then(|| Resume {
            account: Some(account.clone()),
            ..Default::default()
        });
        s.account = Some(account);
        Ok(())
    }
    pub fn restore(&self) -> Result<RecoveryState, AuthError> {
        let observed = self.state.lock().unwrap().lifecycle.generation();
        if let Some(account) = self.account() {
            return Ok(RecoveryState::Authenticated { account });
        }
        if self
            .secrets
            .read()
            .map_err(|_| AuthError::CredentialUnavailable)?
            .is_none()
        {
            return Ok(RecoveryState::SignedOut);
        }
        if self
            .start(StartIntent::Restore, Some(observed), false)
            .is_err()
        {
            let s = self.state.lock().unwrap();
            if let Some(account) = s.account.clone().filter(|_| s.lifecycle.business_allowed()) {
                return Ok(RecoveryState::Authenticated { account });
            }
            return if s.resume.is_none() && s.lifecycle.phase() == Phase::Disabled {
                Ok(RecoveryState::SignedOut)
            } else {
                Err(AuthError::ProviderUnavailable)
            };
        }
        Ok(self
            .account()
            .map(|account| RecoveryState::Authenticated { account })
            .unwrap_or(RecoveryState::SignedOut))
    }
    pub fn refresh(&self) -> Result<RecoveryState, AuthError> {
        let (generation, revision, process) = {
            let s = self.state.lock().unwrap();
            (
                s.lifecycle.generation(),
                s.revision,
                s.process.clone().ok_or(AuthError::SessionNotFound)?,
            )
        };
        let _flight = self.verification.lock().unwrap();
        self.refresh_at(generation, revision, &process)
    }
    // Pin the refresh to the exact supervisor and account that received the rejection.
    // Never redirect it through request() after a logout or a new QR login.
    fn refresh_at(
        &self,
        generation: u64,
        revision: u64,
        process: &ProviderSupervisor,
    ) -> Result<RecoveryState, AuthError> {
        let account = {
            let s = self.state.lock().unwrap();
            if s.lifecycle.generation() != generation || !s.lifecycle.business_allowed() {
                return Err(AuthError::SessionNotFound);
            }
            let account = s.account.clone().ok_or(AuthError::SessionNotFound)?;
            if s.revision != revision {
                return Ok(RecoveryState::Authenticated { account });
            }
            account
        };
        let host = self.weak.upgrade().ok_or(AuthError::ProviderUnavailable)?;
        let store = EpochQqStore { host, generation };
        let mut transport_failed = false;
        let result = crate::auth::refresh_credential(
            &store,
            &mut |r| {
                let reply = process.request(r);
                transport_failed = reply.is_err();
                reply
            },
            Some(&account),
        );
        if self.generation() != generation {
            return Err(AuthError::SessionNotFound);
        }
        match &result {
            Ok(_) => {
                let mut s = self.state.lock().unwrap();
                if s.lifecycle.generation() != generation {
                    return Err(AuthError::SessionNotFound);
                }
                s.revision = s.revision.wrapping_add(1);
                s.resume = Some(Resume {
                    account: Some(account),
                    ..Default::default()
                });
            }
            Err(
                AuthError::CredentialInvalid
                | AuthError::AccountRestricted
                | AuthError::DeviceLimit,
            ) => self.reject_login(generation),
            Err(_) if transport_failed => self.fail(generation),
            _ => {}
        }
        result
    }
    fn reject_login(&self, generation: u64) {
        crate::file_logging::event("qq_recovery_login_required");
        self.fail_when(generation, |_| true, true);
    }
    pub fn cancel(&self, generation: u64, session: &str) {
        let (stop, next) = {
            let mut s = self.state.lock().unwrap();
            if s.lifecycle.generation() != generation
                || s.session.as_deref() != Some(session)
                || s.lifecycle.phase() == Phase::Ready
            {
                return;
            }
            if s.lifecycle.cancel_auth(generation).is_err() {
                return;
            }
            let next = s.lifecycle.generation();
            self.secrets.invalidate(generation, next);
            s.session = None;
            (s.process.take(), next)
        };
        if let Some(p) = stop {
            p.stop();
        }
        self.stopped(next);
    }
    pub fn logout(&self) -> Result<(), AuthError> {
        let (stop, generation) = {
            let mut s = self.state.lock().unwrap();
            let old = s.lifecycle.generation();
            s.lifecycle
                .sign_out()
                .map_err(|_| AuthError::ProviderUnavailable)?;
            s.deletions += 1;
            let next = s.lifecycle.generation();
            self.secrets.invalidate(old, next);
            s.session = None;
            s.account = None;
            s.resume = None;
            (s.process.take(), next)
        };
        let _startup = self.startup.lock().unwrap();
        let deleted = self
            .secrets
            .delete(generation)
            .map_err(|_| AuthError::CredentialUnavailable);
        if let Some(p) = stop {
            p.stop();
        }
        {
            let mut s = self.state.lock().unwrap();
            if s.lifecycle.generation() == generation {
                s.deletions -= 1;
            }
        }
        self.stopped(generation);
        deleted
    }
    pub fn shutdown(&self) {
        let (stop, next) = {
            let mut s = self.state.lock().unwrap();
            let old = s.lifecycle.generation();
            let _ = s.lifecycle.shutdown();
            s.resume = None;
            let next = s.lifecycle.generation();
            self.secrets.invalidate(old, next);
            (s.process.take(), next)
        };
        let _startup = self.startup.lock().unwrap();
        if let Some(p) = stop {
            p.stop();
        }
        self.stopped(next);
    }
    fn stopped(&self, g: u64) {
        let mut s = self.state.lock().unwrap();
        if s.lifecycle.generation() != g
            || s.lifecycle.phase() != Phase::Stopping
            || s.deletions != 0
        {
            return;
        }
        self.invalidate_session();
        let _ = s.lifecycle.stopped(g);
        self.status_changed();
        if let Some(resume) = &mut s.resume {
            if let Some(delay) = resume.backoff(Instant::now()) {
                crate::file_logging::event("qq_recovery_retry_scheduled");
                self.schedule(g, delay);
            } else {
                crate::file_logging::event("qq_recovery_waiting_for_demand");
            }
        }
    }
    fn schedule(&self, generation: u64, delay: Duration) {
        let weak = self.weak.clone();
        std::thread::spawn(move || {
            std::thread::sleep(delay);
            if let Some(host) = weak.upgrade() {
                let _ = host.start(StartIntent::Restore, Some(generation), true);
            }
        });
    }
    /// Called on returning to the app or a real business request, never by preload.
    pub(crate) fn resume_on_demand(&self) -> bool {
        let mut s = self.state.lock().unwrap();
        if s.lifecycle.business_allowed() || s.resume.is_none() {
            return false;
        }
        if s.lifecycle.phase() == Phase::Disabled {
            let resume = s.resume.as_mut().unwrap();
            if resume.take_demand(Instant::now()) {
                crate::file_logging::event("qq_recovery_on_demand");
                self.schedule(s.lifecycle.generation(), Duration::ZERO);
            }
        }
        true
    }
    fn fail(&self, g: u64) {
        self.fail_when(g, |_| true, false);
    }
    fn fail_when(&self, g: u64, predicate: impl FnOnce(Phase) -> bool, terminal: bool) {
        let (stop, next) = {
            let mut s = self.state.lock().unwrap();
            if s.lifecycle.generation() != g
                || matches!(s.lifecycle.phase(), Phase::Stopping | Phase::Disabled)
                || !predicate(s.lifecycle.phase())
            {
                return;
            }
            if terminal {
                s.resume = None;
            }
            let code = if s.resume.is_none() && s.lifecycle.phase() != Phase::Authenticating {
                ErrorCode::AuthenticationRequired
            } else {
                ErrorCode::ProviderUnavailable
            };
            let _ = s.lifecycle.fail(g, code);
            let next = s.lifecycle.generation();
            self.secrets.invalidate(g, next);
            s.account = None;
            s.accepting = false;
            (s.process.take(), next)
        };
        if let Some(p) = stop {
            p.stop();
        }
        self.stopped(next);
    }
}
impl ProviderRequestPort for QqHost {
    fn request(&self, request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
        let method = request.method();
        let auth = method.starts_with("auth.");
        let process = if method == "auth.qr.start" {
            self.start(StartIntent::Login, None, false)?
        } else {
            let s = self.state.lock().unwrap();
            if !auth && !s.lifecycle.business_allowed() {
                if s.resume.is_some() {
                    drop(s);
                    if !request.is_speculative() {
                        self.resume_on_demand();
                    }
                    return Err(ProviderError::Unavailable);
                }
                return Ok(ProviderReply::Failure {
                    code: "authentication_required".into(),
                    retryable: false,
                });
            }
            s.process.clone().ok_or(ProviderError::Unavailable)?
        };
        let (generation, revision) = {
            let s = self.state.lock().unwrap();
            if !s.process.as_ref().is_some_and(|p| Arc::ptr_eq(p, &process))
                || (!auth && !s.lifecycle.business_allowed())
            {
                return Err(ProviderError::Cancelled);
            }
            (s.lifecycle.generation(), s.revision)
        };
        let reply = process.request(request.clone());
        if self.state.lock().unwrap().lifecycle.generation() != generation {
            return Err(ProviderError::Cancelled);
        }
        if method == "auth.qr.start" {
            if let Ok(ProviderReply::Success { result, .. }) = &reply {
                let mut s = self.state.lock().unwrap();
                if s.lifecycle.generation() != generation {
                    return Err(ProviderError::Cancelled);
                }
                s.session = result
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
        }
        if reply.is_err() && !request.is_speculative() {
            self.fail(generation);
        }
        if let Ok(ProviderReply::Failure { code, .. }) = &reply {
            let invalid = matches!(
                code.as_str(),
                "credential_invalid" | "authentication_required"
            );
            if !auth && invalid {
                if request.is_speculative() {
                    return Err(ProviderError::Unavailable);
                }
                // A business endpoint can reject its request identity even while the
                // shared credential is valid. Verify on the same Provider without
                // routing through QqHost or replaying the original operation.
                let _flight = self.verification.lock().unwrap();
                {
                    let s = self.state.lock().unwrap();
                    if s.lifecycle.generation() != generation {
                        return Err(ProviderError::Cancelled);
                    }
                    if s.revision != revision {
                        return Ok(rejected_operation(&request, true));
                    }
                }
                let check = process.request(ProviderRequest::read_only(
                    "auth.credential.check",
                    Default::default(),
                ));
                if self.generation() != generation {
                    return Err(ProviderError::Cancelled);
                }
                let status = match &check {
                    Ok(ProviderReply::Success { result, warnings })
                        if warnings.is_empty() && result.len() == 1 =>
                    {
                        result.get("status").and_then(Value::as_str)
                    }
                    Ok(ProviderReply::Failure { code, .. }) if code == "credential_invalid" => {
                        Some("invalid")
                    }
                    _ => None,
                };
                match status {
                    Some("expired") => {
                        crate::file_logging::event("qq_runtime_check_expired");
                        match self.refresh_at(generation, revision, &process) {
                            Ok(_) => return Ok(rejected_operation(&request, true)),
                            Err(
                                AuthError::CredentialInvalid
                                | AuthError::AccountRestricted
                                | AuthError::DeviceLimit,
                            ) => {}
                            Err(_) => {
                                self.fail(generation);
                                return Ok(rejected_operation(&request, false));
                            }
                        }
                    }
                    Some("invalid") => self.reject_login(generation),
                    Some("authenticated") => {
                        crate::file_logging::event("qq_runtime_check_valid");
                        return Ok(rejected_operation(&request, true));
                    }
                    _ => {
                        crate::file_logging::event("qq_runtime_check_inconclusive");
                        return Ok(rejected_operation(&request, false));
                    }
                }
                return Ok(ProviderReply::Failure {
                    code: "authentication_required".into(),
                    retryable: false,
                });
            }
            self.fail_when(
                generation,
                |phase| invalid || (auth && phase != Phase::Ready),
                invalid,
            );
        }
        reply
    }
}
fn rejected_operation(request: &ProviderRequest, verified: bool) -> ProviderReply {
    let code = if verified && request.semantics() == RequestSemantics::WriteNeverReplay {
        "write_rejected"
    } else {
        "upstream_unavailable"
    };
    ProviderReply::Failure {
        code: code.into(),
        retryable: false,
    }
}
impl Drop for QqHost {
    fn drop(&mut self) {
        self.shutdown();
    }
}
struct QqRecovery(Weak<QqHost>);
impl ProviderRecoveryHook for QqRecovery {
    fn stop_on_exhaustion(&self) -> bool {
        true
    }
    fn allow_replay(&self) -> bool {
        false
    }
    fn recover(
        &self,
        child_generation: u64,
        provider: &mut dyn ProviderRecoveryPort,
    ) -> Result<(), ProviderError> {
        let host = self.0.upgrade().ok_or(ProviderError::SupervisorStopped)?;
        let (generation, expected) = {
            let mut s = host.state.lock().unwrap();
            if matches!(s.lifecycle.phase(), Phase::Disabled | Phase::Stopping) {
                return Err(ProviderError::SupervisorStopped);
            }
            s.child_generation = child_generation;
            if child_generation > 1 {
                if s.resume.is_none() {
                    return Err(ProviderError::Unavailable);
                }
                crate::file_logging::event("qq_recovery_child_restarted");
                let old = s.lifecycle.generation();
                let _ = s.lifecycle.fail(old, ErrorCode::ProviderUnavailable);
                let stopped = s.lifecycle.generation();
                let _ = s.lifecycle.stopped(stopped);
                s.lifecycle
                    .begin(StartIntent::Restore, true)
                    .map_err(|_| ProviderError::Unavailable)?;
                host.secrets.invalidate(old, s.lifecycle.generation());
                host.secrets.activate(s.lifecycle.generation());
                host.invalidate_session();
                s.session = None;
                s.account = None;
                host.status_changed();
            }
            let g = s.lifecycle.generation();
            if s.lifecycle.phase() == Phase::Starting {
                s.lifecycle
                    .started(g)
                    .map_err(|_| ProviderError::Unavailable)?;
            }
            if s.lifecycle.phase() == Phase::Authenticating {
                return Ok(());
            }
            (g, s.resume.as_ref().and_then(|r| r.account.clone()))
        };
        let store = EpochQqStore {
            host: host.clone(),
            generation,
        };
        let state = crate::auth::recover_credential_for(
            &store,
            &mut |r| provider.request(r),
            expected.as_ref(),
        );
        let mut s = host.state.lock().unwrap();
        if s.lifecycle.generation() != generation || s.lifecycle.phase() != Phase::Restoring {
            return Err(ProviderError::Cancelled);
        }
        match state {
            Ok(RecoveryState::Authenticated { account }) => {
                s.lifecycle
                    .authenticated(
                        generation,
                        ProviderAccount {
                            provider_id: OnlineProviderId::Qqmusic,
                            id: account.music_id.clone(),
                            display_name: String::new(),
                        },
                        Persistence::Saved,
                    )
                    .map_err(|_| ProviderError::Unavailable)?;
                s.resume = Some(Resume {
                    account: Some(account.clone()),
                    ..Default::default()
                });
                s.account = Some(account);
                crate::file_logging::event("qq_recovery_authenticated");
                if child_generation > 1 {
                    host.status_changed();
                }
                Ok(())
            }
            result => {
                if matches!(
                    result,
                    Ok(_)
                        | Err(AuthError::CredentialInvalid
                            | AuthError::AccountRestricted
                            | AuthError::DeviceLimit)
                ) {
                    s.resume = None;
                    crate::file_logging::event("qq_recovery_login_required");
                } else {
                    crate::file_logging::event("qq_recovery_temporary_failure");
                }
                // Never join the supervisor on its own coordinator thread.
                if let Some(p) = &s.process {
                    p.request_stop();
                }
                Err(ProviderError::Unavailable)
            }
        }
    }
}
struct EpochQqStore {
    host: Arc<QqHost>,
    generation: u64,
}
impl CredentialStore for EpochQqStore {
    fn read(&self) -> Result<Option<SecretBlob>, CredentialError> {
        self.host
            .secrets
            .read()
            .map_err(|_| CredentialError::Unavailable)?
            .map(|b| SecretBlob::new(b.to_vec()))
            .transpose()
    }
    fn replace(&self, s: &SecretBlob) -> Result<(), CredentialError> {
        self.host
            .secrets
            .save(self.generation, s.payload())
            .map_err(|_| CredentialError::Unavailable)
    }
    // Recovery never deletes saved credentials. Only explicit, coordinated logout does.
    fn delete(&self) -> Result<(), CredentialError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retries_stop_until_a_single_new_demand_after_cooldown() {
        let mut resume = Resume::default();
        let now = Instant::now();
        for delay in [2, 8, 30] {
            assert_eq!(resume.backoff(now), Some(Duration::from_secs(delay)));
            assert!(!resume.take_demand(now + Duration::from_secs(300)));
        }
        assert_eq!(resume.backoff(now), None);
        assert!(!resume.take_demand(now + Duration::from_secs(59)));
        assert!(resume.take_demand(now + Duration::from_secs(60)));
        assert!(!resume.take_demand(now + Duration::from_secs(61)));
        assert_eq!(resume.backoff(now), None);
    }
}
