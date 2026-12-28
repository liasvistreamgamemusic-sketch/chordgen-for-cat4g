// ジョブの一覧と進み具合。変化は jobEvents で知らせる（ここから譜面や編集の側は呼ばない）。

import { api, ApiError } from "./api.js";
import { labelOf, stagesOf, STAGE_TEXT } from "./stages.js";
import { state } from "./state.js";
import { $, announce, openFolder, showError } from "./ui.js";
import { el, formatDate, formatElapsed, parseTime, percentOf, truthy } from "./util.js";

const TERMINAL = new Set(["done", "failed", "cancelled"]);
const STATUS_TEXT = { queued: "待ち", running: "実行中", done: "完了", failed: "失敗", cancelled: "中止" };
const FINISHED_SHOWN = 5;
// ブラウザは同じオリジンへの接続を 6 本までしか張らないので、SSE は実行中のジョブと、待ちのジョブの一部だけに張る
// （残りの待ちのジョブは一覧を数秒ごとに取り直して見る）
const MAX_SSE = 2;
const LOG_LIMIT = 3000;

const jobs = new Map(); // id → JobView
const autoPreview = new Set(); // 終わったら下書きを開くジョブの id
const hiddenJobs = new Set(); // 「閉じる」で消したジョブの id

/**
 * ジョブの変化の知らせ。detail は { view, … }。
 * update: 状態か段が変わった / finished: 終わった（open は下書きを開くべきか）/ open: 「下書きを見る」が押された
 */
export const jobEvents = new EventTarget();
function emit(type, detail) {
  jobEvents.dispatchEvent(new CustomEvent(type, { detail }));
}

class JobView {
  constructor(job) {
    this.job = job;
    this.stageState = new Map(); // stage → {status, elapsed, message, percent, detail}
    this.logs = [];
    this.warnings = [];
    this.total = job.currentStage ? job.currentStage.total : null;
    this.es = null;
    this.seen = new Set();
    this.resetOnNext = false;
    this.retry = 0;
    this.retryTimer = 0;
    this.cancelling = false;
    this.lastLogRender = 0;
    this.build();
  }

  build() {
    const id = this.job.id;
    this.root = el("article", { class: "job", "aria-labelledby": `job-${id}-name` });
    this.nameEl = el("h3", { class: "job-name", id: `job-${id}-name` });
    this.statusEl = el("span", { class: "badge" });
    this.elapsedEl = el("span", { class: "job-elapsed" });
    this.subEl = el("p", { class: "job-sub" });
    this.stagesEl = el("ol", { class: "stages", "aria-label": "解析の段" });
    this.errorEl = el("div", { class: "job-error", role: "alert", hidden: true });
    this.warnEl = el("ul", { class: "job-warnings", "aria-label": "警告", hidden: true });
    this.actionsEl = el("div", { class: "job-actions" });
    this.logCount = el("span", { class: "log-count" });
    this.logPre = el("pre", { class: "log", tabindex: "0", "aria-label": "子プロセスのログ" });
    this.logEl = el("details", { class: "job-log" }, el("summary", {}, "ログ", this.logCount), this.logPre);
    this.logEl.addEventListener("toggle", () => { if (this.logEl.open) this.renderLog(true); });
    this.root.append(
      el("header", { class: "job-head" }, this.nameEl, this.statusEl, this.elapsedEl),
      this.subEl, this.stagesEl, this.errorEl, this.warnEl, this.actionsEl, this.logEl,
    );
    this.render();
  }

  get isRealign() {
    return this.job.kind === "realign";
  }

  get finished() {
    return TERMINAL.has(this.job.status);
  }

