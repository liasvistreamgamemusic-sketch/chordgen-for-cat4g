// chordgen の画面の入り口。入力（form）→ ジョブ（jobs）→ 結果（result）をつなぐ。

import { api, setHandlers, ApiError } from "./api.js";
import { renderAdvanced, renderUrlAvailability, setupInput } from "./form.js";
import {
  activeJobCount, addAcceptedJob, closeAllJobs, lastDoneOutput, loadJobs, pollWaiting, renderAllJobs, tickJobs,
} from "./jobs.js";
import { loadOutputs, selectOutput, setupResult } from "./result.js";
import { state } from "./state.js";
import { $, clearBanner, openInlineConfirm, showBanner } from "./ui.js";
import { el } from "./util.js";

const DEVICE_RETRY_MS = 3000;
const INFO_RETRY_MS = 5000;
const POLL_WAITING_MS = 3000;

setHandlers({
  forbidden: () => showBanner("forbidden", "この画面を開く権限がありません。コンソールに出ている URL から開き直してください。"),
  unreachable: () => {
    if (!state.shutDown) showBanner("unreachable", "サーバーにつながりません。終了している場合は、もう一度 chordgen を起動してください。つながると自動で戻ります。");
  },
  reachable: () => clearBanner("unreachable"),
});

// ---- ヘッダ（版・デバイス・終了） ------------------------------------------

let infoTimer = 0;
async function loadInfo() {
  clearTimeout(infoTimer);
  try {
    const info = await api.info();
    const first = !state.info;
    state.info = info;
    renderHeader();
    if (first) {
      renderAdvanced();
      renderUrlAvailability();
      renderAllJobs();
    }
    if (!info.device || info.device.kind === "unknown") infoTimer = setTimeout(loadInfo, DEVICE_RETRY_MS);
  } catch (e) {
    $("device-text").textContent = "サーバーの情報を読めません";
    $("device").dataset.kind = "error";
    if (!state.info) {
      $("advanced-body").replaceChildren(el("p", { class: "form-error" }, `設定の選択肢を読めませんでした: ${e.message}`));
    }
    if (!state.shutDown && !(e instanceof ApiError && e.status === 403)) infoTimer = setTimeout(loadInfo, INFO_RETRY_MS);
  }
}

function renderHeader() {
  const info = state.info;
  $("app-version").textContent = info.version ? `版 ${info.version}` : "";
  const d = info.device || { kind: "unknown" };
  const box = $("device");
  box.dataset.kind = d.kind;
  let text;
  if (d.kind === "cuda") text = `GPU: ${d.name || "名前不明"}`;
  else if (d.kind === "cpu") {
    text = `CPU${d.name ? `: ${d.name}` : ""}` + (d.torchAvailable === false ? "（PyTorch が見つかりません）" : "（GPU が使えないので時間がかかります）");
  }
  else text = "使うデバイスを調べています…";
  $("device-text").textContent = text;
  box.title = d.kind === "cpu" ? `${text}。GPU が使えないので、解析にとても時間がかかります。` : text;
}

function setupShutdown() {
  const btn = $("shutdown-btn");
  btn.addEventListener("click", () => {
    const active = activeJobCount();
    if (active) {
      openInlineConfirm(btn, `解析中のジョブ（${active} 件）があります。終了すると止まります。`, "終了する", doShutdown);
    } else {
      doShutdown();
    }
  });
}

async function doShutdown() {
  try {
    await api.shutdown();
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "NETWORK")) {
      showBanner("error", `終了できませんでした: ${e.message}`);
      return;
    }
  }
  state.shutDown = true;
  clearTimeout(infoTimer);
  closeAllJobs();
  presence?.close();
  $("banner").hidden = true;
  $("shutdown-screen").hidden = false;
  document.title = "chordgen（終了しました）";
}

// ---- 起動 -------------------------------------------------------------------

/**
 * この画面が開いていることを、つなぎっぱなしの接続でサーバーに知らせる。アイコンから起動したときは、
 * 開いている画面がなくなるとサーバーが終わる。切れたらブラウザが自動でつなぎ直す。
 */
let presence = null;
function announcePresence() {
  presence = new EventSource("/api/presence", { withCredentials: true });
}

async function main() {
  announcePresence();
  setupShutdown();
  setupInput(addAcceptedJob);
  setupResult();
  setInterval(tickJobs, 1000);
  setInterval(pollWaiting, POLL_WAITING_MS);
  await loadInfo();
  await Promise.all([loadJobs(), loadOutputs()]);
  // 画面を開き直したとき、表示する下書きがなければ最新の結果を開く
  if (!state.selected) {
    const name = lastDoneOutput();
    if (name && state.outputs.some((o) => o.name === name)) selectOutput(name);
  }
}

main();
