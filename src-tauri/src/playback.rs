use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Map, Value};
use zeroize::Zeroize;

use crate::{
    network_policy::{DnsResolver, RemoteUrlPurpose, SystemDnsResolver, TrustedRemoteUrl},
    player::{
        LocalMediaFile, NativePlayerEvent, PlayerCommand, PlayerEngine, PlayerError,
        PlayerSnapshot, RemoteMediaUrl, SeekPositionMs, SmtcLyricTimeline, SmtcMetadata,
        TrackSummary, VolumeLevel,
    },
    provider::{ProviderError, ProviderReply, ProviderRequest, ProviderRequestPort},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackQuality {
    Auto,
    Flac,
    Kbps320,
    Kbps128,
}

impl PlaybackQuality {
    pub fn parse(value: &str) -> Result<Self, PlaybackError> {
        match value {
            "auto" => Ok(Self::Auto),
            "flac" => Ok(Self::Flac),
            "320k" => Ok(Self::Kbps320),
            "128k" => Ok(Self::Kbps128),
            _ => Err(PlaybackError::InvalidRequest),
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Flac => "flac",
            Self::Kbps320 => "320k",
            Self::Kbps128 => "128k",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackError {
    InvalidRequest,
    ProviderUnavailable,
    NetworkUnavailable,
    AuthenticationRequired,
    EntitlementDenied,
    PreviewOnly,
    VerificationRequired,
    DeviceLimit,
    Unavailable,
    UpstreamSchemaChanged,
    UnsafeMediaUrl,
    LocalFileMissing,
    LocalCodecUnavailable,
    NativePlayerUnavailable,
}

impl PlaybackError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "playback_invalid_request",
            Self::ProviderUnavailable => "playback_provider_unavailable",
            Self::NetworkUnavailable => "playback_network_unavailable",
            Self::AuthenticationRequired => "playback_authentication_required",
            Self::EntitlementDenied => "playback_entitlement_denied",
            Self::PreviewOnly => "playback_preview_only",
            Self::VerificationRequired => "verification_required",
            Self::DeviceLimit => "playback_device_limit",
            Self::Unavailable => "playback_unavailable",
            Self::UpstreamSchemaChanged => "playback_upstream_schema_changed",
            Self::UnsafeMediaUrl => "playback_unsafe_media_url",
            Self::LocalFileMissing => "local_music_file_missing",
            Self::LocalCodecUnavailable => "local_music_codec_unavailable",
            Self::NativePlayerUnavailable => "playback_native_unavailable",
        }
    }
}

impl std::fmt::Display for PlaybackError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for PlaybackError {}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackLoadResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate: Option<u64>,
    pub quality: String,
    pub expires_in_seconds: u64,
    pub player: PlayerSnapshot,
}

use crate::multi_provider::{
    media_bridge::{CacheUrlIdentity, MediaBridge, SmoothRuntime, SmoothSource}, registry::ProviderRegistry, OnlineProviderId,
};

pub struct PlaybackController {
    provider: Arc<dyn ProviderRequestPort>,
    player: Mutex<Box<dyn PlayerEngine>>,
    resolver: Arc<dyn DnsResolver>,
    actual_quality: Mutex<Option<(u64, String)>>,
    actual_bitrate: Mutex<Option<(u64, u64)>>,
    mv_fallback_enabled: std::sync::atomic::AtomicBool,
    netease: Option<Arc<crate::multi_provider::netease::NeteaseService>>,
    bilibili: Option<Arc<crate::multi_provider::bilibili::BilibiliService>>,
    bridged: Mutex<Option<BridgedPlayback>>,
    smooth: Option<(Arc<SmoothRuntime>, Arc<ProviderRegistry>)>,
    #[cfg(test)]
    bridge_fixture: bool,
    #[cfg(test)]
    bridge_clock: Option<Arc<dyn Fn() -> std::time::Instant + Send + Sync>>,
}
struct BridgedPlayback {
    provider_id: crate::multi_provider::OnlineProviderId,
    bridge: Arc<MediaBridge>,
    generation: u64,
    expires: Option<std::time::Instant>,
}

pub(crate) struct ResolvedPlayback {
    bitrate: Option<u64>,
    remote: RemoteMediaUrl,
    track: TrackSummary,
    smtc_metadata: SmtcMetadata,
    quality: String,
    expires_in_seconds: u64,
    media_duration_ms: Option<u64>,
    bridged: Option<BridgedPlayback>,
}

impl ResolvedPlayback {
    pub(crate) fn bridge(&self) -> Option<Arc<MediaBridge>> {
        self.bridged.as_ref().map(|source| source.bridge.clone())
    }

    pub(crate) fn with_smtc_metadata(mut self, album: String, duration_ms: u64) -> Self {
        if let Some(source) = &self.bridged {
            source.bridge.set_duration(self.media_duration_ms.unwrap_or(duration_ms));
        }
        self.smtc_metadata =
            SmtcMetadata::from_queue_track(album, self.media_duration_ms.unwrap_or(duration_ms));
        self
    }
}

impl PlaybackController {
    pub fn new(provider: Arc<dyn ProviderRequestPort>, player: Box<dyn PlayerEngine>) -> Self {
        Self::with_resolver(provider, player, Arc::new(SystemDnsResolver))
    }

