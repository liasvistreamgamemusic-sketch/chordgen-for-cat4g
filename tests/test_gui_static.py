"""GUI の画面（chordgen/gui/static/）の静的な検査。ブラウザは使わない。"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parent.parent / "chordgen" / "gui" / "static"
JS_FILES = sorted(STATIC.glob("*.js"))
MAX_LINES = 800  # .claude/rules/code-quality.md の「巨大ファイル」の目安
IMPORT = re.compile(r"""^import\s+(.*?)\s+from\s+["'](.+?)["'];""", flags=re.M | re.S)


def _read(name: str) -> str:
    return (STATIC / name).read_text(encoding="utf-8")


def test_files_exist():
    for name in ("index.html", "app.css", "result.css", "app.js"):
        assert (STATIC / name).is_file(), name


def test_index_links_local_assets():
    html = _read("index.html")
    assert re.search(r'<link[^>]+href="app\.css"', html)
    assert re.search(r'<link[^>]+href="result\.css"', html)
    assert re.search(r'<script[^>]+type="module"[^>]+src="app\.js"', html)
    assert '<html lang="ja">' in html


@pytest.mark.parametrize("path", [STATIC / "index.html", STATIC / "app.css", STATIC / "result.css", *JS_FILES], ids=lambda p: p.name)
def test_no_external_resources(path: Path):
    """オフラインで動くこと: CDN・Web フォントを読まない。"""
    text = path.read_text(encoding="utf-8")
    assert not re.search(r"""(src|href)\s*=\s*["']?(https?:)?//""", text)
    assert not re.search(r"@import|url\(\s*['\"]?(https?:)?//", text)
    assert "fonts.googleapis" not in text


@pytest.mark.parametrize("path", JS_FILES, ids=lambda p: p.name)
def test_imports_resolve(path: Path):
    """import 先のファイルがあり、取り込む名前がそこで export されていること。"""
    text = path.read_text(encoding="utf-8")
    assert len(IMPORT.findall(text)) == len(re.findall(r"^import\b", text, flags=re.M))
    for names, spec in IMPORT.findall(text):
        assert spec.startswith("./"), spec
        target = STATIC / spec[2:]
        assert target.is_file(), spec
        exported = set(re.findall(r"^export (?:async )?(?:function|class|const|let) ([\w$]+)", target.read_text(encoding="utf-8"), flags=re.M))
        wanted = {n.strip() for n in names.strip("{} \n").split(",") if n.strip()}
        assert wanted <= exported, f"{spec} にない: {sorted(wanted - exported)}"


@pytest.mark.parametrize("path", sorted(STATIC.iterdir()), ids=lambda p: p.name)
def test_file_size(path: Path):
    assert len(path.read_text(encoding="utf-8").splitlines()) <= MAX_LINES


@pytest.mark.parametrize("path", JS_FILES, ids=lambda p: p.name)
def test_no_blocking_dialogs(path: Path):
    """削除などの確認は画面の中で行う（confirm / alert / prompt を使わない）。"""
    text = path.read_text(encoding="utf-8")
    assert not re.search(r"(?<![\w.])(confirm|alert|prompt)\(", text)
    assert not re.search(r"window\.(confirm|alert|prompt)\(", text)


def test_ids_used_by_script_exist():
    html = _read("index.html")
    js = "\n".join(p.read_text(encoding="utf-8") for p in JS_FILES)
    html_ids = set(re.findall(r'\bid="([^"]+)"', html))
    created = set(re.findall(r"""\bid:\s*["']([^"']+)["']""", js))
    used = set(re.findall(r"""\$\(["']([^"']+)["']\)""", js))
    missing = used - html_ids - created
    assert not missing, f"index.html にない id: {sorted(missing)}"


def test_fetch_same_origin():
    """API は同じオリジンへ Cookie つきで送る。"""
    api = _read("api.js")
    assert 'credentials: "same-origin"' in api
    assert not re.search(r"""fetch\(\s*["'](https?:)?//""", api)


def test_color_schemes_and_focus():
    css = _read("app.css")
    assert "prefers-color-scheme: dark" in css
    assert ":focus-visible" in css
    assert "prefers-reduced-motion" in css


def test_position_counts_code_points():
    """position はコードポイントで数える（仕様 9 章）。UTF-16 の length で数えていないこと。"""
    js = _read("preview.js")
    assert "Array.from(" in js
    assert "Intl.Segmenter" in js  # 書記素で並べ、絵文字の並びを崩さない


def test_uncertain_and_editor_count_code_points():
    """要確認の範囲もコードポイント単位。文字列をそのまま slice していないこと。"""
    assert "Array.from(text)" in _read("preview.js")
    assert "Array.from(text)" in _read("editor.js")


def test_player_keeps_pitch_and_space_leaves_inputs_alone():
    js = _read("player.js")
    assert "preservesPitch = true" in js
    owners = re.search(r"SPACE_OWNERS = '(.+?)';", js)
    assert owners
    for tag in ("textarea", "select", "button", "input"):
        assert tag in owners.group(1)


def test_unsaved_lyrics_are_guarded():
    assert '"beforeunload"' in _read("editor.js")


def test_stages_come_from_job():
    """走る段はサーバーが返す Job の stages を使う。"""
    assert "job.stages" in _read("stages.js")
    assert "planStages" not in _read("jobs.js")


NODE = shutil.which("node")


def _run_timeline(tmp_path: Path, body: str) -> object:
    """timeline.js（画面に触らない計算）を Node で動かし、body の式の値を返す。"""
    (tmp_path / "timeline.mjs").write_text(_read("timeline.js"), encoding="utf-8")
    main = tmp_path / "main.mjs"
    main.write_text(
        'import { Timeline, mapLines } from "./timeline.mjs";\n'
        f"process.stdout.write(JSON.stringify({body}));\n", encoding="utf-8")
    done = subprocess.run([NODE, str(main)], capture_output=True, encoding="utf-8", timeout=30)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


@pytest.mark.skipif(NODE is None, reason="Node がないので JS を動かせない")
@pytest.mark.parametrize(("original", "edited", "expected"), [
    (["a", "b", "c"], ["a", "B", "c"], [0, 1, 2]),  # 書き換え
    (["a", "b", "c"], ["a", "b1", "b2", "c"], [0, 1, None, 2]),  # 1 行を 2 行に分けた
    (["a", "b", "c"], ["a", "c"], [0, 2]),  # 削除
    (["a", "b", "c", "d", "e"], ["x", "b", "c2", "d", "e2", "n"], [0, 1, 2, 3, 4, None]),
    ([], ["x"], [None]),
])
def test_map_lines(tmp_path, original, edited, expected):
    assert _run_timeline(tmp_path, f"mapLines({json.dumps(original)}, {json.dumps(edited)})") == expected


@pytest.mark.skipif(NODE is None, reason="Node がないので JS を動かせない")
def test_timeline_locates_line_chord_and_character(tmp_path):
    lines = [
        {"length": 0, "chords": [{"time": 0, "position": 0}, {"time": 2, "position": 4}]},
        {"length": 10, "timings": [{"at": 0, "time": 4}, {"at": 5, "time": 6}], "chords": [{"time": 4, "position": 0}]},
        {"length": 3, "timings": [], "chords": []},  # 時刻のない行
    ]
    got = _run_timeline(tmp_path, f"((t) => [t.locate(-1), t.locate(2.5), t.locate(5), t.locate(60).at, t.timeAt(1, 2.5), t.timeAt(2, 1)])"
                                  f"(new Timeline({json.dumps(lines)}))")
    assert got[0] == {"line": None, "chord": None, "at": None}
    assert got[1] == {"line": 0, "chord": {"time": 2, "line": 0, "chord": 1}, "at": None}
    assert got[2] == {"line": 1, "chord": {"time": 4, "line": 1, "chord": 0}, "at": 2.5}
    assert got[3:] == [None, 5, None]
