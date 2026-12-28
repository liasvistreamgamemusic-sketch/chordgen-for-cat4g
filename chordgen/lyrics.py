"""歌詞の位置合わせ（処理の流れの 7）。

歌詞の行と、聞き取り（chordgen.transcribe）で得たおおよその時刻から、各文字の時刻を決める。
1. 歌詞と聞き取りを文字単位で照合し、行ごとのおおよその時刻を出す。
2. 近い行を 25 秒以内にまとめ、その区間の歌声に Qwen3-ForcedAligner で文字を合わせる。
   （曲全体を一度に合わせると、くり返しのある歌では大きくずれる）
3. 歌のメロディの音の出だしが近くにあれば、そこへ寄せる。
2 が使えないとき（対応しない言語など）は 1 の時刻を使う。

torch などは関数の中で読み込む。モデルに依存しない部分は import だけで使える。
"""

from __future__ import annotations

import bisect
import difflib
import logging
import os
import sys
import types
import unicodedata
from collections.abc import Sequence
from pathlib import Path

import numpy as np

from chordgen.types import AlignedLine, TimedWord

log = logging.getLogger(__name__)

# モデルの大きさ。引数 → 環境変数 → 既定の順に決める。
# 既定は large-v3（turbo はデコーダが 4 層しかなく、単語の時刻の精度が落ちるという報告がある）
WHISPER_MODEL_ENV = "CHORDGEN_WHISPER_MODEL"
DEFAULT_WHISPER_MODEL = "large-v3"

SAMPLE_RATE = 16000  # Whisper の入力

# 時刻の取れた文字の割合がこれより低い行は、合わせ損ねとみなして全部 None にする。
# 聞き取りとの照合で、偶然一致した数文字だけに時刻が付くのを防ぐ。
# 歌われた行なら、漢字とかなの違いを除いて半分以上の文字が一致する
MIN_LINE_RATIO = 0.5
MIN_LINE_RATIO_CHARS = 4  # この文字数より短い行には上の判定を使わない

QWEN_ALIGNER_REPO = "Qwen/Qwen3-ForcedAligner-0.6B-hf"
QWEN_ALIGNER_REVISION = "c07281df297b9905d24a508279258cccf987a064"
# Whisper の言語コード → Qwen の言語名（聞き取りと位置合わせの両方が対応する言語）
QWEN_LANGUAGES = {
    "ja": "Japanese", "en": "English", "zh": "Chinese", "yue": "Cantonese", "ko": "Korean", "fr": "French",
    "de": "German", "it": "Italian", "pt": "Portuguese", "ru": "Russian", "es": "Spanish",
}
MAX_GROUP_SEC = 25.0  # 一度に合わせる長さ
GROUP_MARGIN_SEC = 0.5  # 区間の前後に足す余白
MIN_LINE_SEC = 1.0  # 時刻の分からない行に見込む最低の長さ
DISAGREE_SEC = 0.4  # 細かい位置合わせが聞き取りとこれを超えて違えば、聞き取りの時刻を採る
MAX_LINE_GAP_SEC = 6.0  # 1 行の中でこれより長く間が空けば、文字の少ない側を合わせ損ねとみなす
MIN_ANCHORS = 5  # 時刻つきの歌詞を使うのに要る、照らせる行の数
MAX_ANCHOR_SPREAD_SEC = 0.7  # 時刻つきの歌詞と聞き取りの差のばらつき（中央値）がこれを超えたら、別の版とみなす
ANCHOR_SLACK_SEC = 0.5  # 次の行の歌い出しを、これだけ過ぎた文字までは前の行の文字とみなす
SEC_PER_CHAR = 0.25  # 時刻の手がかりが無い行で見込む、1 文字の長さ
SNAP_SEC = 0.1  # 歌の音の出だしがこの距離にあれば、そこへ寄せる
# LCS の表の大きさの上限（int32 で約 100MB）。超えたら difflib で近似する
_LCS_MAX_CELLS = 25_000_000


# ---------------------------------------------------------------------------
# モデルに依存しない部分
# ---------------------------------------------------------------------------


