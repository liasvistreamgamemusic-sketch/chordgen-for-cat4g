// 画面のどこからでも使う部品: 案内の帯、読み上げ、誤りの表示、画面の中の確認。

import { api } from "./api.js";
import { el } from "./util.js";

export const $ = (id) => document.getElementById(id);

let bannerKind = null;
export function showBanner(kind, text) {
  if (bannerKind === "forbidden" && kind !== "forbidden") return; // 403 の案内を優先
  bannerKind = kind;
  const b = $("banner");
  b.textContent = text;
  b.dataset.kind = kind;
  b.hidden = false;
}
export function clearBanner(kind) {
  if (bannerKind !== kind) return;
  bannerKind = null;
  $("banner").hidden = true;
}

let liveTimer = 0;
export function announce(text) {
  const live = $("live");
  live.textContent = "";
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { live.textContent = text; }, 50);
}

export function showError(node, err) {
  if (!err) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.textContent = err instanceof Error ? err.message : String(err);
  node.hidden = false;
}

/** ボタンの代わりに「〜しますか？ [する] [やめる]」を出す。ブラウザの確認ダイアログの代わり。 */
export function openInlineConfirm(anchor, message, okText, onOk, cancelText = "やめる") {
  const prev = anchor.parentElement.querySelector(".inline-confirm");
  if (prev) prev.remove();
  const cancel = el("button", { type: "button", class: "btn btn-small" }, cancelText);
  const ok = el("button", { type: "button", class: "btn btn-small btn-danger" }, okText);
  const box = el("span", { class: "inline-confirm", role: "group", "aria-label": message },
    el("span", { class: "inline-confirm-text" }, message), ok, cancel);
  const close = () => {
    box.remove();
    anchor.hidden = false;
    anchor.focus();
  };
  cancel.addEventListener("click", close);
  ok.addEventListener("click", async () => {
    ok.disabled = cancel.disabled = true;
    try {
      await onOk();
    } finally {
      if (box.isConnected) {
        box.remove();
        anchor.hidden = false;
      }
    }
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  anchor.hidden = true;
  anchor.after(box);
  cancel.focus();
}

export function fieldError(input, message) {
  input.setAttribute("aria-invalid", "true");
  let msg = input.parentElement.querySelector(".field-error");
  if (!msg) {
    msg = el("p", { class: "field-error", id: `${input.id}-error` });
    input.after(msg);
  }
  msg.textContent = message;
  const desc = new Set((input.getAttribute("aria-describedby") || "").split(" ").filter(Boolean));
  desc.add(msg.id);
  input.setAttribute("aria-describedby", [...desc].join(" "));
}

export function clearFieldError(input) {
  input.removeAttribute("aria-invalid");
  const msg = input.parentElement.querySelector(".field-error");
  if (msg) msg.remove();
}

/** フォルダを開く。失敗は showFailure に文章で渡す。 */
export async function openFolder(target, name, showFailure) {
  try {
    await api.openFolder(target, name);
    announce(target === "work" ? "作業フォルダを開きました。" : "フォルダを開きました。");
  } catch (e) {
    showFailure(`フォルダを開けませんでした: ${e.message}`);
  }
}
