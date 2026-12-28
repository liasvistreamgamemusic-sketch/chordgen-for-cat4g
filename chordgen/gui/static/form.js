// 入力の欄: 音源・URL・歌詞・詳細な設定。送ったジョブは onAccepted に渡す。

import { submitJob, ApiError } from "./api.js";
import { state } from "./state.js";
import { $, announce, clearFieldError, fieldError, showError } from "./ui.js";
import { el, formatBytes } from "./util.js";

// これを選ぶと、コードに入れる音・ベース・拍そろえの設定は効かない
const ALL_IN_ONE_MODEL = "tsumugi";

const AUDIO_EXT = /\.(wav|mp3|flac|m4a|aac|ogg|oga|opus|wma|aiff?|alac|mp4|m4v|webm|mkv|mov)$/i;

let chosenFile = null;

function setFile(file) {
  chosenFile = file;
  $("drop-empty").hidden = !!file;
  $("drop-chosen").hidden = !file;
  $("drop").classList.toggle("has-file", !!file);
  if (file) {
    $("file-name").textContent = file.name;
    const odd = !(file.type.startsWith("audio/") || file.type.startsWith("video/") || AUDIO_EXT.test(file.name));
    $("file-size").textContent = formatBytes(file.size) + (odd ? "（音源ではないかもしれません）" : "");
    if ($("url-input").value) $("url-input").value = "";
  } else {
    $("file-input").value = "";
  }
  showError($("form-error"), null);
}

/** 入力の欄を使えるようにする。onAccepted(id) は、受け付けられたジョブを一覧に足す。 */
export function setupInput(onAccepted) {
  const drop = $("drop");
  const fileInput = $("file-input");
  $("file-choose").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files[0]) setFile(fileInput.files[0]);
  });
  $("file-clear").addEventListener("click", () => {
    setFile(null);
    $("file-choose").focus();
  });

  // 画面のどこに落としてもブラウザがファイルを開かないようにし、置き場所の上だけで受け取る
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  drop.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth++;
    drop.classList.add("is-over");
  });
  drop.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) drop.classList.remove("is-over");
  });
  drop.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  drop.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    drop.classList.remove("is-over");
    const files = e.dataTransfer.files;
    if (files && files.length) {
      setFile(files[0]);
      if (files.length > 1) announce(`ファイルは 1 つずつ解析します。「${files[0].name}」を使います。`);
      else announce(`「${files[0].name}」を選びました。`);
    }
  });

  $("lyrics-input").addEventListener("input", () => clearFieldError($("lyrics-input")));
  $("url-input").addEventListener("input", () => {
    if ($("url-input").value.trim() && chosenFile) setFile(null);
    clearFieldError($("url-input"));
  });

  const lyricsFile = $("lyrics-file");
  $("lyrics-file-btn").addEventListener("click", () => lyricsFile.click());
  lyricsFile.addEventListener("change", async () => {
    const f = lyricsFile.files && lyricsFile.files[0];
    if (!f) return;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await f.arrayBuffer());
      $("lyrics-input").value = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
      announce(`歌詞を「${f.name}」から読みました。`);
    } catch {
      showError($("form-error"), `「${f.name}」を UTF-8 のテキストとして読めません。UTF-8 で保存し直してください。`);
    }
    lyricsFile.value = "";
  });

  $("job-form").addEventListener("submit", (e) => onSubmit(e, onAccepted));
}

export function renderUrlAvailability() {
  const ok = state.info ? state.info.mediaDlAvailable !== false : true;
  const input = $("url-input");
  input.disabled = !ok;
  const note = $("url-note");
  if (ok) {
    note.textContent = "ファイルと URL はどちらか一方を使います。";
    note.classList.remove("hint-warn");
  } else {
    input.placeholder = "使えません";
    note.textContent = "URL からの取得に使う media-dl が見つかりません。アプリのフォルダで setup.bat を実行して入れてください。ファイルの入力は使えます。";
    note.classList.add("hint-warn");
  }
}