def split_lyrics_lines(lyrics_text: str) -> list[str]:
    """歌詞を行に分ける。行頭末の空白だけ除き、空行（連の区切り）は捨てる。文字は変えない。"""
    text = lyrics_text.removeprefix("\ufeff")  # BOM
    return [s for line in text.splitlines() if (s := line.strip())]


def guess_language(lines: Sequence[str]) -> str | None:
    """歌詞の文字から言語を推定する。かな・漢字があれば "ja"、ハングルがあれば "ko"、なければ None。

    None のときは Whisper の自動判定に任せる。漢字だけの中国語の歌詞は "ja" になるので、
    その場合は呼び出し側が language="zh" を渡す。
    """
    has_hangul = has_han = False
    for line in lines:
        for ch in line:
            cp = ord(ch)
            if 0x3040 <= cp <= 0x30FF or 0x31F0 <= cp <= 0x31FF or 0xFF66 <= cp <= 0xFF9F:
                return "ja"  # ひらがな・カタカナ（半角を含む）
            if 0xAC00 <= cp <= 0xD7AF or 0x1100 <= cp <= 0x11FF or 0x3130 <= cp <= 0x318F:
                has_hangul = True
            elif 0x4E00 <= cp <= 0x9FFF or 0x3400 <= cp <= 0x4DBF or 0xF900 <= cp <= 0xFAFF:
                has_han = True
    if has_hangul:
        return "ko"
    if has_han:
        return "ja"
    return None


def is_timed_char(ch: str) -> bool:
    """時刻を付ける文字か（文字・数字・結合記号）。空白・記号・絵文字は付けない。"""
    return unicodedata.category(ch)[0] in "LNM"


def char_key(ch: str) -> str:
    """照合用の正規化（NFKC、大文字小文字、カタカナ → ひらがな）。"""
    s = unicodedata.normalize("NFKC", ch).casefold()
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


def _word_chars(words: Sequence[TimedWord]) -> tuple[list[str], list[float]]:
    """単語の列を文字の列にし、各文字の時刻を単語の中で線形補間する。"""
    keys: list[str] = []
    times: list[float] = []
    for w in words:
        if not w.end >= w.start:  # NaN や逆転は時刻なし
            continue
        chars = [c for c in w.text if is_timed_char(c)]
        n = len(chars)
        for k, c in enumerate(chars):
            keys.append(char_key(c))
            times.append(w.start + (w.end - w.start) * k / n)
    return keys, times


def _lcs_pairs(a: Sequence[str], b: Sequence[str]) -> list[tuple[int, int]]:
    """2 つの列の最長共通部分列で対応する添字の組（両方とも昇順）。"""
    n, m = len(a), len(b)
    if n == 0 or m == 0:
        return []
    if list(a) == list(b):
        return [(i, i) for i in range(n)]
    if n * m > _LCS_MAX_CELLS:
        sm = difflib.SequenceMatcher(None, list(a), list(b), autojunk=False)
        return [(blk.a + k, blk.b + k) for blk in sm.get_matching_blocks() for k in range(blk.size)]

    vocab: dict[str, int] = {}
    ai = np.array([vocab.setdefault(k, len(vocab)) for k in a], dtype=np.int32)
    bi = np.array([vocab.setdefault(k, len(vocab)) for k in b], dtype=np.int32)
    dp = np.zeros((n + 1, m + 1), dtype=np.int32)
    for i in range(1, n + 1):
        # dp[i][j] = max(dp[i-1][j], dp[i-1][j-1] + 一致, dp[i][j-1]) は j についての累積最大で書ける
        t = np.maximum(dp[i - 1, 1:], dp[i - 1, :-1] + (bi == ai[i - 1]))
        dp[i, 1:] = np.maximum.accumulate(t)

    pairs: list[tuple[int, int]] = []
    i, j = n, m
    while i > 0 and j > 0:
        if ai[i - 1] == bi[j - 1] and dp[i, j] == dp[i - 1, j - 1] + 1:
            pairs.append((i - 1, j - 1))
            i -= 1
            j -= 1
        elif dp[i - 1, j] >= dp[i, j - 1]:
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    return pairs


