// 譜面と再生の同期: 今のコード・文字・行を目立たせ、押した場所から再生する。

import { follow, scrollIntoReading } from "./follow.js";
import { player } from "./player.js";
import { Timeline } from "./timeline.js";
import { $ } from "./ui.js";
import { el, formatDuration } from "./util.js";

const NOW = "is-now";

let view = null; // { model, timeline, nodes: Map(要素 → {line, time, …}), toc: [ボタン] }
let now = { line: null, chord: null, cell: null, section: null };

/** press: 譜面のコードか文字が押された。detail は { line, chord, node }（文字なら chord は null） */
export const syncEvents = new EventTarget();

export function setupSync() {
  player.addEventListener("time", update);
  player.addEventListener("state", () => {
    if (player.playing) keepInView();
  });
  follow.addEventListener("change", keepInView);
  $("audio").addEventListener("durationchange", renderMarks);
}

/** 描いた譜面（renderSong の model）を、再生と結びつける。model が null なら外す。 */
export function attachSync(model) {
  now = { line: null, chord: null, cell: null, section: null };
  view = null;
  $("toc").replaceChildren();
  $("player-marks").replaceChildren();
  if (!model) return;
  const timeline = new Timeline(model.lines);
  const nodes = new Map();
  model.lines.forEach((line, i) => {
    for (const c of line.chords) nodes.set(c.node, { line: i, chord: c, time: Number.isFinite(c.time) ? c.time : timeline.timeAt(i, c.position) });
    for (const c of line.cells) nodes.set(c.node, { line: i, chord: null, time: timeline.timeAt(i, c.start) });
  });
  view = { model, timeline, nodes, toc: [] };
  model.body.addEventListener("click", onClick);
  model.body.addEventListener("keydown", onKeydown);
  const first = nodes.keys().next().value;
  if (first) first.tabIndex = 0; // 譜面へは Tab 1 回で入り、中は矢印キーで移る
  renderToc();
  update();
}

export function currentLine() {
  return now.line;
}

/** 行の歌い出しの時刻。ないときは null。 */
export function lineStart(line) {
  return view ? view.timeline.lines[line].start : null;
}

/** 譜面の行の at 文字目が歌われる時刻。 */
export function timeAt(line, at) {
  return view ? view.timeline.timeAt(line, at) : null;
}

// ---- 今の場所 ---------------------------------------------------------------

function mark(name, node) {
  if (now[name] === node) return;
  if (now[name]) now[name].classList.remove(NOW);
  if (node) node.classList.add(NOW);
  now[name] = node;
}

function cellAt(line, at) {
  let hit = null;
  for (const c of line.cells) {
    if (c.start > at) break;
    // 空白の上では、直前の文字を光らせたままにする
    if (!c.node.classList.contains("g-space")) hit = c.node;
  }
  return hit;
}

function update() {
  if (!view) return;
  const { model, timeline } = view;
  const at = player.available ? timeline.locate(player.time) : { line: null, chord: null, at: null };
  mark("chord", at.chord ? model.lines[at.chord.line].chords[at.chord.chord].node : null);
  mark("cell", at.at === null ? null : cellAt(model.lines[at.line], at.at));
  if (at.line === now.line) return;
  if (now.line !== null) model.lines[now.line].node.classList.remove(NOW);
  if (at.line !== null) model.lines[at.line].node.classList.add(NOW);
  now.line = at.line;
  updateToc();
  if (player.playing) keepInView();
  syncEvents.dispatchEvent(new Event("line"));
}

function keepInView() {
  if (!view || now.line === null || !follow.on || !player.playing) return;
  const { node } = view.model.lines[now.line];
  if (node.offsetParent) scrollIntoReading(node); // 歌詞の編集中は譜面を隠しているので送らない
}

// ---- 押した場所から再生 -----------------------------------------------------

function playFrom(node) {
  const hit = view.nodes.get(node);
  if (!hit) return;
  if (hit.time !== null && player.available) {
    follow.set(true);
    player.goTo(hit.time, { play: true });
  }
  syncEvents.dispatchEvent(new CustomEvent("press", { detail: { ...hit, node } }));
}

function onClick(e) {
  const node = e.target.closest(".chord, .g");
  if (!node || !view.nodes.has(node)) return;
  // 文字を選ぶためのドラッグは、押したことにしない
  if (!getSelection().isCollapsed) return;
  focusNode(node, false);
  playFrom(node);
}

function focusNode(node, show = true) {
  const old = view.model.body.querySelector('[tabindex="0"]');
  if (old) old.tabIndex = -1;
  node.tabIndex = 0;
  node.focus({ preventScroll: true });
  if (show) scrollIntoReading(node);
}

function onKeydown(e) {
  const node = e.target.closest(".chord, .g");
  const hit = node && view.nodes.get(node);
  if (!hit || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === "Enter") {
    e.preventDefault();
    playFrom(node);
    return;
  }
  const order = [...view.nodes.keys()];
  const byLine = (step) => {
    for (let i = hit.line + step; view.model.lines[i]; i += step) {
      const first = order.find((n) => view.nodes.get(n).line === i);
      if (first) return first;
    }
    return null;
  };
  const i = order.indexOf(node);
  const moves = {
    ArrowRight: () => order[i + 1], ArrowLeft: () => order[i - 1], ArrowDown: () => byLine(1), ArrowUp: () => byLine(-1),
  };
  if (!moves[e.key]) return;
  e.preventDefault();
  const to = moves[e.key]();
  if (!to) return;
  follow.userMoved();
  focusNode(to);
}

// ---- 区間の目次 -------------------------------------------------------------

function sectionTime(index) {
  const { sections } = view.model;
  const { lines } = view.timeline;
  const end = index + 1 < sections.length ? sections[index + 1].firstLine : lines.length;
  const starts = lines.slice(sections[index].firstLine, end).map((l) => l.start).filter((t) => t !== null);
  return starts.length ? Math.min(...starts) : null;
}

function renderToc() {
  const { sections } = view.model;
  view.toc = sections.map((s, i) => {
    const time = sectionTime(i);
    const btn = el("button", { type: "button", class: "toc-item" }, s.name,
      time === null ? null : el("span", { class: "toc-time" }, formatDuration(Math.floor(time + player.offset))));
    btn.addEventListener("click", () => {
      if (s.node.offsetParent) scrollIntoReading(s.node, { always: true });
      if (time === null || !player.available) return;
      follow.set(true);
      player.goTo(time);
    });
    return btn;
  });
  $("toc").replaceChildren(...view.toc);
  $("toc").hidden = !sections.length;
  renderMarks();
}

/** 再生の帯に、区間の始まりの目盛りを付ける。 */
function renderMarks() {
  if (!view) return;
  const total = player.duration;
  const times = total ? view.model.sections.map((_, i) => sectionTime(i)).filter((t) => t !== null) : [];
  $("player-marks").replaceChildren(...times.map((t) => {
    const m = el("span", {});
    m.style.setProperty("--at", String(Math.min(1, Math.max(0, (t + player.offset) / total))));
    return m;
  }));
}

function updateToc() {
  const { sections } = view.model;
  const index = now.line === null ? -1 : sections.findLastIndex((s) => s.firstLine <= now.line);
  const btn = view.toc[index] || null;
  if (now.section === btn) return;
  if (now.section) now.section.removeAttribute("aria-current");
  now.section = btn;
  if (!btn) return;
  btn.setAttribute("aria-current", "true");
  const toc = $("toc");
  toc.scrollTo({ left: btn.offsetLeft - (toc.clientWidth - btn.offsetWidth) / 2 });
}
