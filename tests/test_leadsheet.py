"""chordgen.leadsheet のうち、モデルに依存しない部分。"""

from __future__ import annotations

import pytest

from chordgen.leadsheet import (
    cat4g_symbol,
    main_key,
    parse_key,
    quality_family,
    snap_chords,
    to_beat_grid,
    to_key_spans,
)
from chordgen.types import ChordSegment


@pytest.mark.parametrize(("symbol", "expect"), [
    ("C", "C"), ("Am7/G", "Am7/G"), ("F#M7", "F#maj7"), ("BbM7(9)/D", "Bbmaj7(9)/D"), ("Bm7-5", "Bm7b5"),
    ("G7-5(b13)", "G7b5(b13)"), ("C-5", "C-5"), ("Ebadd9/G", "Ebadd9/G"),
    # cat4g は mmaj7・augmaj7 を読めないので、ここは M7 のまま
    ("AmM7", "AmM7"), ("CaugM7(#9)", "CaugM7(#9)"),
])
def test_cat4g_symbol(symbol, expect):
    assert cat4g_symbol(symbol) == expect


@pytest.mark.parametrize(("quality", "family"), [
    ("", "maj"), ("7(9)", "maj"), ("M7", "maj"), ("m7", "min"), ("mM7(9)", "min"), ("madd9", "min"),
    ("m7-5", "dim"), ("dim7", "dim"), ("aug7", "aug"), ("7sus4", "sus"),
])
def test_quality_family(quality, family):
    assert quality_family(quality) == family


def test_beat_grid_uses_most_common_bar_length():
    beats = [i * 0.5 for i in range(21)]
    grid = to_beat_grid(beats, [0.5, 2.5, 4.5, 5.5, 7.5])  # 1 つだけ 2 拍の小節
    assert grid.downbeat_indices == [1, 5, 9, 11, 15]
    assert (grid.beats_per_bar, grid.beat_unit, grid.bpm) == (4, 4, 120.0)


def test_six_beats_are_eighth_notes():
    grid = to_beat_grid([i * 0.25 for i in range(13)], [0.0, 1.5, 3.0])
    assert (grid.beats_per_bar, grid.beat_unit) == (6, 8)


def test_too_few_beats():
    with pytest.raises(ValueError):
        to_beat_grid([1.0], [])


def test_keys():
    assert (parse_key("D#:major").tonic, parse_key("A:dorian").mode, parse_key("N")) == ("D#", "minor", None)
    spans = to_key_spans([{"start": 0, "end": 50, "key": "D#:major"}, {"start": 50, "end": 80, "key": "F:major"},
                          {"start": 80, "end": 100, "key": "D#:major"}, {"start": 100, "end": 100, "key": "C:major"}])
    assert len(spans) == 3
    key = main_key(spans)
    assert (key.tonic, key.confidence) == ("D#", 0.7)
    assert main_key([]) is None


def test_snap_chords_to_beats_and_offbeats():
    beats = [0.0, 0.5, 1.0, 1.5]
    chords = [ChordSegment(0.02, 0.48, "C:maj"), ChordSegment(0.48, 0.77, "D:min"), ChordSegment(0.77, 1.12, "G:maj"),
              ChordSegment(1.12, 1.5, "N")]
    out = snap_chords(chords, beats)
    assert [(c.start, c.end) for c in out] == [(0.0, 0.5), (0.5, 0.75), (0.75, 1.12), (1.12, 1.5)]
    assert chords[0].start == 0.02  # 元の列は変えない


def test_snap_drops_chords_that_vanish():
    assert snap_chords([ChordSegment(0.47, 0.53, "C:maj")], [0.0, 0.5, 1.0]) == []