  // -- SSE --
  /** SSE に繋ぐ。終わったジョブも、記録（段・ログ）を読むために一度だけ繋げる（最後の status で閉じる）。 */
  connect({ history = false } = {}) {
    if (this.es || state.shutDown || (this.finished && !history)) return;
    this.historyOnly = this.finished;
    const es = new EventSource(api.eventsUrl(this.job.id), { withCredentials: true });
    this.es = es;
    es.onopen = () => {
      this.retry = 0;
      this.resetOnNext = true;
    };
    for (const type of ["progress", "warning", "status", "log"]) {
      es.addEventListener(type, (e) => this.onMessage(type, e));
    }
    es.onerror = () => {
      if (this.es !== es) return;
      if (this.finished && this.historyOnly) {
        // 終わったジョブの記録を読みに行っただけなので、繋ぎ直さない
        this.close();
        return;
      }
      if (es.readyState === EventSource.CLOSED) {
        // ブラウザが繋ぎ直しをあきらめた（403 など）。少し待ってから状態を確かめて繋ぎ直す
        this.es = null;
        es.close();
        this.scheduleReconnect();
      }
      // CONNECTING のあいだはブラウザが自動で繋ぎ直す（繋がると最初から流し直される）
    };
  }

  scheduleReconnect() {
    clearTimeout(this.retryTimer);
    const wait = Math.min(15000, 1000 * 2 ** this.retry);
    this.retry++;
    this.retryTimer = setTimeout(async () => {
      try {
        const job = await api.job(this.job.id);
        this.applyJob(job);
        // 繋ぎ直すと最初から流し直される。id で重複を除く（id がなければ最初の 1 件で描き直す）
        this.connect({ history: true });
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          if (this.finished) return;
          this.job.status = "cancelled";
          this.render();
          return;
        }
        if (!(e instanceof ApiError && e.status === 403)) this.scheduleReconnect();
      }
    }, wait);
  }

  close() {
    clearTimeout(this.retryTimer);
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.historyDone();
  }

  /** 終わったジョブの記録を SSE の流し直しで読む。読み終わる（か 5 秒たつ）と解決する。 */
  loadHistory() {
    return new Promise((resolve) => {
      this.onHistoryDone = resolve;
      setTimeout(() => this.historyDone(), 5000);
      this.connect({ history: true });
      if (!this.es) this.historyDone();
    });
  }

  historyDone() {
    const f = this.onHistoryDone;
    this.onHistoryDone = null;
    if (f) f();
  }

  reset() {
    this.stageState.clear();
    this.logs = [];
    this.warnings = [];
    this.seen.clear();
  }

  onMessage(type, e) {
    // status は今の状態そのものなので、同じ id でも必ず当てはめる（サーバーは流し直しの最後に、
    // 最後の記録と同じ id で今の status を送る）。それ以外は id で重複を除き、id がなければ流し直しの最初で描き直す
    if (type === "status") {
      // 重複を除かない
    } else if (e.lastEventId) {
      if (this.seen.has(e.lastEventId)) return;
      this.seen.add(e.lastEventId);
      this.resetOnNext = false;
    } else if (this.resetOnNext) {
      this.resetOnNext = false;
      this.reset();
    }
    let data;
    try {
      data = JSON.parse(e.data);
    } catch {
      data = e.data;
    }
    this.handle(type, data);
  }

  handle(type, data) {
    if (type === "progress") this.onProgress(data);
    else if (type === "warning") {
      const msg = typeof data === "string" ? data : data && (data.message ?? data.text);
      if (msg) this.warnings.push(String(msg));
      this.render();
    } else if (type === "log") {
      const lines = typeof data === "string" ? data : data && (data.line ?? data.message ?? data.text ?? JSON.stringify(data));
      for (const l of String(lines ?? "").split("\n")) this.logs.push(l);
      if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
      this.renderLog();
    } else if (type === "status") {
      if (data && typeof data === "object" && data.id) this.applyJob(data);
    }
  }

  onProgress(p) {
    if (!p || typeof p !== "object" || !p.stage) return;
    if (Number.isFinite(p.total)) this.total = p.total;
    const cur = this.stageState.get(p.stage) || {};
    if (p.label) cur.label = p.label;
    if (p.status === "progress") {
      const pct = percentOf(p.data);
      if (pct !== null) cur.percent = Math.max(0, Math.min(100, pct));
      if (p.message) cur.detail = p.message;
      if (!cur.status) cur.status = "start";
    } else {
      cur.status = p.status;
      if (Number.isFinite(p.elapsed)) cur.elapsed = p.elapsed;
      if (p.message) cur.message = p.message;
      if (p.status === "start") cur.startedAt = Date.now() / 1000;
    }
    this.stageState.set(p.stage, cur);
    if (p.status === "start" && !this.finished) {
      this.job.currentStage = { stage: p.stage, label: p.label, index: p.index, total: p.total };
      announce(`${this.displayName()}: ${p.label}（${p.index}/${p.total}）`);
    }
    this.render();
  }

  applyJob(job) {
    const before = this.job.status;
    const events = this.job.events;
    this.job = { ...job };
    if (!this.job.events && events) this.job.events = events;
    if (this.job.currentStage && Number.isFinite(this.job.currentStage.total)) this.total = this.job.currentStage.total;
    this.render();
    if (this.finished) {
      this.close();
      if (before !== job.status) onJobFinished(this);
    }
    renderJobsList();
  }

  displayName() {
    return this.job.title || this.job.sourceName || "（名前なし）";
  }

  workName() {
    return this.isRealign ? "歌詞の合わせ直し" : "解析";
  }

  /** 今の段の短い説明（「歌詞の位置合わせ 実行中 40%」）と割合。編集の欄に出す。 */
  progress() {
    if (this.job.status === "queued") {
      const n = this.job.queuePosition;
      return { text: n > 1 ? `前の解析が終わるのを待っています（${n} 番目）` : "順番を待っています", percent: null };
    }
    const row = this.stageRows().find((r) => r.kind === "running");
    if (!row) return { text: "始めています", percent: null };
    return { text: `${row.label} ${stageStateText("running", row.s)}`, percent: row.s.percent ?? null };
  }

  // -- 描画 --
  stageRows() {
    const job = this.job;
    const planned = Array.isArray(job.stages) && job.stages.length > 0;
    const seen = Array.from(this.stageState, ([stage, s]) => [stage, s.label]);
    return stagesOf(job, this.total, seen).map(({ stage, label, unused }) => {
      const s = this.stageState.get(stage);
      let kind;
      if (s && s.status) {
        kind = { start: "running", progress: "running", done: "done", skipped: "skipped", failed: "failed" }[s.status] || "running";
        if (kind === "running" && this.finished) kind = job.status === "cancelled" ? "cancelled" : job.status === "failed" ? "failed" : "done";
      } else if (unused) kind = "unused";
      else if (this.finished) kind = job.status !== "done" ? "notrun" : planned ? "done" : "unused";
      else kind = "waiting";
      return { stage, label, kind, s: s || {} };
    });
  }

  render() {
    const job = this.job;
    const r = this.root;
    r.dataset.status = job.status;
    this.nameEl.textContent = this.displayName();
    this.nameEl.title = job.sourceName || "";
    this.statusEl.textContent = STATUS_TEXT[job.status] || job.status;
    this.statusEl.dataset.status = job.status;

    const sub = [];
    if (job.title && job.sourceName && job.title !== job.sourceName) sub.push(job.sourceName);
    if (job.artist) sub.push(job.artist);
    if (this.isRealign) sub.push("歌詞の合わせ直し");
    else sub.push(job.sourceKind === "url" ? "URL" : "ファイル");
    if (job.status === "queued") sub.push(job.queuePosition ? `${job.queuePosition} 番目に待っています` : "順番を待っています");
    if (job.createdAt) sub.push(`${formatDate(job.createdAt)} に受け付け`);
    this.subEl.textContent = sub.join("、");
    this.updateElapsed();

    // 段
    const rows = this.stageRows();
    this.stagesEl.replaceChildren(...rows.map(({ stage, label, kind, s }) => {
      const li = el("li", { class: `stage stage-${kind}`, "data-stage": stage },
        el("span", { class: "stage-mark", "aria-hidden": "true" }),
        el("span", { class: "stage-label" }, label),
        el("span", { class: "stage-state" }, stageStateText(kind, s)));
      if (kind === "running" && s.percent !== undefined) {
        li.append(el("span", { class: "stage-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(s.percent)), "aria-label": `${label}の進み具合` },
          el("span", { style: `width:${s.percent.toFixed(1)}%` })));
      }
      if ((kind === "skipped" || kind === "failed") && s.message) li.append(el("span", { class: "stage-msg" }, s.message));
      else if (kind === "unused") li.title = "この条件では使いません";
      return li;
    }));

    // 誤り
    if (job.status === "failed") {
      const err = job.error || {};
      const stageLabel = err.stage ? labelOf(err.stage, job) : null;
      const msgHasStage = stageLabel && String(err.message || "").includes(stageLabel);
      this.errorEl.replaceChildren(
        el("p", { class: "job-error-title" }, stageLabel && !msgHasStage ? `${stageLabel}で失敗しました` : `${this.workName()}に失敗しました`),
        el("p", { class: "job-error-msg" }, err.message || "理由が分かりません。ログを見てください。"),
        err.code ? el("p", { class: "job-error-code" }, `コード: ${err.code}`) : null,
      );
      this.errorEl.hidden = false;
    } else {
      this.errorEl.hidden = true;
    }

    // 警告
    const warns = [...new Set(this.warnings)];
    this.warnEl.replaceChildren(...warns.map((w) => el("li", {}, w)));
    this.warnEl.hidden = !warns.length;

    // 操作
    const actions = [];
    if (!this.finished) {
      const b = el("button", { type: "button", class: "btn btn-small", disabled: this.cancelling }, this.cancelling ? "中止しています…" : "中止");
      b.addEventListener("click", () => this.cancel(b));
      actions.push(b);
    }
    if (job.status === "done" && job.outputName) {
      const open = el("button", { type: "button", class: "btn btn-small" }, state.selected === job.outputName ? "表示しています" : "下書きを見る");
      open.disabled = state.selected === job.outputName;
      open.addEventListener("click", () => emit("open", { view: this }));
      actions.push(open);
    }
    if (this.finished && job.options && truthy(job.options.keepWork)) {
      const w = el("button", { type: "button", class: "btn btn-small btn-quiet" }, "作業フォルダを開く");
      w.addEventListener("click", () => openFolder("work", null, (message) => {
        this.actionsEl.append(el("p", { class: "field-error", role: "alert" }, message));
      }));
      actions.push(w);
    }
    if (this.finished) {
      const retry = el("button", { type: "button", class: "btn btn-small btn-quiet" }, "閉じる");
      retry.setAttribute("aria-label", `${this.displayName()}の表示を閉じる`);
      retry.addEventListener("click", () => {
        hiddenJobs.add(job.id);
        renderJobsList();
      });
      actions.push(retry);
    }
    // 中止の確認中は描き直さない
    if (!this.actionsEl.querySelector(".inline-confirm")) {
      const focused = this.actionsEl.contains(document.activeElement) ? document.activeElement.textContent : null;
      this.actionsEl.replaceChildren(...actions);
      if (focused) {
        const again = actions.find((a) => a.textContent === focused && !a.disabled) || actions.find((a) => !a.disabled);
        if (again) again.focus();
      }
    }
    this.renderLog();
    emit("update", { view: this });
  }

  updateElapsed() {
    const job = this.job;
    const start = parseTime(job.startedAt);
    let text = "";
    if (start !== null) {
      const end = parseTime(job.finishedAt) ?? (this.finished ? null : Date.now() / 1000);
      if (end !== null) text = formatElapsed(end - start);
    } else if (job.status === "queued") {
      const c = parseTime(job.createdAt);
      if (c !== null) text = `待ち ${formatElapsed(Date.now() / 1000 - c)}`;
    }
    this.elapsedEl.textContent = text;
    if (!this.finished) {
      for (const li of this.stagesEl.querySelectorAll(".stage-running")) {
        const s = this.stageState.get(li.dataset.stage);
        const st = li.querySelector(".stage-state");
        if (s && st) st.textContent = stageStateText("running", s);
      }
    }
  }

  renderLog(force = false) {
    this.logCount.textContent = this.logs.length ? `（${this.logs.length} 行）` : "（まだありません）";
    if (!this.logEl.open && !force) return;
    const now = Date.now();
    if (!force && now - this.lastLogRender < 250) {
      clearTimeout(this.logTimer);
      this.logTimer = setTimeout(() => this.renderLog(true), 260);
      return;
    }
    this.lastLogRender = now;
    const pre = this.logPre;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = this.logs.join("\n");
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }

  async cancel(btn) {
    this.cancelling = true;
    btn.disabled = true;
    btn.textContent = "中止しています…";
    try {
      await api.cancel(this.job.id);
      announce(`${this.displayName()}を中止します。`);
      // 状態は SSE の status で届く。届かないときのために取り直す
      setTimeout(async () => {
        if (this.finished) return;
        try {
          this.applyJob(await api.job(this.job.id));
        } catch { /* 次の SSE を待つ */ }
      }, 3000);
    } catch (e) {
      this.cancelling = false;
      this.render();
      const p = el("p", { class: "field-error", role: "alert" }, `中止できませんでした: ${e.message}`);
      this.actionsEl.append(p);
    }
  }
}

