"""解析した曲の控えと、歌詞の合わせ直し（モデルは偽物、音は合成）。"""

from __future__ import annotations

import json
import os

import numpy as np
import pytest
import soundfile as sf

from chordgen import lyrics as L
from chordgen import sessions
from chordgen.cli import main
from chordgen.pipeline import realign
from chordgen.types import (
    AlignedLine,
    AnalysisResult,
    AudioInfo,
    BeatGrid,
    ChordSegment,
    KeyEstimate,
    KeySpan,
    SongSection,
    TimedWord,
    TrackMeta,
)


@pytest.fixture
def wav(tmp_path):
    p = tmp_path / "in.wav"
    sf.write(str(p), np.zeros((22050 * 2, 2), dtype=np.float32), 22050)
    return p


@pytest.fixture
def saved(tmp_path, monkeypatch, wav):
    monkeypatch.setenv("CHORDGEN_HOME", str(tmp_path / "home"))
    key = KeyEstimate("C", "major", 0.9)
    result = AnalysisResult(
        audio=AudioInfo(wav, 8.0, 22050, TrackMeta("曲")), meta=TrackMeta("曲", "人"), key=key,
        beats=BeatGrid([i * 0.5 for i in range(17)], [0, 4, 8, 12, 16], 120.0, 4),
        chords=[ChordSegment(0.0, 8.0, "C:maj/3", 0.8, {"a": 1}, "C/E")],
        lyrics=[AlignedLine("そらのうた", [0.0, 0.5, 1.0, 1.5, 2.0], [(0, 2)])],
        sections=[SongSection(0.0, 8.0, "verse")], key_spans=[KeySpan(0.0, 8.0, key)])
    song_id = sessions.new_id()
    result.extras[sessions.SESSION_KEY] = song_id
    words = [TimedWord(c, i * 0.5, i * 0.5 + 0.4) for i, c in enumerate("そらのうた")]
    session = sessions.Session(result, words, "ja", [0.0, 0.52], 4)
    sessions.save(song_id, session, wav, wav)
    return song_id, session


def test_round_trip(saved):
    song_id, session = saved
    got = sessions.load(song_id)
    assert got == session
    assert sessions.describe(song_id) == {"id": song_id, "hasAudio": True, "canAlign": True, "lyrics": "そらのうた"}
    assert sf.info(str(sessions.audio_path(song_id))).samplerate == 22050


@pytest.mark.parametrize("bad", ["", "../../etc", "0123456789AB", "0123456789abc", "."])
def test_bad_id_is_rejected(saved, bad):
    for fn in (sessions.load, sessions.describe, sessions.audio_path, sessions.remove):
        with pytest.raises(sessions.SessionNotFound):
            fn(bad)


def test_missing_and_removed(saved):
    song_id, _ = saved
    sessions.remove(song_id)
    with pytest.raises(sessions.SessionNotFound):
        sessions.describe(song_id)


def test_old_songs_are_pruned(saved, wav, monkeypatch):
    first, session = saved
    monkeypatch.setattr(sessions, "MAX_SONGS", 2)
    os.utime(sessions.session_dir(first), (1, 1))
    ids = [sessions.new_id() for _ in range(2)]
    for i in ids:
        sessions.save(i, session, wav, None)
    assert {d.name for d in sessions.songs_dir().iterdir()} == set(ids)
    assert sessions.describe(ids[0])["canAlign"] is False


@pytest.fixture
def no_models(monkeypatch):
    monkeypatch.setattr(L, "release_gpu", lambda: None)
    monkeypatch.setattr(L, "_qwen_align", lambda *a: [])


def test_realign_rewrites_lyrics_only(saved, no_models, tmp_path):
    song_id, _ = saved
    out = tmp_path / "x.cat4g.json"
    assert realign(song_id, "ほしのうた\n", out, device="cpu") == out
    song = json.loads(out.read_text(encoding="utf-8"))["song"]
    lines = [ln for s in song["sections"] for ln in s["lines"] if ln["lyrics"]]
    assert [ln["lyrics"] for ln in lines] == ["ほしのうた"]
    assert lines[0]["lyricTimings"][-1]["time"] == 2.0
    assert "extensions" not in lines[0]  # 利用者が直した歌詞には、怪しい印を残さない
    assert song["sections"][0]["name"] == "Aメロ" and lines[0]["chords"][0]["chord"] == "C/E"
    assert song["extensions"]["analyzer.lyricsSource"] == "user"
    assert sessions.id_in_document(out) == song_id
    assert sessions.describe(song_id)["lyrics"] == "ほしのうた"


def test_realign_command(saved, no_models, tmp_path, capsys):
    song_id, _ = saved
    text, out = tmp_path / "l.txt", tmp_path / "x.cat4g.json"
    text.write_text("ほしのうた", encoding="utf-8")
    args = [f"--realign={song_id}", f"--lyrics={text}", "--device", "cpu", "--progress-json"]
    assert main(args) == 2  # -o が無い
    assert main([*args, "-o", str(out)]) == 0
    events = [json.loads(x) for x in capsys.readouterr().out.splitlines()]
    assert [e["stage"] for e in events if e.get("status") == "start"] == ["lyrics", "write"]
    assert events[-1]["type"] == "done"
    assert main(["--realign=0123456789ab", f"--lyrics={text}", "-o", str(out), "--progress-json"]) == 2
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["code"] == "SONG_NOT_FOUND"


def test_id_in_document_ignores_broken_files(tmp_path):
    p = tmp_path / "a.json"
    for text in ("{", "[]", '{"song": {"extensions": {"analyzer.session": "../x"}}}'):
        p.write_text(text, encoding="utf-8")
        assert sessions.id_in_document(p) is None