def _keep_monotonic(times: list[float | None]) -> list[float | None]:
    """時刻の最長の非減少部分列だけを残し、ほかを None にする（前後の逆転を直す）。"""
    idx = [i for i, t in enumerate(times) if t is not None]
    if not idx:
        return list(times)
    tails: list[float] = []  # 長さ k+1 の部分列の末尾の最小値
    tail_pos: list[int] = []
    prev: dict[int, int | None] = {}
    for i in idx:
        t = times[i]
        assert t is not None
        k = bisect.bisect_right(tails, t)
        prev[i] = tail_pos[k - 1] if k > 0 else None
        if k == len(tails):
            tails.append(t)
            tail_pos.append(i)
        else:
            tails[k] = t
            tail_pos[k] = i
    keep: set[int] = set()
    cur: int | None = tail_pos[-1]
    while cur is not None:
        keep.add(cur)
        cur = prev[cur]
    return [t if i in keep else None for i, t in enumerate(times)]


def _fill_inner_gaps(times: list[float | None]) -> list[float | None]:
    """時刻のある文字にはさまれた None を線形補間する。両端の None はそのまま。"""
    out = list(times)
    anchors = [i for i, t in enumerate(out) if t is not None]
    for a, b in zip(anchors, anchors[1:]):
        ta, tb = out[a], out[b]
        assert ta is not None and tb is not None
        for k in range(a + 1, b):
            out[k] = ta + (tb - ta) * (k - a) / (b - a)
    return out


def _drop_failed_lines(times: list[float | None], by_line: dict[int, list[int]]) -> list[float | None]:
    """時刻の取れた文字の割合が MIN_LINE_RATIO より低い行を全部 None にする。"""
    out = list(times)
    for ks in by_line.values():
        n_timed = sum(out[k] is not None for k in ks)
        if len(ks) >= MIN_LINE_RATIO_CHARS and n_timed < MIN_LINE_RATIO * len(ks):
            for k in ks:
                out[k] = None
    return out


def build_aligned_lines(lines: Sequence[str], words: Sequence[TimedWord]) -> list[AlignedLine]:
    """単語の時刻の列と歌詞の行から AlignedLine を作る（モデルに依存しない）。

    lines は split_lyrics_lines() の結果（各行がそのまま AlignedLine.text になる）。
    words は音源の時刻順に並んだ単語で、書き起こしでも align の結果でもよい。歌詞と単語を
    文字単位で照合し（NFKC・大文字小文字・カタカナとひらがなの違いは同一視）、一致した文字に
    単語の中で線形補間した時刻を写す。そのあと行をまたいで時刻が単調に増えるよう外れた時刻を
    捨て、行の中ではさまれた文字を補間する。空白・記号・絵文字と、時刻の取れなかった行は None。
    """
    # 歌詞の側の、時刻を付ける文字（行の番号、行の中の位置）
    pos: list[tuple[int, int]] = []
    lyr_keys: list[str] = []
    for li, text in enumerate(lines):
        for ci, ch in enumerate(text):
            if is_timed_char(ch):
                pos.append((li, ci))
                lyr_keys.append(char_key(ch))

    hyp_keys, hyp_times = _word_chars(words)
    times: list[float | None] = [None] * len(pos)
    for i, j in _lcs_pairs(lyr_keys, hyp_keys):
        times[i] = hyp_times[j]
    by_line: dict[int, list[int]] = {}
    for k, (li, _) in enumerate(pos):
        by_line.setdefault(li, []).append(k)

    # 合わせ損ねた行を先に除いてから単調性を直し（外れた行の時刻に正しい行が引きずられない）、
    # もう一度合わせ損ねを判定して、行の中ではさまれた文字を補間する
    times = _drop_failed_lines(times, by_line)
    times = _keep_monotonic(times)
    times = _drop_failed_lines(times, by_line)
    for ks in by_line.values():
        for k, t in zip(ks, _fill_inner_gaps([times[k] for k in ks])):
            times[k] = t

    char_times: list[list[float | None]] = [[None] * len(text) for text in lines]
    for (li, ci), t in zip(pos, times):
        if t is not None:
            char_times[li][ci] = round(float(t), 3)
    return [AlignedLine(text=text, char_times=ct) for text, ct in zip(lines, char_times)]


