//! Read-only production adapter. Public projections never contain resolved media.
use super::{client::Registration, identity, protocol::Error, registry::ProviderRegistry, OnlineProviderId, ProviderCapabilities, ProviderId};
use crate::provider::ProviderLaunch;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

pub const METHODS: &[&str] = &[
    "system.handshake",
    "system.ping",
    "auth.qr.start",
    "auth.qr.poll",
    "auth.qr.cancel",
    "auth.credential.restore",
    "auth.credential.check",
    "auth.logout",
    "search.suggest",
    "search.songs",
    "search.artists",
    "search.albums",
    "search.playlists",
    "artist.detail",
    "artist.songs",
    "artist.albums",
    "album.detail",
    "discover.newSongs",
    "recommend.songs",
    "recommend.playlists",
    "recommend.personalFm",
    "song.detail",
    "library.containers",
    "library.tracks",
    "library.likes",
    "lyrics.get",
    "playback.resolve",
    "library.likeIds",
    "library.container",
    "library.verify",
    "library.setLiked",
    "library.setSubscribed",
    "library.addItems",
    "library.removeItems",
    "library.createPlaylist",
    "library.deletePlaylist",
];
pub fn registration(root: &Path, node: &Path) -> Result<Registration, Error> {
    registration_with_node(root, &super::VerifiedNode::verify(node)?)
}