function stageStateText(kind, s) {
  if (kind === "running") {
    const parts = ["実行中"];
    if (s.percent !== undefined) parts.push(`${Math.floor(s.percent)}%`);
    if (s.startedAt) parts.push(formatElapsed(Date.now() / 1000 - s.startedAt));
    return parts.join(" ");
  }
  if (kind === "done" && Number.isFinite(s.elapsed)) return `済み ${s.elapsed < 10 ? s.elapsed.toFixed(1) : Math.round(s.elapsed)} 秒`;
  return STAGE_TEXT[kind];
}

function renderJobsList() {
  const box = $("jobs");
  const all = [...jobs.values()].sort((a, b) => (Date.parse(b.job.createdAt) || 0) - (Date.parse(a.job.createdAt) || 0));
  const active = all.filter((v) => !v.finished).reverse(); // 実行中を上、待ちをその下（古い順）
  active.sort((a, b) => (a.job.status === "running" ? 0 : 1) - (b.job.status === "running" ? 0 : 1) || (a.job.queuePosition || 0) - (b.job.queuePosition || 0));
  const finished = all.filter((v) => v.finished && !hiddenJobs.has(v.job.id)).slice(0, FINISHED_SHOWN);
  const want = [...active, ...finished].map((v) => v.root);
  // 並びが同じなら触らない（details の開閉やフォーカスを保つ）
  const cur = Array.from(box.children);
  if (cur.length !== want.length || cur.some((n, i) => n !== want[i])) {
    const focused = document.activeElement;
    box.replaceChildren(...want);
    if (focused && box.contains(focused)) focused.focus();
  }
  $("jobs-empty").hidden = want.length > 0;
  updateTitle();
}

