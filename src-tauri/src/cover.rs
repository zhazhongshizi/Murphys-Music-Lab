use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, Weak},
    time::{Duration, SystemTime},
};

use reqwest::blocking::Client;
use serde::Serialize;
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::network_policy::{DnsResolver, RemoteUrlPurpose, SystemDnsResolver, TrustedRemoteUrl};
use crate::media_budget::{MediaBudget, Traffic, BURST};

pub const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;
const MAX_CACHE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CACHE_FILES: usize = 256;
const MAX_REDIRECTS: usize = 3;
const CACHE_EXTENSION: &str = "cover";
const ALBUM_COVER_URL_PREFIX: &str = "https://y.gtimg.cn/music/photo_new/T002R300x300M000";
const ARTIST_COVER_URL_PREFIX: &str = "https://y.gtimg.cn/music/photo_new/T001R300x300M000";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CoverKind {
    Album,
    Artist,
    Playlist,
    Bilibili,
    Netease,
}

impl CoverKind {
    const fn cache_namespace(self) -> &'static str {
        match self {
            Self::Album => "album",
            Self::Artist => "artist",
            Self::Playlist => "playlist",
            Self::Bilibili => "bilibili",
            Self::Netease => "netease",
        }
    }

    const fn url_prefix(self) -> &'static str {
        match self {
            Self::Album => ALBUM_COVER_URL_PREFIX,
            Self::Artist => ARTIST_COVER_URL_PREFIX,
            Self::Playlist | Self::Bilibili | Self::Netease => "",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverError {
    InvalidKey,
    UnsafeUrl,
    NetworkUnavailable,
    RedirectRejected,
    CoverUnavailable,
    UnsupportedImage,
    ImageTooLarge,
    CacheUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverPayload {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct CoverResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub location: Option<String>,
    pub body: Vec<u8>,
}

pub trait CoverTransport: Send + Sync {
    fn limited(&self) -> bool { false }
    fn fetch_netease(&self, url: &Url, allowed: &dyn Fn() -> bool, _thumbnail: bool) -> Result<CoverResponse, CoverError> {
        self.fetch_while(url, allowed)
    }
    fn fetch(&self, url: &Url) -> Result<CoverResponse, CoverError>;
    fn fetch_while(&self, url: &Url, allowed: &dyn Fn() -> bool) -> Result<CoverResponse, CoverError> {
        if !allowed() { return Err(CoverError::CoverUnavailable); }
        self.fetch(url)
    }
    fn fetch_preload(&self, url: &Url, allowed: &dyn Fn() -> bool) -> Result<CoverResponse, CoverError> {
        self.fetch_while(url, allowed)
    }
}

struct ReqwestCoverTransport {
    client: Client,
    budget: Arc<MediaBudget>,
    active: Mutex<()>,
    preload: Mutex<()>,
    netease_large: Mutex<()>,
    netease_list: [Mutex<()>; 3],
    next_list: std::sync::atomic::AtomicUsize,
}

impl ReqwestCoverTransport {
    fn new(budget: Arc<MediaBudget>) -> Result<Self, CoverError> {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(65))
            .build()
            .map(|client| Self { client, budget, active: Mutex::new(()), preload: Mutex::new(()),
                netease_large: Mutex::new(()), netease_list: Default::default(), next_list: Default::default() })
            .map_err(|_| CoverError::NetworkUnavailable)
    }
}

impl CoverTransport for ReqwestCoverTransport {
    fn limited(&self) -> bool { self.budget.is_limited() }

    fn fetch_netease(&self, url: &Url, allowed: &dyn Fn() -> bool, thumbnail: bool) -> Result<CoverResponse, CoverError> {
        self.download(url, allowed, self.netease_lane(thumbnail))
    }

    fn fetch(&self, url: &Url) -> Result<CoverResponse, CoverError> {
        self.fetch_while(url, &|| true)
    }

    fn fetch_while(&self, url: &Url, allowed: &dyn Fn() -> bool) -> Result<CoverResponse, CoverError> {
        self.download(url, allowed, &self.active)
    }

    fn fetch_preload(&self, url: &Url, allowed: &dyn Fn() -> bool) -> Result<CoverResponse, CoverError> {
        // Preserve single-transfer pacing when the shared game budget is active.
        let lane = if self.budget.is_limited() { &self.active } else { &self.preload };
        self.download(url, allowed, lane)
    }
}

impl ReqwestCoverTransport {
    fn netease_lane(&self, thumbnail: bool) -> &Mutex<()> {
        if self.limited() {
            &self.active
        } else if thumbnail {
            let index = self.next_list.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            &self.netease_list[index % self.netease_list.len()]
        } else {
            &self.netease_large
        }
    }

    fn download(&self, url: &Url, allowed: &dyn Fn() -> bool, lane: &Mutex<()>) -> Result<CoverResponse, CoverError> {
        let _active = lane.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        // A request queued before game mode was enabled must rejoin its shared lane.
        if !std::ptr::eq(lane, &self.active) && !std::ptr::eq(lane, &self.preload) && self.limited() {
            drop(_active);
            return self.fetch_while(url, allowed);
        }
        if !self.budget.reserve_blocking(BURST, allowed) { return Err(CoverError::CoverUnavailable); }
        let mut response = self
            .client
            .get(url.clone())
            .header(reqwest::header::ACCEPT, "image/jpeg,image/png,image/webp")
            .send()
            .map_err(|_| CoverError::NetworkUnavailable)?;
        let status = response.status().as_u16();
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);

        if (300..400).contains(&status) {
            return Ok(CoverResponse {
                status,
                content_type,
                location,
                body: Vec::new(),
            });
        }

        if response
            .content_length()
            .is_some_and(|length| length > MAX_COVER_BYTES as u64)
        {
            return Err(CoverError::ImageTooLarge);
        }

        let mut body = Vec::new();
        let mut buffer = [0; BURST];
        let length = response.content_length();
        loop {
            let count = response.read(&mut buffer).map_err(|_| CoverError::NetworkUnavailable)?;
            self.budget.record(Traffic::Cover, count);
            if body.len() + count > MAX_COVER_BYTES { return Err(CoverError::ImageTooLarge); }
            body.extend_from_slice(&buffer[..count]);
            if count == 0 || length == Some(body.len() as u64) { break; }
            if !self.budget.reserve_blocking(BURST, allowed) { return Err(CoverError::CoverUnavailable); }
        }

        Ok(CoverResponse {
            status,
            content_type,
            location,
            body,
        })
    }
}