    pub(crate) fn with_resolver(
        provider: Arc<dyn ProviderRequestPort>,
        player: Box<dyn PlayerEngine>,
        resolver: Arc<dyn DnsResolver>,
    ) -> Self {
        Self {
            provider,
            player: Mutex::new(player),
            resolver,
            actual_quality: Mutex::new(None),
            actual_bitrate: Mutex::new(None),
            mv_fallback_enabled: std::sync::atomic::AtomicBool::new(true),
            netease: None,
            bilibili: None,
            bridged: Mutex::new(None),
            smooth: None,
            #[cfg(test)]
            bridge_fixture: false,
            #[cfg(test)]
            bridge_clock: None,
        }
    }
    pub fn with_netease(mut self, service: Arc<crate::multi_provider::netease::NeteaseService>)->Self {
        self.netease=Some(service);self
    }
    pub fn cached_netease_likes(&self) -> Option<Arc<std::collections::HashSet<String>>> {
        self.netease.as_ref()?.registry.cached_netease_likes()
    }
    pub fn with_bilibili(mut self, service: Arc<crate::multi_provider::bilibili::BilibiliService>) -> Self {
        self.bilibili = Some(service); self
    }
    pub(crate) fn with_smooth(mut self, runtime: Arc<SmoothRuntime>, registry: Arc<ProviderRegistry>) -> Self {
        self.smooth = Some((runtime, registry));
        self
    }
    #[cfg(feature = "manual-spikes")]
    pub fn with_public_probe_smoothing(self, root: std::path::PathBuf, registry: Arc<ProviderRegistry>) -> Self {
        let budget = Arc::new(crate::media_budget::MediaBudget::default());
        let cache = Arc::new(crate::media_cache::MediaCache::open(root, budget));
        self.with_smooth(Arc::new(SmoothRuntime::new(cache)), registry)
    }
    #[cfg(feature = "manual-spikes")]
    pub fn media_probe_summary(&self) -> Option<Value> {
        let runtime = &self.smooth.as_ref()?.0;
        let totals = &runtime.budget.totals;
        let source = self.bridged.lock().ok()?;
        let (range, validator, cacheable) = source.as_ref()?.bridge.probe_properties()?;
        Some(serde_json::json!({
            "range": range, "strongEtag": validator, "cacheable": cacheable,
            "mediaBytes": totals.audio.load(std::sync::atomic::Ordering::Relaxed),
            "probeBytes": totals.probe.load(std::sync::atomic::Ordering::Relaxed),
            "cacheBytes": totals.cache.load(std::sync::atomic::Ordering::Relaxed),
        }))
    }
    pub(crate) fn smooth_enabled(&self) -> bool {
        self.smooth.as_ref().is_some_and(|(runtime, _)| runtime.cache.enabled())
    }
    fn media_bridge_enabled(&self) -> bool {
        self.smooth.as_ref().is_some_and(|(runtime, _)| runtime.bridge_enabled())
    }
    pub(crate) fn preload_enabled(&self) -> bool {
        self.smooth.as_ref().is_some_and(|(runtime, _)| runtime.cache.preload_enabled())
    }
    pub(crate) fn set_buffer_ready(&self, ready: bool) {
        if let Some((runtime, _)) = &self.smooth {
            runtime.budget.set_buffer_ready(ready);
        }
    }
    pub(crate) fn log_media_traffic(&self) {
        if let Some((runtime, _)) = &self.smooth {
            runtime.budget.log_interval();
        }
    }
    pub(crate) fn preload_context(&self, track: &str) -> Option<(u64, bool)> {
        let (_, registry) = self.smooth.as_ref()?;
        let provider = match crate::multi_provider::identity::track_provider(track).ok()? {
            crate::multi_provider::ProviderId::Qqmusic => OnlineProviderId::Qqmusic,
            crate::multi_provider::ProviderId::Netease => OnlineProviderId::Netease,
            crate::multi_provider::ProviderId::Bilibili => OnlineProviderId::Bilibili,
            _ => return None,
        };
        Some((registry.playback_account(provider)?.0, self.mv_fallback_enabled.load(std::sync::atomic::Ordering::Acquire)))
    }
    fn smooth_source(
        &self, id: OnlineProviderId, generation: u64, track: &str, quality: &str,
        bitrate: Option<u64>, duration: u64,
    ) -> Option<Arc<SmoothSource>> {
        let (runtime, registry) = self.smooth.as_ref()?;
        let (current, account) = registry.playback_account(id)?;
        if current != generation { return None; }
        let platform = match id {
            OnlineProviderId::Qqmusic => "qqmusic",
            OnlineProviderId::Netease => "netease",
            OnlineProviderId::Bilibili => "bilibili",
        };
        let scope = runtime.cache.scope(platform, &account, track, quality);
        let cache_url_identity = if id == OnlineProviderId::Qqmusic
            && matches!(quality, "128k" | "320k" | "flac")
        {
            CacheUrlIdentity::QqOriginal
        } else {
            CacheUrlIdentity::FullUrl
        };
        Some(runtime.source(scope, generation, bitrate, duration, cache_url_identity))
    }

    pub(crate) fn stable_buffer(&self, position_ms: u64, duration_ms: Option<u64>, seconds: u64) -> bool {
        let bridged = self.bridged.lock().unwrap();
        let Some(source) = bridged.as_ref() else { return position_ms >= 5000; };
        let Some(rate) = source.bridge.byte_rate() else { return false; };
        if duration_ms.is_some_and(|duration| position_ms >= duration) { return false; }
        let position = position_ms.saturating_mul(rate) / 1000;
        let required = duration_ms.map_or(seconds * 1000, |duration| (duration - position_ms).min(seconds * 1000));
        source.bridge.buffered_until(position).is_some_and(|end| end.saturating_sub(position) >= required * rate / 1000)
    }

    pub(crate) fn release_adopted_preload(&self) {
        if let Some(source) = self.bridged.lock().unwrap().as_ref() {
            source.bridge.release_prior();
        }
    }


