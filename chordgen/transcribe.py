"""歌詞の聞き取り。

3 通り（ボーカルだけを Whisper、原曲を Whisper、ボーカルだけを Qwen3-ASR）で聞き取り、文字の
食い違いを突き合わせる。土台はボーカルだけの Whisper で、ほかの 2 つが同じ答えならそちらに直し、
直した所と、3 つとも違う所には「聞き取りが怪しい範囲」として印を付ける。
"""

from __future__ import annotations

import difflib
import logging
import re
import warnings
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from chordgen.lyrics import (
    QWEN_LANGUAGES,
    SAMPLE_RATE,
    char_key,
    is_timed_char,
    load_audio_16k,
    release_gpu,
    resolve_model_name,
    use_cpu_timing_kernels,
)
from chordgen.types import AlignedLine, TimedWord, Transcript

log = logging.getLogger(__name__)

QWEN_ASR_REPO = "Qwen/Qwen3-ASR-1.7B-hf"
QWEN_ASR_REVISION = "bcd2b5b7f32b480ab5790554cfa8347f246a14f3"

MAX_CHUNK_SEC = 30  # Qwen に一度に渡す長さ
MIN_CHUNK_SEC = 15
QWEN_MAX_NEW_TOKENS = 400
# この文字数を超える食い違いは、片方が丸ごと聞き落としているとみなして直さない
MAX_FIX_CHARS = 12
NEARBY_CHARS = 3  # 3 つめの答えを探すときに前後へ広げる文字数
LOW_PROBABILITY = 0.4  # Whisper の自信がこれより低い文字は、一致していても怪しいとする
HALLUCINATION_SILENCE_SEC = 2.0
BASE_BEAM_SIZE = 5  # 土台の聞き取りで、同時に比べる候補の数（Whisper の CLI の既定と同じ。1 だと走らせるたびに揺れやすい）

# 学習した動画の字幕に由来する、歌われていない決まり文句。無音や終わりで出やすい
_BOILERPLATE_RE = re.compile(
    r"(ご視聴|ご清聴)(いただき)?(まして)?(、)?(誠に)?ありがとうございま(した|す)[。.!！]*"
    r"|チャンネル登録(と高評価)?(を)?(よろしく)?お願い(いた)?します[。.!！]*"
)


@dataclass
class HeardChar:
    """聞き取った 1 文字。line は行の番号。"""

    char: str
    line: int
    start: float
    probability: float = 1.0
    doubtful: bool = False


# ---- モデルに依存しない部分 ----


def _keys(chars: Sequence[HeardChar] | str) -> list[str]:
    return [char_key(c if isinstance(c, str) else c.char) for c in chars]


def _matching_span(ops: list[tuple[str, int, int, int, int]], i1: int, i2: int) -> tuple[int, int]:
    """土台の i1〜i2 に当たる、相手の側の範囲。"""
    lo: int | None = None
    hi = 0
    for tag, a1, a2, b1, b2 in ops:
        if tag == "equal":
            x1, x2 = max(a1, i1), min(a2, i2)
            if x1 > x2 or (x1 == x2 and i1 != i2):
                continue
            start, end = b1 + x1 - a1, b1 + x2 - a1
        else:
            if a2 < i1 or a1 > i2 or (i1 != i2 and (a2 == i1 or a1 == i2)):
                continue
            start, end = b1, b2
        lo = start if lo is None else min(lo, start)
        hi = max(hi, end)
    return (lo, hi) if lo is not None else (0, 0)


def merge_hearings(base: list[HeardChar], second: str, third: str) -> list[HeardChar]:
    """土台の文字を、ほかの 2 つの聞き取りと照らして直し、決まらない所に印を付ける。

    second と third は文字・数字だけの文字列。空なら、その聞き取りは無かったものとして扱う。
    """
    if not second and not third:
        return base
    kb, k2, k3 = _keys(base), _keys(second), _keys(third)
    if not second or not third:  # 2 つしかなければ直さず、食い違いに印だけ付ける
        ops = difflib.SequenceMatcher(None, kb, k2 or k3, autojunk=False).get_opcodes()
        out = list(base)
        for tag, i1, i2, _, _ in ops:
            if tag != "equal":
                _mark(out, i1, i2)
        return out

    ops2 = difflib.SequenceMatcher(None, kb, k2, autojunk=False).get_opcodes()
    ops3 = difflib.SequenceMatcher(None, kb, k3, autojunk=False).get_opcodes()
    out: list[HeardChar] = []
    for tag, i1, i2, j1, j2 in ops2:
        own = [HeardChar(c.char, c.line, c.start, c.probability, c.doubtful) for c in base[i1:i2]]
        if tag == "equal":
            out += own
            continue
        lo, hi = _matching_span(ops3, i1, i2)
        exact = "".join(k3[lo:hi])
        near = "".join(k3[max(0, lo - NEARBY_CHARS): hi + NEARBY_CHARS])
        mine, theirs = "".join(kb[i1:i2]), "".join(k2[j1:j2])
        if mine and mine == exact:  # 土台と 3 つめが同じ
            out += own
        elif theirs and theirs in near and (not mine or mine not in near) and j2 - j1 <= MAX_FIX_CHARS:
            out += _replacement(second[j1:j2], own, base, i1)
        elif own:
            _mark(own, 0, len(own))
            out += own
        elif base:  # 土台だけに無い文字。前の文字に印を付けて、抜けを知らせる
            _mark(out, len(out) - 1, len(out))
    return out


