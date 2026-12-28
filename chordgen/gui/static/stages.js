// ジョブの段の並びと名前。走る段はサーバーが Job の stages で返す。
// stages が無い古いジョブだけ、当時の規則から推し測る。

import { state } from "./state.js";
import { truthy } from "./util.js";

export const STAGE_TEXT = {
  waiting: "待ち", running: "実行中", done: "済み", skipped: "飛ばした", failed: "失敗",
  unused: "使わない", notrun: "—", cancelled: "中止",
};

// stages を返さない版で使っていた段
const LEGACY_STAGES = [
  ["fetch", "音源の取得"], ["probe", "音源の読み込み"], ["separate", "音源の分離"], ["beats", "ビート検出"],
  ["chords", "コード認識"], ["key", "キー推定"], ["snap", "拍にそろえる"], ["bass", "ベースで補正"],
  ["lyrics", "歌詞の位置合わせ"], ["write", "書き出し"],
].map(([stage, label]) => ({ stage, label }));

/** 段の名前。ジョブの stages、/api/info、古い段の順に探す。 */
export function labelOf(stage, job) {
  const lists = [job && job.stages, state.info && state.info.stages, LEGACY_STAGES];
  for (const list of lists) {
    const hit = Array.isArray(list) && list.find((s) => s.stage === stage);
    if (hit) return hit.label;
  }
  return stage;
}

/** 古いジョブで走る段の候補。total（書き出しを含む段の数）に合うものを選ぶ。 */
function legacyPlan(job, total) {
  const o = job.options || {};
  const chordInput = o.chordInput ?? "original";
  const bass = o.bass ?? "off";
  const snap = o.snap === undefined || truthy(o.snap);
  const lyricCases = typeof o.hasLyrics === "boolean" ? [o.hasLyrics] : [false, true];
  const plans = lyricCases.map((hasLyrics) => {
    const s = job.sourceKind === "url" ? ["fetch"] : [];
    s.push("probe");
    if (chordInput !== "original" || bass !== "off" || hasLyrics) s.push("separate");
    s.push("beats", "chords", "key");
    if (snap) s.push("snap");
    if (bass !== "off") s.push("bass");
    if (hasLyrics) s.push("lyrics");
    s.push("write");
    return s;
  });
  const fit = plans.filter((p) => !total || p.length === total);
  // 歌詞の有無が分からず候補が 2 つ残るときは、どちらにもない段だけを「使わない」にする
  return fit.length ? new Set(fit.flat()) : null;
}

/**
 * ジョブの段の一覧。[{stage, label, unused}]。
 * seen は進み具合の届いた段（[stage, label] の並び）。一覧に無い段が届いたら後ろに足す。
 */
export function stagesOf(job, total, seen) {
  let rows;
  if (Array.isArray(job.stages) && job.stages.length) {
    rows = job.stages.map(({ stage, label }) => ({ stage, label, unused: false }));
  } else {
    const plan = legacyPlan(job, total);
    rows = LEGACY_STAGES.map(({ stage }) => ({ stage, label: labelOf(stage, job), unused: plan !== null && !plan.has(stage) }));
  }
  const known = new Set(rows.map((r) => r.stage));
  for (const [stage, label] of seen) {
    if (!known.has(stage)) rows.push({ stage, label: label || labelOf(stage, job), unused: false });
  }
  return rows;
}