    fn account_valid(&self, b: &BridgedPlayback) -> bool {
        use crate::multi_provider::OnlineProviderId;
        match b.provider_id {
            OnlineProviderId::Netease => self.netease.as_ref().is_some_and(|n| n.ready_generation() == Ok(b.generation)),
            OnlineProviderId::Bilibili => self.bilibili.as_ref().is_some_and(|bili| bili.ready_generation() == Ok(b.generation)),
            OnlineProviderId::Qqmusic => self.smooth.as_ref().is_some_and(|(_, registry)| registry.playback_account(b.provider_id).is_some_and(|account| account.0 == b.generation)),
        }
    }
    pub(crate) fn actual_bitrate(&self, generation: u64) -> Option<u64> {
        self.actual_bitrate.lock().unwrap().filter(|(g, _)| *g == generation).map(|(_, b)| b)
    }
    #[cfg(test)]
    pub(crate) fn with_bridge_clock(mut self, clock: Arc<dyn Fn() -> std::time::Instant + Send + Sync>) -> Self {
        self.bridge_clock = Some(clock); self
    }
    fn bridge_now(&self) -> std::time::Instant {
        #[cfg(test)]
        if let Some(clock) = &self.bridge_clock { return clock(); }
        std::time::Instant::now()
    }
    #[cfg(test)]
    pub(crate) fn with_bridge_fixture(mut self) -> Self {
        self.bridge_fixture = true;
        self
    }
    #[cfg(test)]
    pub(crate) fn has_active_bridged_source(&self) -> bool {
        self.bridged.lock().unwrap().is_some()
    }
    #[cfg(test)]
    pub(crate) fn expire_bridged_source_for_test(&self) {
        if let Some(bridged) = self.bridged.lock().unwrap().as_mut() {
            bridged.expires = Some(self.bridge_now() - std::time::Duration::from_secs(1));
        }
    }
    pub(crate) fn media_expired(&self)->bool {
        self.bridged.lock().unwrap().as_ref().is_some_and(|b|b.expires.is_some_and(|expires|self.bridge_now()>=expires))
    }
    pub(crate) fn source_account_invalid(&self)->bool {
        self.bridged.lock().unwrap().as_ref().is_some_and(|b| !self.account_valid(b))
    }

    pub(crate) fn qq_bridge_metrics(&self) -> Option<Arc<crate::multi_provider::media_bridge::Metrics>> {
        self.bridged.lock().unwrap().as_ref()
            .filter(|source| source.provider_id == OnlineProviderId::Qqmusic)
            .map(|source| source.bridge.metrics())
    }

    pub fn resolve_load_and_play(
        &self,
        track: TrackSummary,
        quality: PlaybackQuality,
    ) -> Result<PlaybackLoadResult, PlaybackError> {
        let resolved = self.resolve(track, quality)?;
        self.load_and_play(resolved)
    }

    pub(crate) fn resolve(
        &self,
        track: TrackSummary,
        quality: PlaybackQuality,
    ) -> Result<ResolvedPlayback, PlaybackError> {
        self.resolve_traced(track, quality, crate::file_logging::PlaybackTrace::new(false))
    }

    pub(crate) fn resolve_traced(&self, track: TrackSummary, quality: PlaybackQuality, trace: crate::file_logging::PlaybackTrace) -> Result<ResolvedPlayback, PlaybackError> {
        let span = trace.begin("resolve");
        let result = self.resolve_online(track, quality, trace);
        if let Ok(resolved) = &result {
            if let Some(bridge) = &resolved.bridged {
                bridge.bridge.set_playback_trace(trace);
            }
        }
        span.finish(if result.is_ok() { "ok" } else { "failed" });
        result
    }

