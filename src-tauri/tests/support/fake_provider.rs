use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::PathBuf,
    process::{self, Command, Stdio},
    thread,
    time::Duration,
};

use serde_json::{json, Value};

const MAX_LINE_BYTES: usize = 1_048_576;

fn main() {
    if let Err(error) = run() {
        let _ = writeln!(io::stderr(), "fake_provider_failed:{error}");
        process::exit(2);
    }
}

fn run() -> Result<(), String> {
    let mut scenario = "normal".to_owned();
    let mut marker: Option<PathBuf> = None;
    let mut request_id_arg: Option<String> = None;
    let mut args = env::args_os().skip(1);
    while let Some(argument) = args.next() {
        match argument.to_string_lossy().as_ref() {
            "--scenario" => {
                scenario = args
                    .next()
                    .ok_or("missing scenario")?
                    .to_string_lossy()
                    .into_owned();
            }
            "--marker" => marker = Some(PathBuf::from(args.next().ok_or("missing marker")?)),
            "--request-id" => {
                request_id_arg = Some(
                    args.next()
                        .ok_or("missing request id")?
                        .to_string_lossy()
                        .into_owned(),
                )
            }
            _ => return Err("unknown argument".to_owned()),
        }
    }

    if scenario == "emit-late" {
        thread::sleep(Duration::from_millis(300));
        return write_success_for_id(request_id_arg.as_deref().ok_or("request id required")?);
    }
    if scenario.starts_with("qq-") {
        return run_qq(&scenario, marker.as_ref());
    }

    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let handshake = next_request(&mut lines)?;
    let handshake_id = request_id(&handshake)?;
    if handshake["method"] != "system.handshake" {
        return Err("handshake required".to_owned());
    }
    if scenario == "version-mismatch" {
        write_json(&json!({
            "v": 2,
            "id": handshake_id,
            "ok": true,
            "result": {},
            "warnings": []
        }))?;
        return Ok(());
    }
    write_handshake(handshake_id)?;

    if scenario == "out-of-order" {
        let first = next_request(&mut lines)?;
        let second = next_request(&mut lines)?;
        write_success(&second)?;
        write_success(&first)?;
        return Ok(());
    }

    let mut request_number = 0_u64;
    for line in lines {
        let line = line.map_err(|_| "stdin read")?;
        let request: Value = serde_json::from_str(&line).map_err(|_| "invalid request")?;
        request_number += 1;
        match scenario.as_str() {
            "unknown" => {
                write_json(&json!({
                    "v": 1,
                    "id": "never-requested",
                    "ok": true,
                    "result": {},
                    "warnings": []
                }))?;
            }
            "duplicate" => {
                write_success(&request)?;
                write_success(&request)?;
            }
            "timeout" => thread::sleep(Duration::from_secs(10)),
            "timeout-once" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                if !marker.exists() {
                    fs::write(marker, b"timed-out").map_err(|_| "marker write")?;
                    thread::sleep(Duration::from_secs(10));
                } else {
                    write_success(&request)?;
                }
            }
            "timeout-two-independent" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                let completed_timeouts = read_counter(marker)?;
                if request_number > completed_timeouts {
                    write_counter(marker, completed_timeouts + 1)?;
                    thread::sleep(Duration::from_secs(10));
                } else {
                    write_success(&request)?;
                }
            }
            "delayed" => {
                thread::sleep(Duration::from_millis(300));
                write_success(&request)?;
            }
            "invalid-utf8" => {
                io::stdout()
                    .write_all(b"{\"v\":1,\"id\":\"")
                    .map_err(|_| "stdout")?;
                io::stdout()
                    .write_all(&[0xff, b'\n'])
                    .map_err(|_| "stdout")?;
                io::stdout().flush().map_err(|_| "stdout")?;
            }
            "oversized" => {
                io::stdout()
                    .write_all(&vec![b'x'; MAX_LINE_BYTES + 1])
                    .map_err(|_| "stdout")?;
                io::stdout().write_all(b"\n").map_err(|_| "stdout")?;
                io::stdout().flush().map_err(|_| "stdout")?;
            }
            "event" => {
                write_json(&json!({"v":1,"event":"fixture.ready","payload":{"safe":true}}))?;
                write_success(&request)?;
            }
            "stderr-flood" => {
                let chunk = [b'x'; 8192];
                for _ in 0..256 {
                    io::stderr().write_all(&chunk).map_err(|_| "stderr")?;
                }
                io::stderr().flush().map_err(|_| "stderr")?;
                write_success(&request)?;
            }
            "crash-once" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                if !marker.exists() {
                    fs::write(marker, b"crashed").map_err(|_| "marker write")?;
                    process::exit(23);
                }
                write_success(&request)?;
            }
            "crash-after-recovery-once" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                if request_number == 2 && !marker.exists() {
                    fs::write(marker, b"crashed").map_err(|_| "marker write")?;
                    process::exit(25);
                }
                write_success(&request)?;
            }
            "crash-during-recovery-once" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                let stage = fs::read_to_string(marker).unwrap_or_default();
                let id = request_id(&request)?;
                if id.starts_with("recovery-") && stage == "user-crashed" {
                    fs::write(marker, b"recovery-crashed").map_err(|_| "marker write")?;
                    process::exit(26);
                }
                if !id.starts_with("recovery-") && stage.is_empty() {
                    fs::write(marker, b"user-crashed").map_err(|_| "marker write")?;
                    process::exit(25);
                }
                write_success(&request)?;
            }
            "late-old-generation-once" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                if !marker.exists() {
                    fs::write(marker, b"spawned").map_err(|_| "marker write")?;
                    Command::new(env::current_exe().map_err(|_| "current exe")?)
                        .args([
                            "--scenario",
                            "emit-late",
                            "--request-id",
                            request_id(&request)?,
                        ])
                        .stdin(Stdio::null())
                        .stdout(Stdio::inherit())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|_| "late emitter spawn")?;
                    process::exit(27);
                }
                write_success(&request)?;
            }
            "write-timeout-count" => {
                let marker = marker.as_ref().ok_or("marker required")?;
                let count = read_counter(marker)?;
                write_counter(marker, count + 1)?;
                thread::sleep(Duration::from_secs(10));
            }
            "write-crash" => process::exit(24),
            _ => write_success(&request)?,
        }
    }
    Ok(())
}