# ---------------------------------------------------------------------------
# モデルを使う部分
# ---------------------------------------------------------------------------


def resolve_model_name(model_name: str | None = None) -> str:
    """使う Whisper のモデル名（"tiny"・"base"・"large-v3"・"turbo" など、または .pt のパス）。"""
    return model_name or os.environ.get(WHISPER_MODEL_ENV) or DEFAULT_WHISPER_MODEL


def load_audio_16k(audio_path: Path) -> np.ndarray:
    """16kHz の float32 モノラルで読む（Whisper の入力。ffmpeg の CLI は使わない）。"""
    from chordgen.audio_io import load_mono

    return np.ascontiguousarray(load_mono(Path(audio_path), SAMPLE_RATE), dtype=np.float32)


def use_cpu_timing_kernels() -> None:
    """Whisper の DTW と median filter を CPU 版に固定する。

    GPU のときの Triton のカーネルは Windows・ROCm では入らないか動かないことがある。
    whisper は RuntimeError なら CPU 版に切り替えるので、Triton の代わりに RuntimeError を
    投げる部品を差し込む（行列は小さく、CPU 版でも遅くならない）。
    """
    import whisper.timing

    def _unavailable(*args, **kwargs):
        raise RuntimeError("chordgen: Triton のカーネルは使わない")

    whisper.timing.dtw_cuda = _unavailable
    stub = types.ModuleType("whisper.triton_ops")
    stub.median_filter_cuda = _unavailable  # type: ignore[attr-defined]
    stub.dtw_kernel = _unavailable  # type: ignore[attr-defined]
    sys.modules["whisper.triton_ops"] = stub


def release_gpu() -> None:
    """消したモデルの GPU のメモリを空ける。"""
    import gc

    import torch

    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


# ---------------------------------------------------------------------------
# 位置合わせ
# ---------------------------------------------------------------------------


def line_windows(lines: Sequence[AlignedLine], duration: float) -> list[tuple[float, float]]:
    """各行を歌っている、おおよその区間。時刻の分からない行は、前後の行の間を等分する。"""
    known: list[tuple[float, float] | None] = []
    for line in lines:
        ts = [t for t in line.char_times if t is not None]
        known.append((min(ts), max(ts)) if ts else None)
    out: list[tuple[float, float]] = []
    i = 0
    while i < len(lines):
        w = known[i]
        if w is not None:
            out.append(w)
            i += 1
            continue
        j = i
        while j < len(lines) and known[j] is None:
            j += 1
        a = out[-1][1] if out else 0.0
        nxt = known[j] if j < len(lines) else None
        b = max(nxt[0] if nxt else duration, a)
        step = (b - a) / (j - i)
        out += [(a + step * k, a + step * (k + 1)) for k in range(j - i)]
        i = j
    return out


def group_lines(windows: Sequence[tuple[float, float]], max_sec: float = MAX_GROUP_SEC) -> list[tuple[int, int]]:
    """続く行を、合わせて max_sec 以内になるようにまとめる（行の番号の範囲、終わりは含まない）。"""
    groups: list[tuple[int, int]] = []
    for i, (_, end) in enumerate(windows):
        if groups and end - windows[groups[-1][0]][0] <= max_sec:
            groups[-1] = (groups[-1][0], i + 1)
        else:
            groups.append((i, i + 1))
    return groups


def snap_to_onsets(lines: Sequence[AlignedLine], onsets: Sequence[float], width: float = SNAP_SEC) -> list[AlignedLine]:
    """文字の時刻を、width 秒以内にある歌の音の出だしへ寄せる。前の文字より前には戻さない。"""
    ordered = sorted(onsets)
    prev = float("-inf")
    out = []
    for line in lines:
        times: list[float | None] = []
        for t in line.char_times:
            if t is None:
                times.append(None)
                continue
            k = bisect.bisect_left(ordered, t)
            near = [o for o in ordered[max(0, k - 1): k + 1] if abs(o - t) <= width]
            t = max(min(near, key=lambda o: abs(o - t)) if near else t, prev)
            times.append(round(t, 3))
            prev = t
        out.append(AlignedLine(text=line.text, char_times=times, uncertain=list(line.uncertain)))
    return out