    fn resolve_online(
        &self,
        mut track: TrackSummary,
        quality: PlaybackQuality,
        trace: crate::file_logging::PlaybackTrace,
    ) -> Result<ResolvedPlayback, PlaybackError> {
        validate_track(&track)?;
        if crate::multi_provider::identity::track_provider(&track.id)==Ok(crate::multi_provider::ProviderId::Netease) {
            return self.resolve_provider(track, quality, trace);
        }
        if crate::multi_provider::identity::track_provider(&track.id)==Ok(crate::multi_provider::ProviderId::Bilibili) {
            return self.resolve_provider(track, quality, trace);
        }
        if crate::multi_provider::identity::track_provider(&track.id)!=Ok(crate::multi_provider::ProviderId::Qqmusic) {
            return Err(PlaybackError::Unavailable);
        }
        let mut params = Map::from_iter([
            ("id".to_owned(), Value::String(track.id.clone())),
            (
                "preferredQuality".to_owned(),
                Value::String(quality.wire().to_owned()),
            ),
        ]);
        if !self
            .mv_fallback_enabled
            .load(std::sync::atomic::Ordering::Acquire)
        {
            params.insert("allowMvFallback".to_owned(), Value::Bool(false));
        }
        let generation = if let Some((_, registry)) = &self.smooth {
            Some(registry.playback_account(OnlineProviderId::Qqmusic)
                .ok_or_else(|| if !trace.speculative && registry.qq_recovering() {
                    PlaybackError::ProviderUnavailable
                } else {
                    PlaybackError::AuthenticationRequired
                })?.0)
        } else { None };
        let request = ProviderRequest::read_only("playback.resolve", params);
        let request = if trace.speculative { request.speculative() } else { request };
        let span = trace.begin("provider_request");
        let reply = self.provider.request(request);
        span.finish(if matches!(&reply, Ok(ProviderReply::Success { warnings, .. }) if warnings.is_empty()) { "ok" } else { "failed" });
        let result = match reply.map_err(map_provider_error)?
        {
            ProviderReply::Success { result, warnings } if warnings.is_empty() => result,
            ProviderReply::Success { .. } => return Err(PlaybackError::UpstreamSchemaChanged),
            ProviderReply::Failure { code, .. } => return Err(map_provider_failure(&code)),
        };
        let mut resolved = parse_resolution(result)?;
        if resolved.track_id != track.id
            || !matches!(
                resolved.quality.as_str(),
                "flac" | "320k" | "128k" | "qq-mv"
            )
            || resolved.expires_in_seconds > 86_400
            || (resolved.quality == "qq-mv") != resolved.duration_ms.is_some()
        {
            resolved.url.zeroize();
            return Err(PlaybackError::UpstreamSchemaChanged);
        }
        let is_mv = resolved.quality == "qq-mv";
        track.source = is_mv.then_some(crate::player::TrackSource::QqMv);
        let trusted = TrustedRemoteUrl::validate(
            &resolved.url,
            if is_mv {
                RemoteUrlPurpose::MvMedia
            } else {
                RemoteUrlPurpose::Media
            },
            self.resolver.as_ref(),
        )
        .map_err(|_| PlaybackError::UnsafeMediaUrl);
        resolved.url.zeroize();
        let trusted = trusted?;
        let bridged = if let Some(generation) = generation.filter(|_| self.media_bridge_enabled()) {
            let (_, registry) = self.smooth.as_ref().unwrap();
            let bitrate = match resolved.quality.as_str() { "128k" => Some(128_000), "320k" => Some(320_000), _ => None };
            let smooth = self.smooth_source(OnlineProviderId::Qqmusic, generation, &track.id,
                &resolved.quality, bitrate, resolved.duration_ms.unwrap_or(0))
                .ok_or(PlaybackError::AuthenticationRequired)?;
            let bridge = MediaBridge::qq(&trusted, self.resolver.as_ref(), is_mv, Some(smooth))
                .map_err(|_| PlaybackError::UnsafeMediaUrl)?;
            let registry = registry.clone();
            bridge.bind_account(Arc::new(move || registry.playback_account(OnlineProviderId::Qqmusic)
                .is_some_and(|(current, _)| current == generation)));
            Some(BridgedPlayback {
                provider_id: OnlineProviderId::Qqmusic,
                bridge: Arc::new(bridge),
                generation,
                expires: (resolved.expires_in_seconds > 0).then(|| self.bridge_now() + std::time::Duration::from_secs(resolved.expires_in_seconds)),
            })
        } else { None };
        let remote = if let Some(source) = &bridged {
            source.bridge.native_url()
        } else {
            RemoteMediaUrl::parse(trusted.expose_to_trusted_backend().as_str().to_owned()).map_err(map_player_error)?
        };
        Ok(ResolvedPlayback {
            bitrate: None,
            remote,
            track,
            smtc_metadata: SmtcMetadata::default(),
            quality: resolved.quality,
            expires_in_seconds: resolved.expires_in_seconds,
            media_duration_ms: resolved.duration_ms,
            bridged,
        })
    }
    fn resolve_provider(&self, track: TrackSummary, requested: PlaybackQuality, trace: crate::file_logging::PlaybackTrace) -> Result<ResolvedPlayback, PlaybackError> {
        use crate::multi_provider::{identity::track_provider, ProviderId, protocol::Error};
        let (id, registry, reference) = match track_provider(&track.id) {
            Ok(ProviderId::Netease) => {
                let n = self.netease.as_ref().ok_or(PlaybackError::ProviderUnavailable)?;
                let song = crate::multi_provider::netease::raw_song(&track.id).map_err(|_| PlaybackError::InvalidRequest)?;
                (OnlineProviderId::Netease, n.registry.clone(), serde_json::json!({"kind":"song","songId":song}))
            }
            Ok(ProviderId::Bilibili) => {
                let b = self.bilibili.as_ref().ok_or(PlaybackError::ProviderUnavailable)?;
                let (bv, cid) = crate::multi_provider::bilibili::raw_part(&track.id).map_err(|_| PlaybackError::InvalidRequest)?;
                (OnlineProviderId::Bilibili, b.registry.clone(), serde_json::json!({"kind":"videoPart","bvid":bv,"cid":cid}))
            }
            _ => return Err(PlaybackError::InvalidRequest),
        };
        let generation = registry.ready_generation(id).map_err(|_| PlaybackError::AuthenticationRequired)?;
        let params = serde_json::json!({"track":reference,"preferredQuality":if id == OnlineProviderId::Bilibili {"aac"} else {requested.wire()}});
        let span = trace.begin("provider_request");
        let reply = if trace.speculative { registry.request_speculative(id, generation, "playback.resolve", params) }
            else { registry.request(id, generation, "playback.resolve", params) };
        span.finish(if matches!(&reply, Ok(value) if value["ok"] == true) { "ok" } else { "failed" });
        let v = reply.map_err(|err| match err { Error::Stale => PlaybackError::AuthenticationRequired, _ => PlaybackError::ProviderUnavailable })?;
        if v["ok"] != true { return Err(map_provider_failure(v["error"]["code"].as_str().unwrap_or("provider_unavailable"))); }
        let r = &v["result"];
        let url = r["url"].as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?;
        let quality = r["quality"].as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?.to_owned();
        let seconds = r["expiresInSeconds"].as_u64().filter(|s| *s <= 86400 && (*s > 0 || id == OnlineProviderId::Bilibili)).ok_or(PlaybackError::UpstreamSchemaChanged)?;
        let bitrate = if id == OnlineProviderId::Bilibili {
            if quality != "aac" || r["codec"] != "aac" { return Err(PlaybackError::UpstreamSchemaChanged); }
            Some(r["bitrate"].as_u64().filter(|b| (1..=100000000).contains(b)).ok_or(PlaybackError::UpstreamSchemaChanged)?)
        } else {
            if !matches!(quality.as_str(), "flac"|"320k"|"128k") || r.get("backupUrls").is_some() || r["headers"].as_object().is_none_or(|h| !h.is_empty()) { return Err(PlaybackError::UpstreamSchemaChanged); }
            None
        };
        let codec = r["codec"].as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?;
        let source_bitrate = r["bitrate"].as_u64().filter(|b| (1..=100000000).contains(b));
        let representation = format!("{quality}:{codec}");
        let smooth = self.smooth_source(id, generation, &track.id, &representation, source_bitrate, r["durationMs"].as_u64().unwrap_or(0));
        let bridge = if id == OnlineProviderId::Bilibili {
            let headers = r["headers"].as_object().ok_or(PlaybackError::UnsafeMediaUrl)?;
            if headers.keys().any(|h| !matches!(h.as_str(), "Referer"|"User-Agent"))
                || headers.get("Referer").is_some_and(|v| v != "https://www.bilibili.com/")
                || headers.get("User-Agent").is_some_and(|v| v != crate::multi_provider::media_bridge::UA) { return Err(PlaybackError::UnsafeMediaUrl); }
            let mut urls = vec![url];
            if let Some(backups) = r.get("backupUrls") {
                for b in backups.as_array().ok_or(PlaybackError::UpstreamSchemaChanged)? { urls.push(b.as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?); }
            }
            for u in &urls { crate::multi_provider::media_bridge::validate_bilibili_url(u).map_err(|_| PlaybackError::UnsafeMediaUrl)?; }
            #[cfg(test)]
            if self.bridge_fixture { crate::multi_provider::media_bridge::MediaBridge::fixture() }
            else { crate::multi_provider::media_bridge::MediaBridge::bilibili_with(&urls, smooth).map_err(|_| PlaybackError::UnsafeMediaUrl)? }
            #[cfg(not(test))]
            crate::multi_provider::media_bridge::MediaBridge::bilibili_with(&urls, smooth).map_err(|_| PlaybackError::UnsafeMediaUrl)?
        } else {
            crate::multi_provider::media_bridge::validate_netease_url(url).map_err(|_| PlaybackError::UnsafeMediaUrl)?;
            #[cfg(test)]
            if self.bridge_fixture { crate::multi_provider::media_bridge::MediaBridge::fixture() }
            else { crate::multi_provider::media_bridge::MediaBridge::netease_with(url, smooth).map_err(|_| PlaybackError::UnsafeMediaUrl)? }
            #[cfg(not(test))]
            crate::multi_provider::media_bridge::MediaBridge::netease_with(url, smooth).map_err(|_| PlaybackError::UnsafeMediaUrl)?
        };
        let guard = registry.clone(); bridge.bind_account(Arc::new(move || guard.ready_generation(id) == Ok(generation)));
        if let Some(dash)=r.get("dash") {
            if id!=OnlineProviderId::Bilibili {return Err(PlaybackError::UpstreamSchemaChanged);}
            bridge.set_dash(dash["initialization"].as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?,dash["indexRange"].as_str().ok_or(PlaybackError::UpstreamSchemaChanged)?,bitrate.ok_or(PlaybackError::UpstreamSchemaChanged)?,r["durationMs"].as_u64().ok_or(PlaybackError::UpstreamSchemaChanged)?)
                .map_err(|_|PlaybackError::UpstreamSchemaChanged)?;
        }
        if registry.ready_generation(id) != Ok(generation) { return Err(PlaybackError::AuthenticationRequired); }
        Ok(ResolvedPlayback { bitrate, remote: bridge.native_url(), track, smtc_metadata: SmtcMetadata::default(), quality, expires_in_seconds: seconds, media_duration_ms: r["durationMs"].as_u64(),
            bridged: Some(BridgedPlayback { provider_id: id, bridge: Arc::new(bridge), generation, expires: (seconds > 0).then(|| self.bridge_now() + std::time::Duration::from_secs(seconds)) }) })
    }