fn next_request(
    lines: &mut impl Iterator<Item = Result<String, io::Error>>,
) -> Result<Value, String> {
    let line = lines
        .next()
        .ok_or("stdin closed")?
        .map_err(|_| "stdin read")?;
    serde_json::from_str(&line).map_err(|_| "invalid request".to_owned())
}

fn request_id(request: &Value) -> Result<&str, String> {
    request["id"]
        .as_str()
        .ok_or_else(|| "missing id".to_owned())
}

fn run_qq(scenario: &str, marker: Option<&PathBuf>) -> Result<(), String> {
    let mut held_rejection = None;
    if let Some(p) = marker {
        let n = read_counter(p).unwrap_or(0);
        write_counter(p, n + 1)?;
    }
    for line in io::stdin().lock().lines() {
        let request: Value =
            serde_json::from_str(&line.map_err(|_| "stdin")?).map_err(|_| "json")?;
        let method = request["method"].as_str().ok_or("method")?;
        let result = match method {
            "system.handshake" => {
                let capabilities = json!({"authMethods":["qq","wx"],"searchTypes":["songs","artists","albums","playlists"],"recommendModules":["guess","radar","newSongs","playlists","charts"],"playlistWrites":["create","delete","addSongs","removeSongs","likeSong","unlikeSong","favoritePlaylist","unfavoritePlaylist"],"playlistExtensions":{"rename":false,"description":false},"lyricVariants":["original","translation","romanization"],"qualityCandidates":["flac","320k","128k"]});
                json!({"provider":{"name":"qqmusic-provider","version":if scenario=="qq-wrong-version"{"other"}else{"0.1.0"},"mode":"fixture"},"protocol":{"version":1,"maxLineBytes":MAX_LINE_BYTES},"capabilities":capabilities,"implementedMethods":["system.handshake","system.ping","auth.qr.start","auth.qr.poll","auth.qr.cancel","auth.credential.restore","auth.credential.check","auth.credential.refresh","auth.logout","search.songs","playback.resolve","search.hotkeys","search.complete","search.artists","search.albums","search.playlists","recommend.guess","recommend.radar","recommend.newSongs","recommend.playlists","charts.list","charts.detail","song.detail","playlist.detail","album.detail","album.songs","artist.detail","artist.songs","artist.albums","lyrics.get","library.playlists","library.liked","playlist.create","playlist.delete","playlist.addSongs","playlist.removeSongs","song.like","song.unlike","playlist.favorite","playlist.unfavorite"],"upstream":{"name":"fixture","requiredVersion":"0","installedVersion":"0"}})
            }
            "auth.qr.start" => {
                if scenario == "qq-login-network" {
                    write_json(
                        &json!({"v":1,"id":request["id"],"ok":false,"error":{"code":"network_unavailable","retryable":false}}),
                    )?;
                    continue;
                }
                json!({"sessionId":"qq-synthetic","loginMethod":"qq","mimeType":"image/png","imageBase64":"AA==","expiresAtMs":100000,"pollAfterMs":1000})
            }
            "auth.qr.poll" => {
                json!({"sessionId":"qq-synthetic","state":"authenticated","account":{"musicId":"123","loginMethod":"qq"},"credential":{"musicid":123,"login_type":2,"musickey":"SYNTHETIC_TEST_ONLY"}})
            }
            "auth.credential.restore" => {
                if scenario == "qq-restore-blocked" {
                    let marker = marker.ok_or("restore marker")?;
                    fs::write(marker.with_extension("restoring"), b"synthetic-restoring")
                        .map_err(|_| "marker")?;
                    let deadline = std::time::Instant::now() + Duration::from_secs(5);
                    while !marker.with_extension("release").exists() {
                        if std::time::Instant::now() > deadline {
                            return Err("restore gate timeout".into());
                        }
                        thread::sleep(Duration::from_millis(2));
                    }
                }
                if scenario == "qq-network"
                    || (scenario == "qq-timeout-offline"
                        && read_counter(marker.unwrap()).unwrap() == 2)
                    || (scenario == "qq-start-offline"
                        && read_counter(marker.unwrap()).unwrap() == 1)
                {
                    write_json(
                        &json!({"v":1,"id":request["id"],"ok":false,"error":{"code":"network_unavailable","retryable":true}}),
                    )?;
                    continue;
                }
                json!({"status":"restored"})
            }
            "auth.credential.check" => {
                let n = if scenario.starts_with("qq-business-auth-") {
                    let file = marker
                        .ok_or("credential-check marker")?
                        .with_extension("check");
                    let n = read_counter(&file).unwrap_or(0) + 1;
                    write_counter(&file, n)?;
                    n
                } else {
                    1
                };
                match (n > 1, scenario) {
                    (
                        true,
                        "qq-business-auth-concurrent"
                        | "qq-business-auth-expired"
                        | "qq-business-auth-expired-invalid"
                        | "qq-business-auth-expired-network"
                        | "qq-business-auth-expired-other",
                    ) => json!({"status":"expired"}),
                    (true, "qq-business-auth-invalid")
                    | (true, "qq-business-auth-network")
                    | (true, "qq-business-auth-schema") => {
                        let code = if scenario.ends_with("invalid") {
                            "credential_invalid"
                        } else if scenario.ends_with("schema") {
                            "upstream_schema_changed"
                        } else {
                            "auth_network_unavailable"
                        };
                        write_json(
                            &json!({"v":1,"id":request["id"],"ok":false,"error":{"code":code,"retryable":false}}),
                        )?;
                        continue;
                    }
                    _ => json!({"status":"authenticated"}),
                }
            }
            "playlist.addSongs" | "recommend.guess"
                if scenario.starts_with("qq-business-auth-") =>
            {
                let file = marker.ok_or("business marker")?.with_extension("business");
                let n = read_counter(&file).unwrap_or(0);
                write_counter(&file, n + 1)?;
                if scenario == "qq-business-auth-concurrent" {
                    if n == 0 {
                        held_rejection = Some(request["id"].clone());
                        continue;
                    }
                    if let Some(id) = held_rejection.take() {
                        write_json(
                            &json!({"v":1,"id":id,"ok":false,"error":{"code":"authentication_required","retryable":false}}),
                        )?;
                    }
                }
                write_json(
                    &json!({"v":1,"id":request["id"],"ok":false,"error":{"code":"authentication_required","retryable":false}}),
                )?;
                continue;
            }
            "auth.credential.refresh" => {
                if let Some(m) = marker {
                    let file = m.with_extension("refresh");
                    let count = read_counter(&file).unwrap_or(0);
                    write_counter(&file, count + 1)?;
                }
                let code = match scenario {
                    "qq-refresh-network" => Some("network_unavailable"),
                    "qq-refresh-rate" => Some("rate_limited"),
                    "qq-refresh-invalid" | "qq-business-auth-expired-invalid" => {
                        Some("credential_invalid")
                    }
                    "qq-business-auth-expired-network" => Some("auth_network_unavailable"),
                    "qq-refresh-required" => Some("authentication_required"),
                    _ => None,
                };
                if let Some(code) = code {
                    write_json(
                        &json!({"v":1,"id":request["id"],"ok":false,"error":{"code":code,"retryable":false}}),
                    )?;
                    continue;
                }
                if scenario == "qq-refresh-crash" {
                    process::exit(7);
                }
                if scenario == "qq-refresh-protocol" {
                    write_json(
                        &json!({"v":2,"id":request["id"],"ok":true,"result":{},"warnings":[]}),
                    )?;
                    continue;
                }
                let id = if scenario == "qq-business-auth-expired-other" {
                    456
                } else {
                    123
                };
                json!({"status":"authenticated","credential":{"musicid":id,"login_type":2,"musickey":"REFRESHED_SYNTHETIC_TEST_ONLY"}})
            }
            "auth.logout" => json!({"status":"signed_out"}),
            "system.ping" => json!({"pong":true}),
            "search.songs" => {
                if let Some(m) = marker {
                    let file = m.with_extension("search");
                    let n = read_counter(&file).unwrap_or(0);
                    write_counter(&file, n + 1)?;
                }
                if scenario == "qq-crash" {
                    process::exit(7);
                }
                if scenario == "qq-timeout-offline" && read_counter(marker.unwrap()).unwrap() == 1 {
                    thread::sleep(Duration::from_secs(5));
                }
                json!({"items":[{"id":"SyntheticQQMID","title":"Synthetic QQ","subtitle":"","artists":[{"id":"FixtureArtist","name":"Fixture"}],"album":{"id":"FixtureAlbum","title":"Fixture album","publishDate":""},"durationMs":1000,"qualityCandidates":[{"quality":"flac","available":false,"requiresSubscription":true},{"quality":"320k","available":true,"requiresSubscription":false},{"quality":"128k","available":true,"requiresSubscription":false}],"availability":{"status":"unknown","requiresSubscription":false}}],"page":1,"hasMore":false,"total":1})
            }
            _ => json!({}),
        };
        let mut result = result;
        if method == "system.handshake" {
            match scenario {
                "qq-wrong-name" => result["provider"]["name"] = json!("other-provider"),
                "qq-wrong-capability" => result["capabilities"]["authMethods"] = json!([]),
                "qq-missing-method" => {
                    result["implementedMethods"] = json!(["system.handshake", "system.ping"])
                }
                _ => {}
            }
        }
        write_json(&json!({"v":1,"id":request["id"],"ok":true,"result":result,"warnings":[]}))?;
    }
    Ok(())
}