def _replacement(text: str, own: list[HeardChar], base: list[HeardChar], at: int) -> list[HeardChar]:
    """text を、置き換える文字の行と時刻に割り付ける。多数決も誤ることがあるので、印を付けておく。"""
    if own:
        line, start = own[0].line, own[0].start
        end = own[-1].start
    else:
        prev = base[at - 1] if at > 0 else base[0]
        line, start, end = prev.line, prev.start, prev.start
    step = (end - start) / len(text) if text else 0.0
    return [HeardChar(c, line, start + step * k, doubtful=True) for k, c in enumerate(text)]


def _mark(chars: list[HeardChar], a: int, b: int) -> None:
    for i in range(max(0, a), min(b, len(chars))):
        c = chars[i]
        chars[i] = HeardChar(c.char, c.line, c.start, c.probability, True)


def heard_chars(segments: Sequence[dict]) -> list[HeardChar]:
    """Whisper の結果（行ごとの単語）を 1 文字ずつにする。決まり文句と、時刻のない行は除く。"""
    out: list[HeardChar] = []
    for li, seg in enumerate(segments):
        text = "".join(w["word"] for w in seg["words"])
        drop = [m.span() for m in _BOILERPLATE_RE.finditer(text)]
        pos = 0
        for w in seg["words"]:
            n = len(w["word"])
            for k, ch in enumerate(w["word"]):
                if any(a <= pos + k < b for a, b in drop):
                    continue
                t = w["start"] + (w["end"] - w["start"]) * k / n
                out.append(HeardChar(ch, li, t, float(w.get("probability", 1.0))))
            pos += n
    return out


def to_lines(chars: Sequence[HeardChar]) -> list[AlignedLine]:
    """文字の列を行にまとめる。空白だけの行は除き、行頭と行末の空白を落とす。"""
    by_line: dict[int, list[HeardChar]] = {}
    for c in chars:
        by_line.setdefault(c.line, []).append(c)
    lines = []
    for _, cs in sorted(by_line.items()):
        while cs and cs[0].char.isspace():
            cs = cs[1:]
        while cs and cs[-1].char.isspace():
            cs = cs[:-1]
        if not any(is_timed_char(c.char) for c in cs):
            continue
        spans: list[tuple[int, int]] = []
        for i, c in enumerate(cs):
            if is_timed_char(c.char) and (c.doubtful or c.probability < LOW_PROBABILITY):
                if spans and spans[-1][1] == i:
                    spans[-1] = (spans[-1][0], i + 1)
                else:
                    spans.append((i, i + 1))
        lines.append(AlignedLine(
            text="".join(c.char for c in cs),
            char_times=[c.start if is_timed_char(c.char) else None for c in cs],
            uncertain=spans,
        ))
    return lines


def letters_only(text: str) -> str:
    return "".join(c for c in text if is_timed_char(c))


# ---- モデルを使う部分 ----


def _whisper_segments(model, audio, language: str | None, beam_size: int | None = None) -> tuple[list[dict], str]:
    with warnings.catch_warnings():
        # GPU 用の部品は使わないと決めている（use_cpu_timing_kernels）ので、毎回の知らせは出さない
        warnings.filterwarnings("ignore", message="Failed to launch Triton kernels")
        r = model.transcribe(
            audio, language=language, word_timestamps=True, condition_on_previous_text=False,
            hallucination_silence_threshold=HALLUCINATION_SILENCE_SEC, verbose=None,
            fp16=model.device.type != "cpu", beam_size=beam_size,
        )
    return [s for s in r["segments"] if s.get("words")], str(r["language"])


def _quiet_cuts(audio) -> list[int]:
    """静かな所で、MAX_CHUNK_SEC 以下に区切る位置（サンプル）。"""
    import numpy as np

    cuts = [0]
    hop = SAMPLE_RATE // 10
    while len(audio) - cuts[-1] > MAX_CHUNK_SEC * SAMPLE_RATE:
        a = cuts[-1] + MIN_CHUNK_SEC * SAMPLE_RATE
        w = audio[a: cuts[-1] + MAX_CHUNK_SEC * SAMPLE_RATE]
        energy = [float(np.square(w[i: i + 2 * hop]).mean()) for i in range(0, len(w) - 2 * hop, hop)]
        cuts.append(a + int(np.argmin(energy)) * hop + hop)
    cuts.append(len(audio))
    return cuts


