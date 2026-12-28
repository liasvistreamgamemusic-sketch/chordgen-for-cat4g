// .cat4g.json（CaT4G Song Format v1）を cat4g の画面に近い形で見せる。
// position は Unicode のコードポイント単位（仕様 9 章）。表示は書記素ごとにまとめ、
// 書記素の中のどのコードポイントかで横の位置を割り振る（絵文字の並びを崩さないため）。

import { el, formatDuration, formatTime } from "./util.js";

// 確信度の区切り。これより低いものを色で示す。
export const CONFIDENCE_LOW = 0.5;
export const CONFIDENCE_MID = 0.7;

const CHORD_GAP_PX = 6;
const SAME_ROW_PX = 4;

/** 拡張欄（仕様 12 章）の "analyzer." の値。ないときは undefined。 */
export function analyzerValue(node, key) {
  const ext = node && node.extensions;
  return ext && typeof ext === "object" ? ext[`analyzer.${key}`] : undefined;
}

export function confidenceOf(chord) {
  const v = analyzerValue(chord, "confidence");
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** モデルの 2 番目の候補（確信度の低いコードにだけ付く）。ないときは null。 */
export function alternativeOf(chord) {
  const v = analyzerValue(chord, "alternative");
  return typeof v === "string" && v !== "" && v !== chord.chord ? v : null;
}

export function confidenceLevel(conf) {
  if (conf === null) return "none";
  if (conf < CONFIDENCE_LOW) return "low";
  if (conf < CONFIDENCE_MID) return "mid";
  return "ok";
}

/** 文字列を書記素に分け、各書記素が何コードポイント目から何個かを返す。 */
export function splitGraphemes(text) {
  const out = [];
  let cp = 0;
  const push = (s) => {
    const n = Array.from(s).length;
    out.push({ text: s, start: cp, length: n });
    cp += n;
  };
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    const seg = new Intl.Segmenter("ja", { granularity: "grapheme" });
    for (const { segment } of seg.segment(text)) push(segment);
  } else {
    for (const ch of Array.from(text)) push(ch);
  }
  return out;
}

/**
 * コードの position を、書記素の何番目の中のどの割合の位置かに直す。
 * 歌詞の後ろ（position が長さ以上）は、長さを超えた分だけ 1 文字分の空きを足した位置にする。
 */
export function locate(graphemes, position, cpLength) {
  const p = Math.max(0, Number(position) || 0);
  if (p >= cpLength) {
    const extra = p - cpLength;
    return { index: graphemes.length + Math.floor(extra), frac: extra - Math.floor(extra) };
  }
  for (let i = 0; i < graphemes.length; i++) {
    const g = graphemes[i];
    if (p < g.start + g.length) return { index: i, frac: (p - g.start) / g.length };
  }
  return { index: graphemes.length, frac: 0 };
}

function chordTitle(chord, conf) {
  const parts = [];
  if (conf !== null) parts.push(`確信度 ${conf.toFixed(2)}`);
  else parts.push("確信度なし");
  const alternative = alternativeOf(chord);
  if (alternative) parts.push(`別の候補 ${alternative}`);
  if (Number.isFinite(chord.bar)) {
    parts.push(Number.isFinite(chord.beat) ? `${chord.bar} 小節目 ${trimNum(chord.beat)} 拍目` : `${chord.bar} 小節目`);
  }
  if (Number.isFinite(chord.time)) parts.push(formatTime(chord.time));
  if (Number.isFinite(chord.duration)) parts.push(`${trimNum(chord.duration)} 拍`);
  return parts.join("、");
}

function trimNum(n) {
  return String(Math.round(n * 100) / 100);
}

const LEVEL_NOTE = { low: "（要確認）", mid: "（やや低い確信度）" };

/** 描きながら、譜面の要素と文書の対応（model）を集める。 */
class SongBuilder {
  constructor() {
    this.stats = { ok: 0, mid: 0, low: 0, none: 0, unsure: 0 };
    this.lines = []; // [{ node, lyrics, timings, cells: [{node, start, length}], chords: [{node, chord, time, position}], unsure }]
    this.sections = []; // [{ node, name, firstLine }]
    this.reviews = []; // 要確認の一覧（文書の順）。[{ kind, node, line, … }]
  }

