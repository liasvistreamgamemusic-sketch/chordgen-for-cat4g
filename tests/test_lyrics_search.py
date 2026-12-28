"""歌詞の検索（通信は偽物、歌詞は自作の短い文）。"""

from __future__ import annotations

import io
import json
import urllib.parse

import pytest

from chordgen import lyrics_search as S
from chordgen.types import TimedWord, TrackMeta

LYRICS = "あおいそらを みあげて\nきみのうたを うたう"


def _heard(text):
    return [TimedWord(c, i * 0.3, i * 0.3 + 0.2) for i, c in enumerate(text)]


def _record(**kw):
    return {"id": 7, "plainLyrics": LYRICS, "duration": 200.0, "instrumental": False, **kw}


@pytest.mark.parametrize(("title", "expect"), [
    ("そらのうた", "そらのうた"), ("【MV】そらのうた【公式】", "そらのうた"), ("そらのうた (Official Video)", "そらのうた"),
    ("Sora Song - Artist (Feat. Someone)【音源】 【高音質】", "Sora Song - Artist"), ("そらのうた MV", "そらのうた"),
    ("Sora feat. Someone", "Sora"), ("Movement (Part 2)", "Movement (Part 2)"), ("そら（夜）", "そら（夜）"),
])
def test_clean_title(title, expect):
    assert S.clean_title(title) == expect


def test_queries():
    assert S.queries([TrackMeta("そら", "ひと")]) == [
        {"track_name": "そら", "artist_name": "ひと"}, {"q": "そら"}, {"q": "ひと"}]
    q = S.queries([TrackMeta("ひと - そら")])
    assert {"track_name": "そら", "artist_name": "ひと"} in q and {"track_name": "ひと", "artist_name": "そら"} in q
    assert S.queries([TrackMeta("【MV】")]) == [] and S.queries([TrackMeta()]) == [] and S.queries([]) == []


def test_line_starts_need_one_to_one_lines():
    synced = "[00:01.50] あおいそら\n[00:05.00]\n[01:02.25] きみのうた\n"
    assert S.line_starts(synced, "あおいそら\n\nきみのうた") == (1.5, 62.25)
    assert S.line_starts(synced, "あおいそら") == ()
    assert S.line_starts("[00:09.00] あおいそら\n[00:05.00] きみのうた", "あおいそら\nきみのうた") == ()
    assert S.line_starts(None, "あ") == () and S.line_starts("[ar:x]\nあ", "あ") == ()


def test_usable_filters_and_sorts():
    got = S.usable([_record(id=1, duration=210), _record(id=2, duration=201), _record(id=3, duration=300),
                    _record(id=4, instrumental=True), _record(id=5, plainLyrics=None), _record(id=6, duration=None),
                    "x", {"id": "../1", "plainLyrics": "a"}], 200.0)
    assert [f.url.rsplit("/", 1)[1] for f in got] == ["2", "1", "6"]
    assert S.usable({"message": "error"}, 200.0) == []


def test_choose_rejects_another_song():
    good, other = (S.FoundLyrics(t, t, 200.0) for t in (LYRICS, "まったくべつのはなしをしている\nよるのでんしゃ"))
    assert S.choose([other, good], _heard("アオイソラをみあげてきみのうたうたう")) is good
    assert S.choose([other], _heard("あおいそらをみあげて")) is None
    assert S.choose([], _heard("あ")) is None and S.choose([good], []) is None


def test_short_text_never_matches():
    heard = _heard("あおいそらをみあげてきみのうたうたう")
    assert S.match_ratio("あ", heard) == 0.0
    assert S.match_ratio("あおいそらをみあげて", _heard("あおいそらをみあげて" + "べつのことば" * 20)) < S.MIN_MATCH
    assert S.match_ratio(LYRICS, _heard("あお")) == 0.0


def test_huge_or_many_records_are_limited():
    assert S.usable([_record(plainLyrics="あ" * (S.MAX_TEXT_CHARS + 1))], 200.0) == []
    assert len(S.usable([_record(id=i) for i in range(100)], 200.0)) == S.MAX_CANDIDATES


def test_search_sends_only_title_and_artist(monkeypatch):
    sent = []

    def urlopen(req, timeout):
        sent.append(req)
        found = [_record()] if "q=" in req.full_url else []
        return io.BytesIO(json.dumps(found).encode())

    monkeypatch.setattr(S.urllib.request, "urlopen", urlopen)
    got = S.search_lyrics([TrackMeta("そら & うみ", "ひと", "https://example.com/secret")], 200.0)
    assert [f.text for f in got] == [LYRICS]
    assert len(sent) == 3  # 題名とアーティスト、題名だけ、アーティストだけ
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(sent[0].full_url).query)
    assert q == {"track_name": ["そら & うみ"], "artist_name": ["ひと"]}
    assert all(r.full_url.startswith("https://lrclib.net/api/search?") and "secret" not in r.full_url for r in sent)


def _fake_get(monkeypatch, answer):
    asked = []

    def get(params):
        asked.append(params)
        r = answer(params, len(asked))
        if isinstance(r, Exception):
            raise r
        return r

    monkeypatch.setattr(S, "_get", get)
    monkeypatch.setattr(S.time, "sleep", lambda sec: None)
    return asked


def _busy(retry_after):
    return S.urllib.error.HTTPError("https://lrclib.net", 429, "busy", {"Retry-After": retry_after}, None)


METAS = [TrackMeta("セレンディピティ", "ひと"), TrackMeta("Serendipity", "ひと - Topic"), TrackMeta("Serendipity", "ひと")]


def test_original_title_is_tried_when_typed_title_is_unknown(monkeypatch):
    asked = _fake_get(monkeypatch, lambda q, n: [_record()] if q.get("track_name") == "Serendipity" else [])
    assert [f.text for f in S.search_lyrics(METAS[::2], 200.0)] == [LYRICS]
    assert asked == [{"track_name": "セレンディピティ", "artist_name": "ひと"},
                     {"track_name": "Serendipity", "artist_name": "ひと"}]  # 見つかったら、そこでやめる


def test_artist_only_search_collects_candidates(monkeypatch):
    _fake_get(monkeypatch, lambda q, n: [_record(id=1, duration=212), _record(id=2)] if q == {"q": "ひと"} else [])
    got = S.search_lyrics([TrackMeta("セレンディピティ", "ひと")], 200.0)
    assert [f.url.rsplit("/", 1)[1] for f in got] == ["2", "1"]


def test_number_of_queries_is_limited(monkeypatch):
    asked = _fake_get(monkeypatch, lambda q, n: [])
    assert S.search_lyrics(METAS, 200.0) == [] and len(asked) == S.MAX_QUERIES


def test_busy_server_is_retried_once_when_wait_is_short(monkeypatch):
    asked = _fake_get(monkeypatch, lambda q, n: _busy("2") if n == 1 else [_record()])
    assert len(S.search_lyrics([TrackMeta("そら", "ひと")], 200.0)) == 1 and len(asked) == 2


def test_busy_server_stops_the_search(monkeypatch):
    asked = _fake_get(monkeypatch, lambda q, n: _busy("60"))
    with pytest.raises(RuntimeError, match="混んでいます"):
        S.search_lyrics(METAS, 200.0)
    assert len(asked) == 1
    _fake_get(monkeypatch, lambda q, n: [_record()] if q == {"q": "そら"} else _busy("60") if "track_name" not in q else [])
    assert len(S.search_lyrics([TrackMeta("そら", "ひと")], 200.0)) == 1  # それまでに見つかったものを使う
