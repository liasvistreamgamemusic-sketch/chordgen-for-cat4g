// 結果の側: 出力の一覧、選んだ下書きの表示、再生・要確認・歌詞の編集のつなぎ。

import { api, ApiError } from "./api.js";
import { closeEditor, isDirty, isEditing, moveUnsure, openEditor, setupEditor } from "./editor.js";
import { setupFollow } from "./follow.js";
import { jobEvents, refreshFinishedJobs } from "./jobs.js";
import { player } from "./player.js";
import { analyzerValue, renderSong, spreadChords } from "./preview.js";
import { attachReview, moveReview, renderButtons, setupReview, showStrip } from "./review.js";
import { state } from "./state.js";
import { attachSync, setupSync } from "./sync.js";
import { $, announce, openFolder, openInlineConfirm, showError } from "./ui.js";
import { el, formatDate } from "./util.js";

const RESIZE_WAIT_MS = 120;

const NO_AUDIO = "音源が残っていないので、再生できません。もう一度解析すると再生できます。";
const NO_SESSION = "古い結果か、ほかで作ったファイルなので、音源がありません。もう一度解析すると、再生と歌詞の合わせ直しができます。";
const NO_ALIGN = "合わせ直しに使うデータが残っていないので、歌詞を直せません。もう一度解析すると直せます。";

let shown = null; // 表示中の下書き。{ name, model, song }（song は /api/songs の返り値か null）
let selectSeq = 0;

export function setupResult() {
  player.setup();
  setupFollow();
  setupSync();
  setupReview();
  setupEditor(); // jobEvents の finished は、編集の欄が先に受け取る
  jobEvents.addEventListener("open", (e) => selectOutput(e.detail.view.job.outputName, { focus: true }));
  jobEvents.addEventListener("finished", (e) => onJobFinished(e.detail));

  $("review-next").addEventListener("click", () => moveCheck(1));
  $("review-prev").addEventListener("click", () => moveCheck(-1));
  $("edit-open").addEventListener("click", startEdit);
  $("open-folder-btn").addEventListener("click", () =>
    openFolder("output", state.selected, (message) => showError($("result-error"), message)));
  $("delete-btn").addEventListener("click", confirmDelete);
  $("outputs-reload").addEventListener("click", loadOutputs);
  let timer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(timer);
    timer = setTimeout(() => spreadChords($("preview")), RESIZE_WAIT_MS);
  });
}

async function onJobFinished({ view, open }) {
  const { status, outputName } = view.job;
  if (status !== "done") return;
  await loadOutputs();
  if (!outputName) return;
  if (outputName === state.selected) {
    if (!isEditing()) showOutput(outputName, { keep: true });
  } else if (open && isDirty()) {
    announce("新しい下書きができました。歌詞の編集が終わったら、一覧から開けます。");
  } else if (open && !(view.isRealign && state.selected)) {
    selectOutput(outputName);
  }
}

// ---- 出力の一覧 -------------------------------------------------------------

export async function loadOutputs() {
  const box = $("outputs");
  try {
    const list = await api.outputs();
    state.outputs = Array.isArray(list) ? list : [];
    renderOutputs();
  } catch (e) {
    box.replaceChildren(el("p", { class: "form-error", role: "alert" }, `一覧を読めませんでした: ${e.message}`));
  }
}

