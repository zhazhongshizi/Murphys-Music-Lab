mod parser;
use parser::*;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Condvar, Mutex},
};

use serde::Serialize;
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::provider::{ProviderError, ProviderReply, ProviderRequest, ProviderRequestPort};

const MAX_TRACK_ID_BYTES: usize = 128;
const MAX_RAW_LYRIC_BYTES: usize = 512_000;
const MAX_TIMED_LINES: usize = 5_000;
const MAX_LINE_BYTES: usize = 512;
const MAX_WORDS_PER_LINE: usize = 256;
const MAX_WORD_BYTES: usize = 256;
const QRC_VARIANT_TOLERANCE_MS: u64 = 50;
const EMBEDDED_TRANSLATION_STRICT_GAP_MS: u64 = 800;
const EMBEDDED_TRANSLATION_RELAXED_GAP_MS: u64 = 1_500;
const EMBEDDED_TRANSLATION_TRANS_GAP_MS: u64 = 2_500;
const MIN_EMBEDDED_PAIRS_FOR_SONG: usize = 3;
const MAX_BILIBILI_SUBTITLE_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LyricError {
    InvalidRequest,
    ProviderUnavailable,
    NetworkUnavailable,
    UpstreamUnavailable,
    AuthenticationRequired,
    Unavailable,
    UpstreamSchemaChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LyricSource {
    BilibiliSubtitle,
    BilibiliAiSubtitle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub text: String,
    pub at_ms: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    pub original: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<LyricWord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub romanization: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricTimeline {
    pub generation: u64,
    pub track_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<LyricSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeline_end_ms: Option<u64>,
    pub lines: Vec<LyricLine>,
}

pub struct LyricService {
    provider: Arc<dyn ProviderRequestPort>,
    shared: Mutex<LyricState>,
    mv_offset: Mutex<Option<(String, u64, i64)>>,
    netease: Option<Arc<crate::multi_provider::netease::NeteaseService>>,
    bilibili: Option<Arc<crate::multi_provider::bilibili::BilibiliService>>,
}

struct LyricState {
    cached: Vec<CachedLyrics>,
    in_flight: HashMap<String, Arc<LyricFlight>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedLyrics {
    source: Option<LyricSource>,
    timeline_end_ms: Option<u64>,
    lines: Arc<Vec<LyricLine>>,
}

struct CachedLyrics {
    cache_key: String,
    resolved: ResolvedLyrics,
}

struct LyricFlight {
    result: Mutex<Option<Result<ResolvedLyrics, LyricError>>>,
    wake: Condvar,
    waiters: std::sync::atomic::AtomicUsize,
}

impl LyricService {
    pub fn new(provider: Arc<dyn ProviderRequestPort>) -> Self {
        Self {
            provider,
            mv_offset: Mutex::new(None),
            netease: None,
            bilibili: None,
            shared: Mutex::new(LyricState {
                cached: Vec::new(),
                in_flight: HashMap::new(),
            }),
        }
    }
    pub fn with_netease(mut self,service:Arc<crate::multi_provider::netease::NeteaseService>)->Self {self.netease=Some(service);self}
    pub fn with_bilibili(
        mut self,
        service: Arc<crate::multi_provider::bilibili::BilibiliService>,
    ) -> Self {
        self.bilibili = Some(service);
        self
    }

    pub fn timeline(&self, track_id: &str, generation: u64) -> Result<LyricTimeline, LyricError> {
        let resolved = self.resolve(track_id)?;
        let is_bilibili = crate::multi_provider::identity::track_provider(track_id)
            == Ok(crate::multi_provider::ProviderId::Bilibili);
        let offset = if is_bilibili {
            0
        } else {
            self.mv_offset
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .filter(|(id, gen, _)| id == track_id && *gen == generation)
                .map_or(0, |(_, _, value)| *value)
        };
        let mut lines = resolved.lines.as_ref().clone();
        if offset != 0 {
            for line in &mut lines {
                line.at_ms = line.at_ms.saturating_add_signed(offset);
                if let Some(words) = &mut line.words {
                    for word in words {
                        word.at_ms = word.at_ms.saturating_add_signed(offset);
                    }
                }
            }
            // Negative offsets can collapse early timestamps; keep the latest line at each time.
            let mut merged = BTreeMap::new();
            for line in lines {
                merged.insert(line.at_ms, line);
            }
            lines = merged.into_values().collect();
        }
        Ok(LyricTimeline {
            generation,
            track_id: track_id.to_owned(),
            source: resolved.source,
            timeline_end_ms: resolved.timeline_end_ms,
            lines,
        })
    }

    pub(crate) fn set_mv_offset(&self, id: String, generation: u64, offset: i64) {
        *self
            .mv_offset
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((id, generation, offset));
    }

    fn resolve(&self, track_id: &str) -> Result<ResolvedLyrics, LyricError> {
        validate_track_id(track_id)?;
        if crate::multi_provider::identity::track_provider(track_id)
            == Ok(crate::multi_provider::ProviderId::Bilibili)
        {
            let (bvid, cid) = crate::multi_provider::bilibili::raw_part(track_id)
                .map_err(|_| LyricError::InvalidRequest)?;
            let bilibili = self
                .bilibili
                .as_ref()
                .ok_or(LyricError::ProviderUnavailable)?;
            let session_generation = bilibili.session_generation();
            let cache_key = format!("bilibili:{bvid}:{cid}:{session_generation}");
            return self.resolve_cached(
                &cache_key,
                || bilibili.session_generation() == session_generation,
                || load_bilibili_subtitles(bilibili, bvid, cid),
            );
        }
        if track_id.starts_with("netease:") {
            let provider = self.netease.as_ref().ok_or(LyricError::ProviderUnavailable)?;
            let generation = provider.ready_generation().map_err(|_| LyricError::AuthenticationRequired)?;
            let result = self.resolve_cached(
                &format!("{track_id}:{generation}"),
                || provider.ready_generation() == Ok(generation),
                || self.load_lines(track_id).map(|lines| ResolvedLyrics {
                    source: None,
                    timeline_end_ms: None,
                    lines: Arc::new(lines),
                }),
            );
            if provider.ready_generation() != Ok(generation) {
                return Err(LyricError::AuthenticationRequired);
            }
            return result;
        }
        self.resolve_cached(
            track_id,
            || true,
            || {
                self.load_lines(track_id).map(|lines| ResolvedLyrics {
                    source: None,
                    timeline_end_ms: None,
                    lines: Arc::new(lines),
                })
            },
        )
    }

    fn resolve_cached<F>(
        &self,
        cache_key: &str,
        should_cache: impl FnOnce() -> bool,
        loader: F,
    ) -> Result<ResolvedLyrics, LyricError>
    where
        F: FnOnce() -> Result<ResolvedLyrics, LyricError>,
    {
        let (flight, owner) = {
            let mut shared = self
                .shared
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(i) = shared.cached.iter().position(|c| c.cache_key == cache_key) {
                let hit = shared.cached.remove(i);
                let result = hit.resolved.clone();
                shared.cached.push(hit);
                return Ok(result);
            }
            if let Some(flight) = shared.in_flight.get(cache_key) {
                (flight.clone(), false)
            } else {
                let flight = Arc::new(LyricFlight {
                    result: Mutex::new(None),
                    wake: Condvar::new(),
                    waiters: std::sync::atomic::AtomicUsize::new(0),
                });
                shared
                    .in_flight
                    .insert(cache_key.to_owned(), flight.clone());
                (flight, true)
            }
        };

        if owner {
            let result = loader();
            {
                let mut flight_result = flight
                    .result
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *flight_result = Some(result.clone());
            }
            flight.wake.notify_all();

            let cache_valid = result.is_ok() && should_cache();
            let mut shared = self
                .shared
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache_valid {
                if let Ok(resolved) = &result {
                    if shared.cached.len() >= 6 {
                        shared.cached.remove(0);
                    }
                    shared.cached.push(CachedLyrics {
                        cache_key: cache_key.to_owned(),
                        resolved: resolved.clone(),
                    });
                }
            }
            shared.in_flight.remove(cache_key);
            result
        } else {
            flight
                .waiters
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let mut flight_result = flight
                .result
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while flight_result.is_none() {
                flight_result = flight
                    .wake
                    .wait(flight_result)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            let result = flight_result
                .as_ref()
                .expect("single-flight result must be published")
                .clone();
            flight
                .waiters
                .fetch_sub(1, std::sync::atomic::Ordering::Release);
            result
        }
    }

    fn load_lines(&self, track_id: &str) -> Result<Vec<LyricLine>, LyricError> {
        let is_netease = track_id.starts_with("netease:");
        let reply = if is_netease {
            let n=self.netease.as_ref().ok_or(LyricError::ProviderUnavailable)?;
            let generation=n.ready_generation().map_err(|_|LyricError::AuthenticationRequired)?;
            let song=crate::multi_provider::netease::raw_song(track_id).map_err(|_|LyricError::InvalidRequest)?;
            let v=n.call(generation,"lyrics.get",serde_json::json!({"songId":song})).map_err(|_|LyricError::ProviderUnavailable)?;
            let mut map = Map::from_iter([
                ("trackId".into(),Value::String(track_id.into())),
                ("lyric".into(),Value::String(v["original"].as_str().unwrap_or("").into())),
                ("translation".into(),Value::String(v["translation"].as_str().unwrap_or("").into())),
                ("romanization".into(),Value::String(v["romanization"].as_str().unwrap_or("").into())),
            ]);
            if let Some(wt) = v.get("wordTimed").and_then(Value::as_str) {
                map.insert("wordTimed".into(), Value::String(wt.into()));
            }
            ProviderReply::Success {result:map,warnings:vec![]}
        } else {self
            .provider
            .request(ProviderRequest::read_only(
                "lyrics.get",
                Map::from_iter([("id".to_owned(), Value::String(track_id.to_owned()))]),
            ))
            .map_err(map_provider_error)?};
        let mut result = match reply {
            ProviderReply::Success { result, .. } => result,
            ProviderReply::Failure { code, .. } => return Err(map_provider_failure(&code)),
        };
        let expected_keys = ["trackId", "lyric", "translation", "romanization"];
        let valid_keys = expected_keys.iter().all(|key| result.contains_key(*key))
            && (result.len() == 4
                || (is_netease && result.len() == 5 && result.contains_key("wordTimed")));
        if !valid_keys {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let response_track_id = take_string(&mut result, "trackId", MAX_TRACK_ID_BYTES)?;
        if response_track_id.as_str() != track_id {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let original = take_string(&mut result, "lyric", MAX_RAW_LYRIC_BYTES)?;
        let translation = take_string(&mut result, "translation", MAX_RAW_LYRIC_BYTES)?;
        let romanization = take_string(&mut result, "romanization", MAX_RAW_LYRIC_BYTES)?;
        let word_timed = if result.contains_key("wordTimed") {
            Some(take_string(&mut result, "wordTimed", MAX_RAW_LYRIC_BYTES)?)
        } else {
            None
        };
        parse_lyrics(&original, word_timed.as_deref().map(String::as_str), &translation, &romanization)
    }
}

fn load_bilibili_subtitles(
    bilibili: &crate::multi_provider::bilibili::BilibiliService,
    bvid: &str,
    cid: &str,
) -> Result<ResolvedLyrics, LyricError> {
    let value = bilibili
        .subtitles(bvid, cid)
        .map_err(map_bilibili_error)?;
    parse_bilibili_subtitles(bvid, cid, value)
}

fn map_bilibili_error(error: crate::multi_provider::protocol::Error) -> LyricError {
    use crate::multi_provider::{protocol::Error, ErrorCode};
    match error {
        Error::Context => LyricError::InvalidRequest,
        Error::Timeout => LyricError::UpstreamUnavailable,
        Error::Schema | Error::Frame => LyricError::UpstreamSchemaChanged,
        Error::Cooldown => LyricError::NetworkUnavailable,
        Error::Upstream(code) => match code {
            ErrorCode::AuthenticationRequired | ErrorCode::CredentialInvalid => {
                LyricError::AuthenticationRequired
            }
            ErrorCode::NetworkUnavailable | ErrorCode::RateLimited => {
                LyricError::NetworkUnavailable
            }
            ErrorCode::UpstreamSchemaChanged => LyricError::UpstreamSchemaChanged,
            ErrorCode::InvalidParams => LyricError::InvalidRequest,
            ErrorCode::ProviderUnavailable
            | ErrorCode::VerificationRequired
            | ErrorCode::EntitlementDenied
            | ErrorCode::MediaUnavailable
            | ErrorCode::UnsupportedMedia
            | ErrorCode::UnsupportedCapability
            | ErrorCode::PreviewOnly
            | ErrorCode::OutcomeUnknown
            | ErrorCode::VerificationFailed
            | ErrorCode::Cancelled
            | ErrorCode::InternalError => LyricError::UpstreamUnavailable,
        },
        Error::Handshake | Error::Unavailable | Error::Cancelled | Error::Stale | Error::Storage => {
            LyricError::ProviderUnavailable
        }
    }
}

fn take_string(
    result: &mut Map<String, Value>,
    key: &str,
    maximum_bytes: usize,
) -> Result<Zeroizing<String>, LyricError> {
    match result.remove(key) {
        Some(Value::String(value)) if value.len() <= maximum_bytes && !value.contains('\0') => {
            Ok(Zeroizing::new(value))
        }
        _ => Err(LyricError::UpstreamSchemaChanged),
    }
}

fn validate_track_id(track_id: &str) -> Result<(), LyricError> {
    if crate::multi_provider::identity::track_provider(track_id).is_ok_and(|p|matches!(p,crate::multi_provider::ProviderId::Netease|crate::multi_provider::ProviderId::Bilibili)) {return Ok(());}
    if track_id.is_empty()
        || track_id.len() > MAX_TRACK_ID_BYTES
        || !track_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(LyricError::InvalidRequest);
    }
    Ok(())
}

fn map_provider_error(_error: ProviderError) -> LyricError {
    LyricError::ProviderUnavailable
}

fn map_provider_failure(code: &str) -> LyricError {
    match code {
        "network_unavailable" | "rate_limited" => LyricError::NetworkUnavailable,
        "authentication_required" => LyricError::AuthenticationRequired,
        "upstream_schema_changed" => LyricError::UpstreamSchemaChanged,
        "upstream_unavailable" => LyricError::UpstreamUnavailable,
        _ => LyricError::ProviderUnavailable,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            mpsc, Mutex,
        },
        thread,
    };

    use serde_json::json;

    use super::*;
    use crate::provider::WarningFrame;

    struct FakeProvider {
        reply: Mutex<Option<Result<ProviderReply, ProviderError>>>,
    }

    impl ProviderRequestPort for FakeProvider {
        fn request(&self, _request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
            self.reply
                .lock()
                .expect("reply lock")
                .take()
                .expect("reply")
        }
    }

    fn service(result: Value) -> LyricService {
        LyricService::new(Arc::new(FakeProvider {
            reply: Mutex::new(Some(Ok(ProviderReply::Success {
                result: result.as_object().expect("result object").clone(),
                warnings: Vec::<WarningFrame>::new(),
            }))),
        }))
    }

    struct SequencedProvider {
        replies: Mutex<VecDeque<Result<ProviderReply, ProviderError>>>,
        requests: AtomicUsize,
    }

    impl SequencedProvider {
        fn new(replies: Vec<Result<ProviderReply, ProviderError>>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                requests: AtomicUsize::new(0),
            })
        }
    }

    impl ProviderRequestPort for SequencedProvider {
        fn request(&self, _request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
            self.requests.fetch_add(1, Ordering::SeqCst);
            self.replies
                .lock()
                .expect("sequenced replies")
                .pop_front()
                .expect("sequenced reply")
        }
    }

    struct BlockingProvider {
        track_id: &'static str,
        failure: bool,
        started: mpsc::Sender<()>,
        release: Arc<AtomicBool>,
        requests: AtomicUsize,
    }

    impl ProviderRequestPort for BlockingProvider {
        fn request(&self, _request: ProviderRequest) -> Result<ProviderReply, ProviderError> {
            self.requests.fetch_add(1, Ordering::SeqCst);
            self.started.send(()).expect("blocking request observer");
            while !self.release.load(Ordering::Acquire) {
                thread::yield_now();
            }
            if self.failure {
                return Ok(ProviderReply::Failure {
                    code: "upstream_unavailable".to_owned(),
                    retryable: true,
                });
            }
            Ok(ProviderReply::Success {
                result: json!({
                    "trackId": self.track_id,
                    "lyric": "[00:01]原文",
                    "translation": "",
                    "romanization": ""
                })
                .as_object()
                .expect("blocking result")
                .clone(),
                warnings: Vec::new(),
            })
        }
    }

    fn lyric_reply(track_id: &str, original: &str) -> ProviderReply {
        ProviderReply::Success {
            result: json!({
                "trackId": track_id,
                "lyric": format!("[00:01]{original}"),
                "translation": "",
                "romanization": ""
            })
            .as_object()
            .expect("lyric result")
            .clone(),
            warnings: Vec::new(),
        }
    }

    fn wait_for_waiter(service: &LyricService, track_id: &str) {
        for _ in 0..100_000 {
            let flight = service
                .shared
                .lock()
                .expect("lyric state")
                .in_flight
                .get(track_id)
                .cloned()
                .expect("in-flight request");
            if flight.waiters.load(Ordering::Acquire) > 0 {
                return;
            }
            thread::yield_now();
        }
        panic!("single-flight waiter did not register");
    }

    #[test]
    fn mv_offset_is_generation_scoped_and_does_not_modify_raw_cache() {
        let service = service(
            json!({"trackId":"one", "lyric":"[00:00]a\n[00:01]b\n[00:02]c", "translation":"", "romanization":""}),
        );
        service.set_mv_offset("one".into(), 7, -1500);
        let shifted = service.timeline("one", 7).unwrap();
        assert_eq!(
            shifted
                .lines
                .iter()
                .map(|line| line.at_ms)
                .collect::<Vec<_>>(),
            vec![0, 500]
        );
        assert_eq!(shifted.lines[0].original, "b");
        assert_eq!(
            service
                .timeline("one", 8)
                .unwrap()
                .lines
                .iter()
                .map(|line| line.at_ms)
                .collect::<Vec<_>>(),
            vec![0, 1000, 2000]
        );
        service.set_mv_offset("other".into(), 7, 500);
        assert_eq!(service.timeline("one", 7).unwrap().lines[1].at_ms, 1000);
        service.set_mv_offset("one".into(), 7, 500);
        assert_eq!(service.timeline("one", 7).unwrap().lines[1].at_ms, 1500);
        service.set_mv_offset("one".into(), 7, 0);
        assert_eq!(service.timeline("one", 7).unwrap().lines[1].at_ms, 1000);
    }

    #[test]
    fn recent_tracks_reuse_parsed_lyrics_across_switches() {
        let provider = SequencedProvider::new(vec![
            Ok(lyric_reply("one", "第一首")),
            Ok(lyric_reply("two", "第二首")),
        ]);
        let service = LyricService::new(provider.clone());

        let first = service.timeline("one", 1).expect("first timeline");
        let cached = service.timeline("one", 2).expect("cached timeline");
        let second = service.timeline("two", 3).expect("second timeline");
        let replay = service.timeline("one", 4).expect("cached replay");

        assert_eq!(provider.requests.load(Ordering::SeqCst), 2);
        assert_eq!(first.lines[0].original, "第一首");
        assert_eq!(cached.generation, 2);
        assert_eq!(cached.lines, first.lines);
        assert_eq!(second.lines[0].original, "第二首");
        assert_eq!(replay.lines, first.lines);
    }

    #[test]
    fn same_track_concurrent_requests_share_one_provider_call_before_cache_write() {
        let (started, started_receiver) = mpsc::channel();
        let release = Arc::new(AtomicBool::new(false));
        let provider = Arc::new(BlockingProvider {
            track_id: "one",
            failure: false,
            started,
            release: release.clone(),
            requests: AtomicUsize::new(0),
        });
        let service = Arc::new(LyricService::new(provider.clone()));

        let first_service = service.clone();
        let first = thread::spawn(move || first_service.timeline("one", 1));
        started_receiver
            .recv()
            .expect("first provider call started");

        let (second_ready, second_ready_receiver) = mpsc::channel();
        let second_service = service.clone();
        let second = thread::spawn(move || {
            second_ready.send(()).expect("second thread started");
            second_service.timeline("one", 2)
        });
        second_ready_receiver
            .recv()
            .expect("second request thread started");
        wait_for_waiter(&service, "one");

        release.store(true, Ordering::Release);
        let first = first
            .join()
            .expect("first timeline thread")
            .expect("first timeline");
        let second = second
            .join()
            .expect("second timeline thread")
            .expect("second timeline");

        assert_eq!(provider.requests.load(Ordering::SeqCst), 1);
        assert_eq!(first.lines, second.lines);
        assert_eq!(first.generation, 1);
        assert_eq!(second.generation, 2);
    }

    #[test]
    fn same_track_concurrent_failures_share_one_provider_call_without_caching() {
        let (started, started_receiver) = mpsc::channel();
        let release = Arc::new(AtomicBool::new(false));
        let provider = Arc::new(BlockingProvider {
            track_id: "one",
            failure: true,
            started,
            release: release.clone(),
            requests: AtomicUsize::new(0),
        });
        let service = Arc::new(LyricService::new(provider.clone()));

        let first_service = service.clone();
        let first = thread::spawn(move || first_service.timeline("one", 1));
        started_receiver
            .recv()
            .expect("first provider call started");

        let (second_ready, second_ready_receiver) = mpsc::channel();
        let second_service = service.clone();
        let second = thread::spawn(move || {
            second_ready.send(()).expect("second thread started");
            second_service.timeline("one", 2)
        });
        second_ready_receiver
            .recv()
            .expect("second request thread started");
        wait_for_waiter(&service, "one");

        release.store(true, Ordering::Release);
        assert_eq!(
            first.join().expect("first timeline thread"),
            Err(LyricError::UpstreamUnavailable)
        );
        assert_eq!(
            second.join().expect("second timeline thread"),
            Err(LyricError::UpstreamUnavailable)
        );
        assert_eq!(provider.requests.load(Ordering::SeqCst), 1);

        assert_eq!(
            service.timeline("one", 3),
            Err(LyricError::UpstreamUnavailable)
        );
        assert_eq!(provider.requests.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn failed_results_are_shared_but_not_cached() {
        let provider = SequencedProvider::new(vec![
            Ok(ProviderReply::Failure {
                code: "upstream_unavailable".to_owned(),
                retryable: true,
            }),
            Ok(ProviderReply::Failure {
                code: "upstream_unavailable".to_owned(),
                retryable: true,
            }),
        ]);
        let service = LyricService::new(provider.clone());

        assert_eq!(
            service.timeline("one", 1),
            Err(LyricError::UpstreamUnavailable)
        );
        assert_eq!(
            service.timeline("one", 2),
            Err(LyricError::UpstreamUnavailable)
        );
        assert_eq!(provider.requests.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn parses_sorts_offsets_and_aligns_variants_without_exposing_raw_lrc() {
        let timeline = service(json!({
            "trackId": "song-mid-1",
            "lyric": "[offset:100]\n[00:02.50]第二句\n[00:01][00:03.005]第一句",
            "translation": "[00:01.00]First line\n[00:02.500]Second line",
            "romanization": "[00:01]di yi ju"
        }))
        .timeline("song-mid-1", 7)
        .expect("timeline");

        assert_eq!(timeline.generation, 7);
        assert_eq!(timeline.lines.len(), 3);
        assert_eq!(timeline.lines[0].at_ms, 1_100);
        assert_eq!(timeline.lines[0].original, "第一句");
        assert_eq!(timeline.lines[0].translation, None);
        assert_eq!(timeline.lines[2].at_ms, 3_105);
        let json = serde_json::to_string(&timeline).expect("timeline json");
        assert!(!json.contains("offset:"));
        assert!(!json.contains("lyric"));
    }

    #[test]
    fn variants_align_when_their_own_offsets_match_the_original_timeline() {
        let timeline = service(json!({
            "trackId": "song-mid-1",
            "lyric": "[00:01]原文",
            "translation": "[offset:100]\n[00:00.900]Translation",
            "romanization": "[00:01.000]yuan wen"
        }))
        .timeline("song-mid-1", 1)
        .expect("timeline");
        assert_eq!(
            timeline.lines[0].translation.as_deref(),
            Some("Translation")
        );
        assert_eq!(timeline.lines[0].romanization.as_deref(), Some("yuan wen"));
    }

    #[test]
    fn mismatched_track_unknown_fields_and_malformed_lrc_are_rejected() {
        for value in [
            json!({"trackId":"other","lyric":"[00:01]x","translation":"","romanization":""}),
            json!({"trackId":"song-mid-1","lyric":"[00:61]x","translation":"","romanization":""}),
            json!({"trackId":"song-mid-1","lyric":"[00:01]x","translation":"","romanization":"","url":"SENTINEL"}),
        ] {
            assert_eq!(
                service(value).timeline("song-mid-1", 1),
                Err(LyricError::UpstreamSchemaChanged)
            );
        }
    }

    #[test]
    fn upstream_unavailable_is_mapped_to_transient_error() {
        assert_eq!(
            map_provider_failure("upstream_unavailable"),
            LyricError::UpstreamUnavailable
        );
    }

    #[test]
    fn missing_timed_original_is_a_stable_unavailable_result() {
        assert_eq!(
            service(json!({
                "trackId": "song-mid-1",
                "lyric": "[ar:artist]metadata only",
                "translation": "",
                "romanization": ""
            }))
            .timeline("song-mid-1", 1),
            Err(LyricError::Unavailable)
        );
    }

    #[test]
    fn bilibili_subtitle_parsing_validates_sources_intervals_utf8_bytes_and_schema() {
        let manual = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "123",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"},
                "source": "manual",
                "lines": [
                    {"atMs": 500, "endMs": 2000, "text": "第一句"},
                    {"atMs": 2000, "endMs": 4500, "text": "第二句"}
                ]
            }),
        )
        .expect("manual subtitles");
        assert_eq!(manual.source, Some(LyricSource::BilibiliSubtitle));
        assert_eq!(manual.lines.len(), 2);
        assert_eq!(manual.lines[0].end_ms, Some(2000));

        let unknown = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "123",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"},
                "source": "unknown",
                "lines": [{"atMs": 0, "endMs": 1000, "text": "未知来源"}]
            }),
        )
        .expect("unknown source maps to generic BilibiliSubtitle");
        assert_eq!(unknown.source, Some(LyricSource::BilibiliSubtitle));

        let ai = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "124",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "124"},
                "source": "ai",
                "lines": [{"atMs": 100, "endMs": 900, "text": "AI 字幕"}]
            }),
        )
        .expect("ai subtitles");
        assert_eq!(ai.source, Some(LyricSource::BilibiliAiSubtitle));

        let empty = parse_bilibili_subtitles(
            "BV17x411w7KE",
            "123",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KE", "cid": "123"},
                "source": "none",
                "lines": []
            }),
        )
        .expect("none with empty lines");
        assert_eq!(empty.source, None);
        assert!(empty.lines.is_empty());

        let too_many_lines: Vec<_> = (0..=MAX_TIMED_LINES)
            .map(|i| json!({"atMs": i * 2 + 1, "endMs": i * 2 + 2, "text": "line"}))
            .collect();
        let over_512_utf8_bytes = "汉".repeat(171); // 171 * 3 = 513 bytes
        assert!(over_512_utf8_bytes.len() > MAX_LINE_BYTES);

        for invalid in [
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "none", "lines": [{"atMs": 0, "endMs": 100, "text": "x"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": []}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "ai", "lines": []}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "unknown", "lines": []}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "bogus", "lines": [{"atMs": 0, "endMs": 100, "text": "x"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "124"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": "x"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 100, "endMs": 100, "text": "x"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 86_400_001, "text": "x"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 100, "endMs": 300, "text": "a"}, {"atMs": 250, "endMs": 400, "text": "b"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 100, "endMs": 200, "text": "a"}, {"atMs": 100, "endMs": 300, "text": "b"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": "   "}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": over_512_utf8_bytes}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": "a\nb"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": "a\rb"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": [{"atMs": 0, "endMs": 100, "text": "a\0b"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "123"}, "source": "manual", "lines": too_many_lines}),
        ] {
            assert_eq!(
                parse_bilibili_subtitles("BV17x411w7KC", "123", invalid.clone()),
                Err(LyricError::UpstreamSchemaChanged),
                "expected UpstreamSchemaChanged for {invalid}"
            );
        }
    }

    #[test]
    fn bilibili_error_mapping_covers_auth_network_timeout_and_schema() {
        use crate::multi_provider::{protocol::Error, ErrorCode};
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::AuthenticationRequired)),
            LyricError::AuthenticationRequired
        );
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::CredentialInvalid)),
            LyricError::AuthenticationRequired
        );
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::NetworkUnavailable)),
            LyricError::NetworkUnavailable
        );
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::RateLimited)),
            LyricError::NetworkUnavailable
        );
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::VerificationRequired)),
            LyricError::UpstreamUnavailable
        );
        assert_eq!(
            map_bilibili_error(Error::Timeout),
            LyricError::UpstreamUnavailable
        );
        assert_eq!(
            map_bilibili_error(Error::Upstream(ErrorCode::UpstreamSchemaChanged)),
            LyricError::UpstreamSchemaChanged
        );
        assert_eq!(
            map_bilibili_error(Error::Schema),
            LyricError::UpstreamSchemaChanged
        );
        assert_eq!(
            map_bilibili_error(Error::Unavailable),
            LyricError::ProviderUnavailable
        );
    }

    #[test]
    fn bilibili_cache_and_single_flight_key_by_bvid_cid_and_session_generation_without_caching_errors() {
        let svc = Arc::new(service(json!({})));
        let calls = Arc::new(AtomicUsize::new(0));
        let (started, started_rx) = mpsc::channel();
        let release = Arc::new(AtomicBool::new(false));

        let svc_a = svc.clone();
        let calls_a = calls.clone();
        let release_a = release.clone();
        let t1 = thread::spawn(move || {
            svc_a.resolve_cached("bilibili:BV17x411w7KC:123:1", || true, || {
                calls_a.fetch_add(1, Ordering::SeqCst);
                started.send(()).unwrap();
                while !release_a.load(Ordering::Acquire) {
                    thread::yield_now();
                }
                Ok(ResolvedLyrics {
                    source: Some(LyricSource::BilibiliSubtitle),
                    timeline_end_ms: None,
                    lines: Arc::new(vec![LyricLine {
                        at_ms: 100,
                        end_ms: Some(900),
                        original: "line".into(),
                        words: None,
                        translation: None,
                        romanization: None,
                    }]),
                })
            })
        });
        started_rx.recv().unwrap();

        let svc_b = svc.clone();
        let calls_b = calls.clone();
        let t2 = thread::spawn(move || {
            svc_b.resolve_cached("bilibili:BV17x411w7KC:123:1", || true, || {
                calls_b.fetch_add(1, Ordering::SeqCst);
                unreachable!("concurrent identical key must share single-flight")
            })
        });
        wait_for_waiter(&svc, "bilibili:BV17x411w7KC:123:1");
        release.store(true, Ordering::Release);

        assert_eq!(t1.join().unwrap().unwrap().lines.len(), 1);
        assert_eq!(t2.join().unwrap().unwrap().lines.len(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Cache hit on same (bvid, cid, session_generation).
        let cached = svc
            .resolve_cached("bilibili:BV17x411w7KC:123:1", || true, || unreachable!("cached"))
            .unwrap();
        assert_eq!(cached.source, Some(LyricSource::BilibiliSubtitle));

        // Errors are never cached and do not evict or poison subsequent attempts.
        let err = svc.resolve_cached("bilibili:BV17x411w7KC:124:1", || true, || {
            calls.fetch_add(1, Ordering::SeqCst);
            Err(LyricError::UpstreamUnavailable)
        });
        assert_eq!(err.err(), Some(LyricError::UpstreamUnavailable));
        let retry = svc
            .resolve_cached("bilibili:BV17x411w7KC:124:1", || true, || {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(ResolvedLyrics {
                    source: None,
                    timeline_end_ms: None,
                    lines: Arc::new(Vec::new()),
                })
            })
            .unwrap();
        assert_eq!(retry.source, None);
        assert!(retry.lines.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // Session generation change invalidates the cached empty result.
        let new_session = svc
            .resolve_cached("bilibili:BV17x411w7KC:124:2", || true, || {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(ResolvedLyrics {
                    source: Some(LyricSource::BilibiliAiSubtitle),
                    timeline_end_ms: None,
                    lines: Arc::new(vec![LyricLine {
                        at_ms: 500,
                        end_ms: Some(1500),
                        original: "restored".into(),
                        words: None,
                        translation: None,
                        romanization: None,
                    }]),
                })
            })
            .unwrap();
        assert_eq!(new_session.source, Some(LyricSource::BilibiliAiSubtitle));
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn bilibili_timeline_serializes_end_ms_source_and_empty_lines_cleanly() {
        let positive = LyricTimeline {
            generation: 5,
            track_id: "bilibili:video:BV17x411w7KC:123".into(),
            source: Some(LyricSource::BilibiliAiSubtitle),
            timeline_end_ms: None,
            lines: vec![LyricLine {
                at_ms: 1200,
                end_ms: Some(3400),
                original: "AI 字幕".into(),
                words: None,
                translation: None,
                romanization: None,
            }],
        };
        let encoded = serde_json::to_value(&positive).expect("serialize timeline");
        assert_eq!(
            encoded,
            json!({
                "generation": 5,
                "trackId": "bilibili:video:BV17x411w7KC:123",
                "source": "bilibiliAiSubtitle",
                "lines": [{
                    "atMs": 1200,
                    "endMs": 3400,
                    "original": "AI 字幕"
                }]
            })
        );
        assert!(encoded.get("timelineEndMs").is_none());

        let truncated = LyricTimeline {
            generation: 7,
            track_id: "bilibili:video:BV17x411w7KC:127".into(),
            source: Some(LyricSource::BilibiliSubtitle),
            timeline_end_ms: Some(3_000_000),
            lines: vec![LyricLine {
                at_ms: 1200,
                end_ms: Some(3400),
                original: "截断字幕".into(),
                words: None,
                translation: None,
                romanization: None,
            }],
        };
        let truncated_encoded = serde_json::to_value(&truncated).expect("serialize truncated");
        assert_eq!(
            truncated_encoded,
            json!({
                "generation": 7,
                "trackId": "bilibili:video:BV17x411w7KC:127",
                "source": "bilibiliSubtitle",
                "timelineEndMs": 3_000_000,
                "lines": [{
                    "atMs": 1200,
                    "endMs": 3400,
                    "original": "截断字幕"
                }]
            })
        );

        let qq_timeline = service(json!({
            "trackId": "song-mid-1",
            "lyric": "[00:01.00]QQ 歌词",
            "translation": "",
            "romanization": ""
        }))
        .timeline("song-mid-1", 8)
        .expect("qq timeline");
        assert_eq!(qq_timeline.timeline_end_ms, None);
        assert!(serde_json::to_value(&qq_timeline)
            .expect("serialize qq")
            .get("timelineEndMs")
            .is_none());

        let empty = LyricTimeline {
            generation: 6,
            track_id: "bilibili:video:BV17x411w7KE:123".into(),
            source: None,
            timeline_end_ms: None,
            lines: Vec::new(),
        };
        let empty_encoded = serde_json::to_value(&empty).expect("serialize empty");
        assert_eq!(
            empty_encoded,
            json!({
                "generation": 6,
                "trackId": "bilibili:video:BV17x411w7KE:123",
                "lines": []
            })
        );
    }

    #[test]
    fn bilibili_subtitle_parsing_validates_timeline_end_ms_bounds_and_unknown_keys() {
        let truncated = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "127",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"},
                "source": "manual",
                "timelineEndMs": 3_000_000,
                "lines": [
                    {"atMs": 500, "endMs": 2000, "text": "第一句"},
                    {"atMs": 2000, "endMs": 4500, "text": "最后一句"}
                ]
            }),
        )
        .expect("valid truncated timelineEndMs");
        assert_eq!(truncated.source, Some(LyricSource::BilibiliSubtitle));
        assert_eq!(truncated.timeline_end_ms, Some(3_000_000));

        let exact_end = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "127",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"},
                "source": "manual",
                "timelineEndMs": 4500,
                "lines": [
                    {"atMs": 500, "endMs": 2000, "text": "第一句"},
                    {"atMs": 2000, "endMs": 4500, "text": "最后一句"}
                ]
            }),
        )
        .expect("timelineEndMs equal to last.endMs");
        assert_eq!(exact_end.timeline_end_ms, Some(4500));

        let max_end = parse_bilibili_subtitles(
            "BV17x411w7KC",
            "127",
            json!({
                "track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"},
                "source": "ai",
                "timelineEndMs": 86_400_000,
                "lines": [
                    {"atMs": 500, "endMs": 2000, "text": "第一句"}
                ]
            }),
        )
        .expect("timelineEndMs at MAX_BILIBILI_SUBTITLE_MS");
        assert_eq!(max_end.timeline_end_ms, Some(86_400_000));

        for invalid in [
            // timelineEndMs on empty lines
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "none", "timelineEndMs": 1000, "lines": []}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": 1000, "lines": []}),
            // timelineEndMs < last.endMs
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": 4499, "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
            // timelineEndMs > 86_400_000
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": 86_400_001, "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
            // non-u64 timelineEndMs
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": null, "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": "4500", "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
            // unknown extra keys (with or without timelineEndMs)
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "extra": 1, "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
            json!({"track": {"kind": "videoPart", "bvid": "BV17x411w7KC", "cid": "127"}, "source": "manual", "timelineEndMs": 5000, "extra": 1, "lines": [{"atMs": 2000, "endMs": 4500, "text": "最后一句"}]}),
        ] {
            assert_eq!(
                parse_bilibili_subtitles("BV17x411w7KC", "127", invalid.clone()),
                Err(LyricError::UpstreamSchemaChanged),
                "expected UpstreamSchemaChanged for {invalid}"
            );
        }
    }

    #[test]
    fn qq_qrc_unescaped_album_quotes_do_not_hide_lyrics_or_romanization() {
        let timeline = service(json!({
            "trackId": "quoted-album",
            "lyric": "<QrcInfos><Lyric_1 LyricContent=\"[al:Music \"Album\" Edition]\r\n[1000,500]空(1000,500)\r\n[2000,500]海(2000,500)\r\n\"/></QrcInfos>",
            "translation": "[00:01.00]天空\n[00:02.00]海洋",
            "romanization": "<Lyric_1 LyricContent=\"[al:Music \"Album\" Edition]\n[1000,500]sora(1000,500)\n[2000,500]umi(2000,500)\" />"
        })).timeline("quoted-album", 1).unwrap();
        assert_eq!(timeline.lines.len(), 2);
        assert_eq!(timeline.lines[1].original, "海");
        assert_eq!(timeline.lines[1].translation.as_deref(), Some("海洋"));
        assert_eq!(timeline.lines[1].romanization.as_deref(), Some("umi"));
    }

    #[test]
    fn qq_qrc_quoted_words_preserve_the_rest_of_the_timeline() {
        let raw = "<Lyric_1 LyricContent=\"[19000,500]Before(19000,500)\n[20525,900]\"Here (20525,400)now\"(20925,500)\n[156104,500]After(156104,500)\" LyricType=\"1\"/>";
        let (lines, timed) = parse_primary_lyrics(raw, None).unwrap();
        assert!(timed);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[&20525].original, "\"Here now\"");
        assert_eq!(lines[&20525].words.as_ref().unwrap().len(), 2);
        assert_eq!(lines[&156104].original, "After");
        assert_eq!(
            extract_qrc_xml_content("<Lyric_1 LyricContent='[00:01]It's &quot;fine&quot;'></Lyric_1>").unwrap().as_deref(),
            Some("[00:01]It's \"fine\"")
        );
        assert_eq!(
            extract_qrc_xml_content("<Lyric_1 LyricContent=\"[00:01]a \"quote\" with no closing tag"),
            Err(LyricError::UpstreamSchemaChanged)
        );
    }

    #[test]
    fn qq_qrc_xml_preserves_newlines_aligns_centisecond_translations_and_shifts_words() {
        let qrc_xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<QrcInfos>\n<LyricInfo LyricCount=\"1\">\n<Lyric_1 LyricType=\"1\" LyricContent=\"[ti:へび]\n[offset:0]\n[kana:111く(3812,462)も(4274,272)]\n[0,377]へ(0,42)び(42,42) ((294,42)Yorushika)(336,42)\n[6642,5524]わ(6642,220)た(6862,169)し(7031,252)の(7283,468)\n[12166,5607]舌(12166,360)は(12526,315) (14179,0)ま(14785,206)ぶ(14991,397)\"/>\n</LyricInfo>\n</QrcInfos>";
        let trans_lrc = "[00:00.00]//\n[00:06.64]我的鳞片与你相似\n[00:12.16]舌头分为两叉 双眸清醒无眠";
        let roma_xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><QrcInfos><Lyric_1 LyricType=\"1\" LyricContent=\"[6642,5524]wa (6642,220)ta (6862,169)shi (7031,252)no (7283,468)\n[12166,5607]shi (12166,360)ta (12526,315)wa (14179,0)ma (14785,206)bu (14991,397)\"/></QrcInfos>";

        let svc = service(json!({
            "trackId": "song-hebi",
            "lyric": qrc_xml,
            "translation": trans_lrc,
            "romanization": roma_xml,
        }));

        let timeline = svc.timeline("song-hebi", 1).expect("qrc timeline");
        assert_eq!(timeline.lines.len(), 3);
        assert_eq!(timeline.lines[0].original, "へび (Yorushika)");
        assert_eq!(timeline.lines[0].translation, None); // "//" filtered out
        let first_words = timeline.lines[0].words.as_ref().expect("line 0 words");
        assert_eq!(first_words[2].text, " (");
        assert_eq!(first_words[3].text, "Yorushika)");

        assert_eq!(timeline.lines[1].at_ms, 6642);
        assert_eq!(timeline.lines[1].original, "わたしの");
        assert_eq!(
            timeline.lines[1].translation.as_deref(),
            Some("我的鳞片与你相似")
        );
        assert_eq!(
            timeline.lines[1].romanization.as_deref(),
            Some("wa ta shi no")
        );

        assert_eq!(timeline.lines[2].at_ms, 12166);
        assert_eq!(timeline.lines[2].original, "舌は まぶ");
        assert_eq!(
            timeline.lines[2].words.as_ref().expect("line 2 words")[2],
            LyricWord {
                text: " ".into(),
                at_ms: 14179,
                duration_ms: 0,
            }
        );

        svc.set_mv_offset("song-hebi".into(), 2, 500);
        let shifted = svc.timeline("song-hebi", 2).expect("shifted timeline");
        assert_eq!(shifted.lines[1].at_ms, 7142);
        assert_eq!(shifted.lines[1].words.as_ref().unwrap()[0].at_ms, 7142);
    }

    #[test]
    fn netease_yrc_parses_json_credits_and_prefix_word_timings() {
        let yrc = "{\"t\":0,\"c\":[{\"tx\":\"作词 : \"},{\"tx\":\"n-buna\"}]}\n[1000,1200](1000,500,0)世(1500,700,0)界";
        let (parsed, is_word_timed) =
            parse_primary_lyrics("[00:01.00]世界", Some(yrc)).expect("yrc parsed");
        assert!(is_word_timed);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[&0].original, "作词 : n-buna");
        assert!(parsed[&0].words.is_none());
        assert_eq!(parsed[&1000].original, "世界");
        assert_eq!(
            parsed[&1000].words.as_ref().unwrap(),
            &vec![
                LyricWord {
                    text: "世".into(),
                    at_ms: 1000,
                    duration_ms: 500
                },
                LyricWord {
                    text: "界".into(),
                    at_ms: 1500,
                    duration_ms: 700
                },
            ]
        );
    }

    #[test]
    fn folds_qq_embedded_bilingual_lrc_with_staggered_and_same_timestamps() {
        let lyric = "\
[00:14.43]静かな世界で 私だけ
[00:14.68]寂静的世界 只有我一人
[00:28.43]ねえ 聞こえるかな
[00:28.43]呐 你听到了吗
[00:32.68]空中揺れてる 光が
[00:34.01]空中摇曳着的 那道光
[00:39.26]歩いている 冷たい風の中
[00:39.52]向前一直走 在寒冷的风中
[00:45.77]雪の結晶が 空へ舞い落ちる
[00:46.02]雪的结晶 从空中飘落
[00:52.27]星の光を集めて 思い重ねたある夢は
[00:52.52]星星的光聚集起来 思念重叠的那个梦境
[01:04.51]オーロラ
[01:04.51]极光
[01:31.26] 
[02:22.26]you and me
[02:22.51]你和我能再次相会
[03:11.26]全て忘れそう I need you
[03:11.51]一切都快忘记了一般 我需要你
[03:45.00]未经许可,不得翻唱或使用";

        let trans = "\
[00:00.43]//
[00:15.42]寂静的世界 只有我一人
[00:28.84]呐 你听到了吗
[00:33.08]空中摇曳着的 那道光
[00:39.85]向前一直走 在寒冷的风中
[00:46.12]雪的结晶 从空中飘落
[00:52.87]星星的光聚集起来 
[00:59.34]思念重叠的那个梦境
[01:05.22]极光
[02:22.97]你和我能再次相会
[03:11.56]一切都快忘记了一般 我需要你";

        let timeline = service(json!({
            "trackId": "003ga1Uh1JWIww",
            "lyric": lyric,
            "translation": trans,
            "romanization": ""
        }))
        .timeline("003ga1Uh1JWIww", 1)
        .expect("aurora vip timeline");

        assert_eq!(timeline.lines.len(), 10);
        assert_eq!(timeline.lines[0].at_ms, 14_430);
        assert_eq!(timeline.lines[0].original, "静かな世界で 私だけ");
        assert_eq!(
            timeline.lines[0].translation.as_deref(),
            Some("寂静的世界 只有我一人")
        );

        // Same-timestamp embedded bilingual line
        assert_eq!(timeline.lines[1].at_ms, 28_430);
        assert_eq!(timeline.lines[1].original, "ねえ 聞こえるかな");
        assert_eq!(timeline.lines[1].translation.as_deref(), Some("呐 你听到了吗"));

        // 1.33s offset line backed by unaligned `trans`
        assert_eq!(timeline.lines[2].at_ms, 32_680);
        assert_eq!(timeline.lines[2].original, "空中揺れてる 光が");
        assert_eq!(
            timeline.lines[2].translation.as_deref(),
            Some("空中摇曳着的 那道光")
        );

        // Screenshot lines
        assert_eq!(timeline.lines[4].at_ms, 45_770);
        assert_eq!(timeline.lines[4].original, "雪の結晶が 空へ舞い落ちる");
        assert_eq!(
            timeline.lines[4].translation.as_deref(),
            Some("雪的结晶 从空中飘落")
        );

        // Joined 2-line `trans` match + 250ms script pair
        assert_eq!(timeline.lines[5].at_ms, 52_270);
        assert_eq!(
            timeline.lines[5].original,
            "星の光を集めて 思い重ねたある夢は"
        );
        assert_eq!(
            timeline.lines[5].translation.as_deref(),
            Some("星星的光聚集起来 思念重叠的那个梦境")
        );

        // Short same-timestamp katakana + Chinese
        assert_eq!(timeline.lines[6].at_ms, 64_510);
        assert_eq!(timeline.lines[6].original, "オーロラ");
        assert_eq!(timeline.lines[6].translation.as_deref(), Some("极光"));

        // English original + Chinese translation
        assert_eq!(timeline.lines[7].at_ms, 142_260);
        assert_eq!(timeline.lines[7].original, "you and me");
        assert_eq!(
            timeline.lines[7].translation.as_deref(),
            Some("你和我能再次相会")
        );

        // Mixed Japanese/English original + Chinese translation
        assert_eq!(timeline.lines[8].at_ms, 191_260);
        assert_eq!(timeline.lines[8].original, "全て忘れそう I need you");
        assert_eq!(
            timeline.lines[8].translation.as_deref(),
            Some("一切都快忘记了一般 我需要你")
        );

        // Trailing copyright notice remains standalone
        assert_eq!(timeline.lines[9].at_ms, 225_000);
        assert_eq!(timeline.lines[9].original, "未经许可,不得翻唱或使用");
        assert_eq!(timeline.lines[9].translation, None);
    }

    #[test]
    fn folds_same_timestamp_bilingual_lrc_without_folding_credits() {
        let lyric = "\
[00:00.00]作词 : A
[00:00.00]作曲 : B
[00:10.00]Hello world
[00:10.00]你好世界
[00:20.00]Good night
[00:20.00]晚安";

        let timeline = service(json!({
            "trackId": "dual-same-ts",
            "lyric": lyric,
            "translation": "",
            "romanization": ""
        }))
        .timeline("dual-same-ts", 1)
        .expect("same-ts bilingual timeline");

        assert_eq!(timeline.lines.len(), 3);
        assert_eq!(timeline.lines[0].original, "作词 : A");
        assert_eq!(timeline.lines[0].translation, None);
        assert_eq!(timeline.lines[1].original, "Hello world");
        assert_eq!(timeline.lines[1].translation.as_deref(), Some("你好世界"));
        assert_eq!(timeline.lines[2].original, "Good night");
        assert_eq!(timeline.lines[2].translation.as_deref(), Some("晚安"));
    }

    #[test]
    fn does_not_fold_fast_monolingual_chinese_or_incidental_english_lyrics() {
        let fast_chinese = "\
[00:01.00]第一句快节奏中文
[00:01.25]第二句快节奏中文
[00:02.00]第三句快节奏中文
[00:02.25]第四句快节奏中文
[00:03.00]第五句快节奏中文
[00:03.25]第六句快节奏中文";

        let zh_timeline = service(json!({
            "trackId": "fast-zh",
            "lyric": fast_chinese,
            "translation": "",
            "romanization": ""
        }))
        .timeline("fast-zh", 1)
        .expect("fast chinese timeline");
        assert_eq!(zh_timeline.lines.len(), 6);
        assert!(zh_timeline.lines.iter().all(|line| line.translation.is_none()));

        let incidental_english = "\
[00:01.00]故事从这里开始
[00:05.00]Baby I love you
[00:05.50]我一直在这里等你
[00:10.00]穿过人海走向你
[00:15.00]风吹过夏天的夜晚
[00:20.00]月光落在你的肩上
[00:25.00]我们都没有说话";

        let mixed_timeline = service(json!({
            "trackId": "mixed-zh",
            "lyric": incidental_english,
            "translation": "",
            "romanization": ""
        }))
        .timeline("mixed-zh", 1)
        .expect("mixed chinese timeline");
        assert_eq!(mixed_timeline.lines.len(), 7);
        assert!(mixed_timeline
            .lines
            .iter()
            .all(|line| line.translation.is_none()));
    }

    #[test]
    fn preserves_standard_aligned_external_translations_without_folding_primary() {
        let lyric = "\
[00:01.00]Hello
[00:01.30]世界
[00:05.00]Goodbye
[00:05.30]明天";
        let trans = "\
[00:01.00]你好
[00:05.00]再见";

        let timeline = service(json!({
            "trackId": "aligned-ext",
            "lyric": lyric,
            "translation": trans,
            "romanization": ""
        }))
        .timeline("aligned-ext", 1)
        .expect("aligned external trans timeline");

        assert_eq!(timeline.lines.len(), 4);
        assert_eq!(timeline.lines[0].translation.as_deref(), Some("你好"));
        assert_eq!(timeline.lines[1].original, "世界");
        assert_eq!(timeline.lines[2].translation.as_deref(), Some("再见"));
        assert_eq!(timeline.lines[3].original, "明天");
    }
}