function updateTitle() {
  if (state.shutDown) return;
  const running = [...jobs.values()].find((v) => v.job.status === "running");
  if (running && running.job.currentStage) {
    const c = running.job.currentStage;
    document.title = `(${c.index}/${c.total}) ${c.label} - chordgen`;
  } else if (running) {
    document.title = "(解析中) chordgen";
  } else {
    document.title = "chordgen";
  }
}

/** 受け付けられたジョブを一覧に足し、終わったら下書きを開く。 */
export async function addAcceptedJob(id) {
  autoPreview.add(id);
  let job;
  try {
    job = await api.job(id);
  } catch {
    job = { id, status: "queued", sourceName: "", sourceKind: "file", options: {}, createdAt: new Date().toISOString() };
  }
  upsertJob(job, { connect: true });
}

export function upsertJob(job, { connect = false } = {}) {
  let v = jobs.get(job.id);
  if (!v) {
    v = new JobView(job);
    jobs.set(job.id, v);
    // 一覧に足す前に終わっていたジョブ
    if (v.finished && autoPreview.has(job.id)) onJobFinished(v);
  } else {
    v.applyJob(job);
  }
  if (connect && !v.finished && (v.job.status === "running" || openStreams() < MAX_SSE)) v.connect();
  renderJobsList();
  return v;
}

