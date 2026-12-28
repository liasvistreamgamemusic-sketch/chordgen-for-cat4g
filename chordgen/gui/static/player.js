// 曲の再生。時刻は文書の time（秒）で受け渡しし、音源の再生位置との差（offsetSec）はここで足し引きする。

import { api } from "./api.js";
import { $ } from "./ui.js";
import { formatDuration, formatElapsed } from "./util.js";

const SKIP_SEC = 5;
const DEFAULT_VOLUME = 15; // %
const VOLUME_KEY = "chordgen.volume"; // このブラウザで最後に選んだ音量
// Space がもともとの働き（文字の入力、ボタンを押す、開くなど）をする部品
const SPACE_OWNERS = 'textarea, select, button, summary, a, [contenteditable], input:not([type="range"])';

/** 前に選んだ音量（0〜100）。無い・読めない・おかしな値なら既定。 */
function savedVolume() {
  let saved = null;
  try {
    saved = localStorage.getItem(VOLUME_KEY);
  } catch {
    return DEFAULT_VOLUME;
  }
  return saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 100 ? Number(saved) : DEFAULT_VOLUME;
}

/** time: 再生位置が変わった / state: 再生・停止・使えるかが変わった */
class Player extends EventTarget {
  constructor() {
    super();
    this.songId = null;
    this.offset = 0;
    this.fallbackDuration = null;
    this.frame = 0;
  }

