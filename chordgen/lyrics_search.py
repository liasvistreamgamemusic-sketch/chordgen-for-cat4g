"""歌詞の検索。

誰でも使える歌詞データベース LRCLIB（https://lrclib.net、登録不要）を、題名とアーティストで探す。
別の曲や別の版の歌詞を使わないよう、音源から聞き取った文字と照らし、合うものだけを選ぶ。
外へ送るのは題名とアーティストだけ。
"""

from __future__ import annotations

import difflib
import json
import logging
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from chordgen.lyrics import char_key, is_timed_char
from chordgen.types import TimedWord, TrackMeta

log = logging.getLogger(__name__)

API_URL = "https://lrclib.net/api"
USER_AGENT = "Mozilla/5.0 (compatible; lyrics-client)"  # 利用者やアプリが分かる情報は入れない
TIMEOUT_SEC = 10.0
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_QUERIES = 5
MAX_RETRY_AFTER_SEC = 5.0  # 混んでいると言われたとき、これ以内なら待って一度だけやり直す
_BUSY_STATUS = (429, 503)
DURATION_TOLERANCE_SEC = 15.0  # 前後の無音や、動画だけの前置きの分
MIN_MATCH = 0.5  # 聞き取りとの一致がこれ以上なら、同じ曲の歌詞とみなす
MIN_CHARS = 10  # これより短い歌詞や聞き取りでは、偶然の一致と区別できない
MAX_TEXT_CHARS = 20_000  # 歌詞としてありえない長さのものは、照らす前に捨てる
MAX_CANDIDATES = 10

_BRACKETS_RE = re.compile(r"【[^】]*】|\[[^\]]*\]|［[^］]*］|『(?=[^』]*$)")
_NOTE_RE = re.compile(
    r"[(（][^)）]*(official|music\s*video|\bmv\b|\bpv\b|lyrics?|audio|feat|ft\.|full|ver|公式|歌詞|音源|高音質|歌ってみた)[^)）]*[)）]",
    re.IGNORECASE)
_TAIL_RE = re.compile(
    r"\s*[/／|｜-]?\s*\b(official\s*(music\s*)?(video|audio)|music\s*video|lyrics?\s*video|mv|pv)\b.*$|\s+(feat|ft)\.?\s.*$",
    re.IGNORECASE)
_SPLIT_RE = re.compile(r"\s+[-–—/／|｜]\s+|[／｜]")


@dataclass(frozen=True)
class FoundLyrics:
    text: str
    url: str
    duration: float | None
    line_starts: tuple[float, ...] = ()  # 空行を除いた各行の歌い出し（秒）。時刻つきの歌詞が無ければ空


_LRC_RE = re.compile(r"^\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\](.*)$")

# ---- 通信しない部分 ----


def line_starts(synced: Any, text: str) -> tuple[float, ...]:
    """時刻つきの歌詞（LRC）から、text の各行の歌い出しを取り出す。行が 1 対 1 に対応しなければ空。"""
    if not isinstance(synced, str) or len(synced) > 2 * MAX_TEXT_CHARS:
        return ()
    timed = [(int(m[1]) * 60 + float(m[2]), m[3].strip()) for m in map(_LRC_RE.match, synced.splitlines()) if m]
    timed = [x for x in timed if x[1]]
    starts = tuple(t for t, _ in timed)
    if [x for _, x in timed] != [x.strip() for x in text.splitlines() if x.strip()] or list(starts) != sorted(starts):
        return ()
    return starts


def clean_title(title: str) -> str:
    """動画の題名から、曲名ではない飾り（【MV】、(Official Video) など）を除く。"""
    s = unicodedata.normalize("NFC", title)
    s = _TAIL_RE.sub("", _NOTE_RE.sub(" ", _BRACKETS_RE.sub(" ", s)))
    return re.sub(r"\s+", " ", s).strip(" -–—/／|｜")


