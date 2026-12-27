"""Exercise the pinned SDK's real requests without contacting QQ or an account."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from types import SimpleNamespace

import pytest
from qqmusic_api.core.request import CgiRequest, HttpRequest

from qqmusic_provider.catalog import QQMusicCatalogSource, _validate_params
from qqmusic_provider.library import QQMusicLibrarySource, _resolve_song_info
from qqmusic_provider.session import QQMusicSession

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
async def sdk_session(tmp_path: Path):
    session = QQMusicSession(tmp_path / "qq-device.json")
    await session.initialize()
    try:
        yield session
    finally:
        await session.close()


async def test_real_sdk_session_rebuild_keeps_device_and_credential(sdk_session: QQMusicSession):
    client = sdk_session.client()
    device = await client._engine._cgi._device_store.get_device()
    credential = client.credential
    assert client._engine.transport._client.multiplexed is False
    assert client._engine.transport._client.trust_env is False
    await sdk_session.rebuild_if_current(sdk_session.generation)
    rebuilt = sdk_session.client()
    assert rebuilt.credential is credential
    rebuilt_device = await rebuilt._engine._cgi._device_store.get_device()
    assert rebuilt_device == device
    assert rebuilt._engine.transport._client.multiplexed is False
    assert rebuilt._engine.transport._client.trust_env is False


@pytest.mark.parametrize("empty_cookie", ["", None])
async def test_real_sdk_qq_login_accepts_empty_response_cookies(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch, empty_cookie: str | None,
):
    from niquests.models import Response
    from qqmusic_api.models.login import QR, QRLoginType

    from qqmusic_provider.auth import QQMusicAuthSource

    client = sdk_session.client()
    original_execute = client.execute
    visited = []

    async def request(method, url, **kwargs):
        visited.append(url)
        response = Response()
        response.status_code = 200
        response._content_consumed = True
        response.encoding = "utf-8"
        if url.endswith("ptqrlogin"):
            response._content = (
                b"ptuiCB('0','0','https://fixture.invalid/?uin=123&service=ptqrlogin"
                b"&ptsigx=fixture-signature&s_url=fixture','0','fixture');"
            )
        elif url.endswith("check_sig"):
            response.status_code = 302
            response._content = b""
            response.cookies.set("p_skey", "fixture-signature-cookie")
            response.cookies.set("empty-upstream-cookie", empty_cookie)
        else:
            assert url == "https://graph.qq.com/oauth2.0/authorize"
            assert kwargs["cookies"]["p_skey"] == "fixture-signature-cookie"
            response.status_code = 302
            response._content = b""
            response.headers["Location"] = "https://fixture.invalid/?code=fixture-code&state=state"
        return response

    async def execute(descriptor):
        if isinstance(descriptor, CgiRequest):
            assert descriptor.module == "QQConnectLogin.LoginServer"
            assert descriptor.method == "QQLogin"
            assert descriptor.param == {"code": "fixture-code"}
            return {"musicid": 123, "musickey": "fixture-music-key"}
        return await original_execute(descriptor)

    monkeypatch.setattr(client._engine.transport._client, "request", request)
    monkeypatch.setattr(client, "execute", execute)
    result = await QQMusicAuthSource(sdk_session).check_qr(
        QR(b"", QRLoginType.QQ, "image/png", "fixture-qr-signature")
    )
    assert result.state == "authenticated"
    assert result.credential["musicid"] == 123
    assert client.credential.musickey == "fixture-music-key"
    assert len(visited) == 3


async def test_response_cookie_fix_preserves_missing_and_conflicting_names(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch,
):
    from niquests.cookies import CookieConflictError
    from niquests.models import Response
    from qqmusic_api.core.transport import PreparedRequest

    response = Response()
    response.status_code = 200
    response._content = b""
    response._content_consumed = True
    response.cookies.set("empty", "", domain="fixture.invalid", path="/")
    response.cookies.set("duplicate", "one", domain="a.invalid")
    response.cookies.set("duplicate", "two", domain="b.invalid")

    async def request(*args, **kwargs):
        return response

    transport = sdk_session.client()._engine.transport
    monkeypatch.setattr(transport._client, "request", request)
    result = await transport.request(PreparedRequest("GET", "https://fixture.invalid/"))
    assert result.cookies["empty"] == ""
    with pytest.raises(KeyError):
        result.cookies["missing"]
    with pytest.raises(CookieConflictError):
        result.cookies["duplicate"]
    assert len(result.cookies) == 3
    assert any(cookie.domain == "fixture.invalid" for cookie in result.cookies)


_CATALOG_CASES = [
    ("search.hotkeys", {}),
    ("search.complete", {"keyword": "晴"}),
    *[(f"search.{kind}", {"keyword": "晴天", "page": 2, "pageSize": 3})
      for kind in ("songs", "artists", "albums", "playlists")],
    ("recommend.guess", {}),
    ("recommend.radar", {"page": 2}),
    ("recommend.playlists", {"page": 2, "pageSize": 3}),
    ("recommend.newSongs", {"area": 5}),
    ("charts.list", {}),
    ("charts.detail", {"id": 26, "page": 2, "pageSize": 3}),
    *[(method, {"id": "fixtureMid"})
      for method in ("song.detail", "album.detail", "artist.detail", "lyrics.get")],
    ("playlist.detail", {"id": 123, "dirId": 456, "page": 2, "pageSize": 3}),
    *[(method, {"id": "fixtureMid", "page": 2, "pageSize": 3})
      for method in ("album.songs", "artist.songs", "artist.albums")],
]


@pytest.mark.parametrize(("method", "params"), _CATALOG_CASES)
async def test_catalog_uses_real_sdk_descriptors_and_raw_results(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch,
    method: str, params: Mapping[str, object],
):
    captured = []

    async def execute(request):
        assert isinstance(request, CgiRequest | HttpRequest)
        assert request.response_model is None
        captured.append(request)
        return {"sentinel": "raw-result"}

    monkeypatch.setattr(sdk_session.client(), "execute", execute)
    source = QQMusicCatalogSource(sdk_session)
    result = await source.fetch(method, _validate_params(method, params))
    assert result == {"sentinel": "raw-result"}
    if method == "lyrics.get":
        # The synthetic reply has no lyric body, so the SDK retries once without QRC.
        assert [request.param["qrc"] for request in captured] == [1, 0]
    else:
        assert len(captured) == 1
    if method == "search.songs":
        assert captured[0].param["page_num"] == 2
        assert captured[0].param["num_per_page"] == 3
    if method == "lyrics.get":
        assert captured[0].param["trans"] == captured[0].param["roma"] == 1
    from qqmusic_api.core.versioning import Platform

    expected = Platform.DESKTOP
    if method in {"search.songs", "search.artists", "search.albums", "search.playlists",
                  "recommend.guess"}:
        expected = Platform.ANDROID
    elif method == "song.detail":
        expected = Platform.WEB
    client = sdk_session.client()
    assert client._resolve_scope(captured[0]).platform == expected
    assert client.platform == Platform.DESKTOP


@pytest.mark.parametrize("numeric", [False, True])
async def test_song_queries_use_sdk_query_info(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch, numeric: bool,
):
    async def execute(request):
        assert request.param["types"] == [0, 0]
        assert request.param["ids" if numeric else "mids"] == (
            [101, 102] if numeric else ["mid-a", "mid-b"]
        )
        return SimpleNamespace(tracks=[
            SimpleNamespace(id=101, mid="mid-a", type=1),
            SimpleNamespace(id=102, mid="mid-b", type=2),
        ])

    monkeypatch.setattr(sdk_session.client(), "execute", execute)
    ids = ["101", "102"] if numeric else ["mid-a", "mid-b"]
    assert await _resolve_song_info(sdk_session.client(), ids) == [(101, 1), (102, 2)]


@pytest.mark.parametrize("operation", [
    "playlist.addSongs", "playlist.removeSongs", "song.like", "song.unlike",
])
async def test_library_writes_build_correct_sdk_requests_without_network(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch, operation: str,
):
    from qqmusic_api import Credential
    from qqmusic_api.core.versioning import Platform

    sdk_session.client().credential = Credential(
        musicid=123, musickey="fixture-key", encrypt_uin="fixture-uin",
    )
    captured = []

    async def execute(request, scope):
        captured.append((request, scope))
        if request.method == "CgiGetTrackInfo":
            return SimpleNamespace(tracks=[SimpleNamespace(id=101, mid="mid-a", type=1)])
        assert request.require_login is True
        assert request.credential is sdk_session.client().credential
        assert scope.credential is sdk_session.client().credential
        return {"retCode": 0}

    client = sdk_session.client()
    monkeypatch.setattr(client._engine, "execute", execute)
    result = await QQMusicLibrarySource(sdk_session).execute(
        operation, {"songIds": ["mid-a"], "playlistId": 456},
    )
    assert result == {"succeeded": True, "affectedCount": 1}
    assert len(captured) == 2
    assert captured[1][0].method == (
        "AddSonglist" if operation in {"playlist.addSongs", "song.like"} else "DelSonglist"
    )
    assert captured[0][1].platform == Platform.DESKTOP
    assert captured[1][1].platform == Platform.ANDROID
    if operation in {"song.like", "song.unlike"}:
        assert captured[1][0].param["dirId"] == 201
    else:
        assert captured[1][0].param["dirId"] == 456
    assert client.platform == Platform.DESKTOP


async def test_original_audio_uses_android_without_changing_shared_client(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch,
):
    from qqmusic_api.core.versioning import Platform

    from qqmusic_provider.playback import PlaybackService, QQMusicPlaybackSource

    client = sdk_session.client()
    requests = []

    async def execute(call):
        requests.append((call.request.method, call.scope.platform, call.request.param["filename"]))
        return SimpleNamespace(
            expiration=300, data=[SimpleNamespace(result=0, purl="fixture.mp3")],
        )

    monkeypatch.setattr(client._engine._cgi, "execute", execute)
    reply = await PlaybackService(QQMusicPlaybackSource(sdk_session)).execute(
        "playback.resolve", {"id": "fixtureMid", "preferredQuality": "128k"},
    )
    assert reply.result["quality"] == "128k"
    assert requests == [("UrlGetVkey", Platform.ANDROID, ["M500fixtureMidfixtureMid.mp3"])]
    assert client.platform == Platform.DESKTOP
    assert client._resolve_scope(client.mv.get_mv_urls(["fixtureVid"])).platform == Platform.DESKTOP


async def test_mixed_identities_share_current_credential_across_concurrency_and_rebuild(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch,
):
    import anyio
    from qqmusic_api import Credential
    from qqmusic_api.core.versioning import Platform

    catalog = QQMusicCatalogSource(sdk_session)
    library = QQMusicLibrarySource(sdk_session)
    for generation in (1, 2):
        if generation == 2:
            await sdk_session.rebuild_if_current(sdk_session.generation)
        client = sdk_session.client()
        credential = Credential(
            musicid=123, musickey=f"fixture-key-{generation}", encrypt_uin="fixture-uin",
        )
        client.credential = credential
        captured = []

        async def execute(
            request, scope, *, credential=credential, client=client, captured=captured,
        ):
            # Force operations to overlap before inspecting their captured request identity.
            await anyio.sleep(0)
            assert scope.credential is credential
            assert client.platform == Platform.DESKTOP
            captured.append((request.method, scope.platform))
            if request.method == "CgiGetTrackInfo":
                return SimpleNamespace(tracks=[SimpleNamespace(id=101, mid="mid-a", type=1)])
            if request.method == "AddSonglist":
                return {"retCode": 0}
            return {}

        monkeypatch.setattr(client._engine, "execute", execute)
        async with anyio.create_task_group() as group:
            group.start_soon(catalog.fetch, "recommend.guess", {})
            group.start_soon(catalog.fetch, "recommend.radar", {"page": 1})
            group.start_soon(library.execute, "song.like", {"songIds": ["mid-a"]})
        assert sorted(captured) == sorted([
            ("get_radio_track", Platform.ANDROID),
            ("GetRadarSong", Platform.DESKTOP),
            ("CgiGetTrackInfo", Platform.DESKTOP),
            ("AddSonglist", Platform.ANDROID),
        ])
        assert client.credential is credential
        assert client.platform == Platform.DESKTOP


async def test_f09_session_uses_desktop_platform_identity_and_preserves_after_rebuild(
    sdk_session: QQMusicSession,
):
    from qqmusic_api import Credential
    from qqmusic_api.core.versioning import DEFAULT_VERSION_POLICY, Platform

    client = sdk_session.client()
    assert client.platform == Platform.DESKTOP
    cgi = client._engine._cgi
    device = await cgi._device_store.get_device()
    comm = cgi._version_policy.build_comm(
        platform=client.platform,
        credential=Credential(musicid=123, musickey="fixture-key"),
        device=device,
        qimei=None,
        guid=device.open_udid,
    )
    assert comm["ct"] == str(DEFAULT_VERSION_POLICY.desktop.ct) == "19"
    assert comm["cv"] == str(DEFAULT_VERSION_POLICY.desktop.cv) == "2201"
    assert comm["chid"] == "0"
    assert "Windows" in cgi._version_policy.get_user_agent(client.platform, device)

    await sdk_session.rebuild_if_current(sdk_session.generation)
    rebuilt = sdk_session.client()
    assert rebuilt.platform == Platform.DESKTOP
    rebuilt_device = await rebuilt._engine._cgi._device_store.get_device()
    rebuilt_comm = rebuilt._engine._cgi._version_policy.build_comm(
        platform=rebuilt.platform,
        credential=Credential(),
        device=rebuilt_device,
        qimei=None,
        guid=rebuilt_device.open_udid,
    )
    assert rebuilt_comm["ct"] == "19"
    assert rebuilt_comm["cv"] == "2201"


@pytest.mark.parametrize("scenario", ["qimei-html", "qimei-null", 0, 1000, 104400, 104401])
async def test_cold_android_check_distinguishes_device_errors_from_expired_credentials(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch, scenario: str | int,
):
    import json

    from niquests.models import Response
    from qqmusic_api import Credential

    from qqmusic_provider.auth import AuthFailure, AuthService, QQMusicAuthSource

    client = sdk_session.client()
    credential = Credential(musicid=123, musickey="SYNTHETIC_TEST_ONLY")
    client.credential = credential
    visited = []

    async def fake_request(method, url, **kwargs):
        response = Response()
        response.status_code = 200
        response._content_consumed = True
        response.encoding = "utf-8"
        if url == "https://api.tencentmusic.com/tme/trpc/proxy":
            visited.append("QIMEI")
            if scenario == "qimei-html":
                response._content = b"<html>temporary gateway response</html>"
            elif scenario == "qimei-null":
                response._content = b'{"data":null}'
            else:
                response._content = json.dumps({
                    "data": json.dumps({"data": {"q16": "fixture-q16", "q36": "fixture-q36"}}),
                }).encode()
            return response

        operation = kwargs["json"]["req_0"]["method"]
        visited.append(operation)
        if operation == "GetSession":
            payload = {"code": 0, "req_0": {
                "code": 0, "data": {"session": {"uid": "fixture-uid", "sid": "fixture-sid"}},
            }}
        else:
            assert operation == "GetLoginUserInfo"
            payload = {"code": 0, "req_0": {"code": scenario, "data": {}}}
        response._content = json.dumps(payload).encode()
        return response

    # Keep real QIMEI/Android initialization; replace only the network boundary.
    monkeypatch.setattr(client._engine._transport._client, "request", fake_request)
    auth = AuthService(QQMusicAuthSource(sdk_session))
    if isinstance(scenario, str):
        with pytest.raises(AuthFailure, match="upstream_schema_changed"):
            await auth.execute("auth.credential.check", {})
        assert visited == ["QIMEI"]
    else:
        assert await auth.execute("auth.credential.check", {}) == {
            "status": "authenticated" if scenario == 0 else "expired",
        }
        assert visited == ["QIMEI", "GetSession", "GetLoginUserInfo"]
    assert client.credential is credential


async def test_credential_check_uses_android_but_login_lifecycle_stays_desktop(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch,
):
    import json as py_json
    from unittest.mock import AsyncMock

    from niquests.models import Response
    from qqmusic_api.core.versioning import Platform

    from qqmusic_provider.auth import QQMusicAuthSource

    client = sdk_session.client()
    recorded_cgi: list[tuple[str, str, dict[str, str], str]] = []
    recorded_http: list[tuple[str, str]] = []

    async def fake_request(method, url, **kwargs):
        headers = kwargs.get("headers") or {}
        ua = str(headers.get("User-Agent", ""))
        response = Response()
        response.status_code = 200
        response._content_consumed = True
        response.encoding = "utf-8"
        if "musicu.fcg" in url or "musics.fcg" in url:
            body = kwargs["json"]
            comm = body["comm"]
            req0 = body["req_0"]
            recorded_cgi.append((req0["module"], req0["method"], dict(comm), ua))
            if req0["method"] == "GetLoginUserInfo":
                payload = {"code": 0, "req_0": {"code": 0, "data": {}}}
            elif req0["method"] == "Login":
                payload = {
                    "code": 0,
                    "req_0": {
                        "code": 0,
                        "data": {
                            "musicid": 123,
                            "musickey": "refreshed-key",
                            "login_type": 2,
                            "openid": "open",
                            "access_token": "tok",
                            "refresh_token": "ref",
                            "refresh_key": "rkey",
                            "expired_at": 9999999999,
                        },
                    },
                }
            elif req0["method"] == "Logout":
                payload = {"code": 0, "req_0": {"code": 0, "data": {}}}
            else:
                payload = {"code": 0, "req_0": {"code": 0, "data": {}}}
            response._content = py_json.dumps(payload).encode("utf-8")
            return response

        recorded_http.append((url, ua))
        if "ptqrshow" in url:
            response._content = b"\x89PNG\r\n\x1a\nfixture"
            response.cookies.set("qrsig", "fixture-qrsig")
        elif "qrconnect" in url:
            response._content = b'src="/connect/l/qr?uuid=fixture-uuid"'
        elif "qrcode/fixture-uuid" in url:
            response._content = b"\xff\xd8\xff\xe0fixture-wx-qr"
        else:
            response._content = b""
        return response

    monkeypatch.setattr(client._engine._transport._client, "request", fake_request)
    cgi = client._engine._cgi
    monkeypatch.setattr(cgi._android_session, "ensure", AsyncMock(return_value=None))
    monkeypatch.setattr(cgi._qimei_manager, "get_cached", AsyncMock(return_value=None))
    auth = QQMusicAuthSource(sdk_session)

    qq_qr = await auth.start_qr("qq")
    wx_qr = await auth.start_qr("wx")
    assert qq_qr.data.startswith(b"\x89PNG")
    assert wx_qr.data.startswith(b"\xff\xd8\xff")
    assert client.platform == Platform.DESKTOP
    assert any("ptqrshow" in url and "Windows" in ua for url, ua in recorded_http)
    assert any("qrconnect" in url and "Windows" in ua for url, ua in recorded_http)

    await auth.restore({
        "openid": "open",
        "refresh_token": "ref",
        "access_token": "tok",
        "musickey": "fixture-key",
        "unionid": "",
        "str_musicid": "123",
        "refresh_key": "rkey",
        "encrypt_uin": "",
        "expired_at": 9999999999,
        "musicid": 123,
        "musickey_create_time": 1,
        "key_expires_in": 3600,
        "first_login": 0,
        "bind_account_type": 0,
        "need_refresh_key_in": 3600,
        "login_type": 2,
    })
    assert client.platform == Platform.DESKTOP
    assert await auth.check_credential() is True
    refreshed = await auth.refresh_credential()
    assert refreshed["musickey"] == "refreshed-key"
    assert client.platform == Platform.DESKTOP
    assert await auth.check_credential() is True
    # Each scoped operation must bind the current credential, not a pre-refresh copy.
    assert recorded_cgi[0][2]["authst"] == "fixture-key"
    assert recorded_cgi[-1][2]["authst"] == "refreshed-key"
    await auth.logout()
    assert client.platform == Platform.DESKTOP

    assert [
        (m, meth, comm["ct"], comm["cv"], comm["chid"]) for m, meth, comm, _ in recorded_cgi
    ] == [
        ("music.UserInfo.userInfoServer", "GetLoginUserInfo", "11", "20090008", "10003505"),
        ("music.login.LoginServer", "Login", "19", "2201", "0"),
        ("music.UserInfo.userInfoServer", "GetLoginUserInfo", "11", "20090008", "10003505"),
        ("music.login.LoginServer", "Logout", "19", "2201", "0"),
    ]
    assert all("android" in recorded_cgi[i][3].lower() for i in (0, 2))
    assert all("Windows" in recorded_cgi[i][3] for i in (1, 3))


@pytest.mark.parametrize("failure", ["malformed-json", "invalid-model", "expired"])
async def test_refresh_distinguishes_bad_responses_from_expired_credentials(
    sdk_session: QQMusicSession, monkeypatch: pytest.MonkeyPatch, failure: str,
):
    import json

    from niquests.models import Response
    from qqmusic_api import Credential

    from qqmusic_provider.auth import AuthFailure, QQMusicAuthSource

    client = sdk_session.client()
    credential = Credential(musicid=123, musickey="fixture-key", login_type=2)
    client.credential = credential
    visited = []

    async def request(method, url, **kwargs):
        visited.append(kwargs["json"]["req_0"]["method"])
        response = Response()
        response.status_code = 200
        response._content_consumed = True
        response.encoding = "utf-8"
        if failure == "malformed-json":
            response._content = b"<html>temporary gateway response</html>"
        else:
            response._content = json.dumps({"code": 0, "req_0": {
                "code": 104401 if failure == "expired" else 0,
                "data": {"musicid": [], "musickey": "fixture-key"},
            }}).encode()
        return response

    monkeypatch.setattr(client._engine._transport._client, "request", request)
    expected = "credential_invalid" if failure == "expired" else "upstream_schema_changed"
    with pytest.raises(AuthFailure, match=expected):
        await QQMusicAuthSource(sdk_session).refresh_credential()
    assert visited == ["Login"]
    assert client.credential is credential