    pub(crate) fn load_and_play(
        &self,
        resolved: ResolvedPlayback,
    ) -> Result<PlaybackLoadResult, PlaybackError> {
        self.load_with_transport(resolved, true)
    }

    pub(crate) fn actual_quality(&self, generation: u64) -> Option<String> {
        self.actual_quality
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .filter(|(loaded, _)| *loaded == generation)
            .map(|(_, quality)| quality.clone())
    }

    pub(crate) fn set_mv_fallback_enabled(&self, enabled: bool) {
        self.mv_fallback_enabled
            .store(enabled, std::sync::atomic::Ordering::Release);
    }

    pub(crate) fn load_with_transport(
        &self,
        resolved: ResolvedPlayback,
        play: bool,
    ) -> Result<PlaybackLoadResult, PlaybackError> {
        let mut player = self
            .player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?;
        if resolved.bridged.as_ref().is_some_and(|b|!self.account_valid(b)) {
            return Err(PlaybackError::AuthenticationRequired);
        }
        *self.bridged.lock().unwrap()=None;
        player
            .handle(PlayerCommand::LoadRemote {
                url: resolved.remote,
                track: resolved.track,
                smtc_metadata: resolved.smtc_metadata,
            })
            .map_err(map_player_error)?;
        *self.bridged.lock().unwrap()=resolved.bridged;
        if play {
            player
                .handle(PlayerCommand::Play)
                .map_err(map_player_error)?;
        }
        *self
            .actual_quality
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((player.snapshot().generation, resolved.quality.clone()));
        *self.actual_bitrate.lock().unwrap() = resolved.bitrate.map(|b| (player.snapshot().generation, b));
        Ok(PlaybackLoadResult {
            bitrate: resolved.bitrate,
            quality: resolved.quality,
            expires_in_seconds: resolved.expires_in_seconds,
            player: player.snapshot(),
        })
    }

