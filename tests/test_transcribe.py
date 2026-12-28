"""歌詞の聞き取りの照合と、位置合わせのまとめ方（モデルなし。歌詞は自作の短い文）。"""

from __future__ import annotations

import sys
import types

import pytest

from chordgen import lyrics as L
from chordgen import transcribe as T
from chordgen.types import AlignedLine, TimedWord


def _chars(*lines: str, step: float = 0.5) -> list[T.HeardChar]:
    out, t = [], 0.0
    for li, text in enumerate(lines):
        for c in text:
            out.append(T.HeardChar(c, li, t))
            t += step
    return out


def _merged(base, second, third):
    lines = T.to_lines(T.merge_hearings(_chars(*base), second, third))
    return [(x.text, x.uncertain) for x in lines]


def test_agreement_keeps_text():
    assert _merged(["あおいそら"], "あおいそら", "アオイソラ") == [("あおいそら", [])]


def test_two_against_one_replaces_and_marks():
    # 土台だけが違えば直す。直した所も、確かめられるように印を付ける
    assert _merged(["てのおくに"], "ゆめのおくに", "ゆめのおくに") == [("ゆめのおくに", [(0, 2)])]


def test_third_supports_base():
    assert _merged(["そらのうた"], "ほしのうた", "そらのうた") == [("そらのうた", [])]


def test_no_majority_is_marked():
    assert _merged(["しかくいまど"], "まるいまど", "さんかくのまど")[0][1] != []


def test_missing_in_base_is_added_only_by_two():
    assert _merged(["あおそら"], "あおいそら", "あおいそら")[0][0] == "あおいそら"
    text, marks = _merged(["あおそら"], "あおいそら", "あおそら")[0]
    assert text == "あおそら"


def test_long_difference_is_not_replaced():
    long = "まったくちがうながいもじのならび"
    text, marks = _merged(["うみ" + "かぜ"], "うみ" + long, "うみ" + long)[0]
    assert text == "うみかぜ" and marks == [(2, 4)]


def test_only_one_other_hearing_marks_but_does_not_replace():
    assert _merged(["てのおく"], "ゆめのおく", "") == [("てのおく", [(0, 1)])]
    assert _merged(["てのおく"], "", "") == [("てのおく", [])]


def test_replacement_keeps_line_and_order():
    lines = T.to_lines(T.merge_hearings(_chars("あさのひかり", "ての中に"), "あさのひかりゆめの中に", "あさのひかりゆめの中に"))
    assert [x.text for x in lines] == ["あさのひかり", "ゆめの中に"]
    times = [t for x in lines for t in x.char_times]
    assert times == sorted(times)


def test_boilerplate_is_removed():
    seg = {"words": [{"word": "うたう", "start": 0.0, "end": 1.0, "probability": 0.9},
                     {"word": "ご視聴ありがとうございました", "start": 1.0, "end": 2.0, "probability": 0.9}]}
    assert "".join(c.char for c in T.heard_chars([seg])) == "うたう"


def test_low_probability_is_marked_and_spaces_trimmed():
    chars = [T.HeardChar(" ", 0, 0.0), T.HeardChar("あ", 0, 0.0, 0.9), T.HeardChar("い", 0, 0.1, 0.1),
             T.HeardChar("、", 0, 0.2, 0.1), T.HeardChar(" ", 1, 0.3)]
    line, = T.to_lines(chars)
    assert (line.text, line.uncertain, line.char_times) == ("あい、", [(1, 2)], [0.0, 0.1, None])


def test_marks_are_restored_in_place():
    base = _chars("あお、いそら ", "うみ!")
    merged = T.merge_hearings([c for c in base if L.is_timed_char(c.char)], "あおいそらうみ", "あおいそらうみ")
    assert [x.text for x in T.to_lines(T._restore_marks(base, merged))] == ["あお、いそら", "うみ!"]


# ---- 聞き取りの流れ（モデルは偽物）----

@pytest.fixture
def fake_models(monkeypatch, tmp_path):
    np = pytest.importorskip("numpy")
    monkeypatch.setenv("CHORDGEN_HOME", str(tmp_path))
    heard = {"vocals": "てのおく", "mix": "ゆめのおく"}

    class Model:
        device = types.SimpleNamespace(type="cpu")

        def transcribe(self, audio, **kw):
            text = heard["vocals" if audio[0] == 1 else "mix"]
            words = [{"word": c, "start": i * 0.5, "end": i * 0.5 + 0.4, "probability": 0.9} for i, c in enumerate(text)]
            return {"language": "ja", "segments": [{"words": words}] if words else []}

    monkeypatch.setitem(sys.modules, "whisper", types.SimpleNamespace(load_model=lambda *a, **k: Model()))
    monkeypatch.setattr(T, "use_cpu_timing_kernels", lambda: None)
    monkeypatch.setattr(T, "release_gpu", lambda: None)
    monkeypatch.setattr(T, "load_audio_16k", lambda p: np.full(4, 1.0 if p == "vocals" else 0.0))
    monkeypatch.setattr(T, "_qwen_text", lambda *a: "ゆめのおく")
    return heard


