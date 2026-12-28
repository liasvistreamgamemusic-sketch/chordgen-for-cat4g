"""解析した曲の控え。画面での再生と、歌詞を直した後の合わせ直しに使う。

work/songs/<id>/ に、原曲（audio.flac）、歌声（vocals.flac、16 kHz モノラル）、解析の結果
（result.json）を置く。新しい MAX_SONGS 曲だけを残し、古いものから消す。
"""

from __future__ import annotations

import dataclasses
import json
import logging
import re
import shutil
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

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

log = logging.getLogger(__name__)

SESSION_KEY = "analyzer.session"  # 文書の song.extensions に入れる番号
MAX_SONGS = 30
VOCALS_RATE = 16000
_ID_RE = re.compile(r"[0-9a-f]{12}")
AUDIO_NAME = "audio.flac"
VOCALS_NAME = "vocals.flac"
RESULT_NAME = "result.json"


class SessionNotFound(Exception):
    pass


@dataclass
class Session:
    """合わせ直しに要るもの。"""

    result: AnalysisResult
    words: list[TimedWord]
    language: str | None
    onsets: list[float]
    bars_per_line: int


def songs_dir() -> Path:
    from chordgen.paths import work_dir

    return work_dir() / "songs"


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def session_dir(song_id: str) -> Path:
    """控えのフォルダ。番号の形でなければ SessionNotFound（パスとして使う前に必ず通す）。"""
    if not _ID_RE.fullmatch(song_id):
        raise SessionNotFound(song_id)
    return songs_dir() / song_id


def save(song_id: str, session: Session, audio_path: Path, vocals_path: Path | None) -> None:
    import soundfile as sf

    from chordgen.audio_io import load_mono
    from chordgen.separation import read_audio

    d = session_dir(song_id)
    d.mkdir(parents=True, exist_ok=True)
    data, sr = read_audio(audio_path)
    sf.write(str(d / AUDIO_NAME), data.T.clip(-1.0, 1.0), sr, format="FLAC", subtype="PCM_16")
    if vocals_path is not None:
        mono = load_mono(vocals_path, VOCALS_RATE)
        sf.write(str(d / VOCALS_NAME), mono.clip(-1.0, 1.0), VOCALS_RATE, format="FLAC", subtype="PCM_16")
    write_result(song_id, session)
    _prune()


def write_result(song_id: str, session: Session) -> None:
    path = session_dir(song_id) / RESULT_NAME
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(dataclasses.asdict(session), ensure_ascii=False, default=str), encoding="utf-8")
    tmp.replace(path)


def load(song_id: str) -> Session:
    try:
        d = json.loads((session_dir(song_id) / RESULT_NAME).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SessionNotFound(song_id) from None
    r = d["result"]
    audio = r["audio"]
    result = AnalysisResult(
        audio=AudioInfo(Path(audio["path"]), audio["duration_sec"], audio["sample_rate"], TrackMeta(**audio["meta"])),
        meta=TrackMeta(**r["meta"]),
        beats=BeatGrid(**r["beats"]),
        key=KeyEstimate(**r["key"]) if r["key"] else None,
        chords=[ChordSegment(**c) for c in r["chords"]],
        lyrics=[_line(x) for x in r["lyrics"]] if r["lyrics"] is not None else None,
        extras=r["extras"],
        sections=[SongSection(**x) for x in r["sections"]],
        key_spans=[KeySpan(x["start"], x["end"], KeyEstimate(**x["key"])) for x in r["key_spans"]],
    )
    return Session(result=result, words=[TimedWord(**w) for w in d["words"]], language=d["language"],
                   onsets=d["onsets"], bars_per_line=d["bars_per_line"])


def _line(x: dict[str, Any]) -> AlignedLine:
    return AlignedLine(x["text"], x["char_times"], [(a, b) for a, b in x["uncertain"]])


def describe(song_id: str) -> dict[str, Any]:
    """画面に渡す控えの様子。"""
    d = session_dir(song_id)
    session = load(song_id)
    return {
        "id": song_id,
        "hasAudio": (d / AUDIO_NAME).is_file(),
        "canAlign": (d / VOCALS_NAME).is_file(),
        "lyrics": "\n".join(line.text for line in session.result.lyrics or []),
    }


def audio_path(song_id: str) -> Path:
    p = session_dir(song_id) / AUDIO_NAME
    if not p.is_file():
        raise SessionNotFound(song_id)
    return p


def remove(song_id: str) -> None:
    shutil.rmtree(session_dir(song_id), ignore_errors=True)


def id_in_document(path: Path) -> str | None:
    """出力の文書に書いてある控えの番号。"""
    try:
        song = json.loads(path.read_text(encoding="utf-8"))["song"]
        value = song.get("extensions", {}).get(SESSION_KEY)
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        return None
    return value if isinstance(value, str) and _ID_RE.fullmatch(value) else None


def _prune() -> None:
    dirs = [d for d in songs_dir().iterdir() if d.is_dir() and _ID_RE.fullmatch(d.name)]
    dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
    for d in dirs[MAX_SONGS:]:
        log.info("古い曲の控えを消します: %s", d.name)
        shutil.rmtree(d, ignore_errors=True)
