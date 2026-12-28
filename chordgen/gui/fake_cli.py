"""偽の CLI（CHORDGEN_GUI_FAKE=1 のときに GUI が本物の代わりに起動する。画面の開発・テスト用）。

本物の CLI と同じ引数を受け取り、--progress-json と同じ形で数秒かけて全段の progress を出して、
specs/format/samples/analyzed.cat4g.json を元にした文書を output_dir() に書く。
音源・URL・題名に次の語が入っていると振る舞いを変える（大文字・小文字は区別しない）。
- fail: 失敗する（URL なら音源の取得、ファイルならコード認識で）
- warn: 警告を出す
- nosong: 再生と合わせ直しのための控えを残さない
- slow: 1 段にかける時間を 4 倍にする（中止を試すとき）
1 段あたりの秒数は環境変数 CHORDGEN_GUI_FAKE_DELAY（既定 0.5）。
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

from chordgen import __version__, sessions
from chordgen.cli import EXIT_FAIL, EXIT_OK, _JsonEmitter, _setup_stdio, build_parser
from chordgen.gui import ENV_FAKE_DELAY
from chordgen.lyrics import plain_lines
from chordgen.paths import schema_path
from chordgen.pipeline import (
    REALIGN_STAGES,
    STAGE_LABELS,
    PipelineOptions,
    ProgressEvent,
    default_output_path,
    plan_stages,
)
from chordgen.types import AnalysisResult, AudioInfo, BeatGrid, TrackMeta

FAKE_AUDIO_SEC = 32
FAKE_BPM = 90
FAKE_RATE = 22050
FAKE_CHORDS_HZ = ((220.0, 277.2, 329.6), (164.8, 207.7, 246.9), (146.8, 185.0, 220.0))  # A・E・D


def _err(text: str) -> None:
    print(text, file=sys.stderr, flush=True)


def main(argv: list[str] | None = None) -> int:
    _setup_stdio()
    args = build_parser().parse_args(argv)
    out = _JsonEmitter(sys.stdout, progress_interval=0.0)
    try:
        delay = max(0.0, float(os.environ.get(ENV_FAKE_DELAY, "0.5")))
    except ValueError:
        delay = 0.5
    words = f"{args.source or ''} {args.title or ''}".lower()
    if "slow" in words:
        delay *= 4
    is_url = (args.source or "").startswith(("http://", "https://"))
    lyrics = None
    if args.lyrics is not None:
        lyrics = Path(args.lyrics).read_text(encoding="utf-8-sig")
    opts = PipelineOptions(chord_input=args.chord_input, bass_mode=args.bass, snap=not args.no_snap,
                           chord_model=args.model, bars_per_line=args.bars_per_line,
                           auto_lyrics=not args.no_auto_lyrics, find_lyrics=not args.no_find_lyrics)
    if args.realign:
        stages = list(REALIGN_STAGES)
    else:
        stages = plan_stages(opts, is_url=is_url, has_lyrics=bool(lyrics and lyrics.strip())) + ["write"]
    analysis = "leadsheet" if opts.whole_song else "chords"
    fail_at = ("fetch" if is_url else analysis) if "fail" in words else None
    if args.work_dir is not None:  # 片付けを試せるよう、作業フォルダに何か置く
        wd = Path(args.work_dir) / "fake-work"
        wd.mkdir(parents=True, exist_ok=True)
        (wd / "note.txt").write_text("偽のジョブの作業ファイル\n", encoding="utf-8")

    def emit(stage: str, status: str, **kw) -> None:
        ev = ProgressEvent(stage, STAGE_LABELS[stage], stages.index(stage) + 1, len(stages), status, **kw)
        out.progress(ev)

    _err(f"偽のジョブ（{__version__}）: {args.source}")
    for stage in stages:
        label = STAGE_LABELS[stage]
        _err(f"[{stages.index(stage) + 1}/{len(stages)}] {label}…")
        emit(stage, "start")
        t0 = time.perf_counter()
        if stage == "fetch":
            for pct in range(0, 101, 20):
                time.sleep(delay / 6)
                emit(stage, "progress", data={"type": "progress", "status": "downloading", "percent": float(pct),
                                              "downloadedBytes": pct * 10000, "totalBytes": 1000000})
                print(f"\r  取得中 {pct}%", end="", file=sys.stderr, flush=True)
            print(file=sys.stderr, flush=True)
        else:
            time.sleep(delay)
        if stage == fail_at:
            elapsed = time.perf_counter() - t0
            emit(stage, "failed", elapsed=elapsed, message="偽の失敗")
            if stage == "fetch":
                code, msg = "UNAVAILABLE", "音源を取得できませんでした: 動画を再生できません（偽のジョブ）"
            else:
                code, msg = "STAGE_FAILED", f"{label}で失敗しました: RuntimeError: 偽の失敗"
            _err(f"エラー: {msg}")
            out.error(code, msg, stage, EXIT_FAIL)
            return EXIT_FAIL
        if stage == analysis and "warn" in words:
            msg = "確からしさが低いので、キーは参考にしてください（偽の警告）"
            _err(f"警告: {msg}")
            out.warning(msg)
        if stage == "write":
            if args.realign:
                path = _rewrite(args, lyrics or "")
            else:
                path = _write(args, is_url, lyrics, keep_session=args.keep_session and "nosong" not in words)
            emit(stage, "done", elapsed=time.perf_counter() - t0)
            _err(f"{path} に書き出しました。")
            out.done(path, json.loads(path.read_text(encoding="utf-8"))["song"]["title"])
            return EXIT_OK
        emit(stage, "done", elapsed=time.perf_counter() - t0)
    return EXIT_OK


def _default_title(args, is_url: bool) -> str:
    return "偽の曲（URL）" if is_url else Path(args.source).stem


def _write(args, is_url: bool, lyrics: str | None, *, keep_session: bool) -> Path:
    sample = schema_path().parent / "samples" / "analyzed.cat4g.json"
    doc = json.loads(sample.read_text(encoding="utf-8"))
    title = args.title or _default_title(args, is_url)
    song = doc["song"]
    song["title"] = title
    song["artist"] = args.artist or song.get("artist")
    if is_url:
        song["sourceUrl"] = args.source
    song["notes"] = "偽のジョブ（CHORDGEN_GUI_FAKE=1）で作った文書。中身はサンプルのまま"
    song["extensions"]["analyzer.lyricsSource"] = "user" if lyrics else "auto"
    lines = [line for sec in song["sections"] for line in sec["lines"] if line["lyrics"]]
    if not lyrics:  # 聞き取りが怪しい所と、確信度の低いコードも試せるようにする
        lines[0]["extensions"] = {"analyzer.uncertain": [[3, 6]]}
        lines[-1]["chords"][-1]["extensions"] = {"analyzer.confidence": 0.41, "analyzer.alternative": "Am7"}
    if keep_session:
        song["extensions"][sessions.SESSION_KEY] = _fake_session([line["lyrics"] for line in lines], title)
    doc["exportedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    doc["appVersion"] = f"chordgen-for-cat4g {__version__} (fake)"
    return _dump(doc, default_output_path(title))


def _dump(doc: dict, path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path.resolve()


def _fake_session(lyrics: list[str], title: str) -> str:
    """合成した音で控えを作る。"""
    import tempfile

    import numpy as np
    import soundfile as sf

    beat = 60 / FAKE_BPM
    t = np.arange(FAKE_AUDIO_SEC * FAKE_RATE) / FAKE_RATE
    index = (t / (beat * 4)).astype(int) % len(FAKE_CHORDS_HZ)
    y = np.zeros_like(t)
    for i, chord in enumerate(FAKE_CHORDS_HZ):
        y += (index == i) * sum(np.sin(2 * np.pi * f * t) for f in chord)
    y *= np.exp(-3 * (t % beat)) * 0.2
    result = AnalysisResult(
        audio=AudioInfo(Path(title), FAKE_AUDIO_SEC, FAKE_RATE), meta=TrackMeta(title=title), key=None, chords=[],
        beats=BeatGrid([0.0, beat], [0], FAKE_BPM, 4), lyrics=plain_lines("\n".join(lyrics)))
    song_id = sessions.new_id()
    with tempfile.TemporaryDirectory(prefix="chordgen-fake-") as d:
        wav = Path(d) / "fake.wav"
        sf.write(str(wav), y, FAKE_RATE)
        sessions.save(song_id, sessions.Session(result, [], "ja", [], 4), wav, wav)
    return song_id


def _rewrite(args, lyrics: str) -> Path:
    """合わせ直しの代わりに、行ごとに歌詞を差し替え、時刻を等間隔に振り直す。"""
    path = Path(args.output)
    doc = json.loads(path.read_text(encoding="utf-8"))
    new = [line.text for line in plain_lines(lyrics)]
    target = [line for sec in doc["song"]["sections"] for line in sec["lines"] if line["lyrics"]]
    for line, text in zip(target, new):
        start = line["lyricTimings"][0]["time"]
        line["lyrics"] = text
        line["lyricTimings"] = [{"at": i, "time": round(start + 0.3 * i, 3)} for i in range(len(text))]
        line.pop("extensions", None)
    doc["song"]["extensions"]["analyzer.lyricsSource"] = "user"
    session = sessions.load(args.realign)
    session.result.lyrics = plain_lines(lyrics)
    sessions.write_result(args.realign, session)
    return _dump(doc, path)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