def queries(metas: Sequence[TrackMeta]) -> list[dict[str, str]]:
    """試す検索の条件（確かなものから順に）。

    metas は、利用者が入れた題名、動画の題名、音源のタグのように、出どころの違う情報を並べたもの。
    「セレンディピティ」と入れた曲が "Serendipity" で登録されている、といった表記の違いを補う。
    """
    exact: list[dict[str, str]] = []
    loose: list[dict[str, str]] = []
    known = [m.artist.strip() for m in metas if m.artist and m.artist.strip()]
    for meta in metas:
        title = clean_title(meta.title or "")
        if not title:
            continue
        exact += [{"track_name": title, "artist_name": a} for a in known]
        parts = [p.strip() for p in _SPLIT_RE.split(title) if p.strip()]
        if len(parts) == 2:  # 「アーティスト - 曲名」と「曲名 / アーティスト」
            exact.append({"track_name": parts[1], "artist_name": parts[0]})
            exact.append({"track_name": parts[0], "artist_name": parts[1]})
        loose.append({"q": title})
    # 題名の表記がどれも違うとき。長さの近い曲だけを残し、聞き取りと照らして選ぶ
    artists = [{"q": a} for a in known]
    unique: list[dict[str, str]] = []
    for q in [*exact, *loose, *artists]:
        if q not in unique:
            unique.append(q)
    return unique[:MAX_QUERIES]


def usable(records: Any, duration: float) -> list[FoundLyrics]:
    """応答のうち、歌詞があって長さの近いもの（長さの差が小さい順）。"""
    found = []
    for r in records if isinstance(records, list) else []:
        if not isinstance(r, dict) or r.get("instrumental") or not isinstance(r.get("id"), int):
            continue
        text = r.get("plainLyrics")
        length = r.get("duration")
        length = float(length) if isinstance(length, (int, float)) else None
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS:
            continue
        if length is not None and abs(length - duration) > DURATION_TOLERANCE_SEC:
            continue
        found.append(FoundLyrics(text.strip(), f"{API_URL}/get/{r['id']}", length, line_starts(r.get("syncedLyrics"), text)))
    found.sort(key=lambda f: _distance(f, duration))
    return found[:MAX_CANDIDATES]


def _distance(f: FoundLyrics, duration: float) -> float:
    return abs(f.duration - duration) if f.duration is not None else DURATION_TOLERANCE_SEC


def match_ratio(text: str, heard: Sequence[TimedWord]) -> float:
    """歌詞と聞き取りの、順番も含めて一致する文字の割合。

    両方の長さの平均を基準にするので、どちらかが極端に短いと低くなる。
    """
    a = [char_key(c) for c in text if is_timed_char(c)]
    b = [char_key(c) for w in heard for c in w.text if is_timed_char(c)]
    if min(len(a), len(b)) < MIN_CHARS:
        return 0.0
    same = sum(m.size for m in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks())
    return 2 * same / (len(a) + len(b))


def choose(candidates: Sequence[FoundLyrics], heard: Sequence[TimedWord]) -> FoundLyrics | None:
    """聞き取りといちばん合う歌詞。どれも合わなければ None。"""
    scored = [(match_ratio(c.text, heard), -i, c) for i, c in enumerate(candidates)]
    if not scored:
        return None
    ratio, _, best = max(scored, key=lambda s: s[:2])
    log.info("見つけた歌詞と聞き取りの一致: %.0f%%", ratio * 100)
    return best if ratio >= MIN_MATCH else None


# ---- 通信する部分 ----


def _get(params: dict[str, str]) -> Any:
    url = f"{API_URL}/search?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as r:
        return json.loads(r.read(MAX_RESPONSE_BYTES))


def _get_patiently(params: dict[str, str]) -> Any:
    """混んでいると言われたら、短い間なら待って一度だけやり直す。"""
    try:
        return _get(params)
    except urllib.error.HTTPError as e:
        wait = e.headers.get("Retry-After", "") if e.headers else ""
        if e.code not in _BUSY_STATUS or not wait.isdigit() or int(wait) > MAX_RETRY_AFTER_SEC:
            raise
        time.sleep(int(wait))
        return _get(params)


def search_lyrics(metas: Sequence[TrackMeta], duration: float) -> list[FoundLyrics]:
    """歌詞の候補を探す。見つからなければ空。繋がらないときは例外を投げる。

    題名とアーティストの両方が合うものがあれば、そこでやめる。題名だけ・アーティストだけの検索には
    別の曲も混ざるので、最後まで集めて、後で聞き取りと照らす。
    """
    found: dict[str, FoundLyrics] = {}
    for q in queries(metas):
        try:
            records = _get_patiently(q)
        except urllib.error.HTTPError as e:
            if e.code in _BUSY_STATUS:
                if found:  # ここまでに見つかったものを使う
                    break
                raise RuntimeError("歌詞データベースが混んでいます。しばらくしてから解析し直すと、見つかることがあります") from e
            raise
        for f in usable(records, duration):
            found.setdefault(f.url, f)
        if found and "track_name" in q:
            break
    return sorted(found.values(), key=lambda f: _distance(f, duration))[:MAX_CANDIDATES]