fn write_handshake(id: &str) -> Result<(), String> {
    write_json(&json!({
        "v": 1,
        "id": id,
        "ok": true,
        "result": {
            "provider": {"name":"qqmusic-provider","version":"0.1.0","mode":"fixture"},
            "protocol": {"version":1,"maxLineBytes":MAX_LINE_BYTES},
            "capabilities": {
                "authMethods": [],
                "searchTypes": ["songs"],
                "recommendModules": [],
                "playlistWrites": [],
                "playlistExtensions": {"rename":false,"description":false},
                "lyricVariants": [],
                "qualityCandidates": []
            },
            "implementedMethods": ["system.handshake","system.ping","search.songs"],
            "upstream": {"name":"fixture","requiredVersion":"0","installedVersion":"0"}
        },
        "warnings": []
    }))
}

fn write_success(request: &Value) -> Result<(), String> {
    let id = request_id(request)?;
    let method = request["method"].as_str().ok_or("missing method")?;
    let result = match method {
        "system.ping" => json!({"pong":true}),
        "search.songs" => json!({
            "echo": request["params"]["keyword"].as_str().unwrap_or_default()
        }),
        _ => json!({"accepted":true}),
    };
    write_json(&json!({"v":1,"id":id,"ok":true,"result":result,"warnings":[]}))
}

fn write_success_for_id(id: &str) -> Result<(), String> {
    write_json(&json!({"v":1,"id":id,"ok":true,"result":{"pong":true},"warnings":[]}))
}

fn read_counter(path: &PathBuf) -> Result<u64, String> {
    if !path.exists() {
        return Ok(0);
    }
    fs::read_to_string(path)
        .map_err(|_| "marker read".to_owned())?
        .parse()
        .map_err(|_| "marker parse".to_owned())
}

fn write_counter(path: &PathBuf, value: u64) -> Result<(), String> {
    fs::write(path, value.to_string()).map_err(|_| "marker write".to_owned())
}

fn write_json(value: &Value) -> Result<(), String> {
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    serde_json::to_writer(&mut stdout, value).map_err(|_| "serialize")?;
    stdout.write_all(b"\n").map_err(|_| "stdout")?;
    stdout.flush().map_err(|_| "stdout".to_owned())
}