    pub(crate) fn load_local_with_transport(
        &self,
        file: LocalMediaFile,
        track: TrackSummary,
        album: String,
        duration_ms: u64,
        play: bool,
    ) -> Result<PlaybackLoadResult, PlaybackError> {
        validate_track(&track)?;
        let mut player = self
            .player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?;
        *self.bridged.lock().unwrap()=None;
        player
            .handle(PlayerCommand::LoadLocal {
                file,
                track,
                smtc_metadata: SmtcMetadata::from_queue_track(album, duration_ms),
            })
            .map_err(map_player_error)?;
        if play {
            player
                .handle(PlayerCommand::Play)
                .map_err(map_player_error)?;
        }
        Ok(PlaybackLoadResult {
            bitrate: None,
            quality: "local".to_owned(),
            expires_in_seconds: 0,
            player: player.snapshot(),
        })
    }

    pub(crate) fn set_smtc_artwork(
        &self,
        generation: u64,
        epoch: u64,
        artwork: crate::player::SmtcArtworkFile,
    ) -> Result<(), PlaybackError> {
        self.player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?
            .handle(PlayerCommand::SetArtwork {
                generation,
                epoch,
                artwork,
            })
            .map_err(map_player_error)
    }

    pub(crate) fn clear_smtc_artwork(
        &self,
        generation: u64,
        epoch: u64,
    ) -> Result<(), PlaybackError> {
        self.player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?
            .handle(PlayerCommand::ClearArtwork { generation, epoch })
            .map_err(map_player_error)
    }

    pub(crate) fn set_smtc_dynamic_lyrics(
        &self,
        generation: u64,
        lyrics_epoch: u64,
        timeline: SmtcLyricTimeline,
    ) -> Result<(), PlaybackError> {
        self.player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?
            .handle(PlayerCommand::SetDynamicLyrics {
                generation,
                lyrics_epoch,
                timeline,
            })
            .map_err(map_player_error)
    }

    pub(crate) fn clear_smtc_dynamic_lyrics(
        &self,
        generation: u64,
        lyrics_epoch: u64,
    ) -> Result<(), PlaybackError> {
        self.player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?
            .handle(PlayerCommand::ClearDynamicLyrics {
                generation,
                lyrics_epoch,
            })
            .map_err(map_player_error)
    }

    pub fn snapshot(&self) -> PlayerSnapshot {
        self.player
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .snapshot()
    }

    pub(crate) fn cached_snapshot(&self) -> PlayerSnapshot {
        self.player
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .cached_snapshot()
    }

    pub(crate) fn set_event_worker(&self, worker: std::thread::Thread) {
        self.player.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
            .set_event_worker(worker);
    }

    pub fn try_native_event(&self) -> Option<NativePlayerEvent> {
        self.player
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .try_event()
    }

    pub fn play(&self) -> Result<PlayerSnapshot, PlaybackError> {
        let mut player = self
            .player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?;
        if player.snapshot().state == crate::player::PlayerState::Ended {
            let position = SeekPositionMs::new(0).map_err(map_player_error)?;
            player
                .handle(PlayerCommand::Seek { position })
                .map_err(map_player_error)?;
        }
        player
            .handle(PlayerCommand::Play)
            .map_err(map_player_error)?;
        Ok(player.snapshot())
    }

    pub fn pause(&self) -> Result<PlayerSnapshot, PlaybackError> {
        self.command(PlayerCommand::Pause)
    }

    pub fn stop(&self) -> Result<PlayerSnapshot, PlaybackError> {
        let result=self.command(PlayerCommand::Stop);
        *self.bridged.lock().unwrap()=None;
        result
    }

    pub fn seek(&self, position_ms: u64) -> Result<PlayerSnapshot, PlaybackError> {
        let position = SeekPositionMs::new(position_ms).map_err(map_player_error)?;
        self.command(PlayerCommand::Seek { position })
    }

    pub fn set_volume(&self, volume: f32) -> Result<PlayerSnapshot, PlaybackError> {
        let volume = VolumeLevel::new(volume).map_err(map_player_error)?;
        self.command(PlayerCommand::SetVolume { volume })
    }

    pub fn set_muted(&self, muted: bool) -> Result<PlayerSnapshot, PlaybackError> {
        self.command(PlayerCommand::SetMuted { muted })
    }

    fn command(&self, command: PlayerCommand) -> Result<PlayerSnapshot, PlaybackError> {
        let mut player = self
            .player
            .lock()
            .map_err(|_| PlaybackError::NativePlayerUnavailable)?;
        player.handle(command).map_err(map_player_error)?;
        Ok(player.snapshot())
    }
}

struct ResolvedPlaybackWire {
    track_id: String,
    quality: String,
    url: String,
    expires_in_seconds: u64,
    duration_ms: Option<u64>,
}

fn parse_resolution(mut result: Map<String, Value>) -> Result<ResolvedPlaybackWire, PlaybackError> {
    const EXPECTED: [&str; 4] = ["trackId", "quality", "url", "expiresInSeconds"];
    let duration_ms = match result.remove("durationMs") {
        None => None,
        Some(value) => match value
            .as_u64()
            .filter(|duration| (1..=86_400_000).contains(duration))
        {
            Some(duration) => Some(duration),
            None => {
                zeroize_json_map(&mut result);
                return Err(PlaybackError::UpstreamSchemaChanged);
            }
        },
    };
    if result.len() != EXPECTED.len() || result.keys().any(|key| !EXPECTED.contains(&key.as_str()))
    {
        zeroize_json_map(&mut result);
        return Err(PlaybackError::UpstreamSchemaChanged);
    }
    let track_id = take_public_string(&mut result, "trackId")?;
    let quality = take_public_string(&mut result, "quality")?;
    let mut url = take_secret_string(&mut result, "url")?;
    let Some(expires_in_seconds) = result
        .remove("expiresInSeconds")
        .and_then(|value| value.as_u64())
    else {
        url.zeroize();
        return Err(PlaybackError::UpstreamSchemaChanged);
    };
    Ok(ResolvedPlaybackWire {
        track_id,
        quality,
        url,
        expires_in_seconds,
        duration_ms,
    })
}