def _first(line: AlignedLine) -> float | None:
    return next((t for t in line.char_times if t is not None), None)


def reconcile(fine: Sequence[AlignedLine], rough: Sequence[AlignedLine],
              limit: float = DISAGREE_SEC) -> list[AlignedLine]:
    """細かい位置合わせのうち、聞き取りの時刻と大きく違う文字を、聞き取りの時刻に置き換える。

    細かい位置合わせは普段は正確だが、区間の最初の文字を区間の頭に張り付けるなど、大きく外すことがある。
    聞き取りは一定の割合で早めに出るので、その分（差の中央値）を足して比べる。
    """
    pairs = [(a, b) for f, r in zip(fine, rough) for a, b in zip(f.char_times, r.char_times)]
    diffs = [a - b for a, b in pairs if a is not None and b is not None]
    bias = float(np.median(diffs)) if diffs else 0.0
    times: list[float | None] = []
    for a, b in pairs:
        keep = b is None or (a is not None and abs(a - b - bias) <= limit)
        times.append(a if keep else b + bias)
    times = _keep_monotonic(times)
    out, k = [], 0
    for line in fine:
        n = len(line.text)
        kept = _drop_strays(times[k: k + n])
        out.append(AlignedLine(line.text, _fill_inner_gaps_of(line.text, kept), list(line.uncertain)))
        k += n
    return out


def _drop_strays(times: Sequence[float | None]) -> list[float | None]:
    """長い間で切れた時刻のうち、文字のいちばん多いまとまりだけを残す。"""
    groups: list[list[int]] = []
    for i, t in enumerate(times):
        if t is None:
            continue
        last = times[groups[-1][-1]] if groups else None
        if last is not None and t - last <= MAX_LINE_GAP_SEC:
            groups[-1].append(i)
        else:
            groups.append([i])
    keep = set(max(groups, key=len, default=[]))
    return [t if i in keep else None for i, t in enumerate(times)]


def _fill_inner_gaps_of(text: str, times: Sequence[float | None]) -> list[float | None]:
    """時刻を付ける文字だけを取り出して、はさまれた所を補う。"""
    index = [i for i, c in enumerate(text) if is_timed_char(c)]
    out: list[float | None] = [None] * len(text)
    for i, t in zip(index, _fill_inner_gaps([times[i] for i in index])):
        out[i] = t
    return out


def anchor_lines(lines: Sequence[AlignedLine], starts: Sequence[float]) -> list[AlignedLine] | None:
    """各行の歌い出しを、時刻つきの歌詞の時刻に合わせる。別の版の時刻らしければ None。

    音源の頭の長さの違いは、今の時刻との差の中央値で吸収する。
    """
    if len(starts) != len(lines):
        return None
    diffs = [f - s for f, s in zip(map(_first, lines), starts) if f is not None]
    if len(diffs) < MIN_ANCHORS:
        return None
    offset = float(np.median(diffs))
    if float(np.median([abs(d - offset) for d in diffs])) > MAX_ANCHOR_SPREAD_SEC:
        return None
    begins = [max(0.0, s + offset) for s in starts]
    out = []
    for k, line in enumerate(lines):
        begin = begins[k]
        limit = begins[k + 1] + ANCHOR_SLACK_SEC if k + 1 < len(lines) else float("inf")
        index = [i for i, c in enumerate(line.text) if is_timed_char(c)]
        times = [t if t is not None and begin <= t <= limit else None for t in (line.char_times[i] for i in index)]
        if times:
            times[0] = begin
            if times[-1] is None:
                known = max(i for i, t in enumerate(times) if t is not None)
                rest = len(times) - 1 - known
                times[-1] = max(times[known], min(times[known] + SEC_PER_CHAR * rest, limit - ANCHOR_SLACK_SEC))
        full: list[float | None] = [None] * len(line.text)
        for i, t in zip(index, _fill_inner_gaps(times)):
            full[i] = t
        out.append(AlignedLine(line.text, full, list(line.uncertain)))
    return out


