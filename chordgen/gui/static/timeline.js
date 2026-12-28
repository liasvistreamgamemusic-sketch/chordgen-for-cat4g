// 曲の時刻と、譜面の行・コード・文字の対応を計算する。画面には触らない。
// 時刻は文書の time（秒）。音源の再生位置との差（offsetSec）は player が足し引きする。

// 歌詞の最後の時刻より後ろの文字を、何秒で歌うとみなすか
const FALLBACK_SEC_PER_CHAR = 0.3;
const MIN_TAIL_SEC = 0.5;
const TAIL_STRETCH = 1.5;

// 行の対応づけで、行の組がこれより多いときは中身を比べずに順番だけで対応づける
const MAX_LINE_PAIRS = 1_000_000;

const isTime = (t) => typeof t === "number" && Number.isFinite(t);

/** 時刻の順に並んだ配列から、time が t 以下の最後の要素の番号を返す。なければ -1。 */
export function lastAtOrBefore(items, t) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].time <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** lyricTimings のうち、時刻があり、位置も時刻も後戻りしないものだけを残す。 */
function cleanTimings(timings) {
  const out = [];
  for (const { at, time } of Array.isArray(timings) ? timings : []) {
    if (!isTime(at) || !isTime(time)) continue;
    const prev = out.at(-1);
    if (!prev || (at > prev.at && time >= prev.time)) out.push({ at, time });
  }
  return out;
}

function tailEnd(timings, length) {
  const first = timings[0];
  const last = timings.at(-1);
  const perChar = last.at > first.at ? (last.time - first.time) / (last.at - first.at) : FALLBACK_SEC_PER_CHAR;
  return last.time + Math.max(MIN_TAIL_SEC, perChar * Math.max(0, length - last.at) * TAIL_STRETCH);
}

/**
 * lines: [{ length（コードポイント数）, timings, chords: [{ time, position }] }]（文書の順）
 */
export class Timeline {
  constructor(lines) {
    this.lines = lines.map((line) => {
      const timings = cleanTimings(line.timings);
      const chords = line.chords.filter((c) => isTime(c.time));
      const times = [...timings.slice(0, 1), ...chords].map((x) => x.time);
      return { length: line.length, timings, chords, start: times.length ? Math.min(...times) : null };
    });
    const byTime = (a, b) => a.time - b.time;
    this.starts = this.lines.flatMap((l, line) => (l.start === null ? [] : [{ time: l.start, line }])).sort(byTime);
    this.chords = lines.flatMap((l, line) =>
      l.chords.flatMap((c, chord) => (isTime(c.time) ? [{ time: c.time, line, chord }] : []))).sort(byTime);
  }

  /** 時刻 t の、行の番号・コード（{line, chord}）・歌詞の位置（コードポイント、小数）。ないものは null。 */
  locate(t) {
    const s = this.starts[lastAtOrBefore(this.starts, t)];
    const c = this.chords[lastAtOrBefore(this.chords, t)];
    return { line: s ? s.line : null, chord: c || null, at: s ? this.positionAt(s.line, t) : null };
  }

  /** 行の中で、時刻 t に歌われている位置。歌い始める前と、歌い終わった後は null。 */
  positionAt(line, t) {
    const { timings, length } = this.lines[line];
    const i = lastAtOrBefore(timings, t);
    if (i < 0) return null;
    const cur = timings[i];
    const next = timings[i + 1] || { at: length, time: tailEnd(timings, length) };
    if (t >= next.time) return null;
    return cur.at + ((next.at - cur.at) * (t - cur.time)) / (next.time - cur.time);
  }

  /** 行の at 文字目が歌われる時刻。歌詞の時刻がない行は、その文字より前にある最後のコードの時刻。 */
  timeAt(line, at) {
    const { timings, chords, start, length } = this.lines[line];
    let i = -1;
    while (i + 1 < timings.length && timings[i + 1].at <= at) i++;
    if (i < 0) {
      if (timings.length) return timings[0].time;
      const before = chords.filter((c) => c.position <= at).at(-1);
      return before ? before.time : start;
    }
    const cur = timings[i];
    const next = timings[i + 1] || { at: Math.max(length, cur.at + 1), time: tailEnd(timings, length) };
    return cur.time + ((next.time - cur.time) * (at - cur.at)) / (next.at - cur.at);
  }
}

/** 2 つの行の並びの、同じ行どうしの組（最長共通部分列）。[[a の番号, b の番号], …] */
function commonLines(a, b) {
  const w = b.length + 1;
  const len = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

/**
 * 直した歌詞の各行が、もとの何番目の行にあたるか。もとにない行は null。
 * 同じ行を目印にし、目印の間の書き換えた行は上から順に対応づける。
 */
export function mapLines(original, edited) {
  const map = new Array(edited.length).fill(null);
  let head = 0;
  while (head < original.length && head < edited.length && original[head] === edited[head]) map[head] = head++;
  let tail = 0;
  while (tail < Math.min(original.length, edited.length) - head
    && original[original.length - 1 - tail] === edited[edited.length - 1 - tail]) {
    tail++;
    map[edited.length - tail] = original.length - tail;
  }
  const a = original.slice(head, original.length - tail);
  const b = edited.slice(head, edited.length - tail);
  const pairs = a.length * b.length <= MAX_LINE_PAIRS ? commonLines(a, b) : [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [a.length, b.length]]) {
    while (i < pi && j < pj) map[head + j++] = head + i++;
    if (pi < a.length && pj < b.length) map[head + pj] = head + pi;
    i = pi + 1;
    j = pj + 1;
  }
  return map;
}
