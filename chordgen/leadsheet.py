"""拍・コード・キー・区間・歌の音符を、曲全体を見るモデルで解析する。

コードは Tsumugi-Chords、拍・キー・区間・歌の音符は SheetSage2-Refined（どちらも anime-song、
コードは MIT、重みは CC BY-NC 4.0 で非商用）。日本のポップスで学習・評価されたモデルで、
分数コードとテンションが出る。重みは初回に HF_HOME へダウンロードする（約 2.9 GB）。
"""

from __future__ import annotations

import importlib.util
import logging
import tempfile
from bisect import bisect_left
from collections import Counter
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from statistics import median
from typing import Any, Iterator

from chordgen.types import BeatGrid, ChordSegment, KeyEstimate, KeySpan, LeadSheet, SongParts, SongSection

log = logging.getLogger(__name__)

# 重みの版を固定する。Refined は拍・キー・区間・メロディで同じ 1 つの版を使い、2.7 GB を二重に落とさない
CHORDS_REPO = "anime-song/Tsumugi-Chords"
CHORDS_REVISION = "a6731e1eea7353773188421702ff67049a84ce7a"
REFINED_REPO = "anime-song/SheetSage2-Refined"
REFINED_REVISION = "5e9c494941b8c0bb322d9f17f365a6f886d5e562"
REFINED_FILES = [
    "config.json",
    "sheetsage2/model.safetensors",
    "heads/beat-*.safetensors",
    "heads/chord-detail-*.safetensors",
    "heads/key-*.safetensors",
    "heads/melody-*.safetensors",
    "heads/section-*.safetensors",
]

DEFAULT_BEATS_PER_BAR = 4
_MINOR_MODES = {"minor", "dorian", "phrygian", "locrian", "aeolian"}
SNAP_SEC = 0.08  # コードの境目がこの距離に拍か拍の裏があれば、そこへそろえる（モデルの刻みは 0.04 秒）
ALTERNATIVE_BELOW = 0.7  # 確信度がこれより低いコードに「別の候補」を付ける


# ---- モデルに依存しない部分 ----


def beat_unit_of(beats_per_bar: int) -> int:
    """拍子の分母。6・9・12 拍は 8 分音符を数えているとみなす。"""
    return 8 if beats_per_bar in (6, 9, 12) else 4


def to_beat_grid(beats: list[float], downbeats: list[float]) -> BeatGrid:
    """拍と小節の頭の時刻から BeatGrid を作る。拍子は小節の拍数の最頻値。"""
    if len(beats) < 2:
        raise ValueError("拍を検出できませんでした")
    index = []
    for d in downbeats:
        i = min(range(len(beats)), key=lambda k: abs(beats[k] - d))
        if not index or i > index[-1]:
            index.append(i)
    counts = Counter(b - a for a, b in zip(index, index[1:]))
    per_bar = counts.most_common(1)[0][0] if counts else DEFAULT_BEATS_PER_BAR
    period = median(b - a for a, b in zip(beats, beats[1:]))
    return BeatGrid(beat_times=list(beats), downbeat_indices=index, bpm=round(60.0 / period, 2),
                    beats_per_bar=per_bar, beat_unit=beat_unit_of(per_bar))


def snap_chords(chords: list[ChordSegment], beats: list[float], width: float = SNAP_SEC) -> list[ChordSegment]:
    """コードの境目を、近くにある拍か拍の裏にそろえる。

    モデルは拍の上で境目を決めるが、出す時刻は 0.04 秒刻みなので、拍よりわずかに早いコードが
    前の小節の終わりに入ってしまう。
    """
    grid = sorted([*beats, *((a + b) / 2 for a, b in zip(beats, beats[1:]))])

    def snap(t: float) -> float:
        k = bisect_left(grid, t)
        near = min(grid[max(0, k - 1): k + 1], key=lambda g: abs(g - t), default=t)
        return near if abs(near - t) <= width else t

    out = []
    for c in chords:
        moved = replace(c, start=snap(c.start), end=snap(c.end))
        if moved.end > moved.start:
            out.append(moved)
    return out


def parse_key(name: str) -> KeyEstimate | None:
    """モデルのキー（"D#:major"、"A:dorian"）を長調・短調にする。"""
    tonic, _, mode = name.partition(":")
    if not tonic or tonic == "N":
        return None
    return KeyEstimate(tonic=tonic, mode="minor" if mode in _MINOR_MODES else "major")


def to_key_spans(keys: list[dict[str, Any]]) -> list[KeySpan]:
    spans = []
    for k in keys:
        est = parse_key(str(k["key"]))
        if est is not None and k["end"] > k["start"]:
            spans.append(KeySpan(float(k["start"]), float(k["end"]), est))
    return spans


def main_key(spans: list[KeySpan]) -> KeyEstimate | None:
    """いちばん長く続くキー。"""
    total: dict[tuple[str, str], float] = {}
    for s in spans:
        k = (s.key.tonic, s.key.mode)
        total[k] = total.get(k, 0.0) + s.end - s.start
    if not total:
        return None
    (tonic, mode), length = max(total.items(), key=lambda kv: kv[1])
    return KeyEstimate(tonic=tonic, mode=mode, confidence=round(length / sum(total.values()), 3))  # type: ignore[arg-type]