type BilibiliCoverLookup = dyn Fn(&str, bool) -> Result<String, CoverError> + Send + Sync;
type CoverFlight = (Mutex<Option<Result<CoverPayload, CoverError>>>, Condvar);

pub struct CoverService {
    playlist_urls: Mutex<hashlink::LinkedHashMap<String, String>>,
    cache_root: PathBuf,
    files: Mutex<Option<HashMap<PathBuf, (u64, SystemTime)>>>,
    resolver: Arc<dyn DnsResolver>,
    transport: Arc<dyn CoverTransport>,
    bilibili_lookup: Mutex<Option<Arc<BilibiliCoverLookup>>>,
    pending: Mutex<HashMap<(CoverKind, String), Weak<CoverFlight>>>,
}

impl CoverService {
    pub fn new(cache_root: PathBuf) -> Result<Self, CoverError> {
        let budget = Arc::new(MediaBudget::default());
        Self::with_budget(cache_root, budget)
    }

    pub(crate) fn with_budget(cache_root: PathBuf, budget: Arc<MediaBudget>) -> Result<Self, CoverError> {
        let transport = Arc::new(ReqwestCoverTransport::new(budget)?);
        Self::with_parts(cache_root, Arc::new(SystemDnsResolver), transport)
    }

    pub fn with_parts(
        cache_root: PathBuf,
        resolver: Arc<dyn DnsResolver>,
        transport: Arc<dyn CoverTransport>,
    ) -> Result<Self, CoverError> {
        fs::create_dir_all(&cache_root).map_err(|_| CoverError::CacheUnavailable)?;
        if !cache_root.is_dir() {
            return Err(CoverError::CacheUnavailable);
        }
        Ok(Self {
            playlist_urls: Mutex::new(hashlink::LinkedHashMap::new()),
            cache_root,
            files: Mutex::default(),
            resolver,
            transport,
            bilibili_lookup: Mutex::new(None),
            pending: Mutex::default(),
        })
    }

    pub fn get(&self, raw_key: &str) -> Result<CoverPayload, CoverError> {
        self.get_with_policy(raw_key, &|| true, false)
    }

    pub(crate) fn preload_while(&self, raw_key: &str, allowed: &dyn Fn() -> bool) -> Result<CoverPayload, CoverError> {
        self.get_with_policy(raw_key, allowed, true)
    }

    fn get_with_policy(&self, raw_key: &str, allowed: &dyn Fn() -> bool, speculative: bool) -> Result<CoverPayload, CoverError> {
        if let Some(bvid) = raw_key.strip_prefix("bili_") {
            return self.get_bilibili_while(raw_key, allowed, speculative, || {
                let lookup = self.bilibili_lookup.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone().ok_or(CoverError::CoverUnavailable)?;
                lookup(bvid, speculative)
            });
        }
        if raw_key.starts_with("ne_") {
            return self.get_with_source(CoverKind::Netease, raw_key, allowed, speculative, || self.trusted_url(CoverKind::Netease, raw_key));
        }
        self.get_with_source(CoverKind::Album, raw_key, allowed, speculative, || self.trusted_url(CoverKind::Album, raw_key))
    }

