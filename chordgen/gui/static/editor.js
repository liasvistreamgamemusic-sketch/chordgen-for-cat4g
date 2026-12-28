// 歌詞を直す欄。全行を 1 つの入力欄で直し、サーバーに合わせ直してもらう。
// 入力欄の後ろに同じ字組みの写しを敷き、再生中の行と、聞き取りが怪しい文字の印を見せる。

import { api } from "./api.js";
import { follow } from "./follow.js";
import { getJob, jobEvents, upsertJob } from "./jobs.js";
import { player } from "./player.js";
import { state } from "./state.js";
import { currentLine, lineStart, syncEvents, timeAt } from "./sync.js";
import { mapLines } from "./timeline.js";
import { $, announce, openInlineConfirm, showError } from "./ui.js";
import { el, formatDuration } from "./util.js";

const LEAD_SEC = 1.5; // 要確認の少し前から聴く

let session = null; // 開いている欄。{ songId, outputName, original, lines: [{index, text, unsure}], map, jobId, sending, onClose, onUnsure }
// 送った歌詞。失敗したときや、別の曲を見て戻ったときに出し直す。出力の名前 → { text, jobId }
const sent = new Map();

const input = () => $("lyrics-edit");

export function setupEditor() {
  $("edit-submit").addEventListener("click", submit);
  $("edit-stop").addEventListener("click", stop);
  $("edit-close").addEventListener("click", () => {
    if (!isDirty()) closeEditor({ refocus: true });
    else openInlineConfirm($("edit-close"), "変更を捨てますか？", "捨てる", () => closeEditor({ refocus: true }), "編集に戻る");
  });
  const area = input();
  area.addEventListener("input", () => {
    follow.userMoved();
    showError($("edit-error"), null);
    refresh();
  });
  area.addEventListener("pointerdown", () => follow.userMoved());
  area.addEventListener("scroll", syncScroll);
  area.addEventListener("keydown", onKeydown);
  syncEvents.addEventListener("line", showNow);
  follow.addEventListener("change", showNow);
  jobEvents.addEventListener("update", (e) => {
    if (session && session.jobId === e.detail.view.job.id) renderJob();
  });
  jobEvents.addEventListener("finished", (e) => onJobFinished(e.detail.view));
  window.addEventListener("beforeunload", (e) => {
    if (isDirty()) e.preventDefault();
  });
}

/**
 * 欄を開く。lyrics は全行を改行でつないだもの、model は表示中の譜面。
 * onUnsure には、まだ直していない要確認の歌詞の数を、変わるたびに渡す。
 */
export function openEditor({ songId, outputName, lyrics, model, onClose, onUnsure }) {
  const lines = model.lines.flatMap((l, index) => (l.lyrics ? [{ index, text: l.lyrics.trim(), unsure: l.unsure, raw: l.lyrics }] : []));
  const before = sent.get(outputName);
  const line = currentLine();
  session = { songId, outputName, original: lyrics, lines, map: [], sending: false, jobId: before ? before.jobId : null, onClose, onUnsure };
  input().value = before ? before.text : lyrics;
  $("editor").hidden = false;
  showError($("edit-error"), null);
  refresh();
  renderJob();
  // 今の行から直し始められるようにする
  const row = Math.max(0, session.map.indexOf(line));
  const text = input().value.split("\n");
  const caret = text.slice(0, row).join("\n").length + (row ? 1 : 0);
  input().focus({ preventScroll: true });
  input().setSelectionRange(caret, caret);
  scrollToRow(row, true);
}

export function isEditing() {
  return session !== null;
}

/** まだ送っていない変更があるか。 */
export function isDirty() {
  return session !== null && !isRunning() && normalize(input().value) !== normalize(session.original);
}

export function closeEditor({ refocus = false } = {}) {
  if (!session) return;
  const { onClose, outputName } = session;
  if (!isRunning()) sent.delete(outputName);
  session = null;
  $("editor").hidden = true;
  const confirmBox = $("edit-actions").querySelector(".inline-confirm");
  if (confirmBox) confirmBox.remove();
  $("edit-close").hidden = false;
  onClose({ refocus });
}

const normalize = (text) => text.replace(/\r\n?/g, "\n").replace(/[ \t\u3000]+$/gm, "").replace(/\n+$/, "");

// ---- 入力欄と写し -----------------------------------------------------------