def _qwen_align(audio: np.ndarray, lines: Sequence[AlignedLine], language: str, device: str) -> list[TimedWord]:
    import torch
    from transformers import AutoModelForTokenClassification, AutoProcessor

    processor = AutoProcessor.from_pretrained(QWEN_ALIGNER_REPO, revision=QWEN_ALIGNER_REVISION)
    model = AutoModelForTokenClassification.from_pretrained(
        QWEN_ALIGNER_REPO, revision=QWEN_ALIGNER_REVISION, use_kernels=False,
        dtype=torch.float32 if device == "cpu" else torch.bfloat16,
    ).to(device).eval()
    windows = line_windows(lines, len(audio) / SAMPLE_RATE)
    words: list[TimedWord] = []
    for i, j in group_lines(windows):
        a = max(0.0, windows[i][0] - GROUP_MARGIN_SEC)
        b = max(windows[j - 1][1] + GROUP_MARGIN_SEC, a + MIN_LINE_SEC * (j - i))
        clip = audio[int(a * SAMPLE_RATE): int(b * SAMPLE_RATE)]
        if len(clip) < SAMPLE_RATE // 10:
            continue
        inputs, word_lists = processor.prepare_forced_aligner_inputs(
            audio=clip, transcript="\n".join(line.text for line in lines[i:j]), language=language)
        inputs = inputs.to(model.device, model.dtype)
        with torch.inference_mode():
            logits = model(**inputs).logits
        found = processor.decode_forced_alignment(
            logits=logits, input_ids=inputs["input_ids"], word_lists=word_lists,
            timestamp_token_id=model.config.timestamp_token_id)[0]
        words += [TimedWord(w["text"], a + float(w["start_time"]), a + float(w["end_time"])) for w in found]
    return words


def align_lyrics(
    vocals_path: Path,
    lines: Sequence[AlignedLine],
    heard: Sequence[TimedWord],
    language: str,
    device: str,
    onsets: Sequence[float] = (),
    line_starts: Sequence[float] = (),
) -> list[AlignedLine]:
    """歌詞の各文字の時刻を決める。lines の char_times は使わず、text と uncertain を引き継ぐ。

    heard は聞き取りの結果（Transcript.words）。歌詞を直した後の合わせ直しでも、同じものを渡せばよい。
    line_starts は、時刻つきの歌詞が見つかったときの各行の歌い出し（別の音源の時刻でもよい）。
    """
    if not lines:
        return []
    texts = [line.text for line in lines]
    rough = build_aligned_lines(texts, heard)
    best = rough
    name = QWEN_LANGUAGES.get(language)
    if name is None:
        log.warning("歌詞の言語（%s）は細かい位置合わせに対応していないので、おおよその時刻を使います", language)
    else:
        try:
            fine = build_aligned_lines(texts, _qwen_align(load_audio_16k(vocals_path), rough, name, device))
            best = reconcile(fine, rough)
        except Exception as e:
            log.warning("細かい位置合わせに失敗したので、おおよその時刻を使います: %s: %s", type(e).__name__, e)
        finally:
            release_gpu()
    for line, src in zip(best, lines):
        line.uncertain = list(src.uncertain)
    best = snap_to_onsets(best, onsets)
    if line_starts:
        anchored = anchor_lines(best, line_starts)
        if anchored is None:
            log.warning("見つけた歌詞の時刻が音源と合わないので、文字だけを使います")
        else:
            best = anchored
    return best


def to_words(lines: Sequence[AlignedLine]) -> list[TimedWord]:
    """合わせ終えた歌詞を、次の位置合わせの手がかり（1 文字ずつの単語）にする。"""
    return [TimedWord(c, t, t) for line in lines for c, t in zip(line.text, line.char_times) if t is not None]


def plain_lines(lyrics_text: str) -> list[AlignedLine]:
    """歌詞の文字だけの行（時刻なし）。"""
    return [AlignedLine(text=t, char_times=[None] * len(t)) for t in split_lyrics_lines(lyrics_text)]
