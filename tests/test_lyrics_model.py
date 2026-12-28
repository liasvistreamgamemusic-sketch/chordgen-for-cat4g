"""歌詞の聞き取りと位置合わせを、本物のモデルで動かすテスト。

重みのダウンロード（Whisper と Qwen で数 GB）が要るので、環境変数 CHORDGEN_TEST_WHISPER_MODEL に
モデル名（tiny など）を設定したときだけ走らせる。音は合成した無音とトーンだけ。
"""

from __future__ import annotations

import os

import numpy as np
import pytest

from chordgen.types import AlignedLine

MODEL = os.environ.get("CHORDGEN_TEST_WHISPER_MODEL")
pytestmark = pytest.mark.skipif(not MODEL, reason="CHORDGEN_TEST_WHISPER_MODEL が未設定")


@pytest.fixture
def wav(tmp_path, monkeypatch):
    for m in ("torch", "whisper", "transformers"):
        pytest.importorskip(m)
    import soundfile as sf

    from chordgen.lyrics import WHISPER_MODEL_ENV

    monkeypatch.setenv(WHISPER_MODEL_ENV, MODEL)

    def write(audio, sr):
        p = tmp_path / "a.wav"
        sf.write(str(p), audio.astype(np.float32), sr)
        return p

    return write


def test_silence_has_no_lyrics(wav):
    from chordgen.transcribe import transcribe_lyrics

    p = wav(np.zeros(16000 * 8), 16000)
    assert transcribe_lyrics(p, p, "cpu", "ja").lines == []


def test_align_tone_keeps_text_and_order(wav):
    from chordgen.lyrics import align_lyrics

    t = np.arange(44100 * 6) / 44100
    tone = 0.3 * np.sin(2 * np.pi * 440 * t)
    lines = [AlignedLine(s, [None] * len(s)) for s in ("朝の光が窓を照らす", "小さな声で歌をうたう 🎵")]
    out = align_lyrics(wav(np.stack([tone, tone], axis=1), 44100), lines, [], "ja", "cpu")
    assert [x.text for x in out] == [x.text for x in lines]
    flat = [t for x in out for t in x.char_times if t is not None]
    assert flat == sorted(flat)