function radioGroup(name, legend, items, def, help) {
  const fs = el("fieldset", { class: "choice", "data-name": name }, el("legend", {}, legend));
  if (help) fs.append(el("p", { class: "hint" }, help));
  for (const it of items) {
    const id = `opt-${name}-${it.value}`;
    const input = el("input", { type: "radio", name, id, value: it.value, checked: it.value === def });
    const label = el("label", { for: id, class: "choice-item" }, input,
      el("span", { class: "choice-text" },
        el("span", { class: "choice-label" }, it.label || it.value, it.value === def ? el("span", { class: "default-tag" }, "既定") : null),
        it.description ? el("span", { class: "choice-desc" }, it.description) : null));
    fs.append(label);
  }
  return fs;
}

export function renderAdvanced() {
  const info = state.info || {};
  const d = info.defaults || {};
  const ch = info.choices || {};
  const body = $("advanced-body");
  body.replaceChildren();
  if (Array.isArray(ch.model) && ch.model.length) {
    body.append(radioGroup("model", "コード認識のモデル", ch.model, d.model));
  }
  if (Array.isArray(ch.chordInput) && ch.chordInput.length) {
    body.append(radioGroup("chordInput", "コード認識に入れる音", ch.chordInput, d.chordInput,
      "原音以外は音源の分離（Demucs）を使うので時間が延びます。"));
  }
  if (Array.isArray(ch.bass) && ch.bass.length) {
    body.append(radioGroup("bass", "ベースの使い方", ch.bass, d.bass));
  }
  const snapDefault = d.snap !== false;
  body.append(el("div", { class: "field", id: "snap-field" },
    el("label", { class: "check" },
      el("input", { type: "checkbox", id: "opt-snap", checked: snapDefault }),
      el("span", {}, "コードの切り替えを拍にそろえる", snapDefault ? el("span", { class: "default-tag" }, "既定") : null))));
  const autoDefault = d.autoLyrics !== false;
  body.append(el("div", { class: "field" },
    el("label", { class: "check" },
      el("input", { type: "checkbox", id: "opt-auto-lyrics", checked: autoDefault, "aria-describedby": "opt-auto-lyrics-note" }),
      el("span", {}, "歌詞が空のとき、自動で聞き取る", autoDefault ? el("span", { class: "default-tag" }, "既定") : null)),
    el("p", { class: "hint", id: "opt-auto-lyrics-note" }, "切ると、歌詞が空の曲はコードだけの譜面になります。")));
  const findDefault = d.findLyrics !== false;
  body.append(el("div", { class: "field" },
    el("label", { class: "check" },
      el("input", { type: "checkbox", id: "opt-find-lyrics", checked: findDefault, "aria-describedby": "opt-find-lyrics-note" }),
      el("span", {}, "聞き取る前に、歌詞を検索する", findDefault ? el("span", { class: "default-tag" }, "既定") : null)),
    el("p", { class: "hint", id: "opt-find-lyrics-note" },
      "題名とアーティストだけを歌詞データベース LRCLIB に送って探します。曲と合わない歌詞は使いません。題名とアーティストを入れると見つかりやすくなります。")));
  body.append(el("div", { class: "field-pair" },
    el("div", { class: "field" },
      el("label", { class: "label", for: "opt-language" }, "歌詞の言語"),
      el("input", { type: "text", id: "opt-language", autocomplete: "off", spellcheck: "false", placeholder: "自動", value: d.language || "", "aria-describedby": "opt-language-note", maxlength: "16" }),
      el("p", { class: "hint", id: "opt-language-note" }, "空なら自動で判定します。例 ja、en")),
    el("div", { class: "field" },
      el("label", { class: "label", for: "opt-bars" }, "1 行の小節数"),
      el("input", { type: "number", id: "opt-bars", min: "1", max: "64", step: "1", value: String(d.barsPerLine ?? 4), inputmode: "numeric", "aria-describedby": "opt-bars-note" }),
      el("p", { class: "hint", id: "opt-bars-note" }, "歌詞がないときだけ使います。1〜64"))));
  body.append(el("div", { class: "field" },
    el("label", { class: "check" },
      el("input", { type: "checkbox", id: "opt-keep", "aria-describedby": "opt-keep-note" }),
      el("span", {}, "作業ファイルを残す")),
    el("p", { class: "hint", id: "opt-keep-note" }, "取得した音源や分離した音を work フォルダに残します。")));
  body.append(el("div", { class: "advanced-foot" },
    el("button", { type: "button", class: "btn btn-small btn-quiet", id: "opt-reset", onclick: () => { renderAdvanced(); announce("詳細な設定を既定に戻しました。"); } }, "既定に戻す")));
  $("opt-bars").addEventListener("input", () => clearFieldError($("opt-bars")));
  $("opt-auto-lyrics").addEventListener("change", renderLyricsNote);
  $("opt-find-lyrics").addEventListener("change", renderLyricsNote);
  for (const r of document.querySelectorAll('input[name="model"]')) r.addEventListener("change", applyModelLimits);
  applyModelLimits();
  renderLyricsNote();
}