  chord(line, chord) {
    const conf = confidenceOf(chord);
    const level = confidenceLevel(conf);
    const name = chord.chord === "" ? "（空）" : String(chord.chord);
    const node = el("span", {
      class: `chord conf-${level}`, role: "button", tabindex: "-1", title: chordTitle(chord, conf), "data-position": chord.position,
    }, name);
    if (LEVEL_NOTE[level]) node.append(el("span", { class: "visually-hidden" }, LEVEL_NOTE[level]));
    const entry = { node, chord, time: chord.time, position: Number(chord.position) || 0 };
    line.chords.push(entry);
    // 前の行から続くコードは、前の行で数えてある
    if (analyzerValue(chord, "continued") !== true) {
      this.stats[level]++;
      if (LEVEL_NOTE[level]) this.reviews.push({ kind: "chord", node, line: this.lines.length, entry });
    }
    return node;
  }

  /** 歌詞の、聞き取りが怪しい範囲に印を付ける。 */
  markUnsure(line, chars) {
    for (const { start, end } of line.unsure) {
      const cells = line.cells.filter((c) => c.start < end && c.start + c.length > start);
      if (!cells.length) continue;
      for (const c of cells) c.node.classList.add("is-unsure");
      this.stats.unsure++;
      this.reviews.push({
        kind: "lyric", node: cells[0].node, nodes: cells.map((c) => c.node), line: this.lines.length,
        start, end, text: chars.slice(start, end).join(""),
      });
    }
  }

  /** 行の要確認を左から順に並べ、行を登録する。 */
  addLine(line, reviewsFrom) {
    const at = (r) => (r.kind === "chord" ? r.entry.position : r.start);
    const own = this.reviews.splice(reviewsFrom).sort((a, b) => at(a) - at(b));
    this.reviews.push(...own);
    this.lines.push(line);
  }
}