def cat4g_symbol(symbol: str) -> str:
    """モデルのコード名（"Bm7-5"、"AM7(9)"）を、cat4g と今までの出力の書き方にそろえる。

    cat4g は mM7・augM7 の M7 を maj7 と書くと読めないので、そこは変えない。
    """
    body, slash, bass = symbol.partition("/")
    root = body[:2] if body[1:2] in ("#", "b") else body[:1]
    quality = body[len(root):]
    if quality.startswith("M7"):
        quality = "maj7" + quality[2:]
    quality = quality.replace("7-5", "7b5")
    return root + quality + slash + bass


def quality_family(quality: str) -> str:
    """確信度を足し合わせる単位（長・短・減・増・sus）。テンションの違いは同じ仲間とみなす。"""
    for head in ("sus", "dim", "aug"):
        if head in quality:
            return head
    if quality.startswith("m7-5"):
        return "dim"
    return "min" if quality.startswith("m") else "maj"


# ---- モデルを使う部分 ----


@contextmanager
def _readable(audio_path: Path) -> Iterator[Path]:
    """モデルは soundfile で読むので、読めない形式（m4a など）は一時的に wav にする。"""
    import soundfile as sf

    try:
        sf.info(str(audio_path))
    except sf.LibsndfileError:
        from chordgen.separation import read_audio

        data, sr = read_audio(audio_path)
        with tempfile.TemporaryDirectory(prefix="chordgen-") as d:
            wav = Path(d) / "audio.wav"
            sf.write(str(wav), data.T, sr)
            yield wav
    else:
        yield audio_path


def _refined_folder() -> Path:
    from huggingface_hub import snapshot_download

    return Path(snapshot_download(REFINED_REPO, revision=REFINED_REVISION, allow_patterns=REFINED_FILES))


def _confidence(detail, bass, chord, frame_rate: float, qualities) -> tuple[float, str | None]:
    """コード 1 つの確信度と、別の候補（ルートか仲間が違うもののうち最も確からしいもの）。"""
    from tsumugi_chords.decode import chord_symbol

    a = int(chord.start * frame_rate)
    b = max(a + 1, int(chord.end * frame_rate))
    p = detail[a:b].mean(0)
    n = len(qualities)
    table = p[: 12 * n].reshape(n, 12)
    families = [quality_family(q) for q in qualities]
    own = quality_family(chord.quality)
    same = [i for i, f in enumerate(families) if f == own]
    root_family = float(table[same, chord.root].sum())
    bass_pc = chord.bass if chord.bass is not None else chord.root
    bass_p = bass[a:b].mean(0)
    # ベースの確からしさは、12（ルートと同じ）を含めて見る
    p_bass = float(bass_p[bass_pc] + (bass_p[12] if bass_pc == chord.root else 0.0))
    conf = root_family * min(1.0, 0.5 + p_bass / 2)
    other = table.copy()
    other[same, chord.root] = 0.0
    q, root = divmod(int(other.argmax()), 12)
    return conf, cat4g_symbol(chord_symbol(root, qualities[q], None))


def _require_models() -> None:
    """前の版のままのフォルダに上書きしたときなど、ライブラリが足りなければ入れ方を知らせる。"""
    missing = [m for m in ("tsumugi_chords", "sheetsage2_refined") if importlib.util.find_spec(m) is None]
    if missing:
        raise RuntimeError(f"解析に要るライブラリ（{'、'.join(missing)}）が入っていません。setup.bat を一度実行してください")


def analyze_lead_sheet(audio_path: Path, device: str) -> LeadSheet:
    """拍・小節・キー・コードを解析する。コードの境目は拍（か拍の裏）にそろえて返す。"""
    _require_models()
    from tsumugi_chords import HeadChords
    from tsumugi_chords.heads import FRAME_RATE
    from tsumugi_chords.theory import QUALITIES

    model = HeadChords.load(CHORDS_REPO, device, CHORDS_REVISION, keys_model=_refined_folder())
    with _readable(Path(audio_path)) as path:
        info = model.beats_and_keys(path)
        probs = model.probabilities(path, info)
    found = model.decoder(probs["detail"], probs["bass"], probs["boundary"],
                          info["beats"], info["downbeats"], info["keys"])
    chords = []
    for c in found:
        if c.root is None:
            chords.append(ChordSegment(c.start, c.end, "N"))
            continue
        conf, alternative = _confidence(probs["detail"], probs["bass"], c, FRAME_RATE, QUALITIES)
        extras = {"alternative": alternative} if alternative and conf < ALTERNATIVE_BELOW else {}
        chords.append(ChordSegment(c.start, c.end, c.label, confidence=round(conf, 3), extras=extras,
                                   symbol=cat4g_symbol(c.symbol)))
    spans = to_key_spans(info["keys"])
    return LeadSheet(beats=to_beat_grid(info["beats"], info["downbeats"]), key=main_key(spans),
                     chords=snap_chords(chords, info["beats"]), key_spans=spans)


def analyze_parts(audio_path: Path, device: str) -> SongParts:
    """区間（イントロ・サビなど）と、歌のメロディの音の出だしを調べる。"""
    from sheetsage2_refined.melody import HeadMelody
    from sheetsage2_refined.sections import HeadSections

    folder = _refined_folder()
    with _readable(Path(audio_path)) as path:
        found = HeadSections.load(folder, device).transcribe(path)["sections"]
        notes = HeadMelody.load(folder, device=device).transcribe(path)["notes"]
    return SongParts(
        sections=[SongSection(float(s["start"]), float(s["end"]), str(s["label"])) for s in found],
        sung_onsets=sorted(float(n["start"]) for n in notes if n["track"] == 0),
    )