function renderOutputs() {
  const box = $("outputs");
  if (!state.outputs.length) {
    box.replaceChildren(el("p", { class: "empty" }, "まだありません。解析が終わると output フォルダに書き出され、ここに並びます。"));
    return;
  }
  const head = el("div", { class: "out-row out-head", "aria-hidden": "true" },
    el("span", {}, "題名"), el("span", {}, "アーティスト"), el("span", { class: "num" }, "キー"), el("span", { class: "num" }, "BPM"), el("span", { class: "num" }, "日時"));
  const items = state.outputs.map((o) => {
    const btn = el("button", { type: "button", class: "out-row", "data-name": o.name, "aria-current": state.selected === o.name ? "true" : null, title: o.name },
      el("span", { class: "out-title" }, o.title || o.name),
      el("span", { class: "out-artist" }, o.artist || "—"),
      el("span", { class: "num" }, o.originalKey || "—"),
      el("span", { class: "num" }, o.bpm != null ? String(Math.round(o.bpm)) : "—"),
      el("span", { class: "num out-date" }, formatDate(o.modifiedAt)));
    btn.setAttribute("aria-label", `${o.title || o.name}、${o.artist || "アーティスト不明"}、キー ${o.originalKey || "不明"}、BPM ${o.bpm != null ? Math.round(o.bpm) : "不明"}、${formatDate(o.modifiedAt)}`);
    btn.addEventListener("click", () => selectOutput(o.name, { focus: true }));
    return el("li", {}, btn);
  });
  box.replaceChildren(head, el("ul", { class: "out-list" }, items));
}

// ---- 下書きの表示 -----------------------------------------------------------

/** 下書きを選ぶ。書きかけの歌詞があるときは、捨ててよいか先に確かめる。 */
export async function selectOutput(name, { focus = false } = {}) {
  if (isEditing()) {
    if (name === state.selected) return;
    if (isDirty() && !(await confirmLeave())) return;
    closeEditor();
  }
  await showOutput(name, { focus });
}

/** 書きかけの歌詞を捨てて移るかを、貼り付いた帯の中で確かめる。 */
function confirmLeave() {
  return new Promise((resolve) => {
    const answer = (leave) => {
      box.replaceChildren();
      box.hidden = true;
      resolve(leave);
      if (!leave) $("lyrics-edit").focus();
    };
    const box = $("leave-confirm");
    const stay = el("button", { type: "button", class: "btn btn-small", onclick: () => answer(false) }, "編集に戻る");
    const leave = el("button", { type: "button", class: "btn btn-small btn-danger", onclick: () => answer(true) }, "捨てて移る");
    box.replaceChildren(el("span", { class: "inline-confirm-text" }, "直しかけの歌詞があります。捨てて別の下書きを開きますか？"), leave, stay);
    box.onkeydown = (e) => { if (e.key === "Escape") answer(false); };
    box.hidden = false;
    $("result").scrollIntoView({ block: "start" });
    stay.focus();
  });
}

async function showOutput(name, { focus = false, keep = false } = {}) {
  const seq = ++selectSeq;
  const preview = $("preview");
  state.selected = name;
  renderOutputs();
  refreshFinishedJobs();
  showError($("result-error"), null);
  preview.setAttribute("aria-busy", "true");
  try {
    const doc = await api.output(name);
    if (seq !== selectSeq) return;
    const { song, reason } = await loadSong(doc);
    if (seq !== selectSeq) return;
    render(name, doc, song, reason, keep);
    if (focus) {
      $("result").focus({ preventScroll: true });
      $("result").scrollIntoView({ block: "start" }); // 前の曲を下まで見ていても、頭から見せる
    }
  } catch (e) {
    if (seq !== selectSeq) return;
    hideResult();
    preview.replaceChildren();
    showError($("result-error"), e instanceof ApiError && e.status === 404 ? `「${name}」が見つかりません。消されたかもしれません。` : `開けませんでした: ${e.message}`);
    loadOutputs();
  } finally {
    if (seq === selectSeq) preview.removeAttribute("aria-busy");
  }
}

/** 文書のもとになった解析（音源と、合わせ直しのデータ）の様子。読めないときは理由を返す。 */
async function loadSong(doc) {
  const id = analyzerValue(doc && doc.song, "session");
  if (typeof id !== "string" || !id) return { song: null, reason: NO_SESSION };
  try {
    const song = await api.song(id);
    return { song, reason: song.hasAudio ? null : NO_AUDIO };
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { song: null, reason: NO_SESSION };
    return { song: null, reason: `音源の情報を読めませんでした: ${e.message}` };
  }
}