/** 選んだモデルで効かない設定を無効にし、理由を添える。 */
function applyModelLimits() {
  const off = checkedValue("model") === ALL_IN_ONE_MODEL;
  const targets = [...document.querySelectorAll('.choice[data-name="chordInput"], .choice[data-name="bass"]'), $("snap-field")];
  for (const box of targets) {
    if (box.tagName === "FIELDSET") box.disabled = off;
    else $("opt-snap").disabled = off;
    box.classList.toggle("is-off", off);
    const old = box.querySelector(".off-reason");
    if (old) old.remove();
    if (!off) continue;
    const reason = el("p", { class: "hint off-reason" }, "選んだモデルでは使いません。コード・拍・キーをまとめて解析します。");
    if (box.tagName === "FIELDSET") box.querySelector("legend").after(reason);
    else box.append(reason);
  }
}

/** 歌詞の欄の説明。空のときにどうなるかは、詳細な設定で変わる。 */
function renderLyricsNote() {
  const auto = $("opt-auto-lyrics").checked;
  const find = $("opt-find-lyrics");
  find.disabled = !auto;
  const how = find.checked ? "空なら歌詞を検索し、見つからなければ聞き取ります。" : "空なら自動で聞き取ります。";
  $("lyrics-empty-note").textContent = auto ? how : "空なら歌詞なしの譜面になります（詳細な設定で、自動の聞き取りを切っています）。";
  $("extra-state").textContent = auto ? "空なら自動で決めます" : "歌詞の自動の聞き取りは切っています";
}

function checkedValue(name) {
  const r = document.querySelector(`input[name="${name}"]:enabled:checked`);
  return r ? r.value : null;
}

/** 誤りの code から、近くに出す欄を選ぶ（分からなければ送信ボタンの下）。 */
function fieldForError(err) {
  const c = String(err.code || "").toUpperCase();
  if (c.includes("URL") || c.includes("MEDIA")) return $("url-input");
  if (c.includes("BAR")) return $("opt-bars");
  if (c.includes("LYRICS")) return $("lyrics-input");
  const m = String(err.message || "");
  if (c === "INVALID_OPTION" && m.includes("小節")) return $("opt-bars");
  if (c === "INVALID_OPTION" && m.includes("言語")) return $("opt-language");
  if (c.includes("LANG")) return $("opt-language");
  return null;
}