fn take_public_string(result: &mut Map<String, Value>, key: &str) -> Result<String, PlaybackError> {
    match result.remove(key) {
        Some(Value::String(value)) => Ok(value),
        Some(mut value) => {
            zeroize_json_value(&mut value);
            zeroize_json_map(result);
            Err(PlaybackError::UpstreamSchemaChanged)
        }
        None => {
            zeroize_json_map(result);
            Err(PlaybackError::UpstreamSchemaChanged)
        }
    }
}

fn take_secret_string(result: &mut Map<String, Value>, key: &str) -> Result<String, PlaybackError> {
    take_public_string(result, key)
}

fn zeroize_json_map(map: &mut Map<String, Value>) {
    for value in map.values_mut() {
        zeroize_json_value(value);
    }
    map.clear();
}

fn zeroize_json_value(value: &mut Value) {
    match value {
        Value::String(secret) => secret.zeroize(),
        Value::Array(values) => values.iter_mut().for_each(zeroize_json_value),
        Value::Object(map) => zeroize_json_map(map),
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

fn validate_track(track: &TrackSummary) -> Result<(), PlaybackError> {
    if crate::multi_provider::identity::track_provider(&track.id).is_err()
        || track.title.is_empty()
        || track.title.chars().count() > 512
        || track.artist.is_empty()
        || track.artist.chars().count() > 512
    {
        return Err(PlaybackError::InvalidRequest);
    }
    Ok(())
}

fn map_provider_error(_error: ProviderError) -> PlaybackError {
    PlaybackError::ProviderUnavailable
}

fn map_provider_failure(code: &str) -> PlaybackError {
    match code {
        "network_unavailable" | "rate_limited" => PlaybackError::NetworkUnavailable,
        "authentication_required" | "credential_invalid" => PlaybackError::AuthenticationRequired,
        "preview_only" => PlaybackError::PreviewOnly,
        "verification_required" => PlaybackError::VerificationRequired,
        "entitlement_denied" => PlaybackError::EntitlementDenied,
        "playback_device_limit" => PlaybackError::DeviceLimit,
        "playback_unavailable" | "media_unavailable" | "unsupported_media" => PlaybackError::Unavailable,
        "upstream_schema_changed" => PlaybackError::UpstreamSchemaChanged,
        _ => PlaybackError::ProviderUnavailable,
    }
}

fn map_player_error(error: PlayerError) -> PlaybackError {
    match error {
        PlayerError::InvalidCommand
        | PlayerError::InvalidSeekPosition
        | PlayerError::InvalidVolume
        | PlayerError::NotReady => PlaybackError::InvalidRequest,
        PlayerError::InvalidMediaUrl => PlaybackError::UnsafeMediaUrl,
        PlayerError::InvalidMediaFile => PlaybackError::LocalFileMissing,
        PlayerError::InvalidArtwork | PlayerError::InvalidLyrics => {
            PlaybackError::NativePlayerUnavailable
        }
        PlayerError::NativeUnavailable
        | PlayerError::NativeFailure
        | PlayerError::EngineStopped => PlaybackError::NativePlayerUnavailable,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::net::{IpAddr, Ipv4Addr};

    use serde_json::json;

    use super::*;
    use crate::player::PlayerState;

    struct FakeProvider {
        replies: Mutex<VecDeque<ProviderReply>>,
    }

    impl ProviderRequestPort for FakeProvider {
        fn request(&self, _request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
            Ok(self
                .replies
                .lock()
                .expect("fake replies")
                .pop_front()
                .expect("expected fake reply"))
        }
    }

    struct FakeResolver;

    impl DnsResolver for FakeResolver {
        fn resolve(
            &self,
            _host: &str,
            _port: u16,
        ) -> Result<Vec<IpAddr>, crate::network_policy::RemoteUrlError> {
            Ok(vec![IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))])
        }
    }

    struct FakePlayer {
        snapshot: PlayerSnapshot,
    }

    impl PlayerEngine for FakePlayer {
        fn snapshot(&self) -> PlayerSnapshot {
            self.snapshot.clone()
        }

        fn handle(&mut self, command: PlayerCommand) -> Result<(), PlayerError> {
            match command {
                PlayerCommand::LoadRemote { track, .. }
                | PlayerCommand::LoadLocal { track, .. } => {
                    self.snapshot.current_track = Some(track);
                    self.snapshot.state = PlayerState::Paused;
                    self.snapshot.generation += 1;
                    Ok(())
                }
                PlayerCommand::Play if self.snapshot.current_track.is_some() => {
                    self.snapshot.state = PlayerState::Playing;
                    Ok(())
                }
                PlayerCommand::Pause if self.snapshot.current_track.is_some() => {
                    self.snapshot.state = PlayerState::Paused;
                    Ok(())
                }
                PlayerCommand::Stop => {
                    self.snapshot = PlayerSnapshot::idle();
                    Ok(())
                }
                PlayerCommand::Seek { position } => {
                    self.snapshot.position_ms = position.get();
                    if position.get() == 9_999 {
                        self.snapshot.state = PlayerState::Ended;
                    }
                    Ok(())
                }
                PlayerCommand::SetVolume { volume } => {
                    self.snapshot.volume = volume.get();
                    Ok(())
                }
                PlayerCommand::SetMuted { muted } => {
                    self.snapshot.muted = muted;
                    Ok(())
                }
                PlayerCommand::SetArtwork { .. }
                | PlayerCommand::ClearArtwork { .. }
                | PlayerCommand::SetDynamicLyrics { .. }
                | PlayerCommand::ClearDynamicLyrics { .. } => Ok(()),
                PlayerCommand::Play | PlayerCommand::Pause => Err(PlayerError::NotReady),
            }
        }
    }

    fn controller(reply: ProviderReply) -> PlaybackController {
        PlaybackController::with_resolver(
            Arc::new(FakeProvider {
                replies: Mutex::new(VecDeque::from([reply])),
            }),
            Box::new(FakePlayer {
                snapshot: PlayerSnapshot::idle(),
            }),
            Arc::new(FakeResolver),
        )
    }

    fn success(url: &str) -> ProviderReply {
        ProviderReply::Success {
            result: json!({
                "trackId": "trackMid",
                "quality": "320k",
                "url": url,
                "expiresInSeconds": 7200
            })
            .as_object()
            .expect("object")
            .clone(),
            warnings: Vec::new(),
        }
    }

    fn track() -> TrackSummary {
        TrackSummary {
            source: None,
            id: "trackMid".to_owned(),
            title: "纸月光".to_owned(),
            artist: "方格岛".to_owned(),
        }
    }

    #[test]
    fn mv_resolution_keeps_song_identity_and_reports_actual_source_without_url() {
        let mut reply = success("https://mv.music.tc.qq.com/test.mp4?vkey=SENTINEL");
        if let ProviderReply::Success { result, .. } = &mut reply {
            result.insert("quality".to_owned(), json!("qq-mv"));
            result.insert("durationMs".to_owned(), json!(317000));
        }
        let controller = controller(reply);
        let resolved = controller
            .resolve(track(), PlaybackQuality::Auto)
            .expect("resolve MV")
            .with_smtc_metadata("album".to_owned(), 240000);
        assert_eq!(resolved.smtc_metadata.duration_ms(), Some(317000));
        let result = controller.load_and_play(resolved).expect("load MV");
        let value = serde_json::to_value(result).expect("public result");
        assert_eq!(value["quality"], "qq-mv");
        assert_eq!(value["player"]["currentTrack"]["id"], "trackMid");
        assert_eq!(value["player"]["currentTrack"]["source"], "qq-mv");
        assert!(!value.to_string().contains("SENTINEL"));
        assert!(!value.to_string().contains("test.mp4"));
    }

    #[test]
    fn mv_duration_is_required_and_mv_domains_cannot_be_used_as_song_sources() {
        let controller = controller(success("https://mv.music.tc.qq.com/test.mp4"));
        assert!(matches!(
            controller.resolve(track(), PlaybackQuality::Auto),
            Err(PlaybackError::UnsafeMediaUrl)
        ));
        let mut reply = success("https://mv.music.tc.qq.com/test.mp4");
        if let ProviderReply::Success { result, .. } = &mut reply {
            result.insert("quality".to_owned(), json!("qq-mv"));
        }
        assert!(matches!(
            super::tests::controller(reply).resolve(track(), PlaybackQuality::Auto),
            Err(PlaybackError::UpstreamSchemaChanged)
        ));
    }

    #[test]
    fn resolved_url_loads_native_player_but_never_enters_public_result() {
        let controller = controller(success(
            "https://isure.stream.qqmusic.qq.com/M800fixture.mp3?vkey=SENTINEL_VKEY",
        ));
        let loaded = controller
            .resolve_load_and_play(track(), PlaybackQuality::Auto)
            .expect("load and play");
        let value = serde_json::to_value(&loaded).expect("public result");

        assert_eq!(value["quality"], "320k");
        assert_eq!(value["player"]["state"], "playing");
        assert!(value.get("url").is_none());
        assert!(!serde_json::to_string(&value)
            .expect("serialize public result")
            .contains("SENTINEL"));
    }

    #[test]
    fn unreviewed_host_is_rejected_before_player_load() {
        let controller = controller(success("https://attacker.example/audio.mp3?vkey=SENTINEL"));
        assert_eq!(
            controller.resolve_load_and_play(track(), PlaybackQuality::Auto),
            Err(PlaybackError::UnsafeMediaUrl)
        );
        assert_eq!(controller.snapshot().state, PlayerState::Idle);
    }

    #[test]
    fn stable_provider_failures_remain_renderer_safe() {
        for (code, expected) in [
            (
                "authentication_required",
                PlaybackError::AuthenticationRequired,
            ),
            ("entitlement_denied", PlaybackError::EntitlementDenied),
            ("playback_device_limit", PlaybackError::DeviceLimit),
            ("playback_unavailable", PlaybackError::Unavailable),
        ] {
            let controller = controller(ProviderReply::Failure {
                code: code.to_owned(),
                retryable: false,
            });
            assert_eq!(
                controller.resolve_load_and_play(track(), PlaybackQuality::Auto),
                Err(expected)
            );
        }
    }

    #[test]
    fn controls_use_checked_values_and_public_snapshots() {
        let controller = controller(success(
            "https://isure.stream.qqmusic.qq.com/M800fixture.mp3?vkey=v",
        ));
        controller
            .resolve_load_and_play(track(), PlaybackQuality::Auto)
            .expect("loaded");
        assert_eq!(
            controller.pause().expect("pause").state,
            PlayerState::Paused
        );
        assert_eq!(controller.seek(1234).expect("seek").position_ms, 1234);
        assert_eq!(controller.set_volume(0.4).expect("volume").volume, 0.4);
        assert!(controller.set_muted(true).expect("mute").muted);
        assert_eq!(controller.play().expect("play").state, PlayerState::Playing);
        assert_eq!(
            controller.seek(9_999).expect("simulate ended").state,
            PlayerState::Ended
        );
        let replayed = controller.play().expect("replay ended track");
        assert_eq!(replayed.state, PlayerState::Playing);
        assert_eq!(replayed.position_ms, 0);
        assert_eq!(controller.stop().expect("stop").state, PlayerState::Idle);
        assert_eq!(
            controller.set_volume(f32::NAN),
            Err(PlaybackError::InvalidRequest)
        );
    }
}