  setup() {
    this.audio = $("audio");
    this.audio.preservesPitch = true;
    this.seek = $("player-seek");
    $("player-play").addEventListener("click", () => this.toggle());
    $("player-back").addEventListener("click", () => this.skip(-SKIP_SEC));
    $("player-forward").addEventListener("click", () => this.skip(SKIP_SEC));
    this.seek.addEventListener("input", () => this.setPosition(Number(this.seek.value)));
    this.seek.addEventListener("keydown", (e) => {
      const step = { ArrowLeft: -SKIP_SEC, ArrowDown: -SKIP_SEC, ArrowRight: SKIP_SEC, ArrowUp: SKIP_SEC }[e.key];
      if (!step) return;
      e.preventDefault();
      this.skip(step);
    });
    this.setupSpeed();
    this.setupVolume();
    // マウスで押したボタンにフォーカスを残さない（続けて Space を押したとき、再生・停止にするため）
    $("deck").addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) e.preventDefault();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== " " || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing || e.defaultPrevented) return;
      if (!this.available || e.target.closest(SPACE_OWNERS)) return;
      e.preventDefault();
      if (!e.repeat) this.toggle();
    });
    const a = this.audio;
    for (const type of ["play", "pause", "ended"]) a.addEventListener(type, () => this.onState());
    for (const type of ["timeupdate", "seeking", "loadedmetadata", "durationchange"]) a.addEventListener(type, () => this.onTime());
    a.addEventListener("error", () => this.onError());
    this.unload();
  }

  setupSpeed() {
    const speed = $("player-speed");
    let byPointer = false;
    speed.addEventListener("pointerdown", () => { byPointer = true; });
    speed.addEventListener("keydown", () => { byPointer = false; });
    speed.addEventListener("change", () => {
      this.applySpeed();
      if (byPointer) speed.blur(); // 続けて Space で再生できるように
    });
  }

  setupVolume() {
    const slider = $("player-volume");
    slider.value = String(savedVolume());
    this.applyVolume();
    slider.addEventListener("input", () => {
      this.applyVolume();
      try {
        localStorage.setItem(VOLUME_KEY, slider.value);
      } catch {
        // 保存できない設定のブラウザでは、次に開いたとき既定に戻るだけ
      }
    });
  }

  applyVolume() {
    const percent = Number($("player-volume").value);
    this.audio.volume = percent / 100;
    $("player-volume").style.setProperty("--level", String(percent / 100));
    $("player-volume").setAttribute("aria-valuetext", `${percent}%`);
    $("player-volume-text").textContent = `${percent}%`;
    $("player-volume-box").classList.toggle("is-muted", percent === 0);
  }

  applySpeed() {
    const rate = Number($("player-speed").value);
    this.audio.defaultPlaybackRate = rate; // 別の曲を読み込んでも同じ速さにする
    this.audio.playbackRate = rate;
  }

  get available() {
    return this.songId !== null;
  }

  get playing() {
    return this.available && !this.audio.paused && !this.audio.ended;
  }

  /** 文書の time での今の位置。 */
  get time() {
    return this.audio.currentTime - this.offset;
  }

  get duration() {
    return Number.isFinite(this.audio.duration) ? this.audio.duration : this.fallbackDuration || 0;
  }

  /** 曲を読み込む。同じ曲なら、再生の位置も状態もそのまま保つ。 */
  load(songId, { offset, duration }) {
    this.offset = offset;
    this.fallbackDuration = duration;
    if (this.songId !== songId) {
      this.audio.pause();
      this.songId = songId;
      this.audio.src = api.audioUrl(songId);
      this.applySpeed();
    }
    this.showReason(null);
    this.setEnabled(true);
    this.onState();
  }

  /** 再生を止めて使えなくする。reason は画面に出す理由。 */
  unload(reason = null) {
    this.songId = null;
    this.offset = 0;
    this.fallbackDuration = null;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.showReason(reason);
    this.setEnabled(false);
    this.onState();
  }

  setEnabled(on) {
    for (const id of ["player-play", "player-back", "player-forward", "player-seek", "player-speed", "follow-btn"]) $(id).disabled = !on;
    $("player").classList.toggle("is-off", !on);
  }

  showReason(text) {
    $("player-reason").hidden = !text;
    $("player-reason").textContent = text || "";
  }

  toggle() {
    if (!this.available) return;
    if (this.playing) this.audio.pause();
    else this.play();
  }

  play() {
    if (this.audio.error) {
      // 前に読めなかった。同じ位置から読み直す
      const at = this.audio.currentTime;
      this.audio.load();
      this.audio.currentTime = at;
    }
    this.showReason(null);
    this.audio.play().catch((e) => {
      // 読み込み中に別の曲へ移ったときの AbortError と、error イベントで知らせる失敗は除く
      if (e.name !== "AbortError" && !this.audio.error) this.showReason(`再生できませんでした: ${e.message}`);
    });
  }

  /** 文書の time へ移る。play なら再生も始める。 */
  goTo(time, { play = false } = {}) {
    if (!this.available || !Number.isFinite(time)) return;
    this.setPosition(time + this.offset);
    if (play && !this.playing) this.play();
  }

  skip(sec) {
    if (this.available) this.setPosition(this.audio.currentTime + sec);
  }

  /** 音源の再生位置（秒）へ移る。 */
  setPosition(sec) {
    const max = this.duration || Infinity;
    this.audio.currentTime = Math.min(Math.max(0, sec), max);
    this.onTime();
  }

  onState() {
    const playing = this.playing;
    const btn = $("player-play");
    btn.setAttribute("aria-label", playing ? "停止" : "再生");
    btn.classList.toggle("is-playing", playing);
    this.onTime();
    this.dispatchEvent(new Event("state"));
    cancelAnimationFrame(this.frame);
    if (playing) this.tick();
  }

  // timeupdate は 1 秒に 4 回ほどしか来ないので、再生中は描画のたびに位置を見る
  tick() {
    this.frame = requestAnimationFrame(() => {
      if (!this.playing) return;
      this.onTime();
      this.tick();
    });
  }

  onTime() {
    const at = this.audio.currentTime;
    const total = this.duration;
    this.seek.max = String(total || 1);
    this.seek.value = String(at);
    this.seek.style.setProperty("--played", total ? String(Math.min(1, at / total)) : "0");
    const text = formatDuration(Math.floor(at));
    if ($("player-time").textContent !== text) {
      $("player-time").textContent = text;
      this.seek.setAttribute("aria-valuetext", formatElapsed(at));
    }
    $("player-duration").textContent = total ? formatDuration(total) : "—";
    this.dispatchEvent(new Event("time"));
  }

  onError() {
    if (!this.available) return;
    this.showReason("音源を読めませんでした。再生ボタンでもう一度試せます。");
    this.onState();
    // 403・サーバーの停止なら、画面の上の案内が出る
    api.song(this.songId).catch((e) => this.showReason(`音源を読めませんでした: ${e.message}`));
  }
}

export const player = new Player();