function openStreams() {
  let n = 0;
  for (const v of jobs.values()) if (v.es) n++;
  return n;
}

/** SSE を張っていない待ちのジョブがあるあいだ、一覧を取り直す。 */
export async function pollWaiting() {
  if (state.shutDown) return;
  const waiting = [...jobs.values()].some((v) => !v.finished && !v.es);
  if (!waiting) return;
  try {
    const list = await api.jobs();
    for (const job of Array.isArray(list) ? list : []) upsertJob(job, { connect: true });
  } catch { /* 次の回に取り直す */ }
}

export async function loadJobs() {
  try {
    const list = await api.jobs();
    if (!Array.isArray(list)) return;
    for (const job of list) {
      const v = upsertJob(job, { connect: true });
      if (!v.finished) autoPreview.add(job.id);
    }
    void loadHistories(list.filter((j) => TERMINAL.has(j.status)).slice(0, FINISHED_SHOWN));
  } catch (e) {
    showError($("form-error"), `ジョブの一覧を読めませんでした: ${e.message}`);
  }
}

/** 終わったジョブは、出す分だけ SSE の流し直しで段の様子とログを戻す。接続の数を食わないよう 1 つずつ。 */
async function loadHistories(list) {
  for (const { id } of list) {
    const v = jobs.get(id);
    if (v) await v.loadHistory();
  }
}