def _qwen_text(audio, language: str, device: str) -> str:
    """Qwen3-ASR で聞き取った文字（文字・数字だけ）。対応しない言語なら空。"""
    name = QWEN_LANGUAGES.get(language)
    if name is None:
        return ""
    import torch
    from transformers import AutoModelForMultimodalLM, AutoProcessor

    processor = AutoProcessor.from_pretrained(QWEN_ASR_REPO, revision=QWEN_ASR_REVISION)
    # use_kernels: 追加のライブラリ（kernels）が要る GPU 用の部品を使わない
    model = AutoModelForMultimodalLM.from_pretrained(
        QWEN_ASR_REPO, revision=QWEN_ASR_REVISION, use_kernels=False,
        dtype=torch.float32 if device == "cpu" else torch.bfloat16,
    ).to(device).eval()
    cuts = _quiet_cuts(audio)
    texts = []
    for a, b in zip(cuts, cuts[1:]):
        inputs = processor.apply_transcription_request(audio=audio[a:b], language=name).to(model.device, model.dtype)
        with torch.inference_mode():
            ids = model.generate(**inputs, max_new_tokens=QWEN_MAX_NEW_TOKENS, do_sample=False)
        parsed = processor.decode(ids[:, inputs["input_ids"].shape[1]:], return_format="parsed")[0]
        texts.append((parsed["transcription"] if isinstance(parsed, dict) else parsed) or "")
    return letters_only("".join(texts))


def transcribe_lyrics(
    vocals_path: Path,
    mix_path: Path,
    device: str,
    language: str | None = None,
    *,
    cross_check: bool | Callable[[list[TimedWord]], bool] = True,
) -> Transcript:
    """歌詞を聞き取る。cross_check が False なら、ボーカルだけの Whisper だけで済ませる（時刻の手がかり用）。
    関数なら、その 1 回目の結果を渡して、ほかの聞き取りとの照合が要るかを決めさせる。

    歌が見つからなければ lines は空。照合のための聞き取りが失敗したら、警告して残りだけで続ける。
    """
    import whisper

    from chordgen.paths import models_dir

    vocals = load_audio_16k(vocals_path)
    root = models_dir() / "whisper"
    root.mkdir(parents=True, exist_ok=True)
    use_cpu_timing_kernels()
    model = whisper.load_model(resolve_model_name(), device=device, download_root=str(root))
    second = ""
    try:
        segments, lang = _whisper_segments(model, vocals, language, BASE_BEAM_SIZE)
        chars = heard_chars(segments)
        words = _to_words(chars)
        check = bool(chars) and (cross_check(words) if callable(cross_check) else cross_check)
        if check:
            second = _try("原曲での聞き取り", lambda: letters_only(
                "".join(c.char for c in heard_chars(_whisper_segments(model, load_audio_16k(mix_path), lang)[0]))))
    finally:
        model = None
        release_gpu()
    if not check:
        return Transcript(lines=to_lines(chars), words=words, language=lang)

    third = _try("Qwen3-ASR での聞き取り", lambda: _qwen_text(vocals, lang, device))
    release_gpu()
    letters = [c for c in chars if is_timed_char(c.char)]
    merged = merge_hearings(letters, second, third)
    return Transcript(lines=to_lines(_restore_marks(chars, merged)), words=words, language=lang)


def _to_words(chars: Sequence[HeardChar]) -> list[TimedWord]:
    words = [TimedWord(c.char, c.start, c.start) for c in chars if is_timed_char(c.char)]
    for w, nxt in zip(words, words[1:]):
        w.end = max(w.start, nxt.start)
    return words


def _restore_marks(original: Sequence[HeardChar], merged: Sequence[HeardChar]) -> list[HeardChar]:
    """照合で外した空白・記号を、同じ行の元の場所（直前の文字の後ろ）に戻す。"""
    out = list(merged)
    prev: HeardChar | None = None
    for c in original:
        if is_timed_char(c.char):
            prev = c
            continue
        at = 0
        for i, m in enumerate(out):
            if m.line < c.line or (m.line == c.line and prev is not None and prev.line == c.line
                                   and m.start <= prev.start):
                at = i + 1
        out.insert(at, c)
    return out


def _try(name: str, fn: Callable[[], str]) -> str:
    try:
        return fn()
    except Exception as e:  # 照合は無くても歌詞は出せる
        log.warning("%sに失敗したので、照合せずに続けます: %s: %s", name, type(e).__name__, e)
        return ""