/** 入力欄の行ごとの、譜面の行の番号を計算し直し、写しと行の頭のボタンを描く。 */
function refresh() {
  const rows = input().value.split("\n");
  const filled = rows.flatMap((text, row) => (text.trim() ? [{ text: text.trim(), row }] : []));
  const map = mapLines(session.lines.map((l) => l.text), filled.map((f) => f.text));
  const chartLines = new Array(rows.length).fill(null);
  filled.forEach(({ row }, i) => { chartLines[row] = map[i] === null ? null : session.lines[map[i]]; });
  session.map = chartLines.map((l) => (l ? l.index : null));

  const mirror = [];
  const gutter = [];
  rows.forEach((text, row) => {
    const line = chartLines[row];
    // 書き直した行では、怪しい文字の位置が変わっているので印を消す
    const unsure = line && line.raw === text ? line.unsure : [];
    mirror.push(el("div", { class: "edit-row" }, mirrorText(text, unsure)));
    gutter.push(gutterItem(line, unsure.length > 0, row));
  });
  $("edit-mirror").replaceChildren(...mirror);
  $("edit-gutter").replaceChildren(...gutter);
  syncScroll();
  showNow();
  renderSubmit();
  session.onUnsure(unsureSpots().length);
}

function mirrorText(text, unsure) {
  const chars = Array.from(text);
  const parts = [];
  let from = 0;
  for (const { start, end } of unsure) {
    if (start < from) continue;
    parts.push(chars.slice(from, start).join(""), el("mark", {}, chars.slice(start, end).join("")));
    from = end;
  }
  parts.push(chars.slice(from).join("") || "\u200b");
  return parts;
}

function gutterItem(line, unsure, row) {
  const start = line ? lineStart(line.index) : null;
  if (start === null || !player.available) return el("div", { class: "edit-row" });
  const time = formatDuration(Math.max(0, Math.floor(start + player.offset)));
  const btn = el("button", {
    type: "button", class: "gutter-btn", tabindex: "-1", title: "この行から再生",
    "aria-label": `${row + 1} 行目、${time} から再生${unsure ? "（要確認）" : ""}`,
  }, unsure ? el("span", { class: "gutter-mark", "aria-hidden": "true" }, "?") : null, time);
  btn.addEventListener("mousedown", (e) => e.preventDefault()); // 入力欄のカーソルを保つ
  btn.addEventListener("click", () => player.goTo(start, { play: true }));
  return el("div", { class: "edit-row" }, btn);
}

function syncScroll() {
  const { scrollTop, scrollLeft } = input();
  $("edit-mirror").style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
  $("edit-gutter").style.transform = `translateY(${-scrollTop}px)`;
}

function scrollToRow(row, always = false) {
  const area = input();
  const node = $("edit-mirror").children[row];
  if (!node) return;
  const top = node.offsetTop;
  const visible = top >= area.scrollTop && top + node.offsetHeight * 2 <= area.scrollTop + area.clientHeight;
  if (always || !visible) area.scrollTop = top - area.clientHeight / 3;
}

/** 再生中の行を目立たせ、追従しているあいだは見えるところへ送る。 */
function showNow() {
  if (!session) return;
  const line = currentLine();
  const row = line === null ? -1 : session.map.indexOf(line);
  for (const box of [$("edit-mirror"), $("edit-gutter")]) {
    const old = box.querySelector(".is-now");
    if (old) old.classList.remove("is-now");
    if (row >= 0) box.children[row].classList.add("is-now");
  }
  if (row >= 0 && follow.on && player.playing) scrollToRow(row);
}

function caretRow() {
  return input().value.slice(0, input().selectionStart).split("\n").length - 1;
}

function onKeydown(e) {
  if (e.key !== "Enter" || !e.ctrlKey || e.isComposing) return;
  e.preventDefault();
  if (!e.shiftKey) {
    player.toggle();
    return;
  }
  const line = session.map[caretRow()];
  if (line !== null && line !== undefined) player.goTo(lineStart(line), { play: true });
}

// ---- 要確認の文字へ移る -----------------------------------------------------