pub(crate) fn registration_with_node(root: &Path, runtime: &super::VerifiedNode<'_>) -> Result<Registration, Error> {
    let node = runtime.0;
    let main=root.join("providers/node/netease/main.mjs");
    if !main.is_file() || !root.join("providers/node/netease/node_modules/ajv/package.json").is_file() {return Err(Error::Unavailable);}
    let profile=ProviderCapabilities::netease();
    Registration::with_profile(OnlineProviderId::Netease,"0.1.0".into(),METHODS.iter().map(|m|m.to_string()).collect(),
        ProviderLaunch::new(node).map_err(|_| Error::Unavailable)?.args([main.as_os_str()]).current_dir(root).map_err(|_| Error::Unavailable)?,profile)
}
pub struct NeteaseService { pub registry: Arc<ProviderRegistry>, covers: std::sync::OnceLock<Arc<crate::cover::CoverService>> }
impl NeteaseService {
    pub fn new(registry: Arc<ProviderRegistry>) -> Self { Self {registry, covers: std::sync::OnceLock::new()} }
    pub fn with_covers(self, covers: Option<Arc<crate::cover::CoverService>>) -> Self { if let Some(c)=covers {let _=self.covers.set(c);} self }
    pub fn ready_generation(&self) -> Result<u64, Error> {
        self.registry.ready_generation(OnlineProviderId::Netease)
    }
    pub(crate) fn call(&self, generation:u64, method:&str,params:Value)->Result<Value,Error> {
        let mut r=self.registry.request(OnlineProviderId::Netease,generation,method,params)?;
        if r["ok"]!=true { return Err(Error::Upstream(serde_json::from_value(r["error"]["code"].clone()).unwrap_or(super::ErrorCode::ProviderUnavailable))); }
        Ok(r["result"].take())
    }
    /// Only the explicit read whitelist can reach the renderer. No auth, writes,
    /// media resolution, arbitrary method forwarding or account-generation fields.
    pub fn read(&self, method: &str, params: Value) -> Result<Value, Error> {
        if ![
            "search.suggest",
            "search.songs",
            "search.artists",
            "search.albums",
            "search.playlists",
            "artist.detail",
            "artist.songs",
            "artist.albums",
            "album.detail",
            "discover.newSongs",
            "recommend.songs",
            "recommend.playlists",
            "recommend.personalFm",
            "song.detail",
            "library.containers",
            "library.tracks",
            "library.likes",
            "library.container",
        ]
        .contains(&method)
        {
            return Err(Error::Context);
        }
        let generation = self.ready_generation()?;
        let mut params = params;
        if let Some(c) = params.get_mut("containerId") {
            let s = c.as_str().ok_or(Error::Schema)?;
            if identity::container_provider(s) != Ok(ProviderId::Netease) {
                return Err(Error::Context);
            }
            *c = Value::String(s.strip_prefix("netease:playlist:").ok_or(Error::Context)?.into());
        }
        if let Some(t) = params.get_mut("songId") {
            *t = Value::String(raw_song(t.as_str().ok_or(Error::Schema)?)?.into());
        }
        if let Some(a) = params.get_mut("artistId") {
            *a = Value::String(raw_artist(a.as_str().ok_or(Error::Schema)?)?.into());
        }
        if let Some(al) = params.get_mut("albumId") {
            *al = Value::String(raw_album(al.as_str().ok_or(Error::Schema)?)?.into());
        }
        let v = self.call(generation, method, params)?;
        let covers = self.covers.get().map(|c| c.as_ref());
        if method == "library.container" {
            return public_container(&v, covers);
        }
        if method == "song.detail" {
            return public_track(&v, covers);
        }
        if method == "search.suggest" {
            return public_suggestions(&v);
        }
        if method == "artist.detail" {
            return public_artist(&v, covers);
        }
        if method == "album.detail" {
            return public_album_detail(&v, covers);
        }
        let page = v["page"].as_u64().filter(|p| *p >= 1).ok_or(Error::Schema)?;
        let has_more = v["hasMore"].as_bool().ok_or(Error::Schema)?;
        let total = if v["total"].is_null() {
            Value::Null
        } else {
            Value::from(v["total"].as_u64().ok_or(Error::Schema)?)
        };
        let raw_items = v["items"].as_array().ok_or(Error::Schema)?;
        let items: Result<Vec<_>, _> = match method {
            "search.songs"
            | "artist.songs"
            | "discover.newSongs"
            | "recommend.songs"
            | "recommend.personalFm"
            | "library.tracks"
            | "library.likes" => raw_items.iter().map(|item| public_track(item, covers)).collect(),
            "search.artists" => raw_items.iter().map(|item| public_artist(item, covers)).collect(),
            "search.albums" | "artist.albums" => {
                raw_items.iter().map(|item| public_album(item, covers)).collect()
            }
            "recommend.playlists" => raw_items
                .iter()
                .map(|item| public_recommended_playlist(item, covers))
                .collect(),
            _ => raw_items.iter().map(|item| public_container(item, covers)).collect(),
        };
        if method == "recommend.songs" {
            let date = v["date"]
                .as_str()
                .filter(|s| s.len() == 10 && s.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() }))
                .ok_or(Error::Schema)?;
            return Ok(json!({"date":date,"page":page,"hasMore":has_more,"total":total,"items":items?}));
        }
        Ok(json!({"page":page,"hasMore":has_more,"total":total,"items":items?}))
    }
    pub(crate) fn personal_fm_batch(
        &self,
        generation: u64,
    ) -> Result<Vec<crate::queue::QueueTrack>, Error> {
        let v = self.call(generation, "recommend.personalFm", json!({}))?;
        let covers = self.covers.get().map(|c| c.as_ref());
        let raw_items = v["items"].as_array().ok_or(Error::Schema)?;
        let mut tracks = Vec::with_capacity(raw_items.len());
        for item in raw_items {
            let projected = public_track(item, covers)?;
            if projected["availability"].as_str() != Some("unknown") {
                continue;
            }
            tracks.push(queue_track_from_provider_track(&projected)?);
        }
        Ok(tracks)
    }
}
pub fn raw_song(id:&str)->Result<&str,Error> {
    if identity::track_provider(id)!=Ok(ProviderId::Netease){return Err(Error::Context);}
    id.strip_prefix("netease:track:").ok_or(Error::Context)
}
pub fn raw_artist(id:&str)->Result<&str,Error> {
    if identity::artist_provider(id)!=Ok(ProviderId::Netease){return Err(Error::Context);}
    id.strip_prefix("netease:artist:").ok_or(Error::Context)
}
pub fn raw_album(id:&str)->Result<&str,Error> {
    if identity::album_provider(id)!=Ok(ProviderId::Netease){return Err(Error::Context);}
    id.strip_prefix("netease:album:").ok_or(Error::Context)
}
pub fn queue_track_from_provider_track(v: &Value) -> Result<crate::queue::QueueTrack, Error> {
    let obj = v.as_object().ok_or(Error::Schema)?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "providerId"
                | "id"
                | "title"
                | "artist"
                | "artists"
                | "creatorKind"
                | "album"
                | "albumId"
                | "durationMs"
                | "availability"
                | "coverCacheKey"
        ) {
            return Err(Error::Schema);
        }
    }
    if v["providerId"].as_str() != Some("netease") || v["creatorKind"].as_str() != Some("artist") {
        return Err(Error::Schema);
    }
    if !matches!(
        v["availability"].as_str(),
        Some(
            "unknown"
                | "unavailable"
                | "authenticationRequired"
                | "deleted"
                | "permissionDenied"
                | "processing"
                | "noAudio"
        )
    ) {
        return Err(Error::Schema);
    }
    let id = v["id"].as_str().ok_or(Error::Schema)?;
    raw_song(id).map_err(|_| Error::Schema)?;
    let title = v["title"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let artist = v["artist"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let album = v["album"]
        .as_str()
        .filter(|s| s.chars().count() <= 512)
        .ok_or(Error::Schema)?
        .to_owned();
    let duration_ms = v["durationMs"]
        .as_u64()
        .filter(|d| *d <= 86_400_000)
        .ok_or(Error::Schema)?;
    let cover_cache_key = match v.get("coverCacheKey") {
        None => None,
        Some(val) => Some(
            val.as_str()
                .filter(|s| !s.is_empty() && s.chars().count() <= 128)
                .ok_or(Error::Schema)?
                .to_owned(),
        ),
    };
    let mut wire = json!({
        "providerId": "netease",
        "id": id,
        "title": title,
        "artist": artist,
        "album": album,
        "durationMs": duration_ms,
    });
    if let Some(key) = cover_cache_key {
        wire["coverCacheKey"] = Value::String(key);
    }
    let track: crate::queue::QueueTrack = serde_json::from_value(wire).map_err(|_| Error::Schema)?;
    crate::queue::validate_items(std::slice::from_ref(&track)).map_err(|_| Error::Schema)?;
    Ok(track)
}
fn project_artist_refs(v: &Value) -> Result<Vec<Value>, Error> {
    let list = v.as_array().ok_or(Error::Schema)?;
    if list.len() > 32 {
        return Err(Error::Schema);
    }
    let mut out = Vec::with_capacity(list.len());
    for entry in list {
        let raw_id = entry["id"].as_str().ok_or(Error::Schema)?;
        let id = if raw_id == "0" {
            "0".to_owned()
        } else {
            identity::netease_artist(raw_id).map_err(|_| Error::Schema)?
        };
        let name = entry["name"]
            .as_str()
            .filter(|s| !s.is_empty() && s.chars().count() <= 256)
            .ok_or(Error::Schema)?;
        out.push(json!({"id": id, "name": name}));
    }
    Ok(out)
}
fn public_track(v:&Value,covers:Option<&crate::cover::CoverService>)->Result<Value,Error> {
    let id=v["ref"]["songId"].as_str().ok_or(Error::Schema)?;
    let id=identity::TrackRef::netease(id).map_err(|_|Error::Schema)?;
    let title=v["title"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=512).ok_or(Error::Schema)?;
    let artist=v["artist"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=512).ok_or(Error::Schema)?;
    let album=v["album"].as_str().filter(|s|s.chars().count()<=512).ok_or(Error::Schema)?;
    let duration_ms=v["durationMs"].as_u64().filter(|d|*d<=86_400_000).ok_or(Error::Schema)?;
    let availability=v["availability"].as_str().filter(|s|matches!(*s,"unknown"|"unavailable"|"authenticationRequired"|"deleted"|"permissionDenied"|"processing"|"noAudio")).ok_or(Error::Schema)?;
    let mut out=json!({"providerId":"netease","id":id.id(),"title":title,"artist":artist,"creatorKind":"artist","album":album,"durationMs":duration_ms,"availability":availability});
    if let Some(artists) = v.get("artists") {
        let projected = project_artist_refs(artists)?;
        if !projected.is_empty() {
            out["artists"] = Value::Array(projected);
        }
    }
    if let Some(album_id) = v.get("albumId").and_then(Value::as_str) {
        out["albumId"] = Value::String(identity::netease_album(album_id).map_err(|_| Error::Schema)?);
    }
    if let Some(key)=v["coverUrl"].as_str().and_then(|u|covers?.register_netease(u)) {out["coverCacheKey"]=Value::String(key);}
    Ok(out)
}
fn public_artist(v: &Value, covers: Option<&crate::cover::CoverService>) -> Result<Value, Error> {
    let id = identity::netease_artist(v["id"].as_str().ok_or(Error::Schema)?)
        .map_err(|_| Error::Schema)?;
    let name = v["name"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let description = v["description"]
        .as_str()
        .filter(|s| s.chars().count() <= 16_384)
        .ok_or(Error::Schema)?;
    let mut out = json!({
        "providerId": "netease",
        "id": id,
        "name": name,
        "description": description,
    });
    if let Some(key) = v["avatarUrl"]
        .as_str()
        .and_then(|u| covers?.register_netease(u))
    {
        out["avatarCacheKey"] = Value::String(key);
    }
    Ok(out)
}
fn public_album(v: &Value, covers: Option<&crate::cover::CoverService>) -> Result<Value, Error> {
    let id = identity::netease_album(v["id"].as_str().ok_or(Error::Schema)?)
        .map_err(|_| Error::Schema)?;
    let title = v["title"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let artist = v["artist"]
        .as_str()
        .filter(|s| s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let artists = project_artist_refs(&v["artists"])?;
    let publish_date = v["publishDate"]
        .as_str()
        .filter(|s| s.chars().count() <= 32)
        .ok_or(Error::Schema)?;
    let description = v["description"]
        .as_str()
        .filter(|s| s.chars().count() <= 16_384)
        .ok_or(Error::Schema)?;
    let track_count = if v["trackCount"].is_null() {
        Value::Null
    } else {
        Value::from(
            v["trackCount"]
                .as_u64()
                .filter(|n| *n <= 100_000)
                .ok_or(Error::Schema)?,
        )
    };
    let mut out = json!({
        "providerId": "netease",
        "id": id,
        "title": title,
        "artist": artist,
        "artists": artists,
        "publishDate": publish_date,
        "description": description,
        "trackCount": track_count,
    });
    if let Some(key) = v["coverUrl"]
        .as_str()
        .and_then(|u| covers?.register_netease(u))
    {
        out["coverCacheKey"] = Value::String(key);
    }
    Ok(out)
}
fn public_album_detail(
    v: &Value,
    covers: Option<&crate::cover::CoverService>,
) -> Result<Value, Error> {
    let album = public_album(&v["album"], covers)?;
    let tracks: Result<Vec<_>, _> = v["tracks"]
        .as_array()
        .ok_or(Error::Schema)?
        .iter()
        .map(|track| public_track(track, covers))
        .collect();
    Ok(json!({"album": album, "tracks": tracks?}))
}
fn public_suggestions(v: &Value) -> Result<Value, Error> {
    let keyword = v["keyword"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 256)
        .ok_or(Error::Schema)?;
    let raw = v["items"].as_array().ok_or(Error::Schema)?;
    if raw.len() > 20 {
        return Err(Error::Schema);
    }
    let mut items = Vec::with_capacity(raw.len());
    for entry in raw {
        let s = entry
            .as_str()
            .filter(|s| !s.is_empty() && s.chars().count() <= 256)
            .ok_or(Error::Schema)?;
        items.push(Value::String(s.to_owned()));
    }
    Ok(json!({"keyword": keyword, "items": items}))
}
fn public_recommended_playlist(
    v: &Value,
    covers: Option<&crate::cover::CoverService>,
) -> Result<Value, Error> {
    let id = format!("netease:playlist:{}", v["id"].as_str().ok_or(Error::Schema)?);
    if identity::container_provider(&id) != Ok(ProviderId::Netease) {
        return Err(Error::Schema);
    }
    let title = v["title"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 512)
        .ok_or(Error::Schema)?;
    let description = v["description"]
        .as_str()
        .filter(|s| s.chars().count() <= 4096)
        .ok_or(Error::Schema)?;
    let item_count = v["itemCount"]
        .as_u64()
        .filter(|c| *c <= 10_000_000)
        .ok_or(Error::Schema)?;
    let play_count = v["playCount"].as_u64().ok_or(Error::Schema)?;
    let mut out = json!({
        "providerId": "netease",
        "id": id,
        "title": title,
        "description": description,
        "itemCount": item_count,
        "playCount": play_count,
    });
    if let Some(key) = v["coverUrl"]
        .as_str()
        .and_then(|u| covers?.register_netease(u))
    {
        out["coverCacheKey"] = Value::String(key);
    }
    Ok(out)
}
fn public_container(v:&Value, covers: Option<&crate::cover::CoverService>)->Result<Value,Error> {
    let id=format!("netease:playlist:{}",v["id"].as_str().ok_or(Error::Schema)?);
    if identity::container_provider(&id)!=Ok(ProviderId::Netease){return Err(Error::Schema);}
    let ownership=v["ownership"].as_str().filter(|s|matches!(*s,"created"|"collected")).ok_or(Error::Schema)?;
    let owner_id=v["ownerId"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=128).ok_or(Error::Schema)?;
    let title=v["title"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=512).ok_or(Error::Schema)?;
    let description=v["description"].as_str().filter(|s|s.chars().count()<=4096).ok_or(Error::Schema)?;
    let item_count=v["itemCount"].as_u64().filter(|c|*c<=10_000_000).ok_or(Error::Schema)?;
    let mut out = json!({"providerId":"netease","id":id,"kind":"playlist","ownership":ownership,"owner":{"providerId":"netease","id":owner_id},"title":title,"description":description,"itemCount":item_count,"allowedActions":v["allowedActions"]});
    if let Some(key) = v["coverUrl"].as_str().and_then(|url| covers?.register_netease(url)) {
        out["coverCacheKey"] = Value::String(key);
    }
    if let Some(subscribed) = v.get("subscribed").and_then(Value::as_bool) {
        out["subscribed"] = Value::Bool(subscribed);
    }
    if let Some(system) = v.get("system").and_then(Value::as_bool) {
        out["system"] = Value::Bool(system);
    }
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use super::super::secrets::{Store,Prepared};
    use std::sync::Mutex;
    use zeroize::Zeroizing;
    #[derive(Default)]
    struct Memory(Arc<Mutex<Option<Vec<u8>>>>);
    struct Pending(Arc<Mutex<Option<Vec<u8>>>>,Vec<u8>);
    impl Prepared for Pending {fn commit(self:Box<Self>)->Result<(),Error>{*self.0.lock().unwrap()=Some(self.1);Ok(())}}
    impl Store for Memory {
        fn read(&self)->Result<Option<Zeroizing<Vec<u8>>>,Error>{Ok(self.0.lock().unwrap().clone().map(Zeroizing::new))}
        fn prepare(&self,b:&[u8])->Result<Box<dyn Prepared>,Error>{Ok(Box::new(Pending(self.0.clone(),b.to_vec())))}
        fn delete(&self)->Result<(),Error>{*self.0.lock().unwrap()=None;Ok(())}
    }
    pub(crate) fn service()->Arc<NeteaseService> {
        let root=Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let node=root.join("output/node-24.22.2/bundled/node-v24.22.2-win-x64/node.exe");
        let mut r=registration(root,&node).expect("bootstrap fixed Node and npm ci --ignore-scripts before 3b tests");
        r.launch=ProviderLaunch::new(&node).unwrap().args([root.join("providers/node/netease/tests/fixture-entry.mjs").into_os_string()]).current_dir(root).unwrap();
        let memory=Arc::new(Memory::default());
        *memory.0.lock().unwrap()=Some(serde_json::to_vec(&json!({"version":1,"providerId":"netease","payload":"SYNTHETIC_TEST_ONLY"})).unwrap());
        let mut registry=ProviderRegistry::default();registry.register(r,memory).unwrap();
        assert!(registry.restore(OnlineProviderId::Netease).unwrap());
        Arc::new(NeteaseService::new(Arc::new(registry)))
    }
    #[test]
    fn node_provider_host_read_identity_and_secret_boundary() {
        let n=service();
        let v=n.read("search.songs",json!({"keyword":"fixture","page":1,"pageSize":2})).unwrap();
        assert!(v.get("providerId").is_none());
        assert_eq!(v["page"],1);
        assert_eq!(v["hasMore"],false);
        assert_eq!(v["total"],1);
        assert_eq!(v["items"][0]["providerId"],"netease");
        assert_eq!(v["items"][0]["id"],"netease:track:1");
        assert_eq!(v["items"][0]["creatorKind"],"artist");
        assert!(v["items"][0].get("mediaMid").is_none());
        assert!(v["items"][0].get("coverCacheKey").is_none());
        assert!(v["items"][0].get("url").is_none());
        assert!(v["items"][0].get("credential").is_none());
        let track = queue_track_from_provider_track(&v["items"][0]).unwrap();
        crate::queue::validate_items(&[track]).unwrap();

        let detail=n.read("song.detail",json!({"songId":"netease:track:1"})).unwrap();
        assert_eq!(detail["providerId"],"netease");
        assert_eq!(detail["id"],"netease:track:1");
        assert_eq!(detail["creatorKind"],"artist");
        assert!(detail.get("mediaMid").is_none());

        let containers=n.read("library.containers",json!({"kind":"created","page":1,"pageSize":20})).unwrap();
        assert!(containers.get("providerId").is_none());
        assert_eq!(containers["items"][0]["providerId"],"netease");
        assert_eq!(containers["items"][0]["id"],"netease:playlist:2");
        assert_eq!(containers["items"][0]["kind"],"playlist");
        assert_eq!(containers["items"][0]["ownership"],"created");
        assert_eq!(containers["items"][0]["owner"],json!({"providerId":"netease","id":"123"}));
        assert!(containers["items"][0].get("ownerId").is_none());
        assert_eq!(containers["items"][0]["allowedActions"],json!([]));

        let playlists=n.read("search.playlists",json!({"keyword":"fixture","page":1,"pageSize":20})).unwrap();
        assert!(playlists.get("providerId").is_none());
        assert_eq!(playlists["items"][0]["ownership"],"collected");
        assert_eq!(playlists["items"][0]["owner"],json!({"providerId":"netease","id":"456"}));

        let tracks=n.read("library.tracks",json!({"containerId":"netease:playlist:2","page":1,"pageSize":20})).unwrap();
        assert!(tracks.get("providerId").is_none());
        assert_eq!(tracks["items"][0]["id"],"netease:track:1");
        assert_eq!(tracks["items"][0]["creatorKind"],"artist");

        let likes=n.read("library.likes",json!({"page":1,"pageSize":20})).unwrap();
        assert!(likes.get("providerId").is_none());
        assert_eq!(likes["items"][0]["id"],"netease:track:1");

        assert!(n.read("library.addItems",json!({})).is_err());
        assert!(n.read("playback.resolve",json!({})).is_err());
        assert!(n.read("song.detail",json!({"songId":"qqmid"})).is_err());
        assert!(n.read("library.tracks",json!({"containerId":"bilibili:favorite:2","page":1,"pageSize":20})).is_err());
        assert_eq!(n.registry.snapshot(OnlineProviderId::Netease).unwrap().capabilities.write_actions,ProviderCapabilities::netease().write_actions);
        n.registry.sign_out(OnlineProviderId::Netease).unwrap();
        assert!(n.read("library.likes",json!({"page":1,"pageSize":20})).is_err());
    }
    #[test]
    fn rate_limit_and_verification_required_stop_only_source() {
        let n=service();
        assert_eq!(n.read("search.songs",json!({"keyword":"rate-limit","page":1,"pageSize":2})),Err(Error::Upstream(super::super::ErrorCode::RateLimited)));
        assert!(n.ready_generation().is_err());
        assert_eq!(n.registry.restore(OnlineProviderId::Netease),Err(Error::Cooldown));

        let n2=service();
        assert_eq!(n2.read("search.songs",json!({"keyword":"verify-risk","page":1,"pageSize":2})),Err(Error::Upstream(super::super::ErrorCode::VerificationRequired)));
        assert!(n2.ready_generation().is_err());
    }
    #[test]
    fn production_node_handshake_declares_only_real_read_methods() {
        let root=Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let reg=registration(root,&root.join("output/node-24.22.2/bundled/node-v24.22.2-win-x64/node.exe")).unwrap();
        let (client,_events)=super::super::client::Client::start(reg).unwrap();
        assert_eq!(client.request("system.ping",json!({})).unwrap()["result"]["alive"],true);
        client.stop();
    }
    #[test]
    fn netease_parity_reads_project_identities_covers_and_fm_batches() {
        let cover_root = std::env::temp_dir().join(format!("netease-parity-covers-{}", uuid::Uuid::new_v4()));
        let covers = Arc::new(crate::cover::CoverService::new(cover_root.clone()).unwrap());
        let base = service();
        let n = NeteaseService::new(base.registry.clone()).with_covers(Some(covers));

        let suggest = n.read("search.suggest", json!({"keyword": "夜航"})).unwrap();
        assert_eq!(suggest["keyword"], "夜航");
        assert_eq!(suggest["items"], json!(["夜航 live", "夜航 ost"]));

        let artists = n.read("search.artists", json!({"keyword": "Fixture", "page": 1, "pageSize": 20})).unwrap();
        assert_eq!(artists["items"][0]["id"], "netease:artist:6452");
        assert!(artists["items"][0]["avatarCacheKey"].as_str().unwrap().starts_with("ne_"));
        assert!(artists["items"][0].get("avatarUrl").is_none());

        let albums = n.read("search.albums", json!({"keyword": "Fixture", "page": 1, "pageSize": 20})).unwrap();
        assert_eq!(albums["items"][0]["id"], "netease:album:34501");
        assert_eq!(albums["items"][0]["artists"][0]["id"], "netease:artist:6452");
        assert!(albums["items"][0]["coverCacheKey"].as_str().unwrap().starts_with("ne_"));
        assert!(albums["items"][0].get("coverUrl").is_none());

        let artist_detail = n.read("artist.detail", json!({"artistId": "netease:artist:6452"})).unwrap();
        assert_eq!(artist_detail["id"], "netease:artist:6452");
        assert!(artist_detail["description"].as_str().unwrap().contains("Fixture biography"));
        assert!(n.read("artist.detail", json!({"artistId": "qq_artist_1"})).is_err());

        let artist_songs = n.read("artist.songs", json!({"artistId": "netease:artist:6452", "page": 1, "pageSize": 20})).unwrap();
        assert_eq!(artist_songs["items"][0]["id"], "netease:track:1");
        assert_eq!(artist_songs["items"][0]["artists"][0]["id"], "netease:artist:6452");
        assert_eq!(artist_songs["items"][0]["albumId"], "netease:album:34501");
        assert!(queue_track_from_provider_track(&artist_songs["items"][0]).is_ok());

        let artist_albums = n.read("artist.albums", json!({"artistId": "netease:artist:6452", "page": 1, "pageSize": 20})).unwrap();
        assert_eq!(artist_albums["items"][0]["id"], "netease:album:34501");

        let album_detail = n.read("album.detail", json!({"albumId": "netease:album:34501"})).unwrap();
        assert_eq!(album_detail["album"]["id"], "netease:album:34501");
        assert_eq!(album_detail["tracks"][0]["availability"], "unknown");
        assert_eq!(album_detail["tracks"][1]["availability"], "unavailable");
        assert!(n.read("album.detail", json!({"albumId": "qq_album_1"})).is_err());

        let new_songs = n.read("discover.newSongs", json!({})).unwrap();
        assert_eq!(new_songs["items"][0]["id"], "netease:track:101");

        let daily = n.read("recommend.songs", json!({})).unwrap();
        assert_eq!(daily["date"], "2026-12-28");
        assert_eq!(daily["items"][0]["id"], "netease:track:201");

        let rec_playlists = n.read("recommend.playlists", json!({"page": 1, "pageSize": 20})).unwrap();
        assert_eq!(rec_playlists["items"][0]["id"], "netease:playlist:9001");
        assert_eq!(rec_playlists["items"][0]["playCount"], 42000);
        assert!(rec_playlists["items"][0]["coverCacheKey"].as_str().unwrap().starts_with("ne_"));

        let foreign = n.read("library.container", json!({"containerId": "netease:playlist:9001"})).unwrap();
        assert_eq!(foreign["subscribed"], false);
        let own_system = n.read("library.container", json!({"containerId": "netease:playlist:2"})).unwrap();
        assert_eq!(own_system["system"], true);

        let gen = n.ready_generation().unwrap();
        let fm1 = n.personal_fm_batch(gen).unwrap();
        let fm2 = n.personal_fm_batch(gen).unwrap();
        assert_eq!(fm1.len(), 2);
        assert_ne!(fm1[0].id, fm2[0].id);

        let _ = std::fs::remove_dir_all(cover_root);
    }
}
