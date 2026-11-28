/*!
 * 学习统计（零依赖 UMD 模块）
 *
 * 统计口径：
 * - 自由刷题：直接汇总 astroQuizState.v3 的 q 记录（所有做过的题，不受 log 500 条上限限制）；
 * - 全真模拟：只统计「已交卷」的模拟，每次交卷把整卷答案累加进本地 mock 统计；
 * - 两者相加得到总正确率与每种类型的正确率。
 *
 * 本模块只做纯计算，不访问 DOM、不访问存储、不读取系统时钟、不生成随机数。
 *
 * 浏览器：window.AstroStats
 * Node：  require("./src/stats.js")
 *
 * API：
 *   MOCK_STORAGE_KEY                 localStorage key："astroQuizMockStats.v1"
 *   emptyStats()                     -> { total:0, correct:0, wrong:0, rate:0, exams:0, byType:{} }
 *   addAttempt(stats, type, ok)      -> 新 stats（可累加单次作答）
 *   addExamResult(stats, exam, bank) -> 新 stats（把已交卷模拟整卷累加，未交卷返回原对象）
 *   practiceStats(state, bank)       -> stats（从 v3.q 汇总自由刷题）
 *   mergeStats(a, b)                 -> stats（合并两份统计）
 *   normalizeMockStats(raw, types)   -> 合法 mock 统计（新对象；坏数据回退为空）
 *   statsRows(stats, types)          -> [{ type, total, correct, wrong, rate }]
 *   formatPercent(rate)              -> "78%"
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AstroStats = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MOCK_STORAGE_KEY = "astroQuizMockStats.v1";

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function isCount(value) {
    return Number.isInteger(value) && value >= 0;
  }

  function emptyStats() {
    return {
      total: 0,
      correct: 0,
      wrong: 0,
      rate: 0,
      exams: 0,
      byType: {},
    };
  }

  // 统一由 byType / exams 重新计算总数与正确率，避免内部数字不一致。
  function normalizeStats(stats) {
    const byType = {};
    let total = 0;
    let correct = 0;
    if (isObject(stats) && isObject(stats.byType)) {
      Object.keys(stats.byType).forEach(function (type) {
        const entry = stats.byType[type];
        if (!isObject(entry)) return;
        const t = entry.total;
        const c = entry.correct;
        if (!isCount(t) || !isCount(c) || c > t) return;
        byType[type] = { total: t, correct: c, wrong: t - c, rate: t > 0 ? c / t : 0 };
        total += t;
        correct += c;
      });
    }
    return {
      total: total,
      correct: correct,
      wrong: total - correct,
      rate: total > 0 ? correct / total : 0,
      exams: isCount(stats && stats.exams) ? stats.exams : 0,
      byType: byType,
    };
  }

  function cloneStats(stats) {
    const normalized = normalizeStats(stats);
    const byType = {};
    Object.keys(normalized.byType).forEach(function (type) {
      const entry = normalized.byType[type];
      byType[type] = {
        total: entry.total,
        correct: entry.correct,
        wrong: entry.wrong,
        rate: entry.rate,
      };
    });
    return {
      total: normalized.total,
      correct: normalized.correct,
      wrong: normalized.wrong,
      rate: normalized.rate,
      exams: normalized.exams,
      byType: byType,
    };
  }

  function addAttempt(stats, type, ok) {
    const next = cloneStats(stats);
    if (typeof type !== "string" || type === "") return next;
    const entry = next.byType[type] || { total: 0, correct: 0 };
    entry.total += 1;
    if (ok) entry.correct += 1;
    next.byType[type] = {
      total: entry.total,
      correct: entry.correct,
      wrong: entry.total - entry.correct,
      rate: entry.correct / entry.total,
    };
    return normalizeStats(next);
  }

  function buildById(bank) {
    const byId = new Map();
    (Array.isArray(bank) ? bank : []).forEach(function (item) {
      if (isObject(item) && typeof item.id === "string") byId.set(item.id, item);
    });
    return byId;
  }

  /**
   * 把一次已交卷的模拟整卷累加进统计。未交卷 / 非法状态返回原 stats 对象，
   * 由调用方通过引用是否变化判断是否保存。
   */
  function addExamResult(stats, exam, bank) {
    if (!isObject(exam) || exam.submitted !== true) return stats;
    if (!Array.isArray(exam.ids) || !Array.isArray(exam.answers)) return stats;
    const byId = buildById(bank);
    const next = cloneStats(stats);
    for (let i = 0; i < exam.ids.length; i += 1) {
      const item = byId.get(exam.ids[i]);
      const choice = exam.answers[i];
      if (!item || typeof item.type !== "string") continue;
      if (!Number.isInteger(choice) || choice < 0 || choice > 3) continue;
      const entry = next.byType[item.type] || { total: 0, correct: 0 };
      entry.total += 1;
      if (choice === item.answer) entry.correct += 1;
      next.byType[item.type] = {
        total: entry.total,
        correct: entry.correct,
        wrong: entry.total - entry.correct,
        rate: entry.correct / entry.total,
      };
    }
    next.exams += 1;
    return normalizeStats(next);
  }

  /** 从 v3 状态汇总自由刷题：seen 为作答次数，wrong 为答错次数。 */
  function practiceStats(state, bank) {
    const result = emptyStats();
    if (!isObject(state) || !isObject(state.q)) return result;
    const byId = buildById(bank);
    Object.keys(state.q).forEach(function (id) {
      const record = state.q[id];
      const item = byId.get(id);
      if (!isObject(record) || !item || typeof item.type !== "string") return;
      if (!isCount(record.seen) || !isCount(record.wrong)) return;
      const seen = record.seen;
      const wrong = Math.min(record.wrong, seen);
      if (seen <= 0) return;
      const entry = result.byType[item.type] || { total: 0, correct: 0 };
      entry.total += seen;
      entry.correct += seen - wrong;
      result.byType[item.type] = {
        total: entry.total,
        correct: entry.correct,
        wrong: entry.total - entry.correct,
        rate: entry.correct / entry.total,
      };
    });
    return normalizeStats(result);
  }

  function mergeStats(a, b) {
    const left = cloneStats(a);
    const right = normalizeStats(b);
    const byType = {};
    Object.keys(left.byType).forEach(function (type) {
      byType[type] = {
        total: left.byType[type].total,
        correct: left.byType[type].correct,
      };
    });
    Object.keys(right.byType).forEach(function (type) {
      const entry = byType[type] || { total: 0, correct: 0 };
      byType[type] = {
        total: entry.total + right.byType[type].total,
        correct: entry.correct + right.byType[type].correct,
      };
    });
    const merged = { total: 0, correct: 0, exams: left.exams + right.exams, byType: byType };
    Object.keys(byType).forEach(function (type) {
      merged.total += byType[type].total;
      merged.correct += byType[type].correct;
    });
    return normalizeStats(merged);
  }

  /** 校验本地持久化的全真模拟累计统计；任何非法数据回退为空。 */
  function normalizeMockStats(raw, types) {
    const result = emptyStats();
    if (!isObject(raw) || !isObject(raw.byType)) return result;
    const allowed = Array.isArray(types) ? types : null;
    Object.keys(raw.byType).forEach(function (type) {
      if (allowed && allowed.indexOf(type) === -1) return;
      const entry = raw.byType[type];
      if (!isObject(entry)) return;
      if (!isCount(entry.total) || !isCount(entry.correct) || entry.correct > entry.total) {
        return;
      }
      if (entry.total === 0) return;
      result.byType[type] = {
        total: entry.total,
        correct: entry.correct,
        wrong: entry.total - entry.correct,
        rate: entry.correct / entry.total,
      };
    });
    result.exams = isCount(raw.exams) ? raw.exams : 0;
    return normalizeStats(result);
  }

  /** 按给定类型顺序输出统计行；没有作答的类型也返回 0 / 0。 */
  function statsRows(stats, types) {
    const normalized = normalizeStats(stats);
    return (Array.isArray(types) ? types : []).map(function (type) {
      const entry = normalized.byType[type];
      const total = entry ? entry.total : 0;
      const correct = entry ? entry.correct : 0;
      return {
        type: type,
        total: total,
        correct: correct,
        wrong: total - correct,
        rate: total > 0 ? correct / total : 0,
      };
    });
  }

  function formatPercent(rate) {
    if (typeof rate !== "number" || !Number.isFinite(rate)) return "0%";
    return Math.round(Math.max(0, Math.min(1, rate)) * 100) + "%";
  }

  return {
    MOCK_STORAGE_KEY: MOCK_STORAGE_KEY,
    emptyStats: emptyStats,
    addAttempt: addAttempt,
    addExamResult: addExamResult,
    practiceStats: practiceStats,
    mergeStats: mergeStats,
    normalizeMockStats: normalizeMockStats,
    statsRows: statsRows,
    formatPercent: formatPercent,
  };
});