    pub(crate) fn set_bilibili_lookup(&self, lookup: impl Fn(&str, bool) -> Result<String, CoverError> + Send + Sync + 'static) {
        *self.bilibili_lookup.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::new(lookup));
    }

    pub fn get_artist(&self, raw_key: &str) -> Result<CoverPayload, CoverError> {
        if raw_key.starts_with("ne_") {
            return self.get_with_kind(CoverKind::Netease, raw_key);
        }
        self.get_with_kind(CoverKind::Artist, raw_key)
    }

    /// Only catalog and library responses can register URLs. IPC accepts an opaque digest.
    pub fn register_playlist(&self, url: &str) -> Option<String> {
        self.register_list_image("pl", url)
    }

    pub fn register_folder(&self, url: &str) -> Option<String> {
        self.register_list_image("bf", url)
    }

    fn register_list_image(&self, prefix: &str, url: &str) -> Option<String> {
        let parsed = Url::parse(url).ok()?;
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return None;
        }
        let key = format!("{prefix}_{:x}", Sha256::digest(url.as_bytes()));
        let mut urls = self
            .playlist_urls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if urls.len() >= 2048 && !urls.contains_key(&key) {
            urls.pop_front();
        }
        urls.insert(key.clone(), url.to_owned());
        Some(key)
    }

    /// Registers a NetEase album image URL; only *.music.126.net over https is accepted.
    pub fn register_netease(&self, url: &str) -> Option<String> {
        let parsed = Url::parse(url).ok()?;
        let host = parsed.host_str()?;
        if parsed.scheme() != "https" || !host.ends_with(".music.126.net") {
            return None;
        }
        let key = format!("ne_{:x}", Sha256::digest(url.as_bytes()));
        let mut urls = self.playlist_urls.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if urls.len() >= 2048 && !urls.contains_key(&key) {
            urls.pop_front();
        }
        urls.insert(key.clone(), url.to_owned());
        Some(key)
    }

    pub fn get_playlist(&self, raw_key: &str) -> Result<CoverPayload, CoverError> {
        if raw_key.starts_with("ne_") {
            return self.get_with_kind(CoverKind::Netease, raw_key);
        }
        if raw_key.starts_with("bf_") {
            return self.get_bilibili_while(raw_key, &|| true, false, || {
                self.playlist_urls.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
                    .to_back(raw_key).cloned().ok_or(CoverError::CoverUnavailable)
            });
        }
        self.get_with_kind(CoverKind::Playlist, raw_key)
    }

    #[cfg(test)]
    fn get_bilibili(&self, raw_key: &str, resolve: impl FnOnce() -> Result<String, CoverError>) -> Result<CoverPayload, CoverError> {
        self.get_bilibili_while(raw_key, &|| true, false, resolve)
    }

    fn get_bilibili_while(&self, raw_key: &str, allowed: &dyn Fn() -> bool, speculative: bool, resolve: impl FnOnce() -> Result<String, CoverError>) -> Result<CoverPayload, CoverError> {
        self.get_with_source(CoverKind::Bilibili, raw_key, allowed, speculative, || {
            let value = resolve()?;
            let url = Url::parse(&value).map_err(|_| CoverError::UnsafeUrl)?;
            if !matches!(url.host_str(), Some("i0.hdslb.com" | "i1.hdslb.com" | "i2.hdslb.com")) {
                return Err(CoverError::UnsafeUrl);
            }
            TrustedRemoteUrl::validate(&value, RemoteUrlPurpose::Cover, self.resolver.as_ref()).map_err(|_| CoverError::UnsafeUrl)
        })
    }

    fn get_with_kind(&self, kind: CoverKind, raw_key: &str) -> Result<CoverPayload, CoverError> {
        self.get_with_source(kind, raw_key, &|| true, false, || self.trusted_url(kind, raw_key))
    }

    fn get_with_source(&self, kind: CoverKind, raw_key: &str, allowed: &dyn Fn() -> bool, speculative: bool, source: impl FnOnce() -> Result<TrustedRemoteUrl, CoverError>) -> Result<CoverPayload, CoverError> {
        let key = validate_cache_key(raw_key)?;
        let (flight, owner) = {
            let mut pending = self.pending.lock().unwrap();
            pending.retain(|_, flight| flight.strong_count() > 0);
            let index = (kind, key.to_owned());
            if let Some(flight) = pending.get(&index).and_then(Weak::upgrade) {
                (flight, false)
            } else {
                let flight = Arc::new((Mutex::new(None), Condvar::new()));
                pending.insert(index, Arc::downgrade(&flight));
                (flight, true)
            }
        };
        if !owner {
            let result = flight.0.lock().unwrap();
            return flight.1.wait_while(result, |result| result.is_none()).unwrap().as_ref().unwrap().clone();
        }
        let result = self.lookup(kind, key, &|| allowed() || Arc::strong_count(&flight) > 1, speculative, source);
        *flight.0.lock().unwrap() = Some(result.clone());
        flight.1.notify_all();
        result
    }

    fn read_cached_entry(&self, kind: CoverKind, key: &str) -> Result<Option<CoverPayload>, CoverError> {
        let cache_path = self.cache_path(kind, key);
        if cache_path.is_file() {
            match read_cached(&cache_path) {
                Ok(payload) => {
                    let now = SystemTime::now();
                    if let Some(index) = self.files.lock().unwrap().as_mut() {
                        index.insert(cache_path.clone(), (payload.bytes.len() as u64, now));
                    }
                    touch(&cache_path);
                    return Ok(Some(payload));
                }
                Err(CoverError::UnsupportedImage | CoverError::ImageTooLarge) => {
                    let _ = fs::remove_file(&cache_path);
                }
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }

    fn lookup(&self, kind: CoverKind, key: &str, allowed: &dyn Fn() -> bool, speculative: bool, source: impl FnOnce() -> Result<TrustedRemoteUrl, CoverError>) -> Result<CoverPayload, CoverError> {
        if let Some(payload) = self.read_cached_entry(kind, key)? { return Ok(payload); }

        if !allowed() { return Err(CoverError::CoverUnavailable); }
        let mut target = match source() {
            Ok(target) => target,
            Err(CoverError::CoverUnavailable) if kind == CoverKind::Netease && key.ends_with("_300") => {
                // A bookmark may retain only the original digest after a restart.
                // Reuse validated disk data only; never relabel it as a thumbnail
                // or fetch an unregistered URL.
                let original = key.strip_suffix("_300").expect("thumbnail suffix");
                return self.read_cached_entry(kind, original)?.ok_or(CoverError::CoverUnavailable);
            }
            Err(error) => return Err(error),
        };
        let mut retried = false;
        for redirect_count in 0..=MAX_REDIRECTS {
            let url = target.expose_to_trusted_backend();
            let response = if kind == CoverKind::Netease && !speculative {
                let thumbnail = key.ends_with("_300");
                let first = self.transport.fetch_netease(url, allowed, thumbnail);
                let transient = matches!(&first, Err(CoverError::NetworkUnavailable))
                    || matches!(&first, Ok(r) if matches!(r.status, 502..=504));
                if transient && !retried && !self.transport.limited() && allowed() {
                    retried = true;
                    std::thread::sleep(Duration::from_millis(200));
                    if self.transport.limited() || !allowed() { return first.and(Err(CoverError::CoverUnavailable)); }
                    // Recheck after any lane/budget wait as well as before
                    // entering the transport: game mode must not dispatch retries.
                    self.transport.fetch_netease(url, &|| allowed() && !self.transport.limited(), thumbnail)?
                } else { first? }
            } else if speculative {
                self.transport.fetch_preload(url, allowed)?
            } else {
                self.transport.fetch_while(url, allowed)?
            };
            if (200..300).contains(&response.status) {
                let declared = response.content_type.as_deref().map(|value| (kind, value));
                let payload = validate_image(declared, response.body)?;
                if allowed() { let _ = self.write_cached(kind, key, &payload); }
                return Ok(payload);
            }
            if (300..400).contains(&response.status) {
                if redirect_count == MAX_REDIRECTS {
                    return Err(CoverError::RedirectRejected);
                }
                let location = response.location.ok_or(CoverError::RedirectRejected)?;
                let next = target
                    .expose_to_trusted_backend()
                    .join(&location)
                    .map_err(|_| CoverError::RedirectRejected)?;
                if kind == CoverKind::Bilibili && !matches!(next.host_str(), Some("i0.hdslb.com" | "i1.hdslb.com" | "i2.hdslb.com")) {
                    return Err(CoverError::RedirectRejected);
                }
                target = TrustedRemoteUrl::validate(
                    next.as_str(),
                    RemoteUrlPurpose::Cover,
                    self.resolver.as_ref(),
                )
                .map_err(|_| CoverError::RedirectRejected)?;
                continue;
            }
            return Err(CoverError::CoverUnavailable);
        }
        Err(CoverError::RedirectRejected)
    }

    pub fn clear(&self) -> Result<(), CoverError> {
        let mut files = self.files.lock().unwrap();
        *files = None;
        let entries = match fs::read_dir(&self.cache_root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(CoverError::CacheUnavailable),
        };
        for entry in entries {
            let entry = entry.map_err(|_| CoverError::CacheUnavailable)?;
            let path = entry.path();
            if path.is_file()
                && path.extension().and_then(|value| value.to_str()) == Some(CACHE_EXTENSION)
            {
                fs::remove_file(path).map_err(|_| CoverError::CacheUnavailable)?;
            }
        }
        Ok(())
    }

    fn trusted_url(&self, kind: CoverKind, key: &str) -> Result<TrustedRemoteUrl, CoverError> {
        let value = if matches!(kind, CoverKind::Playlist | CoverKind::Netease) {
            let lookup_key = if kind == CoverKind::Netease { key.strip_suffix("_300").unwrap_or(key) } else { key };
            let original = self.playlist_urls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .to_back(lookup_key)
                .cloned()
                .ok_or(CoverError::CoverUnavailable)?;
            if kind == CoverKind::Netease {
                let mut url = Url::parse(&original).map_err(|_| CoverError::UnsafeUrl)?;
                let size = if lookup_key != key { "300y300" } else { "800y800" };
                // Leave opaque/signed queries intact.
                if url.query_pairs().all(|(name, _)| name == "param") {
                    url.query_pairs_mut().clear().append_pair("param", size);
                }
                url.to_string()
            } else { original }
        } else {
            format!("{}{key}.jpg", kind.url_prefix())
        };
        TrustedRemoteUrl::validate(&value, RemoteUrlPurpose::Cover, self.resolver.as_ref())
            .map_err(|_| CoverError::UnsafeUrl)
    }

    fn cache_path(&self, kind: CoverKind, key: &str) -> PathBuf {
        let mut digest = Sha256::new();
        digest.update(kind.cache_namespace().as_bytes());
        digest.update(b":");
        digest.update(key.as_bytes());
        let name = digest
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        self.cache_root.join(format!("{name}.{CACHE_EXTENSION}"))
    }

    fn write_cached(
        &self,
        kind: CoverKind,
        key: &str,
        payload: &CoverPayload,
    ) -> Result<(), CoverError> {
        let destination = self.cache_path(kind, key);
        let temporary = self.cache_root.join(format!(
            ".{}.{}.tmp",
            destination
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("cover"),
            Uuid::new_v4()
        ));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)
                .map_err(|_| CoverError::CacheUnavailable)?;
            file.write_all(&payload.bytes)
                .map_err(|_| CoverError::CacheUnavailable)?;
            drop(file);
            let mut files = self.files.lock().unwrap();
            if destination.exists() {
                fs::remove_file(&destination).map_err(|_| CoverError::CacheUnavailable)?;
            }
            fs::rename(&temporary, &destination).map_err(|_| CoverError::CacheUnavailable)?;
            if files.is_none() {
                *files = self.scan_files();
            }
            if let Some(index) = files.as_mut() {
                index.insert(destination, (payload.bytes.len() as u64, SystemTime::now()));
                let mut total = index.values().map(|v| v.0).sum::<u64>();
                while total > MAX_CACHE_BYTES || index.len() > MAX_CACHE_FILES {
                    let Some((path, &(size, _))) = index.iter().min_by_key(|(_, v)| v.1) else { break };
                    let path = path.clone();
                    if fs::remove_file(&path).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) {
                        *files = None;
                        break;
                    }
                    index.remove(&path);
                    total -= size;
                }
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    fn scan_files(&self) -> Option<HashMap<PathBuf, (u64, SystemTime)>> {
        let entries = fs::read_dir(&self.cache_root).ok()?;
        let mut index = HashMap::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|v| v.to_str()) != Some(CACHE_EXTENSION) { continue; }
            let Ok(metadata) = entry.metadata() else { continue };
            if metadata.is_file() {
                index.insert(path, (metadata.len(), metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
            }
        }
        Some(index)
    }
}

fn validate_cache_key(value: &str) -> Result<&str, CoverError> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(CoverError::InvalidKey);
    }
    Ok(value)
}

