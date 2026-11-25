/*!
 * 全真模拟（零依赖 UMD 模块）
 *
 * 规则：
 * - 以年份（题库 id 前缀 "YYYY-"）为一套真题；
 * - 一套真题按题号升序作答，作答过程中只显示选中项，不显示对错 / 答案 / 解析；
 * - 必须全部答完后才能交卷；交卷后才显示成绩、正确答案与解析。
 *
 * 本模块只做纯计算，不访问 DOM、不访问存储、不读取系统时钟、不生成随机数：
 * 时间只使用入参 now（毫秒时间戳），存储由 app.js 负责。
 *
 * 浏览器：window.AstroExam
 * Node：  require("./src/exam.js")
 *
 * API：
 *   EXAM_STORAGE_KEY                 localStorage key："astroQuizExam.v1"
 *   buildPapers(bank)                -> [{ year, total, ids }]（年份升序、题号升序）
 *   createExam(bank, year, now)      -> 新模拟状态；年份不存在返回 null
 *   normalizeExam(state, bank)       -> 合法状态（新对象）或 null（题库/结构不匹配）
 *   selectAnswer(state, index, choice) -> 新状态（选择答案，不修改入参）
 *   moveTo(state, index)             -> 新状态（切换题目，夹到有效范围）
 *   answeredCount(state)             -> 已答题数
 *   isComplete(state)                -> 是否每道题都已选答案
 *   submit(state, now)               -> { state, submittedNow }
 *   score(state, bank)               -> { year, total, answered, correct, wrong, unanswered, rate }
 *   review(state, bank)              -> [{ index, id, item, choice, ok, choiceText, answerText }]
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AstroExam = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const EXAM_STORAGE_KEY = "astroQuizExam.v1";
  const VERSION = 1;
  const ID_RE = /^(\d{4})-(\d+)$/;

  // ---------------- 通用小工具 ----------------

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function isChoice(value) {
    return value === null || (Number.isInteger(value) && value >= 0 && value <= 3);
  }

  function yearOfId(id) {
    if (typeof id !== "string") return null;
    const match = ID_RE.exec(id);
    return match ? match[1] : null;
  }

  function numberSuffix(id) {
    const match = ID_RE.exec(id);
    return match ? Number(match[2]) : 0;
  }

  // ---------------- 试卷列表 ----------------

  /**
   * 按年份分组，年份升序；同一年内按题号数字升序（避免 2014-10 排在 2014-2 前面）。
   * 非法 id / 非对象条目会被忽略（app.js 启动时已校验题库）。
   */
  function buildPapers(bank) {
    const list = Array.isArray(bank) ? bank : [];
    const groups = new Map();
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const year = yearOfId(item && item.id);
      if (!year) continue;
      if (!groups.has(year)) groups.set(year, []);
      groups.get(year).push(item);
    }
    return Array.from(groups.keys())
      .sort()
      .map(function (year) {
        const items = groups.get(year).slice();
        items.sort(function (a, b) {
          const diff = numberSuffix(a.id) - numberSuffix(b.id);
          return diff !== 0 ? diff : a.id.localeCompare(b.id);
        });
        return {
          year: year,
          total: items.length,
          ids: items.map(function (item) {
            return item.id;
          }),
        };
      });
  }

  function findPaper(bank, year) {
    const papers = buildPapers(bank);
    for (let i = 0; i < papers.length; i += 1) {
      if (papers[i].year === year) return papers[i];
    }
    return null;
  }

  // ---------------- 创建 / 校验 ----------------

  function createExam(bank, year, now) {
    const targetYear = String(year);
    const paper = findPaper(bank, targetYear);
    if (!paper) return null;
    return {
      version: VERSION,
      year: targetYear,
      ids: paper.ids.slice(),
      answers: paper.ids.map(function () {
        return null;
      }),
      index: 0,
      submitted: false,
      submittedAt: null,
      startedAt: finiteNumber(now) ? now : null,
    };
  }

  /**
   * 校验并归一化模拟状态；年份 / 题目 id / 顺序 / 答案 / 下标 / 交卷字段任一不合法
   * 都返回 null（app.js 会丢弃并回到选卷页）。返回新对象，不修改入参。
   */
  function normalizeExam(state, bank) {
    if (!isObject(state)) return null;
    if (typeof state.year !== "string" || !/^\d{4}$/.test(state.year)) {
      return null;
    }
    const paper = findPaper(bank, state.year);
    if (!paper) return null;
    if (!Array.isArray(state.ids) || state.ids.length !== paper.total) {
      return null;
    }
    for (let i = 0; i < state.ids.length; i += 1) {
      if (state.ids[i] !== paper.ids[i]) return null;
    }
    if (!Array.isArray(state.answers) || state.answers.length !== state.ids.length) {
      return null;
    }
    for (let i = 0; i < state.answers.length; i += 1) {
      if (!isChoice(state.answers[i])) return null;
    }
    if (
      !Number.isInteger(state.index) ||
      state.index < 0 ||
      state.index >= state.ids.length
    ) {
      return null;
    }
    if (typeof state.submitted !== "boolean") return null;
    if (state.submitted) {
      if (!finiteNumber(state.submittedAt)) return null;
    } else if (state.submittedAt !== null) {
      return null;
    }
    if (state.startedAt !== null && !finiteNumber(state.startedAt)) return null;
    return {
      version: VERSION,
      year: state.year,
      ids: state.ids.slice(),
      answers: state.answers.slice(),
      index: state.index,
      submitted: state.submitted,
      submittedAt: state.submittedAt,
      startedAt: state.startedAt === undefined ? null : state.startedAt,
    };
  }

  // ---------------- 作答 / 导航 ----------------

  function selectAnswer(state, index, choice) {
    if (!state || !Array.isArray(state.answers) || state.submitted) return state;
    if (!Number.isInteger(index) || index < 0 || index >= state.answers.length) {
      return state;
    }
    if (!isChoice(choice)) return state;
    if (state.answers[index] === choice) return state;
    const answers = state.answers.slice();
    answers[index] = choice;
    return Object.assign({}, state, { answers: answers });
  }

  function moveTo(state, index) {
    if (!state || !Array.isArray(state.ids) || state.ids.length === 0) {
      return state;
    }
    if (!Number.isInteger(index)) return state;
    const nextIndex = Math.max(0, Math.min(state.ids.length - 1, index));
    if (nextIndex === state.index) return state;
    return Object.assign({}, state, { index: nextIndex });
  }

  function answeredCount(state) {
    if (!state || !Array.isArray(state.answers)) return 0;
    let count = 0;
    for (let i = 0; i < state.answers.length; i += 1) {
      if (state.answers[i] !== null) count += 1;
    }
    return count;
  }

  function isComplete(state) {
    if (!state || !Array.isArray(state.answers)) return false;
    for (let i = 0; i < state.answers.length; i += 1) {
      if (state.answers[i] === null) return false;
    }
    return true;
  }

  /**
   * 交卷：未答完返回原状态（submittedNow=false），已交卷不重复交卷；
   * 只有全部答完才写入 submitted / submittedAt。
   */
  function submit(state, now) {
    if (!state || state.submitted) {
      return { state: state, submittedNow: false };
    }
    if (!isComplete(state)) {
      return { state: state, submittedNow: false };
    }
    if (!finiteNumber(now)) {
      throw new TypeError("submit(state, now) 的 now 必须是有限数字时间戳");
    }
    return {
      state: Object.assign({}, state, {
        submitted: true,
        submittedAt: now,
      }),
      submittedNow: true,
    };
  }

  // ---------------- 成绩 / 复盘 ----------------

  function score(state, bank) {
    const byId = new Map(
      (Array.isArray(bank) ? bank : []).map(function (item) {
        return [item && item.id, item];
      })
    );
    let correct = 0;
    let unanswered = 0;
    const ids = state && Array.isArray(state.ids) ? state.ids : [];
    const answers = state && Array.isArray(state.answers) ? state.answers : [];
    for (let i = 0; i < ids.length; i += 1) {
      const item = byId.get(ids[i]);
      const choice = answers[i];
      if (choice === null || choice === undefined) {
        unanswered += 1;
      } else if (item && choice === item.answer) {
        correct += 1;
      }
    }
    const total = ids.length;
    return {
      year: state && state.year,
      total: total,
      answered: total - unanswered,
      correct: correct,
      wrong: total - correct - unanswered,
      unanswered: unanswered,
      rate: total > 0 ? correct / total : 0,
    };
  }

  function review(state, bank) {
    const byId = new Map(
      (Array.isArray(bank) ? bank : []).map(function (item) {
        return [item && item.id, item];
      })
    );
    const ids = state && Array.isArray(state.ids) ? state.ids : [];
    const answers = state && Array.isArray(state.answers) ? state.answers : [];
    return ids.map(function (id, index) {
      const item = byId.get(id) || null;
      const choice = answers[index] === undefined ? null : answers[index];
      const options = item && Array.isArray(item.options) ? item.options : [];
      return {
        index: index,
        id: id,
        item: item,
        choice: choice,
        ok: choice !== null && !!item && choice === item.answer,
        choiceText: choice === null ? null : options[choice] || null,
        answerText: item ? options[item.answer] || null : null,
      };
    });
  }

  return {
    EXAM_STORAGE_KEY: EXAM_STORAGE_KEY,
    buildPapers: buildPapers,
    createExam: createExam,
    normalizeExam: normalizeExam,
    selectAnswer: selectAnswer,
    moveTo: moveTo,
    answeredCount: answeredCount,
    isComplete: isComplete,
    submit: submit,
    score: score,
    review: review,
  };
});