def test_transcribe_votes(fake_models):
    r = T.transcribe_lyrics("vocals", "mix", "cpu")
    assert ([x.text for x in r.lines], r.language) == (["ゆめのおく"], "ja")
    assert "".join(w.text for w in r.words) == "てのおく"  # 時刻の手がかりは土台のまま
    assert all(w.end >= w.start for w in r.words)


def test_transcribe_without_cross_check(fake_models, monkeypatch):
    monkeypatch.setattr(T, "_qwen_text", lambda *a: pytest.fail("照合しないはず"))
    assert T.transcribe_lyrics("vocals", "mix", "cpu", cross_check=False).lines[0].text == "てのおく"


def test_cross_check_can_be_decided_by_first_hearing(fake_models):
    seen = []
    r = T.transcribe_lyrics("vocals", "mix", "cpu", cross_check=lambda words: seen.append(words) or False)
    assert "".join(w.text for w in seen[0]) == "てのおく" and r.lines[0].text == "てのおく"
    assert T.transcribe_lyrics("vocals", "mix", "cpu", cross_check=lambda words: True).lines[0].text == "ゆめのおく"


def test_transcribe_survives_third_failure(fake_models, monkeypatch, caplog):
    def boom(*a):
        raise RuntimeError("qwen boom")

    monkeypatch.setattr(T, "_qwen_text", boom)
    r = T.transcribe_lyrics("vocals", "mix", "cpu")
    assert r.lines[0].text == "てのおく" and r.lines[0].uncertain == [(0, 1)]
    assert "qwen boom" in caplog.text


def test_no_singing(fake_models):
    fake_models["vocals"] = ""
    r = T.transcribe_lyrics("vocals", "mix", "cpu")
    assert (r.lines, r.words) == ([], [])


# ---- 位置合わせ ----

def test_line_windows_fill_unknown_lines():
    lines = [AlignedLine("ab", [1.0, 2.0]), AlignedLine("cd", [None, None]), AlignedLine("ef", [None, None]),
             AlignedLine("gh", [6.0, 7.0]), AlignedLine("ij", [None, None])]
    assert L.line_windows(lines, 9.0) == [(1.0, 2.0), (2.0, 4.0), (4.0, 6.0), (6.0, 7.0), (7.0, 9.0)]


def test_group_lines():
    assert L.group_lines([(0, 5), (6, 12), (13, 30), (31, 40)], 20) == [(0, 2), (2, 3), (3, 4)]
    assert L.group_lines([(0, 60)], 20) == [(0, 1)]


def test_snap_to_onsets_stays_in_order():
    line = AlignedLine("あい うえ", [1.0, 1.05, None, 2.0, 3.0], [(0, 1)])
    out, = L.snap_to_onsets([line], [1.08, 2.5, 2.95])
    assert out.char_times == [1.08, 1.08, None, 2.0, 2.95]
    assert out.uncertain == [(0, 1)]


HEARD = [TimedWord(c, i * 0.5, i * 0.5 + 0.4) for i, c in enumerate("あおいそら")]


def test_align_falls_back_to_rough_times(monkeypatch, caplog):
    monkeypatch.setattr(L, "release_gpu", lambda: None)
    monkeypatch.setattr(L, "load_audio_16k", lambda p: (_ for _ in ()).throw(RuntimeError("no audio")))
    out, = L.align_lyrics("v", [AlignedLine("あおいそら", [None] * 5, [(1, 2)])], HEARD, "ja", "cpu")
    assert out.char_times == [0.0, 0.5, 1.0, 1.5, 2.0] and out.uncertain == [(1, 2)]
    assert "no audio" in caplog.text


def test_align_unsupported_language_uses_rough_times(monkeypatch):
    monkeypatch.setattr(L, "_qwen_align", lambda *a: pytest.fail("呼ばれないはず"))
    out, = L.align_lyrics("v", [AlignedLine("あおいそら", [None] * 5)], HEARD, "sw", "cpu")
    assert out.char_times[0] == 0.0


def test_align_prefers_fine_times_per_line(monkeypatch):
    monkeypatch.setattr(L, "release_gpu", lambda: None)
    monkeypatch.setattr(L, "load_audio_16k", lambda p: None)
    monkeypatch.setattr(L, "_qwen_align", lambda *a: [TimedWord("あお", 0.2, 0.6)])
    a, b = L.align_lyrics("v", [AlignedLine("あお", [None] * 2), AlignedLine("いそら", [None] * 3)], HEARD, "ja", "cpu")
    assert a.char_times == [0.2, 0.4]
    assert b.char_times == [1.0, 1.5, 2.0]  # 細かい時刻が取れなかった行
