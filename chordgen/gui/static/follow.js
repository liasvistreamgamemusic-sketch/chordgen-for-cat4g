// 再生に合わせて画面を送る「追従」。譜面と歌詞の編集の両方が使う。

import { player } from "./player.js";
import { $ } from "./ui.js";

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);
const TOP_GAP_PX = 12;
const BOTTOM_GAP_PX = 56; // 次の行も見えるように、下は余裕をみる
const LANDING_RATIO = 0.18; // 送った先で、残りの高さのどこに行を置くか

/** on が変わると change を出す。 */
class Follow extends EventTarget {
  constructor() {
    super();
    this.on = true;
  }

  set(on) {
    if (this.on === on) return;
    this.on = on;
    this.render();
    this.dispatchEvent(new Event("change"));
  }

  render() {
    const btn = $("follow-btn");
    btn.textContent = this.on ? "追従中" : "追従する";
    btn.classList.toggle("is-off", !this.on);
    btn.title = this.on ? "再生に合わせて画面を送っています。押すと止めます" : "再生している行まで戻り、画面を送ります";
  }

  /** 利用者が自分で画面を動かした。再生していないときは、もともと送らないので変えない。 */
  userMoved() {
    if (player.playing) this.set(false);
  }
}

export const follow = new Follow();

function scrollBehavior() {
  return matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

/** node が、貼り付いた再生の帯と画面の下の間に見えていなければ、見えるところまで送る。 */
export function scrollIntoReading(node, { always = false } = {}) {
  const top = $("deck").offsetHeight + TOP_GAP_PX;
  const bottom = window.innerHeight - BOTTOM_GAP_PX;
  const r = node.getBoundingClientRect();
  if (!always && r.top >= top && r.bottom <= bottom) return;
  const landing = top + Math.max(0, bottom - top) * LANDING_RATIO;
  window.scrollTo({ top: window.scrollY + r.top - landing, behavior: scrollBehavior() });
}

export function setupFollow() {
  $("follow-btn").addEventListener("click", () => follow.set(!follow.on));
  const passive = { passive: true };
  window.addEventListener("wheel", () => follow.userMoved(), passive);
  window.addEventListener("touchmove", () => follow.userMoved(), passive);
  window.addEventListener("pointerdown", (e) => {
    // ページのスクロールバーを押した
    if (e.clientX >= document.documentElement.clientWidth) follow.userMoved();
  }, passive);
  document.addEventListener("keydown", (e) => {
    if (SCROLL_KEYS.has(e.key) && !e.defaultPrevented && !e.target.closest("input, select, textarea, #song-body")) follow.userMoved();
  });
  follow.render();
}