async function onSubmit(e, onAccepted) {
  e.preventDefault();
  const formError = $("form-error");
  showError(formError, null);
  for (const n of document.querySelectorAll("#job-form [aria-invalid]")) clearFieldError(n);

  const url = $("url-input").value.trim();
  const file = chosenFile;
  if (!file && !url) {
    showError(formError, "音源のファイルを選ぶか、URL を入れてください。");
    $("file-choose").focus();
    return;
  }
  if (!file && url && !/^https?:\/\//i.test(url)) {
    fieldError($("url-input"), "URL は http:// か https:// から書いてください。");
    $("url-input").focus();
    return;
  }
  const limits = (state.info && state.info.limits) || {};
  if (file && limits.maxUploadBytes && file.size > limits.maxUploadBytes) {
    showError(formError, `音源ファイルが大きすぎます（${formatBytes(file.size)}。${formatBytes(limits.maxUploadBytes)} まで）。`);
    $("file-choose").focus();
    return;
  }
  if (limits.maxLyricsChars && $("lyrics-input").value.length > limits.maxLyricsChars) {
    fieldError($("lyrics-input"), `歌詞が長すぎます（${limits.maxLyricsChars} 文字まで）。`);
    $("lyrics-input").focus();
    return;
  }
  const bars = $("opt-bars");
  const maxBars = limits.maxBarsPerLine || 64;
  if (bars) {
    const n = Number(bars.value);
    if (!Number.isInteger(n) || n < 1 || n > maxBars) {
      $("advanced").open = true;
      fieldError(bars, `1〜${maxBars} の整数にしてください。`);
      bars.focus();
      return;
    }
  }

  const fd = new FormData();
  if (file) fd.append("file", file, file.name);
  else fd.append("url", url);
  const lyrics = $("lyrics-input").value;
  if (lyrics.trim()) fd.append("lyrics", lyrics);
  const title = $("title-input").value.trim();
  const artist = $("artist-input").value.trim();
  if (title) fd.append("title", title);
  if (artist) fd.append("artist", artist);
  for (const name of ["model", "chordInput", "bass"]) {
    const v = checkedValue(name);
    if (v) fd.append(name, v);
  }
  if ($("opt-find-lyrics")) fd.append("findLyrics", $("opt-find-lyrics").checked ? "true" : "false");
  if ($("opt-auto-lyrics")) fd.append("autoLyrics", $("opt-auto-lyrics").checked ? "true" : "false");
  if ($("opt-snap") && !$("opt-snap").disabled) fd.append("snap", $("opt-snap").checked ? "true" : "false");
  const lang = $("opt-language") ? $("opt-language").value.trim() : "";
  if (lang) fd.append("language", lang);
  if (bars) fd.append("barsPerLine", String(Number(bars.value)));
  if ($("opt-keep")) fd.append("keepWork", $("opt-keep").checked ? "true" : "false");

  const btn = $("submit-btn");
  const status = $("submit-status");
  const bar = $("upload-bar");
  btn.disabled = true;
  status.textContent = file ? "送っています…" : "受け付けています…";
  if (file) {
    bar.hidden = false;
    bar.firstElementChild.style.width = "0%";
  }
  let lastAnnounced = -1;
  try {
    const res = await submitJob(fd, (ratio) => {
      const pct = Math.floor(ratio * 100);
      bar.firstElementChild.style.width = `${pct}%`;
      status.textContent = `送っています… ${pct}%`;
      if (pct >= lastAnnounced + 25) {
        lastAnnounced = pct;
        announce(`ファイルを送っています。${pct}%`);
      }
    });
    status.textContent = "受け付けました。";
    announce("解析を受け付けました。");
    // 入力は次の曲のために空ける（詳細な設定は残す）
    setFile(null);
    $("url-input").value = "";
    $("lyrics-input").value = "";
    $("title-input").value = "";
    $("artist-input").value = "";
    await onAccepted(res.id);
    setTimeout(() => { if (status.textContent === "受け付けました。") status.textContent = ""; }, 4000);
  } catch (err) {
    status.textContent = "";
    const field = err instanceof ApiError ? fieldForError(err) : null;
    if (field) {
      if (field.closest("details")) field.closest("details").open = true;
      fieldError(field, err.message);
      field.focus();
    } else {
      showError(formError, err);
    }
  } finally {
    btn.disabled = false;
    bar.hidden = true;
  }
}