function unsureSpots() {
  const spots = [];
  let offset = 0;
  input().value.split("\n").forEach((text, row) => {
    const line = session.lines.find((l) => l.index === session.map[row]);
    if (line && line.raw === text) {
      const chars = Array.from(text);
      for (const { start, end } of line.unsure) {
        const from = offset + chars.slice(0, start).join("").length;
        spots.push({ row, from, to: from + chars.slice(start, end).join("").length, line: line.index, start });
      }
    }
    offset += text.length + 1;
  });
  return spots;
}

/** カーソルの次（step = 1）か前（-1）の、怪しい文字を選ぶ。 */
export function moveUnsure(step) {
  const spots = unsureSpots();
  if (!spots.length) return;
  const { selectionStart, selectionEnd } = input();
  const spot = step > 0
    ? spots.find((s) => s.from >= selectionEnd && s.to > selectionStart) || spots[0]
    : spots.findLast((s) => s.to <= selectionStart) || spots.at(-1);
  input().focus({ preventScroll: true });
  input().setSelectionRange(spot.from, spot.to);
  scrollToRow(spot.row);
  const time = timeAt(spot.line, spot.start);
  if (time !== null) player.goTo(time - LEAD_SEC);
}

// ---- 合わせ直し -------------------------------------------------------------

function runningView() {
  const view = session && session.jobId ? getJob(session.jobId) : null;
  return view && !view.finished ? view : null;
}

function isRunning() {
  return session !== null && (session.sending || runningView() !== null);
}

async function submit() {
  const text = normalize(input().value);
  const target = session;
  const error = $("edit-error");
  showError(error, null);
  if (!text.trim()) {
    showError(error, "歌詞が空です。合わせ直すには、1 行以上の歌詞が要ります。");
    input().focus();
    return;
  }
  const max = state.info && state.info.limits && state.info.limits.maxLyricsChars;
  if (max && text.length > max) {
    showError(error, `歌詞が長すぎます（${max} 文字まで）。`);
    return;
  }
  target.sending = true;
  renderJob();
  try {
    const res = await api.realign(target.songId, text, target.outputName);
    target.jobId = res.id;
    sent.set(target.outputName, { text, jobId: res.id });
    upsertJob(res.job, { connect: true });
    announce("歌詞の合わせ直しを始めました。");
  } catch (e) {
    // 送っている間に別の曲へ移っていたら、その曲の欄には出さない
    if (session === target) showError(error, e);
  } finally {
    target.sending = false;
    if (session === target) renderJob();
  }
}

async function stop() {
  const view = runningView();
  if (!view) return;
  $("edit-stop").disabled = true;
  try {
    await api.cancel(view.job.id);
  } catch (e) {
    showError($("edit-error"), `中止できませんでした: ${e.message}`);
    $("edit-stop").disabled = false;
  }
}

function onJobFinished(view) {
  const { id, status, error, outputName } = view.job;
  if (status === "done" && sent.get(outputName)?.jobId === id) sent.delete(outputName);
  if (!session || session.jobId !== id) return;
  session.jobId = null;
  if (status === "done") {
    closeEditor(); // 譜面は result が読み直す
    return;
  }
  renderJob();
  if (status === "failed") showError($("edit-error"), `合わせ直しに失敗しました: ${(error && error.message) || "理由が分かりません"} 歌詞はそのまま残しています。`);
  else showError($("edit-error"), "合わせ直しを中止しました。歌詞はそのまま残しています。");
}

function renderJob() {
  const running = isRunning();
  const view = runningView();
  input().readOnly = running;
  $("editor").classList.toggle("is-running", running);
  $("edit-progress").hidden = !running;
  $("edit-stop").hidden = !view;
  $("edit-stop").disabled = Boolean(view && view.cancelling);
  if (running) {
    const { text, percent } = view ? view.progress() : { text: "送っています", percent: null };
    $("edit-progress-text").textContent = text;
    $("edit-progress-bar").classList.toggle("is-unknown", percent === null);
    $("edit-progress-bar").style.setProperty("--done", String((percent ?? 0) / 100));
  }
  $("edit-close").textContent = running ? "譜面に戻る" : "やめる";
  renderSubmit();
}

function renderSubmit() {
  const running = isRunning();
  const changed = normalize(input().value) !== normalize(session.original);
  $("edit-submit").disabled = running || !changed;
  $("edit-submit").hidden = running;
  $("edit-state").textContent = running ? "" : changed ? "まだ合わせ直していない変更があります" : "まだ変更はありません";
}