/** 行の analyzer.uncertain（[[開始, 終了), …]、コードポイント単位）を、範囲内の順に並んだものにする。 */
export function unsureRanges(line, length) {
  const v = analyzerValue(line, "uncertain");
  if (!Array.isArray(v)) return [];
  return v
    .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]))
    .map(([start, end]) => ({ start: Math.max(0, Math.floor(start)), end: Math.min(length, Math.ceil(end)) }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
}

function renderLyricLine(line, song) {
  const text = String(line.lyrics);
  const graphemes = splitGraphemes(text);
  const cpLength = graphemes.length ? graphemes.at(-1).start + graphemes.at(-1).length : 0;
  const chords = [...(line.chords || [])].sort((a, b) => a.position - b.position);
  const reviewsFrom = song.reviews.length;

  const anchors = new Map();
  let needed = graphemes.length;
  for (const c of chords) {
    const loc = locate(graphemes, c.position, cpLength);
    needed = Math.max(needed, loc.index + 1);
    if (!anchors.has(loc.index)) anchors.set(loc.index, []);
    anchors.get(loc.index).push({ chord: c, frac: loc.frac });
  }

  const row = el("div", { class: "line line-lyric" });
  const entry = {
    node: row, lyrics: text, length: cpLength, timings: line.lyricTimings, cells: [], chords: [], unsure: unsureRanges(line, cpLength),
  };
  for (let i = 0; i < needed; i++) {
    const g = graphemes[i];
    const cell = el("span", { class: g ? "g" : "g g-pad", "data-cp": g ? g.start : cpLength + i - graphemes.length }, g ? g.text : "\u3000");
    if (g && /^\s+$/.test(g.text)) cell.classList.add("g-space");
    for (const a of anchors.get(i) || []) {
      const node = song.chord(entry, a.chord);
      node.style.left = `${(a.frac * 100).toFixed(1)}%`;
      cell.append(node);
    }
    if (g) entry.cells.push({ node: cell, start: g.start, length: g.length });
    row.append(cell);
  }
  song.markUnsure(entry, Array.from(text));
  song.addLine(entry, reviewsFrom);
  return row;
}

/** 歌詞のない行。小節の枠を描き、拍の位置にコードを置く。 */
function renderChordLine(line, beatsPerBar, song) {
  const chords = [...(line.chords || [])].sort((a, b) => a.position - b.position);
  const measures = Math.max(1, line.measures | 0);
  const hasGrid = chords.length > 0 && chords.every((c) => Number.isFinite(c.bar) && Number.isFinite(c.beat));
  const row = el("div", { class: "line line-bars" });
  row.style.setProperty("--beats", String(beatsPerBar));
  const entry = { node: row, lyrics: "", length: 0, timings: [], cells: [], chords: [], unsure: [] };
  const reviewsFrom = song.reviews.length;
  if (hasGrid) {
    const firstBar = Math.min(...chords.map((c) => c.bar));
    for (let m = 0; m < measures; m++) {
      const bar = el("span", { class: "bar" });
      for (const c of chords.filter((x) => x.bar - firstBar === m)) {
        const node = song.chord(entry, c);
        const frac = Math.min(Math.max((c.beat - 1) / beatsPerBar, 0), 0.999);
        node.style.left = `${(frac * 100).toFixed(1)}%`;
        bar.append(node);
      }
      row.append(bar);
    }
    // 行の小節数より後ろの小節を指すコードは、最後の小節に寄せずに後ろに足す
    const extra = chords.filter((x) => x.bar - firstBar >= measures);
    if (extra.length) {
      const bar = el("span", { class: "bar bar-extra" });
      for (const c of extra) {
        const node = song.chord(entry, c);
        bar.append(node);
      }
      row.append(bar);
    }
  } else {
    // bar・beat がなければ position を 1 拍として並べる
    row.classList.add("line-free");
    for (const c of chords) {
      const node = song.chord(entry, c);
      node.style.left = `calc(${Number(c.position) || 0} * var(--beat-w))`;
      row.append(node);
    }
    const span = chords.length ? Math.max(...chords.map((c) => Number(c.position) || 0)) + 2 : 1;
    row.style.setProperty("--span", String(span));
  }
  song.addLine(entry, reviewsFrom);
  return row;
}

function metaItem(label, value) {
  return el("div", { class: "meta-item" }, el("dt", {}, label), el("dd", {}, value));
}

function songHeader(song, timeSignature) {
  const dur = song.audio && song.audio.durationSec;
  return el("header", { class: "song-head" },
    el("h3", { class: "song-title" }, song.title || "（題名なし）"),
    el("p", { class: "song-artist" }, song.artist || "アーティスト不明"),
    el("dl", { class: "song-meta" },
      metaItem("キー", song.originalKey || "—"),
      metaItem("BPM", song.bpm != null ? String(Math.round(song.bpm * 10) / 10) : "—"),
      metaItem("拍子", `${timeSignature.beats}/${timeSignature.unit}`),
      metaItem("長さ", Number.isFinite(dur) ? formatDuration(dur) : "—"),
      song.capo ? metaItem("カポ", String(song.capo)) : null));
}

function legendItem(level, text) {
  return el("span", { class: "legend-item" }, el("span", { class: `chord conf-${level} swatch`, "aria-hidden": "true" }, "C"), text);
}

/** 印の意味と件数。 */
function renderLegend(stats) {
  const total = stats.ok + stats.mid + stats.low + stats.none;
  const legend = el("div", { class: "legend" }, el("span", { class: "legend-title" }, "印の意味"));
  if (stats.unsure) {
    legend.append(el("span", { class: "legend-item" },
      el("span", { class: "g is-unsure swatch", "aria-hidden": "true" }, "あ"), `聞き取りが怪しい歌詞（${stats.unsure} か所）`));
  }
  legend.append(
    legendItem("low", `確信度が低いコード（${stats.low}）`),
    legendItem("mid", `確信度がやや低いコード（${stats.mid}）`));
  if (stats.none) legend.append(legendItem("none", `確信度の値がないコード（${stats.none}）`));
  legend.append(el("span", { class: "legend-note" }, `コード ${total} 個。コード名は実際に鳴る音です。`));
  return legend;
}

/** 文書全体を描く。canEdit は、この画面で歌詞を直せるか。戻り値は { node, model }。読めない文書のとき model は null。 */
export function renderSong(doc, { canEdit }) {
  const song = doc && doc.song;
  if (!song || !Array.isArray(song.sections)) {
    return { node: el("p", { class: "form-error" }, "このファイルは CaT4G Song Format として読めません。"), model: null };
  }
  const builder = new SongBuilder();
  const ts = song.timeSignature || { beats: 4, unit: 4 };
  const body = el("div", { class: "song-body", id: "song-body" });
  let key = song.originalKey || null;
  for (const sec of song.sections) {
    const beatsPerBar = (sec.timeSignature && sec.timeSignature.beats) || ts.beats || 4;
    const name = sec.name || "（区間名なし）";
    const head = el("div", { class: "sec-head" },
      el("h4", { class: "sec-name" }, name, sec.repeatCount > 1 ? el("span", { class: "sec-repeat" }, `×${sec.repeatCount}`) : null));
    const secKey = analyzerValue(sec, "key");
    if (typeof secKey === "string" && secKey !== "" && secKey !== key) {
      head.append(el("span", { class: "sec-key" }, `キー: ${secKey}`));
      key = secKey;
    }
    const node = el("section", { class: "sec" }, head);
    builder.sections.push({ node, name, firstLine: builder.lines.length });
    for (const line of sec.lines || []) {
      const hasLyrics = typeof line.lyrics === "string" && line.lyrics.length > 0;
      node.append(hasLyrics ? renderLyricLine(line, builder) : renderChordLine(line, beatsPerBar, builder));
    }
    body.append(node);
  }

  const node = el("article", { class: "song" }, songHeader(song, ts));
  if (analyzerValue(song, "lyricsSource") === "auto") {
    node.append(el("p", { class: "auto-note" },
      "聞き取った歌詞です。間違いが残ります。",
      canEdit ? "曲を聴きながら確かめて、「歌詞を直す」で直してください。" : "取り込んだあとに確かめてください。"));
  }
  if (analyzerValue(song, "lyricsSource") === "found") {
    node.append(el("p", { class: "auto-note" },
      "LRCLIB で見つけた歌詞です。",
      canEdit ? "違うところがあれば、「歌詞を直す」で直してください。" : "違うところがないか、取り込んだあとに確かめてください。"));
  }
  node.append(renderLegend(builder.stats), body);
  const { lines, sections, reviews } = builder;
  return { node, model: { lines, sections, reviews, body } };
}

/**
 * 描いた後に、同じ行で重なったコード名を右へずらす（cat4g の画面と同じく、近いコードは詰めて読めるようにする）。
 * 位置を全部測ってから動かす（測る・動かすを交互にすると、長い曲で遅くなる）。
 */
export function spreadChords(root) {
  const lines = Array.from(root.querySelectorAll(".line-lyric, .line-free, .line-bars"), (line) => Array.from(line.querySelectorAll(".chord")));
  for (const n of lines.flat()) n.style.marginLeft = "";
  const measured = lines.map((nodes) => nodes.map((n) => ({ n, r: n.getBoundingClientRect() })));
  for (const nodes of measured) {
    let prevRight = -Infinity;
    let prevTop = null;
    for (const { n, r } of nodes) {
      if (prevTop !== null && Math.abs(r.top - prevTop) > SAME_ROW_PX) prevRight = -Infinity;
      const shift = Math.max(0, prevRight + CHORD_GAP_PX - r.left);
      if (shift) n.style.marginLeft = `${shift}px`;
      prevRight = r.right + shift;
      prevTop = r.top;
    }
  }
}