fn read_cached(path: &Path) -> Result<CoverPayload, CoverError> {
    let bytes = fs::read(path).map_err(|_| CoverError::CacheUnavailable)?;
    validate_image(None, bytes)
}

fn validate_image(declared: Option<(CoverKind, &str)>, bytes: Vec<u8>) -> Result<CoverPayload, CoverError> {
    if bytes.len() > MAX_COVER_BYTES {
        return Err(CoverError::ImageTooLarge);
    }
    let mime_type = if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return Err(CoverError::UnsupportedImage);
    };
    if let Some((kind, content_type)) = declared {
        let normalized = content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        // NetEase sometimes serves PNG bytes with a JPEG header, even for thumbnails.
        let matches = normalized == mime_type
            || (mime_type == "image/jpeg" && normalized == "image/jpg")
            || (kind == CoverKind::Netease
                && mime_type == "image/png"
                && matches!(normalized.as_str(), "image/jpg" | "image/jpeg"));
        if !matches {
            return Err(CoverError::UnsupportedImage);
        }
    }
    Ok(CoverPayload {
        mime_type: mime_type.to_owned(),
        bytes,
    })
}

fn touch(path: &Path) {
    if fs::metadata(path).and_then(|m| m.modified()).ok()
        .and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(60)) {
        return;
    }
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr},
        sync::{Arc, Mutex},
    };

    use super::*;

    struct PublicResolver;

    impl DnsResolver for PublicResolver {
        fn resolve(
            &self,
            _host: &str,
            _port: u16,
        ) -> Result<Vec<IpAddr>, crate::network_policy::RemoteUrlError> {
            Ok(vec![IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))])
        }
    }

    struct FakeTransport {
        responses: Mutex<Vec<CoverResponse>>,
        calls: Mutex<Vec<String>>,
        limited: bool,
    }

    impl FakeTransport {
        fn new(responses: Vec<CoverResponse>) -> Self {
            Self {
                responses: Mutex::new(responses),
                calls: Mutex::new(Vec::new()),
                limited: false,
            }
        }
    }

    impl CoverTransport for FakeTransport {
        fn limited(&self) -> bool { self.limited }

        fn fetch(&self, url: &Url) -> Result<CoverResponse, CoverError> {
            self.calls.lock().expect("calls").push(url.to_string());
            self.responses
                .lock()
                .expect("responses")
                .pop()
                .ok_or(CoverError::NetworkUnavailable)
        }
    }

    fn root(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("qqmusic-cover-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("cover root");
        path
    }

    fn jpeg_response() -> CoverResponse {
        CoverResponse {
            status: 200,
            content_type: Some("image/jpeg".to_owned()),
            location: None,
            body: vec![0xff, 0xd8, 0xff, 0xd9],
        }
    }

    #[test]
    fn validates_key_downloads_and_reuses_cached_image() {
        let root = root("cache");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service =
            CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone())
                .expect("service");
        let first = service.get("album-mid-1").expect("first cover");
        let path = service.cache_path(CoverKind::Album, "album-mid-1");
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let second = service.get("album-mid-1").expect("cached cover");
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
        assert_eq!(first, second);
        assert_eq!(transport.calls.lock().expect("calls").len(), 1);
        assert!(fs::read_dir(&root).expect("cache entries").count() >= 1);
        assert_eq!(service.get("bad/key"), Err(CoverError::InvalidKey));
        service.clear().expect("clear cache");
        assert_eq!(fs::read_dir(&root).expect("cache entries").count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn cache_index_tracks_insertions_eviction_and_clear() {
        let root = root("index");
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver),
            Arc::new(FakeTransport::new(vec![]))).unwrap();
        let payload = validate_image(None, jpeg_response().body).unwrap();
        for i in 0..=MAX_CACHE_FILES {
            service.write_cached(CoverKind::Album, &format!("a{i}"), &payload).unwrap();
        }
        assert_eq!(fs::read_dir(&root).unwrap().count(), MAX_CACHE_FILES);
        assert_eq!(service.files.lock().unwrap().as_ref().unwrap().len(), MAX_CACHE_FILES);
        service.clear().unwrap();
        assert!(service.files.lock().unwrap().is_none());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn bilibili_video_cover_survives_restart_without_metadata_or_login() {
        let root = root("bilibili");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let key = "bili_BV17x411w7KC";
        service.set_bilibili_lookup(|bvid, _| {
            assert_eq!(bvid, "BV17x411w7KC");
            Ok("https://i0.hdslb.com/bfs/archive/fixture.jpg".into())
        });
        let first = service.get(key).unwrap();
        let reopened = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        assert_eq!(reopened.get(key).unwrap(), first);
        assert_eq!(transport.calls.lock().unwrap().len(), 1);
        assert_eq!(service.get_bilibili("bili_other", || Ok("https://y.gtimg.cn/not-a-bili-cover.jpg".into())), Err(CoverError::UnsafeUrl));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn bilibili_cover_redirect_stays_on_image_hosts() {
        let root = root("bilibili-redirect");
        let transport = Arc::new(FakeTransport::new(vec![CoverResponse {
            status: 302, content_type: None, location: Some("https://y.gtimg.cn/other.jpg".into()), body: vec![],
        }]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        service.set_bilibili_lookup(|_, _| Ok("https://i0.hdslb.com/bfs/archive/fixture.jpg".into()));
        assert_eq!(service.get("bili_BV17x411w7KC"), Err(CoverError::RedirectRejected));
        assert_eq!(transport.calls.lock().unwrap().len(), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn folder_covers_keep_bilibili_host_checks() {
        let root = root("bili-folder");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport).unwrap();
        let key = service.register_folder("https://i0.hdslb.com/bfs/archive/folder.jpg").unwrap();
        assert!(key.starts_with("bf_") && service.get_playlist(&key).is_ok());
        let invalid = service.register_folder("https://y.gtimg.cn/folder.jpg").unwrap();
        assert_eq!(service.get_playlist(&invalid), Err(CoverError::UnsafeUrl));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn playlist_cover_uses_registered_digest_and_reuses_cache() {
        let root = root("playlist-kind");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service =
            CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone())
                .unwrap();
        let url = "https://qpic.y.qq.com/music_cover/fixture/300";
        let key = service.register_playlist(url).unwrap();
        assert!(!key.contains("http"));
        assert_eq!(
            service.get_playlist("unknown"),
            Err(CoverError::CoverUnavailable)
        );
        assert_eq!(
            service.get_playlist(&key).unwrap(),
            service.get_playlist(&key).unwrap()
        );
        assert_eq!(*transport.calls.lock().unwrap(), vec![url.to_owned()]);
        assert!(service
            .register_playlist("http://qpic.y.qq.com/cover")
            .is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_cover_registers_only_music_126_net_and_fetches_through_get() {
        let root = root("netease-kind");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service =
            CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone())
                .unwrap();
        let url = "https://p1.music.126.net/fixture/300.jpg";
        let key = service.register_netease(url).unwrap();
        assert!(key.starts_with("ne_"));
        assert!(service.get(&key).is_ok());
        assert!(service.get_artist(&key).is_ok());
        assert!(service.get_playlist(&key).is_ok());
        assert_eq!(*transport.calls.lock().unwrap(), vec![format!("{url}?param=800y800")]);
        assert!(service.register_netease("https://evil.example/a.jpg").is_none());
        assert!(service.register_netease("http://p1.music.126.net/a.jpg").is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn only_netease_accepts_png_mislabeled_as_jpeg_and_caches_as_png() {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let bytes = png.into_inner();
        let root = root("netease-png");
        let transport = Arc::new(FakeTransport::new(
            ["image/jpeg", "image/jpg"].into_iter().map(|header| CoverResponse {
                content_type: Some(header.to_owned()),
                body: bytes.clone(),
                ..jpeg_response()
            }).collect(),
        ));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let key = service.register_netease("https://p4.music.126.net/test.jpg").unwrap();
        for variant in [format!("{key}_300"), key] {
            let payload = service.get(&variant).unwrap();
            assert_eq!(payload.mime_type, "image/png");
            assert_eq!(payload.bytes, bytes);
            assert_eq!(service.get(&variant).unwrap(), payload);
        }
        assert_eq!(transport.calls.lock().unwrap().len(), 2);
        for kind in [CoverKind::Album, CoverKind::Artist, CoverKind::Playlist, CoverKind::Bilibili] {
            for header in ["image/jpg", "image/jpeg"] {
                assert_eq!(validate_image(Some((kind, header)), bytes.clone()), Err(CoverError::UnsupportedImage));
            }
        }
        let ne = CoverKind::Netease;
        assert_eq!(validate_image(Some((ne, "text/html")), bytes.clone()), Err(CoverError::UnsupportedImage));
        assert_eq!(validate_image(Some((ne, "image/jpg")), b"not an image".to_vec()), Err(CoverError::UnsupportedImage));
        let mut oversized = bytes;
        oversized.resize(MAX_COVER_BYTES + 1, 0);
        assert_eq!(validate_image(Some((ne, "image/jpg")), oversized), Err(CoverError::ImageTooLarge));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_thumbnail_has_separate_cache_and_retries_only_transient_errors() {
        let root = root("ne-thumbnail");
        let transport = Arc::new(FakeTransport::new(vec![
            CoverResponse { status: 403, ..jpeg_response() },
            jpeg_response(), jpeg_response(), CoverResponse { status: 503, ..jpeg_response() },
        ]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let url = "https://p1.music.126.net/test.jpg";
        let key = service.register_netease(&format!("{url}?param=50y50")).unwrap();
        let small = format!("{key}_300");
        service.get(&small).unwrap();
        service.get(&small).unwrap();
        service.get(&key).unwrap();
        let other = service.register_netease("https://p2.music.126.net/b.jpg").unwrap();
        assert_eq!(service.get(&other), Err(CoverError::CoverUnavailable));
        let calls = transport.calls.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[0], format!("{url}?param=300y300"));
        assert_eq!(calls[1], calls[0]);
        assert_eq!(calls[2], format!("{url}?param=800y800"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_thumbnail_uses_legacy_cached_image_after_restart_until_url_is_registered() {
        let root = root("ne-offline-thumbnail");
        let url = "https://p1.music.126.net/old.jpg";
        let old = CoverService::with_parts(root.clone(), Arc::new(PublicResolver),
            Arc::new(FakeTransport::new(vec![]))).unwrap();
        let key = old.register_netease(url).unwrap();
        let original = validate_image(None, jpeg_response().body).unwrap();
        old.write_cached(CoverKind::Netease, &key, &original).unwrap();
        drop(old);

        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let small = format!("{key}_300");
        assert_eq!(service.get(&small), Ok(original.clone()));
        assert!(transport.calls.lock().unwrap().is_empty());
        assert!(!service.cache_path(CoverKind::Netease, &small).exists());
        assert_eq!(service.register_netease(url).as_deref(), Some(key.as_str()));
        assert!(service.get(&small).is_ok());
        assert_eq!(*transport.calls.lock().unwrap(), vec![format!("{url}?param=300y300")]);
        assert!(service.cache_path(CoverKind::Netease, &small).is_file());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_lanes_keep_large_foreground_separate_and_return_to_game_budget() {
        let budget = Arc::new(MediaBudget::default());
        let transport = ReqwestCoverTransport::new(budget.clone()).unwrap();
        for _ in 0..2 {
            for lane in &transport.netease_list {
                assert!(std::ptr::eq(transport.netease_lane(true), lane));
            }
        }
        assert!(std::ptr::eq(transport.netease_lane(false), &transport.netease_large));
        budget.set_rate(16_000);
        for thumbnail in [true, false] {
            assert!(std::ptr::eq(transport.netease_lane(thumbnail), &transport.active));
        }
        budget.set_rate(0);
        assert!(std::ptr::eq(transport.netease_lane(true), &transport.netease_list[0]));
        assert!(std::ptr::eq(transport.netease_lane(false), &transport.netease_large));
    }

    #[test]
    fn netease_game_mode_never_retries_and_opaque_queries_are_preserved() {
        let root = root("ne-game");
        let mut transport = FakeTransport::new(vec![
            jpeg_response(), CoverResponse { status: 503, ..jpeg_response() },
        ]);
        transport.limited = true;
        let transport = Arc::new(transport);
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let url = "https://p1.music.126.net/cover.jpg?token=opaque%2Bvalue&param=50y50";
        let key = service.register_netease(url).unwrap();
        let small = format!("{key}_300");
        assert_eq!(service.get(&small), Err(CoverError::CoverUnavailable));
        assert_eq!(*transport.calls.lock().unwrap(), vec![url.to_owned()]);
        assert!(service.get(&small).is_ok());
        assert_eq!(*transport.calls.lock().unwrap(), vec![url.to_owned(), url.to_owned()]);
        assert_eq!(service.get(&key), Err(CoverError::NetworkUnavailable));
        assert_eq!(transport.calls.lock().unwrap().len(), 3);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_retry_waiting_for_a_lane_is_cancelled_when_game_mode_starts() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        #[derive(Default)]
        struct SwitchingTransport {
            limited: AtomicBool,
            entries: AtomicUsize,
            dispatched: AtomicUsize,
        }
        impl CoverTransport for SwitchingTransport {
            fn limited(&self) -> bool { self.limited.load(Ordering::Acquire) }
            fn fetch(&self, _url: &Url) -> Result<CoverResponse, CoverError> {
                unreachable!("NetEase must use the guarded transport")
            }
            fn fetch_netease(&self, _url: &Url, allowed: &dyn Fn() -> bool, _thumbnail: bool) -> Result<CoverResponse, CoverError> {
                if self.entries.fetch_add(1, Ordering::AcqRel) == 1 {
                    // Simulate the switch while the retry is waiting, before dispatch.
                    self.limited.store(true, Ordering::Release);
                }
                if !allowed() { return Err(CoverError::CoverUnavailable); }
                self.dispatched.fetch_add(1, Ordering::AcqRel);
                Ok(CoverResponse { status: 503, ..jpeg_response() })
            }
        }
        let root = root("ne-game-retry-queued");
        let transport = Arc::new(SwitchingTransport::default());
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let key = service.register_netease("https://p1.music.126.net/queued.jpg").unwrap();
        assert_eq!(service.get(&key), Err(CoverError::CoverUnavailable));
        assert_eq!(transport.entries.load(Ordering::Acquire), 2);
        assert_eq!(transport.dispatched.load(Ordering::Acquire), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn netease_retry_is_bounded_and_other_sources_do_not_gain_retries() {
        let root = root("ne-retry-limit");
        let transport = Arc::new(FakeTransport::new(vec![
            jpeg_response(),
            CoverResponse { status: 503, ..jpeg_response() },
            CoverResponse { status: 503, ..jpeg_response() },
            CoverResponse { status: 503, ..jpeg_response() },
        ]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone()).unwrap();
        let key = service.register_netease("https://p1.music.126.net/retry.jpg").unwrap();
        assert_eq!(service.get(&key), Err(CoverError::CoverUnavailable));
        assert_eq!(transport.calls.lock().unwrap().len(), 2);
        assert_eq!(service.get("ordinary-album"), Err(CoverError::CoverUnavailable));
        assert_eq!(transport.calls.lock().unwrap().len(), 3);
        assert!(service.get("ordinary-album").is_ok());
        assert_eq!(transport.calls.lock().unwrap().len(), 4);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn recent_netease_urls_survive_a_full_playlist_map() {
        let path = root("recent-urls");
        let service = CoverService::with_parts(path.clone(), Arc::new(PublicResolver),
            Arc::new(FakeTransport::new(vec![jpeg_response(); 100]))).unwrap();
        let first = service.register_playlist("https://qpic.y.qq.com/first").unwrap();
        for i in 0..2047 {
            service.register_playlist(&format!("https://qpic.y.qq.com/{i}")).unwrap();
        }
        service.trusted_url(CoverKind::Playlist, &first).unwrap();
        let keys: Vec<_> = (0..100).map(|i| service.register_netease(
            &format!("https://p1.music.126.net/test/{i}.jpg")).unwrap()).collect();
        for key in keys { service.get(&key).unwrap(); }
        assert!(service.playlist_urls.lock().unwrap().contains_key(&first));
        assert_eq!(service.playlist_urls.lock().unwrap().len(), 2048);
        let _ = fs::remove_dir_all(path);
    }

    #[test]
    fn playlist_urls_still_pass_existing_cover_network_policy() {
        let root = root("playlist-policy");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response()]));
        let service =
            CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone())
                .unwrap();
        let key = service
            .register_playlist("https://example.com/private")
            .unwrap();
        assert_eq!(service.get_playlist(&key), Err(CoverError::UnsafeUrl));
        assert!(transport.calls.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn separates_album_and_artist_cache_namespaces_and_urls() {
        let root = root("artist-kind");
        let transport = Arc::new(FakeTransport::new(vec![jpeg_response(), jpeg_response()]));
        let service =
            CoverService::with_parts(root.clone(), Arc::new(PublicResolver), transport.clone())
                .expect("service");

        service.get("shared-mid").expect("album cover");
        service.get_artist("shared-mid").expect("artist portrait");

        let calls = transport.calls.lock().expect("calls");
        assert_eq!(calls.len(), 2);
        assert!(calls[0].contains("/T002R300x300M000shared-mid.jpg"));
        assert!(calls[1].contains("/T001R300x300M000shared-mid.jpg"));
        assert_eq!(fs::read_dir(&root).expect("cache entries").count(), 2);
        drop(calls);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_bad_image_and_redirect_to_untrusted_host() {
        let root = root("reject");
        let bad_image = Arc::new(FakeTransport::new(vec![CoverResponse {
            status: 200,
            content_type: Some("image/jpeg".to_owned()),
            location: None,
            body: b"not an image".to_vec(),
        }]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), bad_image)
            .expect("service");
        assert_eq!(
            service.get("album-mid-1"),
            Err(CoverError::UnsupportedImage)
        );

        let redirect = Arc::new(FakeTransport::new(vec![CoverResponse {
            status: 302,
            content_type: None,
            location: Some("https://example.com/cover.jpg".to_owned()),
            body: Vec::new(),
        }]));
        let service = CoverService::with_parts(root.clone(), Arc::new(PublicResolver), redirect)
            .expect("service");
        assert_eq!(
            service.get("album-mid-2"),
            Err(CoverError::RedirectRejected)
        );
        let _ = fs::remove_dir_all(root);
    }
}
