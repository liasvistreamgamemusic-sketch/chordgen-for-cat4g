// 要確認（聞き取りが怪しい歌詞・確信度の低いコード）を順に見ていく。

import { scrollIntoReading } from "./follow.js";
import { player } from "./player.js";
import { alternativeOf, confidenceOf } from "./preview.js";
import { syncEvents, timeAt } from "./sync.js";
import { $, announce } from "./ui.js";
import { el } from "./util.js";

// 要確認の少し前から聴けるように、手前へ移る
const LEAD_SEC = 1.5;

let reviews = [];
let anchor = null; // 直前に見た要確認か、押したコード・文字。次はここより後ろを探す
let selected = null;

export function setupReview() {
  syncEvents.addEventListener("press", (e) => {
    const { chord, node } = e.detail;
    anchor = node;
    const hit = reviews.find((r) => r.node === node || (r.nodes && r.nodes.includes(node)));
    select(hit || null);
    if (!hit) showStrip(chord ? chordFacts(chord.chord) : null);
  });
}

/** 描いた譜面の要確認を受け取る。 */
export function attachReview(model) {
  reviews = model ? model.reviews : [];
  anchor = null;
  selected = null;
  renderButtons(reviews.length);
  showStrip(null);
}

export function renderButtons(count) {
  $("review-prev").disabled = !count;
  $("review-next").disabled = !count;
  $("review-next").textContent = count ? `次の要確認へ（${count}）` : "要確認はありません";
}

function chordFacts(chord) {
  const conf = confidenceOf(chord);
  const alternative = alternativeOf(chord);
  return [
    el("span", { class: "strip-label" }, "コード"), el("strong", { class: "strip-chord" }, chord.chord || "（空）"),
    conf === null ? null : el("span", {}, `確信度 ${conf.toFixed(2)}`),
    alternative ? el("span", { class: "strip-alt" }, "別の候補: ", el("strong", { class: "strip-chord" }, alternative)) : null,
  ];
}

function reviewFacts(r) {
  if (r.kind === "chord") return chordFacts(r.entry.chord);
  return [el("span", { class: "strip-label" }, "歌詞"), el("strong", {}, `「${r.text}」`), el("span", {}, "聞き取りが怪しい")];
}

/** 再生の帯の下の 1 行。facts がないときは使い方を出す。 */
export function showStrip(facts, position = null) {
  const strip = $("strip-text");
  if (!facts) {
    strip.replaceChildren(player.available
      ? "コードか歌詞の文字を押すと、そこから再生します。Space で再生・停止。"
      : "コードを押すと、確信度と別の候補を出します。");
    strip.classList.add("is-idle");
    return;
  }
  strip.classList.remove("is-idle");
  strip.replaceChildren(...[position ? el("span", { class: "strip-count" }, position) : null, ...facts].filter(Boolean));
}

function select(r) {
  if (selected) for (const n of selected.nodes || [selected.node]) n.classList.remove("is-reviewing");
  selected = r;
  if (!r) return;
  for (const n of r.nodes || [r.node]) n.classList.add("is-reviewing");
  showStrip(reviewFacts(r), `${reviews.indexOf(r) + 1}/${reviews.length}`);
}

/** 次（step = 1）か前（-1）の要確認へ移る。端まで行ったら反対の端へ戻る。 */
export function moveReview(step) {
  if (!reviews.length) return;
  const wanted = step > 0 ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING;
  const beyond = anchor ? reviews.filter((r) => anchor.compareDocumentPosition(r.node) & wanted) : [];
  const pool = beyond.length ? beyond : reviews;
  const r = step > 0 ? pool[0] : pool.at(-1);
  anchor = r.node;
  select(r);
  scrollIntoReading(r.node);
  const time = r.kind === "chord" && Number.isFinite(r.entry.time) ? r.entry.time : timeAt(r.line, r.kind === "chord" ? r.entry.position : r.start);
  if (time !== null) player.goTo(time - LEAD_SEC);
  announce(`要確認 ${$("strip-text").textContent}`);
}
