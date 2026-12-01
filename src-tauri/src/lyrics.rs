use std::{
    collections::{BTreeMap, HashMap},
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
    cached: Option<CachedLyrics>,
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
                cached: None,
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
            // Account-scoped reads; do not serve the legacy QQ cache after logout.
            return self.load_lines(track_id).map(|lines| ResolvedLyrics {
                source: None,
                timeline_end_ms: None,
                lines: Arc::new(lines),
            });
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
            if let Some(cached) = shared
                .cached
                .as_ref()
                .filter(|cached| cached.cache_key == cache_key)
            {
                return Ok(cached.resolved.clone());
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
                    shared.cached = Some(CachedLyrics {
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
        let (original_lines, is_word_timed) =
            parse_primary_lyrics(&original, word_timed.as_deref().map(String::as_str))?;
        if original_lines.is_empty() {
            return Err(LyricError::Unavailable);
        }
        let translations = parse_variant_lyrics(&translation, true)?;
        let romanizations = parse_variant_lyrics(&romanization, false)?;
        let line_times: Vec<u64> = original_lines.keys().copied().collect();
        let lines = original_lines
            .into_iter()
            .enumerate()
            .map(|(idx, (at_ms, parsed))| LyricLine {
                at_ms,
                end_ms: None,
                original: parsed.original,
                words: parsed.words,
                translation: lookup_variant(&translations, &line_times, idx, at_ms, is_word_timed),
                romanization: lookup_variant(&romanizations, &line_times, idx, at_ms, is_word_timed),
            })
            .collect();
        Ok(lines)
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

fn parse_bilibili_subtitles(
    bvid: &str,
    cid: &str,
    value: Value,
) -> Result<ResolvedLyrics, LyricError> {
    let Some(obj) = value.as_object() else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if !matches!(obj.len(), 3 | 4) || (obj.len() == 4 && !obj.contains_key("timelineEndMs")) {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let Some(track) = obj.get("track").and_then(Value::as_object) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if track.len() != 3
        || track.get("kind").and_then(Value::as_str) != Some("videoPart")
        || track.get("bvid").and_then(Value::as_str) != Some(bvid)
        || track.get("cid").and_then(Value::as_str) != Some(cid)
    {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let Some(raw_source) = obj.get("source").and_then(Value::as_str) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let Some(raw_lines) = obj.get("lines").and_then(Value::as_array) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if raw_lines.len() > MAX_TIMED_LINES {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let source = match raw_source {
        "none" => {
            if !raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            None
        }
        "manual" | "unknown" => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(LyricSource::BilibiliSubtitle)
        }
        "ai" => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(LyricSource::BilibiliAiSubtitle)
        }
        _ => return Err(LyricError::UpstreamSchemaChanged),
    };

    let mut lines = Vec::with_capacity(raw_lines.len());
    let mut prev_at_ms: Option<u64> = None;
    let mut prev_end_ms: Option<u64> = None;
    for item in raw_lines {
        let Some(item_obj) = item.as_object() else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if item_obj.len() != 3 {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let Some(at_ms) = item_obj.get("atMs").and_then(Value::as_u64) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        let Some(end_ms) = item_obj.get("endMs").and_then(Value::as_u64) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if end_ms <= at_ms || end_ms > MAX_BILIBILI_SUBTITLE_MS {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        if let (Some(prev_at), Some(prev_end)) = (prev_at_ms, prev_end_ms) {
            if at_ms <= prev_at || prev_end > at_ms {
                return Err(LyricError::UpstreamSchemaChanged);
            }
        }
        let Some(text) = item_obj.get("text").and_then(Value::as_str) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if text.is_empty()
            || text.trim().is_empty()
            || text.len() > MAX_LINE_BYTES
            || text.contains(['\r', '\n', '\0'])
        {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        prev_at_ms = Some(at_ms);
        prev_end_ms = Some(end_ms);
        lines.push(LyricLine {
            at_ms,
            end_ms: Some(end_ms),
            original: text.to_owned(),
            words: None,
            translation: None,
            romanization: None,
        });
    }

    let timeline_end_ms = match obj.get("timelineEndMs") {
        None => None,
        Some(raw_timeline_end_ms) => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            let Some(last_end_ms) = prev_end_ms else {
                return Err(LyricError::UpstreamSchemaChanged);
            };
            let Some(end_ms) = raw_timeline_end_ms.as_u64() else {
                return Err(LyricError::UpstreamSchemaChanged);
            };
            if end_ms > MAX_BILIBILI_SUBTITLE_MS || end_ms < last_end_ms {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(end_ms)
        }
    };

    Ok(ResolvedLyrics {
        source,
        timeline_end_ms,
        lines: Arc::new(lines),
    })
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

#[derive(Debug, Clone)]
struct ParsedLine {
    original: String,
    words: Option<Vec<LyricWord>>,
}

fn parse_primary_lyrics(
    original: &str,
    word_timed: Option<&str>,
) -> Result<(BTreeMap<u64, ParsedLine>, bool), LyricError> {
    if let Some(yrc) = word_timed.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(lines) = parse_yrc(yrc) {
            if !lines.is_empty() {
                return Ok((lines, true));
            }
        }
    }
    if let Some(xml_body) = extract_qrc_xml_content(original)? {
        if has_qrc_line_timestamps(&xml_body) {
            return Ok((parse_qrc_lines(&xml_body)?, true));
        }
        return parse_lrc(&xml_body).map(|map| {
            (
                map.into_iter()
                    .map(|(k, v)| (k, ParsedLine { original: v, words: None }))
                    .collect(),
                false,
            )
        });
    }
    if has_qrc_line_timestamps(original) {
        return Ok((parse_qrc_lines(original)?, true));
    }
    let lrc = parse_lrc(original)?;
    Ok((
        lrc.into_iter()
            .map(|(k, v)| (k, ParsedLine { original: v, words: None }))
            .collect(),
        false,
    ))
}

fn parse_variant_lyrics(
    raw: &str,
    filter_placeholder_slashes: bool,
) -> Result<BTreeMap<u64, String>, LyricError> {
    if raw.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let map = if let Some(xml_body) = extract_qrc_xml_content(raw)? {
        if has_qrc_line_timestamps(&xml_body) {
            parse_qrc_lines(&xml_body)?
                .into_iter()
                .map(|(k, v)| (k, v.original))
                .collect()
        } else {
            parse_lrc(&xml_body)?
        }
    } else if has_qrc_line_timestamps(raw) {
        parse_qrc_lines(raw)?
            .into_iter()
            .map(|(k, v)| (k, v.original))
            .collect()
    } else {
        parse_lrc(raw)?
    };
    if !filter_placeholder_slashes {
        return Ok(map);
    }
    Ok(map
        .into_iter()
        .filter(|(_, text)| text.trim() != "//")
        .collect())
}

fn lookup_variant(
    variants: &BTreeMap<u64, String>,
    line_times: &[u64],
    idx: usize,
    at_ms: u64,
    fuzzy: bool,
) -> Option<String> {
    if let Some(exact) = variants.get(&at_ms) {
        return Some(exact.clone());
    }
    if !fuzzy {
        return None;
    }
    let start = at_ms.saturating_sub(QRC_VARIANT_TOLERANCE_MS);
    let end = at_ms.saturating_add(QRC_VARIANT_TOLERANCE_MS);
    let best = variants
        .range(start..=end)
        .min_by_key(|(cand_ms, _)| cand_ms.abs_diff(at_ms))?;
    let cand_ms = *best.0;
    let dist = cand_ms.abs_diff(at_ms);
    if idx > 0 && cand_ms.abs_diff(line_times[idx - 1]) <= dist {
        return None;
    }
    if idx + 1 < line_times.len() && cand_ms.abs_diff(line_times[idx + 1]) < dist {
        return None;
    }
    Some(best.1.clone())
}

fn extract_qrc_xml_content(raw: &str) -> Result<Option<String>, LyricError> {
    let trimmed = raw.trim_start();
    if !(trimmed.starts_with("<?xml")
        || trimmed.starts_with("<QrcInfos")
        || trimmed.starts_with("<Lyric_"))
    {
        return Ok(None);
    }
    let attr_marker = "LyricContent=";
    let Some(marker_pos) = trimmed.find(attr_marker) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let after_eq = &trimmed[marker_pos + attr_marker.len()..];
    let Some(quote) = after_eq.chars().next().filter(|c| *c == '"' || *c == '\'') else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let content_start = &after_eq[quote.len_utf8()..];
    let Some(end_pos) = content_start.find(quote) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let decoded = unescape_xml_attr(&content_start[..end_pos])?;
    if decoded.len() > MAX_RAW_LYRIC_BYTES || decoded.contains('\0') {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    Ok(Some(decoded))
}

fn unescape_xml_attr(raw: &str) -> Result<String, LyricError> {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after_amp = &rest[amp + 1..];
        let Some(semi) = after_amp.find(';') else {
            out.push('&');
            rest = after_amp;
            continue;
        };
        let entity = &after_amp[..semi];
        match entity {
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "amp" => out.push('&'),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                let code = u32::from_str_radix(&entity[2..], 16)
                    .map_err(|_| LyricError::UpstreamSchemaChanged)?;
                let ch = char::from_u32(code).ok_or(LyricError::UpstreamSchemaChanged)?;
                if ch == '\0' {
                    return Err(LyricError::UpstreamSchemaChanged);
                }
                out.push(ch);
            }
            _ if entity.starts_with('#') => {
                let code = entity[1..]
                    .parse::<u32>()
                    .map_err(|_| LyricError::UpstreamSchemaChanged)?;
                let ch = char::from_u32(code).ok_or(LyricError::UpstreamSchemaChanged)?;
                if ch == '\0' {
                    return Err(LyricError::UpstreamSchemaChanged);
                }
                out.push(ch);
            }
            _ => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after_amp[semi + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn has_qrc_line_timestamps(raw: &str) -> bool {
    raw.lines()
        .any(|line| parse_bracket_pair(line.trim_start()).is_some())
}

fn parse_bracket_pair(line: &str) -> Option<(u64, u64, &str)> {
    let after_open = line.strip_prefix('[')?;
    let close = after_open.find(']')?;
    let inside = &after_open[..close];
    let (a_str, b_str) = inside.split_once(',')?;
    if a_str.is_empty()
        || a_str.len() > 10
        || !a_str.bytes().all(|b| b.is_ascii_digit())
        || b_str.is_empty()
        || b_str.len() > 10
        || !b_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = a_str.parse::<u64>().ok()?;
    let dur = b_str.parse::<u64>().ok()?;
    if start > MAX_BILIBILI_SUBTITLE_MS || dur > MAX_BILIBILI_SUBTITLE_MS {
        return None;
    }
    Some((start, dur, &after_open[close + 1..]))
}

fn match_paren_numbers(input: &str, allow_three: bool) -> Option<(u64, u64, usize)> {
    let after_open = input.strip_prefix('(')?;
    let close = after_open.find(')')?;
    let inside = &after_open[..close];
    let mut parts = inside.split(',');
    let a_str = parts.next()?;
    let b_str = parts.next()?;
    if let Some(c_str) = parts.next() {
        if !allow_three
            || parts.next().is_some()
            || c_str.is_empty()
            || c_str.len() > 10
            || !c_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
    }
    if a_str.is_empty()
        || a_str.len() > 10
        || !a_str.bytes().all(|b| b.is_ascii_digit())
        || b_str.is_empty()
        || b_str.len() > 10
        || !b_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = a_str.parse::<u64>().ok()?;
    let dur = b_str.parse::<u64>().ok()?;
    if start > MAX_BILIBILI_SUBTITLE_MS || dur > MAX_BILIBILI_SUBTITLE_MS {
        return None;
    }
    Some((start, dur, 1 + close + 1))
}

fn finalize_words(mut words: Vec<LyricWord>) -> Option<Vec<LyricWord>> {
    while words.first().is_some_and(|w| w.text.trim().is_empty()) {
        words.remove(0);
    }
    while words.last().is_some_and(|w| w.text.trim().is_empty()) {
        words.pop();
    }
    if let Some(first) = words.first_mut() {
        let trimmed = first.text.trim_start().to_owned();
        first.text = trimmed;
    }
    if let Some(last) = words.last_mut() {
        let trimmed = last.text.trim_end().to_owned();
        last.text = trimmed;
    }
    words.retain(|w| !w.text.is_empty());
    if words.is_empty() || words.len() > MAX_WORDS_PER_LINE {
        None
    } else {
        Some(words)
    }
}

fn parse_qrc_lines(raw: &str) -> Result<BTreeMap<u64, ParsedLine>, LyricError> {
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r').trim_start();
        if line.is_empty() {
            continue;
        }
        let Some((line_start, _line_dur, body)) = parse_bracket_pair(line) else {
            continue;
        };
        let mut full_text = String::new();
        let mut words = Vec::new();
        let mut seg_start = 0usize;
        let mut idx = 0usize;
        while idx < body.len() {
            let ch = body[idx..].chars().next().unwrap();
            if ch == '(' {
                if let Some((w_start, w_dur, tag_len)) = match_paren_numbers(&body[idx..], false) {
                    let token = &body[seg_start..idx];
                    if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                        return Err(LyricError::UpstreamSchemaChanged);
                    }
                    full_text.push_str(token);
                    if !token.is_empty() {
                        words.push(LyricWord {
                            text: token.to_owned(),
                            at_ms: apply_offset(w_start, offset_ms),
                            duration_ms: w_dur,
                        });
                    }
                    idx += tag_len;
                    seg_start = idx;
                    continue;
                }
            }
            idx += ch.len_utf8();
        }
        if seg_start < body.len() {
            let tail = &body[seg_start..];
            if tail.contains(['\r', '\n', '\0']) {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            full_text.push_str(tail);
        }
        let clean = full_text.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.len() > MAX_LINE_BYTES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let adjusted_line = apply_offset(line_start, offset_ms);
        result.entry(adjusted_line).or_insert_with(|| ParsedLine {
            original: clean.to_owned(),
            words: finalize_words(words),
        });
        if result.len() > MAX_TIMED_LINES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(result)
}

fn parse_yrc(raw: &str) -> Result<BTreeMap<u64, ParsedLine>, LyricError> {
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('{') {
            if let Ok(val) = serde_json::from_str::<Value>(line) {
                if let (Some(t), Some(arr)) = (
                    val.get("t").and_then(Value::as_u64),
                    val.get("c").and_then(Value::as_array),
                ) {
                    if t <= MAX_BILIBILI_SUBTITLE_MS {
                        let joined: String = arr
                            .iter()
                            .filter_map(|item| item.get("tx").and_then(Value::as_str))
                            .collect();
                        let clean = joined.trim();
                        if !clean.is_empty()
                            && clean.len() <= MAX_LINE_BYTES
                            && !clean.contains(['\r', '\n', '\0'])
                        {
                            result
                                .entry(apply_offset(t, offset_ms))
                                .or_insert_with(|| ParsedLine {
                                    original: clean.to_owned(),
                                    words: None,
                                });
                        }
                    }
                }
            }
            continue;
        }
        let Some((line_start, _line_dur, body)) = parse_bracket_pair(line) else {
            continue;
        };
        let mut full_text = String::new();
        let mut words = Vec::new();
        let mut idx = 0usize;
        let mut current_timing: Option<(u64, u64)> = None;
        let mut seg_start = 0usize;
        while idx < body.len() {
            let ch = body[idx..].chars().next().unwrap();
            if ch == '(' {
                if let Some((w_start, w_dur, tag_len)) = match_paren_numbers(&body[idx..], true) {
                    let token = &body[seg_start..idx];
                    if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                        return Err(LyricError::UpstreamSchemaChanged);
                    }
                    full_text.push_str(token);
                    if let Some((prev_start, prev_dur)) = current_timing {
                        if !token.is_empty() {
                            words.push(LyricWord {
                                text: token.to_owned(),
                                at_ms: apply_offset(prev_start, offset_ms),
                                duration_ms: prev_dur,
                            });
                        }
                    }
                    current_timing = Some((w_start, w_dur));
                    idx += tag_len;
                    seg_start = idx;
                    continue;
                }
            }
            idx += ch.len_utf8();
        }
        if seg_start < body.len() {
            let token = &body[seg_start..];
            if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            full_text.push_str(token);
            if let Some((prev_start, prev_dur)) = current_timing {
                if !token.is_empty() {
                    words.push(LyricWord {
                        text: token.to_owned(),
                        at_ms: apply_offset(prev_start, offset_ms),
                        duration_ms: prev_dur,
                    });
                }
            }
        }
        let clean = full_text.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.len() > MAX_LINE_BYTES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let adjusted_line = apply_offset(line_start, offset_ms);
        result.entry(adjusted_line).or_insert_with(|| ParsedLine {
            original: clean.to_owned(),
            words: finalize_words(words),
        });
        if result.len() > MAX_TIMED_LINES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(result)
}

fn parse_lrc(raw: &str) -> Result<BTreeMap<u64, String>, LyricError> {
    if raw.is_empty() {
        return Ok(BTreeMap::new());
    }
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        let (timestamps, text) = parse_line(line)?;
        if timestamps.is_empty() {
            continue;
        }
        let text = text.trim();
        if text.is_empty() || text.len() > MAX_LINE_BYTES || text.contains(['\r', '\n', '\0']) {
            if text.is_empty() {
                continue;
            }
            return Err(LyricError::UpstreamSchemaChanged);
        }
        for timestamp in timestamps {
            let adjusted = apply_offset(timestamp, offset_ms);
            result.entry(adjusted).or_insert_with(|| text.to_owned());
            if result.len() > MAX_TIMED_LINES {
                return Err(LyricError::UpstreamSchemaChanged);
            }
        }
    }
    Ok(result)
}

fn parse_offset(raw: &str) -> Result<i64, LyricError> {
    let mut offset = 0_i64;
    for line in raw.lines() {
        let trimmed = line.trim();
        let Some(value) = trimmed
            .strip_prefix("[offset:")
            .and_then(|value| value.strip_suffix(']'))
        else {
            continue;
        };
        offset = value
            .parse::<i64>()
            .map_err(|_| LyricError::UpstreamSchemaChanged)?;
        if !(-3_600_000..=3_600_000).contains(&offset) {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(offset)
}

fn parse_line(line: &str) -> Result<(Vec<u64>, &str), LyricError> {
    let mut remaining = line;
    let mut timestamps = Vec::new();
    while let Some(after_open) = remaining.strip_prefix('[') {
        let Some(close) = after_open.find(']') else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        let tag = &after_open[..close];
        let Some(timestamp) = parse_timestamp(tag)? else {
            break;
        };
        timestamps.push(timestamp);
        remaining = &after_open[close + 1..];
    }
    Ok((timestamps, remaining))
}

fn parse_timestamp(value: &str) -> Result<Option<u64>, LyricError> {
    let Some((minutes, seconds)) = value.split_once(':') else {
        return Ok(None);
    };
    if minutes.is_empty() || !minutes.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(None);
    }
    let minutes = minutes
        .parse::<u64>()
        .map_err(|_| LyricError::UpstreamSchemaChanged)?;
    if minutes > 9_999 {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let (whole_seconds, fraction) = seconds.split_once('.').unwrap_or((seconds, ""));
    if whole_seconds.is_empty()
        || whole_seconds.len() > 2
        || !whole_seconds.bytes().all(|byte| byte.is_ascii_digit())
        || fraction.len() > 3
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let whole_seconds = whole_seconds
        .parse::<u64>()
        .map_err(|_| LyricError::UpstreamSchemaChanged)?;
    if whole_seconds >= 60 {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let fraction_ms = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().unwrap_or_default() * 100,
        2 => fraction.parse::<u64>().unwrap_or_default() * 10,
        3 => fraction.parse::<u64>().unwrap_or_default(),
        _ => unreachable!(),
    };
    let timestamp = minutes
        .checked_mul(60_000)
        .and_then(|value| value.checked_add(whole_seconds * 1_000))
        .and_then(|value| value.checked_add(fraction_ms))
        .ok_or(LyricError::UpstreamSchemaChanged)?;
    Ok(Some(timestamp))
}

fn apply_offset(timestamp: u64, offset_ms: i64) -> u64 {
    if offset_ms >= 0 {
        timestamp.saturating_add(offset_ms as u64)
    } else {
        timestamp.saturating_sub(offset_ms.unsigned_abs())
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
    fn current_track_cache_reuses_results_and_evicts_as_a_single_slot() {
        let provider = SequencedProvider::new(vec![
            Ok(lyric_reply("one", "第一首")),
            Ok(lyric_reply("two", "第二首")),
            Ok(lyric_reply("one", "第一首再次请求")),
        ]);
        let service = LyricService::new(provider.clone());

        let first = service.timeline("one", 1).expect("first timeline");
        let cached = service.timeline("one", 2).expect("cached timeline");
        let second = service.timeline("two", 3).expect("second timeline");
        let evicted = service.timeline("one", 4).expect("evicted timeline");

        assert_eq!(provider.requests.load(Ordering::SeqCst), 3);
        assert_eq!(first.lines[0].original, "第一首");
        assert_eq!(cached.generation, 2);
        assert_eq!(cached.lines, first.lines);
        assert_eq!(second.lines[0].original, "第二首");
        assert_eq!(evicted.lines[0].original, "第一首再次请求");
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
}