function onJobFinished(v) {
  const job = v.job;
  const name = v.displayName();
  const work = v.workName();
  if (job.status === "done") announce(`${name}の${work}が終わりました。`);
  else if (job.status === "failed") announce(`${name}の${work}に失敗しました。${(job.error && job.error.message) || ""}`);
  else if (job.status === "cancelled") announce(`${name}の${work}を中止しました。`);
  const open = autoPreview.delete(job.id);
  v.cancelling = false;
  v.render();
  emit("finished", { view: v, open });
}

// ---- ほかの側から使う ---------------------------------------------------------

export function getJob(id) {
  return jobs.get(id) || null;
}

/** まだ終わっていないジョブの数。 */
export function activeJobCount() {
  return [...jobs.values()].filter((v) => !v.finished).length;
}

/** いちばん新しい、終わったジョブの出力の名前。 */
export function lastDoneOutput() {
  const v = [...jobs.values()].find((x) => x.job.status === "done" && x.job.outputName);
  return v ? v.job.outputName : null;
}

/** 選んでいる下書きが変わったとき、「表示しています」を描き直す。 */
export function refreshFinishedJobs() {
  for (const v of jobs.values()) if (v.finished) v.render();
}

export function renderAllJobs() {
  for (const v of jobs.values()) v.render();
}

export function closeAllJobs() {
  for (const v of jobs.values()) v.close();
}

export function tickJobs() {
  for (const v of jobs.values()) {
    if (v.finished) continue;
    v.updateElapsed();
    emit("update", { view: v }); // 編集の欄に出している経過時間も進める
  }
}