function render(name, doc, song, reason, keep) {
  const { node, model } = renderSong(doc, { canEdit: Boolean(song && song.canAlign) });
  const scrollY = window.scrollY;
  state.selectedDoc = doc;
  shown = { name, model, song };
  $("preview").replaceChildren(node);
  if (keep) window.scrollTo({ top: scrollY, behavior: "instant" });
  requestAnimationFrame(() => spreadChords($("preview")));

  const audio = (doc.song && doc.song.audio) || {};
  if (song && song.hasAudio) player.load(song.id, { offset: audio.offsetSec || 0, duration: audio.durationSec ?? null });
  else player.unload(reason);
  attachSync(model);
  attachReview(model);
  $("deck").hidden = !model;
  setActions(name);
  renderEditButton(reason);
}

function renderEditButton(reason) {
  const { song, model } = shown;
  const ok = Boolean(song && song.canAlign);
  $("edit-open").disabled = !ok;
  $("edit-open").textContent = model && model.lines.some((l) => l.lyrics) ? "歌詞を直す" : "歌詞を入れる";
  // 音源がない理由を出しているときは、同じことを 2 度書かない
  $("edit-reason").textContent = ok || (reason && !song) ? "" : NO_ALIGN;
  $("edit-reason").hidden = !$("edit-reason").textContent;
}

function setActions(name) {
  $("result-actions").hidden = false;
  const dl = $("download-btn");
  dl.href = api.downloadUrl(name);
  dl.setAttribute("download", name);
  const old = $("delete-wrap").querySelector(".inline-confirm");
  if (old) old.remove();
  $("delete-btn").hidden = false;
  $("result-heading").title = name;
}

function hideResult() {
  shown = null;
  state.selectedDoc = null;
  player.unload();
  attachSync(null);
  attachReview(null);
  $("deck").hidden = true;
  $("edit-reason").hidden = true;
  $("result-actions").hidden = true;
}

function clearPreview() {
  if (isEditing()) closeEditor();
  state.selected = null;
  hideResult();
  $("preview").replaceChildren(el("p", { class: "empty" }, "解析が終わると、ここにコード譜の下書きが出ます。下の一覧から前の結果も開けます。"));
}

function confirmDelete() {
  const name = state.selected;
  if (!name) return;
  const title = (state.selectedDoc && state.selectedDoc.song && state.selectedDoc.song.title) || name;
  openInlineConfirm($("delete-btn"), `「${title}」のファイルを削除しますか？元に戻せません。`, "削除する", async () => {
    try {
      await api.deleteOutput(name);
      announce(`「${title}」を削除しました。`);
      clearPreview();
      await loadOutputs();
      $("outputs-reload").focus();
    } catch (e) {
      showError($("result-error"), `削除できませんでした: ${e.message}`);
    }
  });
}

// ---- 要確認と歌詞の編集 -----------------------------------------------------

function moveCheck(step) {
  if (isEditing()) moveUnsure(step);
  else moveReview(step);
}

function startEdit() {
  const { name, model, song } = shown;
  $("preview").hidden = true;
  $("result").classList.add("is-editing");
  showStrip(["再生しながら直せます。行の頭の時刻を押すと、その行から再生します。"]);
  openEditor({
    songId: song.id,
    outputName: name,
    lyrics: song.lyrics,
    model,
    onUnsure: renderButtons,
    onClose: ({ refocus }) => {
      $("preview").hidden = false;
      $("result").classList.remove("is-editing");
      attachReview(model);
      spreadChords($("preview"));
      if (refocus) $("edit-open").focus();
    },
  });
  // 再生の帯が画面の上に来るようにそろえ、入力欄とボタンを 1 画面に収める（帯は貼り付いて動くので、見出しから測る）
  window.scrollTo({ top: window.scrollY + $("result-head").getBoundingClientRect().bottom, behavior: "instant" });
}
