// qa/stats.test.mjs
// 学习统计模块（src/stats.js）单元测试：MOCK_STORAGE_KEY / emptyStats / addAttempt /
// addExamResult / practiceStats / mergeStats / normalizeMockStats / statsRows / formatPercent。
// 运行方式：node qa/stats.test.mjs
// 失败时 node:test 会把退出码置为非 0。
//
// 说明：
// - 使用自造的三类型题库（天象 4 题、恒星 3 题、太阳系 2 题），不依赖 data/ 或 www/；
// - src/stats.js 是纯函数模块，本测试不涉及 DOM、存储、系统时钟或随机数；
// - 所有用例都直接构造输入，可重复运行。

import test from 'node:test';
import assertBase from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATS_PATH = path.resolve(HERE, '..', 'src', 'stats.js');

let statsApi;
try {
  statsApi = require(STATS_PATH);
} catch (err) {
  console.error(`[fatal] 无法加载 ${STATS_PATH}: ${err && err.message}`);
  process.exit(1);
}

const {
  MOCK_STORAGE_KEY,
  emptyStats,
  addAttempt,
  addExamResult,
  practiceStats,
  mergeStats,
  normalizeMockStats,
  statsRows,
  formatPercent,
} = statsApi;

// 载入自检：缺少导出时给出清晰错误，而不是在测试里等到 undefined is not a function。
for (const [name, value] of [
  ['emptyStats', emptyStats],
  ['addAttempt', addAttempt],
  ['addExamResult', addExamResult],
  ['practiceStats', practiceStats],
  ['mergeStats', mergeStats],
  ['normalizeMockStats', normalizeMockStats],
  ['statsRows', statsRows],
  ['formatPercent', formatPercent],
]) {
  if (typeof value !== 'function') {
    console.error(`[fatal] src/stats.js 的 ${name} 必须是函数`);
    process.exit(1);
  }
}
if (typeof MOCK_STORAGE_KEY !== 'string') {
  console.error('[fatal] src/stats.js 的 MOCK_STORAGE_KEY 必须是字符串');
  process.exit(1);
}

// 统计实际执行的断言次数（含循环内断言），在测试结束时的 after 钩子中输出。
let assertionCount = 0;
const assert = new Proxy(assertBase, {
  get(target, prop) {
    const value = target[prop];
    if (typeof value !== 'function') return value;
    return (...args) => {
      assertionCount += 1;
      return value.apply(target, args);
    };
  },
});

test.after(() => {
  console.log(`[统计] 断言次数: ${assertionCount}`);
});

// ---------------------------------------------------------------------------
// 测试基础设施：固定题库与期望值辅助函数
// ---------------------------------------------------------------------------

const TYPE_A = '天象与时间历法';
const TYPE_B = '恒星与星座';
const TYPE_C = '太阳系与月球';
const TYPES = [TYPE_A, TYPE_B, TYPE_C];

/** 造一道题；stats.js 只使用 id / type / answer。 */
function makeItem(id, type, answer) {
  return {
    id,
    type,
    q: `${id} 的题干`,
    options: [`${id}-A`, `${id}-B`, `${id}-C`, `${id}-D`],
    answer,
    ai: false,
    explain: `${id} 的解析`,
  };
}

// 故意打乱年份/类型顺序；类型 A 4 题、B 3 题、C 2 题。
const BANK = [
  makeItem('2014-1', TYPE_A, 1),
  makeItem('2020-3', TYPE_B, 1),
  makeItem('2014-3', TYPE_B, 2),
  makeItem('2014-4', TYPE_C, 3),
  makeItem('2020-1', TYPE_A, 3),
  makeItem('2020-4', TYPE_B, 0),
  makeItem('2014-2', TYPE_A, 0),
  makeItem('2020-5', TYPE_C, 1),
  makeItem('2020-2', TYPE_A, 2),
];

/** 没有作答时的期望统计。 */
function zeroStats() {
  return { total: 0, correct: 0, wrong: 0, rate: 0, exams: 0, byType: {} };
}

/** 构造一个 byType 条目；wrong / rate 由 total / correct 推导。 */
function entry(total, correct) {
  return {
    total,
    correct,
    wrong: total - correct,
    rate: total > 0 ? correct / total : 0,
  };
}

/** 构造一行 statsRows 期望值。 */
function statRow(type, total, correct) {
  return {
    type,
    total,
    correct,
    wrong: total - correct,
    rate: total > 0 ? correct / total : 0,
  };
}

/** 把 bank 复制一份并保持题目对象引用，用于“不修改题库”的断言。 */
function bankSnapshot() {
  return structuredClone(BANK);
}

// ---------------------------------------------------------------------------
// 1. 常量、导出与 emptyStats
// ---------------------------------------------------------------------------

test('常量与导出: MOCK_STORAGE_KEY 为 astroQuizMockStats.v1，API 均为函数', () => {
  assert.equal(
    MOCK_STORAGE_KEY,
    'astroQuizMockStats.v1',
    '存储 key 必须与 app 约定一致',
  );
  assert.equal(typeof MOCK_STORAGE_KEY, 'string');
  for (const name of [
    'emptyStats',
    'addAttempt',
    'addExamResult',
    'practiceStats',
    'mergeStats',
    'normalizeMockStats',
    'statsRows',
    'formatPercent',
  ]) {
    assert.equal(typeof statsApi[name], 'function', `${name} 必须导出为函数`);
  }
});

test('emptyStats: 结构为 total/correct/wrong/rate/exams/byType，每次返回新对象', () => {
  assert.deepEqual(emptyStats(), zeroStats());
  assert.equal(emptyStats().total, 0);
  assert.equal(emptyStats().correct, 0);
  assert.equal(emptyStats().wrong, 0);
  assert.equal(emptyStats().rate, 0);
  assert.equal(emptyStats().exams, 0);
  assert.deepEqual(emptyStats().byType, {});

  const a = emptyStats();
  const b = emptyStats();
  assert.notEqual(a, b, 'emptyStats 不应复用同一对象引用');
  assert.notEqual(a.byType, b.byType, 'byType 也不应是同一引用');
  a.total = 9;
  a.exams = 2;
  a.byType[TYPE_A] = entry(9, 9);
  assert.deepEqual(b, zeroStats(), '修改一个返回值不应影响另一个');
});

// ---------------------------------------------------------------------------
// 2. practiceStats：从 v3.q 汇总自由刷题
// ---------------------------------------------------------------------------

test('practiceStats: 从 v3.q 的 seen/wrong 汇总，并按题目 type 分组', () => {
  const state = {
    currentId: '2014-1',
    step: 12,
    q: {
      '2014-1': { seen: 3, wrong: 1, box: 2, lastStep: 10, due: 1760000000000 },
      '2014-2': { seen: 2, wrong: 0, box: 2, lastStep: 11, due: 1760000000000 },
      '2014-3': { seen: 1, wrong: 1, box: 0, lastStep: 12, due: 0 },
      '2014-4': { seen: 4, wrong: 2, box: 1, lastStep: 9, due: 1760000000000 },
    },
    log: [{ id: '2014-1', ok: true, at: 1760000000000 }],
  };
  const snapshot = structuredClone(state);
  const bankBefore = bankSnapshot();

  const result = practiceStats(state, BANK);

  // A：3+2 次，答错 1+0；B：1 次，答错 1；C：4 次，答错 2。
  assert.deepEqual(result, {
    total: 10,
    correct: 6,
    wrong: 4,
    rate: 0.6,
    exams: 0,
    byType: {
      [TYPE_A]: entry(5, 4),
      [TYPE_B]: entry(1, 0),
      [TYPE_C]: entry(4, 2),
    },
  });
  assert.equal(result.total, 10, 'total 必须等于 Σseen');
  assert.equal(result.correct, 6, 'correct 必须等于 Σ(seen-wrong)');
  assert.equal(result.wrong, 4);
  assert.equal(result.rate, 0.6);
  assert.deepEqual(Object.keys(result.byType), [TYPE_A, TYPE_B, TYPE_C]);
  assert.deepEqual(state, snapshot, 'practiceStats 不应修改 state');
  assert.deepEqual(BANK, bankBefore, 'practiceStats 不应修改 bank');
});

test('practiceStats: 忽略非法记录、0 次记录、非法 id 与非法题目类型', () => {
  const bankWithOddType = BANK.concat([
    makeItem('2014-5', TYPE_A, 2),
    makeItem('2014-6', TYPE_B, 1),
    makeItem('2020-6', TYPE_B, 1),
    makeItem('2020-7', TYPE_C, 2),
    makeItem('2020-8', TYPE_C, 0),
    { id: '2020-9', type: 42, q: '坏类型题', options: ['A', 'B', 'C', 'D'], answer: 0 },
  ]);
  const state = {
    q: {
      // 合法记录：2020-5 是 C 类型，2 次、错 1 次。
      '2020-5': { seen: 2, wrong: 1 },
      // 0 次作答不应贡献统计。
      '2014-1': { seen: 0, wrong: 0 },
      // seen / wrong 非法。
      '2014-2': { seen: -1, wrong: 0 },
      '2014-3': { seen: 2.5, wrong: 0 },
      '2014-4': { seen: 2, wrong: NaN },
      '2020-1': { seen: '2', wrong: 0 },
      '2020-2': { seen: 2, wrong: '1' },
      '2020-3': { seen: 2, wrong: -1 },
      '2020-4': { seen: 2.5, wrong: 1 },
      // 记录本身不是对象。
      '2014-5': null,
      '2020-6': [1, 2],
      '2020-7': 'bad',
      // 缺少 seen / wrong。
      '2014-6': { wrong: 0 },
      '2020-8': { seen: 2 },
      // bank 中不存在的 id。
      '9999-1': { seen: 1, wrong: 0 },
      // bank 中存在但 type 不是字符串的题目。
      '2020-9': { seen: 2, wrong: 0 },
    },
  };
  const snapshot = structuredClone(state);
  const bankBefore = structuredClone(bankWithOddType);

  const result = practiceStats(state, bankWithOddType);

  assert.deepEqual(result, {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 0,
    byType: { [TYPE_C]: entry(2, 1) },
  });
  assert.deepEqual(state, snapshot, '非法记录不应被原地修改');
  assert.deepEqual(bankWithOddType, bankBefore, '不应修改 bank');

  // 全部记录都非法时返回空统计。
  const allBad = {
    q: {
      '2014-1': { seen: 0, wrong: 0 },
      '2014-2': { seen: -1, wrong: 0 },
      '2014-3': { seen: 1.5, wrong: 0 },
      '2014-4': { seen: 0, wrong: 1 },
      '2020-1': null,
      '9999-1': { seen: 1, wrong: 0 },
    },
  };
  assert.deepEqual(practiceStats(allBad, BANK), zeroStats());
});

test('practiceStats: 非法 state / q / bank 防御为空统计', () => {
  const badStates = [
    null,
    undefined,
    [],
    'astro',
    42,
    true,
    () => {},
    {},
    { q: null },
    { q: [] },
    { q: 'x' },
    { q: 42 },
    { q: {} },
  ];
  for (const state of badStates) {
    assert.deepEqual(
      practiceStats(state, BANK),
      zeroStats(),
      `state=${String(state)}（typeof ${typeof state}）应返回空统计`,
    );
  }

  const state = { q: { '2014-1': { seen: 2, wrong: 0 } } };
  assert.deepEqual(practiceStats(state, null), zeroStats(), 'bank 非数组时应返回空统计');
  assert.deepEqual(practiceStats(state, 'not-a-bank'), zeroStats());
  assert.deepEqual(practiceStats(state, []), zeroStats());
});

test('practiceStats: 不修改 state/bank，返回独立对象与 byType', () => {
  const state = {
    currentId: '2014-1',
    step: 4,
    q: {
      '2014-1': { seen: 2, wrong: 0 },
      '2020-1': { seen: 1, wrong: 1 },
    },
    log: [],
  };
  const snapshot = structuredClone(state);
  const bankBefore = bankSnapshot();

  const first = practiceStats(state, BANK);
  const second = practiceStats(state, BANK);

  assert.notEqual(first, second, '每次调用都应返回新对象');
  assert.notEqual(first.byType, second.byType, 'byType 不应复用引用');
  assert.notEqual(first.byType[TYPE_A], second.byType[TYPE_A], 'byType 条目不应复用引用');
  assert.deepEqual(first, second);
  assert.deepEqual(state, snapshot);
  assert.deepEqual(BANK, bankBefore);

  // 修改返回值不应影响 state / bank。
  first.total = 99;
  first.byType[TYPE_A].total = 99;
  first.byType[TYPE_A].correct = 99;
  assert.deepEqual(state, snapshot);
  assert.deepEqual(BANK, bankBefore);
  assert.deepEqual(practiceStats(state, BANK), second, '再次调用应得到原始结果');
});

// ---------------------------------------------------------------------------
// 3. addAttempt：单次作答累加
// ---------------------------------------------------------------------------

test('addAttempt: 答对/答错累加，wrong/rate 随 total/correct 重算', () => {
  const s0 = emptyStats();
  const s0Snapshot = structuredClone(s0);

  const s1 = addAttempt(s0, TYPE_A, true);
  assert.deepEqual(s1, {
    total: 1,
    correct: 1,
    wrong: 0,
    rate: 1,
    exams: 0,
    byType: { [TYPE_A]: entry(1, 1) },
  });
  assert.notEqual(s1, s0, 'addAttempt 应返回新对象');

  const s2 = addAttempt(s1, TYPE_A, false);
  assert.deepEqual(s2, {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 0,
    byType: { [TYPE_A]: entry(2, 1) },
  });

  const s3 = addAttempt(s2, TYPE_B, true);
  assert.deepEqual(s3, {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 0,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_B]: entry(1, 1) },
  });

  const s4 = addAttempt(s3, TYPE_C, false);
  assert.deepEqual(s4, {
    total: 4,
    correct: 2,
    wrong: 2,
    rate: 0.5,
    exams: 0,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_B]: entry(1, 1), [TYPE_C]: entry(1, 0) },
  });

  assert.deepEqual(s0, s0Snapshot, '不应修改最初的统计');
  assert.deepEqual(s1, {
    total: 1,
    correct: 1,
    wrong: 0,
    rate: 1,
    exams: 0,
    byType: { [TYPE_A]: entry(1, 1) },
  });
  assert.notEqual(s1.byType[TYPE_A], s2.byType[TYPE_A], '每次都应复制 byType 条目');
});

test('addAttempt: 保留已有类型数据并新增类型，exams 保持不变', () => {
  const base = {
    total: 4,
    correct: 3,
    wrong: 0,
    rate: 1,
    exams: 2,
    byType: {
      [TYPE_A]: entry(3, 2),
      [TYPE_B]: entry(1, 1),
    },
  };
  // wrong/rate 故意写错，验证 addAttempt 会按内部数据重算。
  base.wrong = 99;
  base.rate = 0.99;
  const snapshot = structuredClone(base);

  const nextA = addAttempt(base, TYPE_A, true);
  assert.deepEqual(nextA, {
    total: 5,
    correct: 4,
    wrong: 1,
    rate: 0.8,
    exams: 2,
    byType: { [TYPE_A]: entry(4, 3), [TYPE_B]: entry(1, 1) },
  });

  const nextC = addAttempt(base, TYPE_C, true);
  assert.deepEqual(nextC, {
    total: 5,
    correct: 4,
    wrong: 1,
    rate: 0.8,
    exams: 2,
    byType: { [TYPE_A]: entry(3, 2), [TYPE_B]: entry(1, 1), [TYPE_C]: entry(1, 1) },
  });

  assert.notEqual(nextA, base);
  assert.notEqual(nextA.byType, base.byType);
  assert.notEqual(nextA.byType[TYPE_A], base.byType[TYPE_A]);
  assert.deepEqual(base, snapshot, '不应修改入参');
});

test('addAttempt: 类型缺失或非法时不累加，仍返回新对象', () => {
  const base = {
    total: 4,
    correct: 3,
    wrong: 1,
    rate: 0.75,
    exams: 2,
    byType: {
      [TYPE_A]: entry(3, 2),
      [TYPE_B]: entry(1, 1),
    },
  };
  const snapshot = structuredClone(base);
  const expected = structuredClone(base);

  const invalidTypes = [
    undefined,
    null,
    '',
    0,
    42,
    NaN,
    true,
    false,
    {},
    [],
    ['x'],
    () => {},
  ];
  for (const type of invalidTypes) {
    const next = addAttempt(base, type, true);
    assert.deepEqual(
      next,
      expected,
      `type=${String(type)}（typeof ${typeof type}）时不应累加`,
    );
    assert.notEqual(next, base, `type=${String(type)} 时仍应返回新对象`);
    assert.notEqual(next.byType, base.byType, `type=${String(type)} 时 byType 也应是新对象`);
  }
  assert.deepEqual(base, snapshot, '非法 type 不应修改入参');
});

test('addAttempt: 非法 stats 入参被归一化后仍可累加', () => {
  const fromNull = addAttempt(null, TYPE_A, true);
  assert.deepEqual(fromNull, {
    total: 1,
    correct: 1,
    wrong: 0,
    rate: 1,
    exams: 0,
    byType: { [TYPE_A]: entry(1, 1) },
  });

  const fromUndefined = addAttempt(undefined, TYPE_B, false);
  assert.deepEqual(fromUndefined, {
    total: 1,
    correct: 0,
    wrong: 1,
    rate: 0,
    exams: 0,
    byType: { [TYPE_B]: entry(1, 0) },
  });

  // 坏条目（correct > total）被丢弃；合法条目保留；非法 exams 归零。
  const dirty = {
    total: 99,
    correct: 99,
    wrong: 0,
    rate: 1,
    exams: -3,
    byType: {
      [TYPE_A]: { total: 2, correct: 5 },
      [TYPE_C]: entry(1, 1),
    },
  };
  const fromDirty = addAttempt(dirty, TYPE_C, true);
  assert.deepEqual(fromDirty, {
    total: 2,
    correct: 2,
    wrong: 0,
    rate: 1,
    exams: 0,
    byType: { [TYPE_C]: entry(2, 2) },
  });
});

// ---------------------------------------------------------------------------
// 4. addExamResult：已交卷模拟整卷累加
// ---------------------------------------------------------------------------

test('addExamResult: 已交卷整卷按 type 累加，exams+1，多次交卷累加', () => {
  const base = {
    total: 1,
    correct: 1,
    wrong: 0,
    rate: 1,
    exams: 2,
    byType: { [TYPE_C]: entry(1, 1) },
  };
  const baseSnapshot = structuredClone(base);
  // A：2014-1（对）、2014-2（对）；B：2014-3（对）；C：2014-4（错）。
  const exam = {
    submitted: true,
    ids: ['2014-1', '2014-2', '2014-3', '2014-4'],
    answers: [1, 0, 2, 0],
  };
  const examSnapshot = structuredClone(exam);
  const bankBefore = bankSnapshot();

  const result = addExamResult(base, exam, BANK);
  assert.deepEqual(result, {
    total: 5,
    correct: 4,
    wrong: 1,
    rate: 0.8,
    exams: 3,
    byType: {
      [TYPE_A]: entry(2, 2),
      [TYPE_B]: entry(1, 1),
      [TYPE_C]: entry(2, 1),
    },
  });
  assert.equal(result.exams, base.exams + 1, '每交一次卷 exams 必须 +1');
  assert.notEqual(result, base, '应交返回新对象');
  assert.notEqual(result.byType, base.byType);
  assert.notEqual(result.byType[TYPE_C], base.byType[TYPE_C]);
  assert.deepEqual(base, baseSnapshot, '不应修改入参 stats');
  assert.deepEqual(exam, examSnapshot, '不应修改入参 exam');
  assert.deepEqual(BANK, bankBefore, '不应修改 bank');

  // 同一份试卷再次交卷应继续累加。
  const second = addExamResult(result, exam, BANK);
  assert.deepEqual(second, {
    total: 9,
    correct: 7,
    wrong: 2,
    rate: 7 / 9,
    exams: 4,
    byType: {
      [TYPE_A]: entry(4, 4),
      [TYPE_B]: entry(2, 2),
      [TYPE_C]: entry(3, 1),
    },
  });
  assert.deepEqual(result.exams, 3, '第二次交卷不应修改第一次结果');
});

test('addExamResult: 未交卷 / 非对象 / submitted 非严格 true 时返回原 stats 引用', () => {
  const base = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_C]: entry(1, 1) },
  };
  const snapshot = structuredClone(base);

  const invalidExams = [
    null,
    undefined,
    42,
    'exam',
    true,
    false,
    [],
    () => {},
    { ids: ['2014-1'], answers: [1] },
    { submitted: false, ids: ['2014-1'], answers: [1] },
    { submitted: 0, ids: ['2014-1'], answers: [1] },
    { submitted: 1, ids: ['2014-1'], answers: [1] },
    { submitted: 'true', ids: ['2014-1'], answers: [1] },
    { submitted: null, ids: ['2014-1'], answers: [1] },
    { submitted: undefined, ids: ['2014-1'], answers: [1] },
    { submitted: {}, ids: ['2014-1'], answers: [1] },
  ];
  for (const exam of invalidExams) {
    assert.equal(
      addExamResult(base, exam, BANK),
      base,
      `exam=${JSON.stringify(exam)} 未交卷时应返回原 stats 引用`,
    );
  }
  assert.deepEqual(base, snapshot, '未交卷分支不应修改 stats');
  assert.equal(addExamResult(null, null, BANK), null, 'null 入参也原样返回');
});

test('addExamResult: submitted=true 但 ids/answers 非法时返回原 stats 引用', () => {
  const base = emptyStats();
  const snapshot = structuredClone(base);

  const invalidStates = [
    { submitted: true },
    { submitted: true, ids: ['2014-1'] },
    { submitted: true, answers: [1] },
    { submitted: true, ids: null, answers: [1] },
    { submitted: true, ids: '2014-1', answers: [1] },
    { submitted: true, ids: ['2014-1'], answers: null },
    { submitted: true, ids: ['2014-1'], answers: '1' },
    { submitted: true, ids: {}, answers: [] },
    { submitted: true, ids: ['2014-1'], answers: {} },
  ];
  for (const exam of invalidStates) {
    assert.equal(
      addExamResult(base, exam, BANK),
      base,
      `exam=${JSON.stringify(exam)} 非法时应返回原 stats 引用`,
    );
  }
  assert.deepEqual(base, snapshot);
});

test('addExamResult: 跳过题库外 id、非法答案与非字符串 type，exams 仍 +1', () => {
  const bankWithOddType = BANK.concat([
    { id: '2020-9', type: 42, q: '坏类型题', options: ['A', 'B', 'C', 'D'], answer: 0 },
  ]);
  // 2014-1 对（A）、9999-1 不存在、2014-3 答案越界、2020-1 未答、
  // 2014-4 错（C）、2020-9 type 非法、2014-2 对（A）。
  const exam = {
    submitted: true,
    ids: ['2014-1', '9999-1', '2014-3', '2020-1', '2014-4', '2020-9', '2014-2'],
    answers: [1, 0, 4, null, 0, 0, 0],
  };
  const bankBefore = structuredClone(bankWithOddType);
  const result = addExamResult(emptyStats(), exam, bankWithOddType);

  assert.deepEqual(result, {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 2), [TYPE_C]: entry(1, 0) },
  });
  assert.equal(result.exams, 1, '即使部分题目被跳过，已交卷仍计 1 套');
  assert.deepEqual(bankWithOddType, bankBefore);

  // 所有非法 choice 都只增加套数，不增加作答数。
  const invalidChoices = [
    -1,
    4,
    5,
    1.5,
    '1',
    NaN,
    Infinity,
    -Infinity,
    null,
    undefined,
    true,
    false,
    {},
    [],
  ];
  for (const choice of invalidChoices) {
    const out = addExamResult(
      emptyStats(),
      { submitted: true, ids: ['2014-1'], answers: [choice] },
      BANK,
    );
    assert.equal(out.total, 0, `choice=${String(choice)} 非法时不应计入 total`);
    assert.equal(out.correct, 0, `choice=${String(choice)} 非法时不应计入 correct`);
    assert.equal(out.exams, 1, `choice=${String(choice)} 非法时仍应计 1 套`);
  }

  // 边界答案 0 合法（2014-1 正确答案是 1，所以计错）。
  const zeroChoice = addExamResult(
    emptyStats(),
    { submitted: true, ids: ['2014-1'], answers: [0] },
    BANK,
  );
  assert.deepEqual(zeroChoice, {
    total: 1,
    correct: 0,
    wrong: 1,
    rate: 0,
    exams: 1,
    byType: { [TYPE_A]: entry(1, 0) },
  });

  // 空 ids / answers 是合法的已交卷状态：只增加套数。
  const emptyPaper = addExamResult(
    emptyStats(),
    { submitted: true, ids: [], answers: [] },
    BANK,
  );
  assert.deepEqual(emptyPaper, {
    total: 0,
    correct: 0,
    wrong: 0,
    rate: 0,
    exams: 1,
    byType: {},
  });
});

test('addExamResult: 不修改 stats/exam/bank，合法交卷返回新对象', () => {
  const base = {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 5,
    byType: { [TYPE_B]: entry(2, 1) },
  };
  const exam = {
    submitted: true,
    ids: ['2014-1', '2014-2', '2014-3'],
    answers: [1, 0, 0],
  };
  const baseSnapshot = structuredClone(base);
  const examSnapshot = structuredClone(exam);
  const bankBefore = bankSnapshot();

  const next = addExamResult(base, exam, BANK);
  assert.notEqual(next, base);
  assert.notEqual(next.byType, base.byType);
  assert.notEqual(next.byType[TYPE_B], base.byType[TYPE_B]);
  assert.deepEqual(base, baseSnapshot);
  assert.deepEqual(exam, examSnapshot);
  assert.deepEqual(BANK, bankBefore);

  // 修改返回值不应影响原 stats。
  next.byType[TYPE_B].total = 99;
  next.exams = 99;
  assert.deepEqual(base, baseSnapshot);
});

// ---------------------------------------------------------------------------
// 5. mergeStats：合并两份统计
// ---------------------------------------------------------------------------

test('mergeStats: 总数 / 正确数 / 分类型 / exams 相加', () => {
  const a = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 2), [TYPE_B]: entry(1, 0) },
  };
  const b = {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 2,
    byType: { [TYPE_A]: entry(1, 0), [TYPE_C]: entry(1, 1) },
  };
  const aSnapshot = structuredClone(a);
  const bSnapshot = structuredClone(b);

  const merged = mergeStats(a, b);
  assert.deepEqual(merged, {
    total: 5,
    correct: 3,
    wrong: 2,
    rate: 0.6,
    exams: 3,
    byType: {
      [TYPE_A]: entry(3, 2),
      [TYPE_B]: entry(1, 0),
      [TYPE_C]: entry(1, 1),
    },
  });
  assert.equal(merged.total, a.total + b.total, 'total 应相加');
  assert.equal(merged.correct, a.correct + b.correct, 'correct 应相加');
  assert.equal(merged.exams, a.exams + b.exams, 'exams 应相加');
  assert.deepEqual(a, aSnapshot, '不应修改 a');
  assert.deepEqual(b, bSnapshot, '不应修改 b');
});

test('mergeStats: 空统计与非法数据防御，不修改入参', () => {
  assert.deepEqual(mergeStats(emptyStats(), emptyStats()), zeroStats());

  const mergedEmpty = mergeStats(null, undefined);
  assert.deepEqual(mergedEmpty, zeroStats());
  assert.notEqual(mergedEmpty, zeroStats());

  const a = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 2), [TYPE_B]: entry(1, 0) },
  };
  const aSnapshot = structuredClone(a);

  // b 的坏条目被过滤、非法 exams 归零。
  const mergedWithBadB = mergeStats(a, {
    total: 99,
    correct: 99,
    wrong: 0,
    rate: 1,
    exams: -2,
    byType: {
      [TYPE_A]: { total: 2, correct: 5 },
      [TYPE_B]: entry(1, 1),
    },
  });
  assert.deepEqual(mergedWithBadB, {
    total: 4,
    correct: 3,
    wrong: 1,
    rate: 0.75,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 2), [TYPE_B]: entry(2, 1) },
  });
  assert.deepEqual(a, aSnapshot);

  // b 非法时等价于“加空统计”。
  assert.deepEqual(mergeStats(a, { byType: 'x' }), {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 2), [TYPE_B]: entry(1, 0) },
  });

  // 顶层 total/correct 即使写错，也由 byType 重算。
  const recomputed = mergeStats(
    { total: 999, correct: 0, wrong: 0, rate: 0, exams: 1, byType: { [TYPE_A]: { total: 1, correct: 1 } } },
    { total: 0, correct: 999, wrong: 0, rate: 1, exams: 2, byType: { [TYPE_A]: { total: 2, correct: 0 } } },
  );
  assert.deepEqual(recomputed, {
    total: 3,
    correct: 1,
    wrong: 2,
    rate: 1 / 3,
    exams: 3,
    byType: { [TYPE_A]: entry(3, 1) },
  });
});

test('mergeStats: 返回新对象，嵌套 byType 也是新对象', () => {
  const a = {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 1) },
  };
  const b = {
    total: 1,
    correct: 1,
    wrong: 0,
    rate: 1,
    exams: 1,
    byType: { [TYPE_B]: entry(1, 1) },
  };
  const merged = mergeStats(a, b);

  assert.notEqual(merged, a);
  assert.notEqual(merged, b);
  assert.notEqual(merged.byType, a.byType);
  assert.notEqual(merged.byType, b.byType);
  assert.notEqual(merged.byType[TYPE_A], a.byType[TYPE_A]);
  assert.notEqual(merged.byType[TYPE_B], b.byType[TYPE_B]);

  merged.byType[TYPE_A].correct = 0;
  merged.byType[TYPE_B].total = 0;
  assert.deepEqual(a.byType[TYPE_A], entry(2, 1));
  assert.deepEqual(b.byType[TYPE_B], entry(1, 1));
});

// ---------------------------------------------------------------------------
// 6. normalizeMockStats：校验本地模拟累计统计
// ---------------------------------------------------------------------------

test('normalizeMockStats: 合法数据值相等，且返回全新的对象/嵌套对象', () => {
  const raw = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 4,
    byType: {
      [TYPE_A]: entry(2, 1),
      [TYPE_B]: entry(1, 1),
    },
  };
  const snapshot = structuredClone(raw);

  const result = normalizeMockStats(raw, TYPES);
  assert.deepEqual(result, raw, '合法数据归一化后值必须相等');
  assert.notEqual(result, raw, '应返回新对象');
  assert.notEqual(result.byType, raw.byType, 'byType 应是新对象');
  assert.notEqual(result.byType[TYPE_A], raw.byType[TYPE_A], 'byType 条目应是新对象');
  assert.notEqual(result.byType[TYPE_B], raw.byType[TYPE_B]);
  assert.equal(result.exams, 4);
  assert.deepEqual(raw, snapshot, '不应修改 raw');

  // 不传 types 时不做类型过滤，同样等值。
  assert.deepEqual(normalizeMockStats(raw), raw);

  // 只存 byType + exams 的旧数据会被补全 wrong / rate 与顶层汇总。
  const legacyShaped = {
    exams: 0,
    byType: { [TYPE_A]: { total: 2, correct: 1 } },
  };
  assert.deepEqual(normalizeMockStats(legacyShaped), {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 0,
    byType: { [TYPE_A]: entry(2, 1) },
  });
});

test('normalizeMockStats: 未知 type 按 types 过滤；types 为空数组则全部过滤', () => {
  const raw = {
    total: 8,
    correct: 6,
    wrong: 2,
    rate: 0.75,
    exams: 2,
    byType: {
      [TYPE_A]: entry(2, 1),
      '不存在的类型': entry(5, 5),
      [TYPE_B]: entry(1, 0),
    },
  };
  const snapshot = structuredClone(raw);

  const filtered = normalizeMockStats(raw, TYPES);
  assert.deepEqual(filtered, {
    total: 3,
    correct: 1,
    wrong: 2,
    rate: 1 / 3,
    exams: 2,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_B]: entry(1, 0) },
  });
  assert.deepEqual(Object.keys(filtered.byType), [TYPE_A, TYPE_B]);
  assert.deepEqual(raw, snapshot, '不应修改 raw');

  assert.deepEqual(normalizeMockStats(raw, []), {
    total: 0,
    correct: 0,
    wrong: 0,
    rate: 0,
    exams: 2,
    byType: {},
  });

  // 不传 types 时未知类型也保留（由调用方决定类型白名单）。
  assert.deepEqual(normalizeMockStats(raw), raw);

  const allowedWithUnknown = normalizeMockStats(raw, [TYPE_B, '不存在的类型']);
  assert.deepEqual(allowedWithUnknown, {
    total: 6,
    correct: 5,
    wrong: 1,
    rate: 5 / 6,
    exams: 2,
    byType: { '不存在的类型': entry(5, 5), [TYPE_B]: entry(1, 0) },
  });
});

test('normalizeMockStats: 坏 byType / 非对象入参回退为空统计', () => {
  const badRaws = [
    null,
    undefined,
    [],
    'astro',
    42,
    true,
    false,
    () => {},
    {},
    { byType: null },
    { byType: [] },
    { byType: 'x' },
    { byType: 42 },
    { exams: 5, byType: null },
    { exams: 5, byType: 'x' },
  ];
  for (const raw of badRaws) {
    assert.deepEqual(
      normalizeMockStats(raw, TYPES),
      zeroStats(),
      `raw=${String(raw)}（typeof ${typeof raw}）应回退为空统计`,
    );
  }
});

test('normalizeMockStats: 丢弃空 total、负数、非整数、correct>total 的记录', () => {
  const badEntries = [
    ['空 total', { total: 0, correct: 0 }],
    ['空 total 但有 correct', { total: 0, correct: 1 }],
    ['负 total', { total: -1, correct: 0 }],
    ['负 correct', { total: 2, correct: -1 }],
    ['total 小数', { total: 1.5, correct: 1 }],
    ['correct 小数', { total: 2, correct: 1.5 }],
    ['correct 大于 total', { total: 2, correct: 3 }],
    ['total=NaN', { total: NaN, correct: 0 }],
    ['correct=NaN', { total: 2, correct: NaN }],
    ['total=Infinity', { total: Infinity, correct: 0 }],
    ['correct=Infinity', { total: 2, correct: Infinity }],
    ['total 是字符串', { total: '2', correct: 1 }],
    ['correct 是字符串', { total: 2, correct: '1' }],
    ['total 是 null', { total: null, correct: 0 }],
    ['非对象 null', null],
    ['非对象 undefined', undefined],
    ['数组', []],
    ['字符串', 'x'],
    ['数字', 42],
  ];

  for (const [label, badEntry] of badEntries) {
    const raw = {
      exams: 2,
      byType: {
        [TYPE_A]: entry(2, 1),
        [TYPE_B]: badEntry,
      },
    };
    const result = normalizeMockStats(raw);
    assert.deepEqual(
      Object.keys(result.byType),
      [TYPE_A],
      `${label}：应被过滤`,
    );
    assert.equal(result.total, 2, `${label}：total 只应来自合法条目`);
    assert.equal(result.correct, 1, `${label}：correct 只应来自合法条目`);
    assert.equal(result.wrong, 1);
    assert.equal(result.exams, 2, `${label}：exams 不应受影响`);
  }

  // correct=0 但 total>0 是合法数据，必须保留。
  const zeroCorrect = normalizeMockStats({
    exams: 1,
    byType: { [TYPE_C]: { total: 2, correct: 0 } },
  });
  assert.deepEqual(zeroCorrect, {
    total: 2,
    correct: 0,
    wrong: 2,
    rate: 0,
    exams: 1,
    byType: { [TYPE_C]: entry(2, 0) },
  });
});

test('normalizeMockStats: exams 非法归零，合法值保留', () => {
  const base = { byType: { [TYPE_A]: entry(1, 1) } };
  const invalidExams = [
    -1,
    -10,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    '2',
    null,
    undefined,
    true,
    false,
    {},
    [],
  ];
  for (const exams of invalidExams) {
    const result = normalizeMockStats(Object.assign({}, base, { exams }));
    assert.equal(result.exams, 0, `exams=${String(exams)} 非法时应归零`);
    assert.equal(result.total, 1, `exams=${String(exams)} 不应影响作答统计`);
    assert.equal(result.correct, 1);
  }

  for (const exams of [0, 1, 5]) {
    assert.equal(
      normalizeMockStats(Object.assign({}, base, { exams })).exams,
      exams,
      `exams=${exams} 是合法整数，应保留`,
    );
  }
  assert.equal(normalizeMockStats(base).exams, 0, '缺少 exams 时按 0 处理');
});

test('normalizeMockStats: total/correct/wrong/rate 全部由 byType 重算', () => {
  const raw = {
    total: 999,
    correct: 888,
    wrong: -1,
    rate: 0.99,
    exams: 3,
    byType: {
      [TYPE_A]: { total: 4, correct: 3, wrong: 999, rate: 0.01 },
      [TYPE_B]: { total: 2, correct: 0 },
      [TYPE_C]: { total: 0, correct: 0 },
    },
  };
  const snapshot = structuredClone(raw);

  const result = normalizeMockStats(raw, TYPES);
  assert.deepEqual(result, {
    total: 6,
    correct: 3,
    wrong: 3,
    rate: 0.5,
    exams: 3,
    byType: {
      [TYPE_A]: entry(4, 3),
      [TYPE_B]: entry(2, 0),
    },
  });
  assert.equal(result.total, 6, 'total 必须由 byType 重算');
  assert.equal(result.correct, 3, 'correct 必须由 byType 重算');
  assert.equal(result.rate, 0.5);
  assert.equal(result.byType[TYPE_A].rate, 0.75, '条目的 rate 必须由 total/correct 重算');
  assert.deepEqual(raw, snapshot, '不应修改 raw');

  // 顶层字段缺失时也按 byType 生成。
  assert.deepEqual(
    normalizeMockStats({ byType: { [TYPE_C]: { total: 2, correct: 2 } } }),
    {
      total: 2,
      correct: 2,
      wrong: 0,
      rate: 1,
      exams: 0,
      byType: { [TYPE_C]: entry(2, 2) },
    },
  );
});

test('normalizeMockStats: 不修改 raw，返回值与原对象无引用关系', () => {
  const raw = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: {
      [TYPE_A]: entry(2, 1),
      [TYPE_B]: entry(1, 1),
    },
  };
  const snapshot = structuredClone(raw);
  const result = normalizeMockStats(raw, TYPES);

  assert.notEqual(result, raw);
  assert.notEqual(result.byType, raw.byType);
  assert.notEqual(result.byType[TYPE_A], raw.byType[TYPE_A]);
  assert.notEqual(result.byType[TYPE_B], raw.byType[TYPE_B]);

  result.byType[TYPE_A].total = 99;
  result.byType[TYPE_A].rate = 0.99;
  result.total = 99;
  result.exams = 99;
  assert.deepEqual(raw, snapshot, '修改返回值不应影响 raw');
  assert.deepEqual(raw.byType[TYPE_A], entry(2, 1));
});

// ---------------------------------------------------------------------------
// 7. statsRows：按类型顺序输出统计行
// ---------------------------------------------------------------------------

test('statsRows: 按传入类型顺序输出，无数据行返回 total=0/correct=0/rate=0', () => {
  const stats = {
    total: 6,
    correct: 4,
    wrong: 2,
    rate: 2 / 3,
    exams: 1,
    byType: {
      [TYPE_A]: entry(4, 3),
      [TYPE_B]: entry(2, 1),
    },
  };
  const snapshot = structuredClone(stats);

  const rows = statsRows(stats, [TYPE_C, TYPE_A, TYPE_B, '未知类型']);
  assert.deepEqual(rows, [
    statRow(TYPE_C, 0, 0),
    statRow(TYPE_A, 4, 3),
    statRow(TYPE_B, 2, 1),
    statRow('未知类型', 0, 0),
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((row) => row.type),
    [TYPE_C, TYPE_A, TYPE_B, '未知类型'],
    '必须严格按照传入 types 的顺序',
  );
  assert.deepEqual(rows[0], { type: TYPE_C, total: 0, correct: 0, wrong: 0, rate: 0 });
  assert.deepEqual(stats, snapshot, '不应修改 stats');
});

test('statsRows: 非法 stats / 非数组 types 防御', () => {
  const stats = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_B]: entry(1, 1) },
  };

  assert.deepEqual(statsRows(stats, []), []);
  assert.deepEqual(statsRows(stats, null), []);
  assert.deepEqual(statsRows(stats, undefined), []);
  assert.deepEqual(statsRows(stats, '天象与时间历法'), []);
  assert.deepEqual(statsRows(stats, {}), []);

  assert.deepEqual(statsRows(null, [TYPE_A]), [statRow(TYPE_A, 0, 0)]);
  assert.deepEqual(statsRows(undefined, [TYPE_A, TYPE_B]), [
    statRow(TYPE_A, 0, 0),
    statRow(TYPE_B, 0, 0),
  ]);
  assert.deepEqual(statsRows(emptyStats(), TYPES), [
    statRow(TYPE_A, 0, 0),
    statRow(TYPE_B, 0, 0),
    statRow(TYPE_C, 0, 0),
  ]);

  // stats 内的坏条目被过滤后按 0 行输出。
  const dirty = {
    total: 99,
    correct: 99,
    wrong: 0,
    rate: 1,
    exams: 5,
    byType: { [TYPE_A]: { total: 2, correct: 3 } },
  };
  assert.deepEqual(statsRows(dirty, [TYPE_A, TYPE_B]), [
    statRow(TYPE_A, 0, 0),
    statRow(TYPE_B, 0, 0),
  ]);
});

test('statsRows: 返回独立行对象，不修改 stats', () => {
  const stats = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 1), [TYPE_B]: entry(1, 1) },
  };
  const snapshot = structuredClone(stats);

  const rows = statsRows(stats, [TYPE_A, TYPE_B]);
  assert.notEqual(rows, stats.byType);
  assert.notEqual(rows[0], stats.byType[TYPE_A]);
  assert.notEqual(rows[1], stats.byType[TYPE_B]);

  rows[0].total = 99;
  rows[0].rate = 0.99;
  rows.push(statRow(TYPE_C, 1, 1));
  assert.deepEqual(stats, snapshot, '修改返回行不应影响 stats');
  assert.deepEqual(statsRows(stats, [TYPE_A, TYPE_B]), [
    statRow(TYPE_A, 2, 1),
    statRow(TYPE_B, 1, 1),
  ]);
});

// ---------------------------------------------------------------------------
// 8. formatPercent：正确率转百分比字符串
// ---------------------------------------------------------------------------

test('formatPercent: 0 / 0.5 / 0.678 / 1 的百分比字符串', () => {
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(0.5), '50%');
  assert.equal(formatPercent(0.678), '68%', '0.678 应四舍五入为 68%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatPercent(0.234), '23%');
  assert.equal(formatPercent(0.999), '100%');
  assert.equal(formatPercent(0.001), '0%');
  assert.equal(formatPercent(0.755), '76%');
  for (const rate of [0, 0.5, 0.678, 1]) {
    assert.equal(typeof formatPercent(rate), 'string');
  }
});

test('formatPercent: 非数字与非法值返回 0%', () => {
  const invalidRates = [
    undefined,
    null,
    '0.5',
    '50%',
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    {},
    [],
    () => {},
    0n,
  ];
  for (const rate of invalidRates) {
    assert.equal(
      formatPercent(rate),
      '0%',
      `rate=${String(rate)}（typeof ${typeof rate}）非法时应返回 0%`,
    );
  }
});

test('formatPercent: 负数夹到 0%、超过 1 夹到 100%', () => {
  for (const rate of [-0.001, -0.5, -1, -100]) {
    assert.equal(formatPercent(rate), '0%', `rate=${rate} 应夹到 0%`);
  }
  for (const rate of [1.001, 1.2, 2, 100]) {
    assert.equal(formatPercent(rate), '100%', `rate=${rate} 应夹到 100%`);
  }
});

// ---------------------------------------------------------------------------
// 9. 不可变性：所有 API 均不修改入参
// ---------------------------------------------------------------------------

test('不可变性: 所有 API 调用后 state/bank/stats/raw/exam 均不被修改', () => {
  const stats = {
    total: 3,
    correct: 2,
    wrong: 1,
    rate: 2 / 3,
    exams: 1,
    byType: {
      [TYPE_A]: entry(2, 1),
      [TYPE_C]: entry(1, 1),
    },
  };
  const statsSnapshot = structuredClone(stats);

  const state = {
    currentId: '2014-1',
    step: 9,
    q: {
      '2014-1': { seen: 2, wrong: 0, box: 2, lastStep: 8, due: 1760000000000 },
      '2014-3': { seen: 1, wrong: 1, box: 0, lastStep: 9, due: 0 },
    },
    log: [{ id: '2014-1', ok: true }],
  };
  const stateSnapshot = structuredClone(state);

  const bankBefore = bankSnapshot();

  const raw = {
    total: 4,
    correct: 3,
    wrong: 1,
    rate: 0.75,
    exams: 2,
    byType: {
      [TYPE_A]: entry(2, 1),
      [TYPE_B]: entry(2, 2),
    },
  };
  const rawSnapshot = structuredClone(raw);

  const exam = {
    submitted: true,
    ids: ['2014-1', '2014-2', '2014-3', '2014-4'],
    answers: [1, 0, 2, 3],
  };
  const examSnapshot = structuredClone(exam);

  const unsubmitted = {
    submitted: false,
    ids: ['2014-1'],
    answers: [1],
  };
  const unsubmittedSnapshot = structuredClone(unsubmitted);

  const practice = practiceStats(state, BANK);
  const attempted = addAttempt(stats, TYPE_B, true);
  const examAdded = addExamResult(stats, exam, BANK);
  const examUnchanged = addExamResult(stats, unsubmitted, BANK);
  const merged = mergeStats(stats, practice);
  const normalized = normalizeMockStats(raw, TYPES);
  const rows = statsRows(stats, TYPES);
  const empty = emptyStats();
  formatPercent(stats.rate);
  formatPercent(1);
  formatPercent(-1);

  assert.deepEqual(stats, statsSnapshot, 'stats 不应被修改');
  assert.deepEqual(state, stateSnapshot, 'state 不应被修改');
  assert.deepEqual(BANK, bankBefore, 'BANK 不应被修改');
  assert.deepEqual(raw, rawSnapshot, 'raw 不应被修改');
  assert.deepEqual(exam, examSnapshot, 'exam 不应被修改');
  assert.deepEqual(unsubmitted, unsubmittedSnapshot, '未交卷 exam 不应被修改');

  assert.notEqual(practice, state);
  assert.notEqual(attempted, stats);
  assert.notEqual(examAdded, stats);
  assert.equal(examUnchanged, stats, '未交卷必须返回原 stats 引用（不写回）');
  assert.notEqual(merged, stats);
  assert.notEqual(merged, practice);
  assert.notEqual(normalized, raw);
  assert.notEqual(rows, stats.byType);
  assert.notEqual(empty, stats);
  assert.equal(typeof formatPercent(stats.rate), 'string');
});

test('不可变性: 返回新对象，嵌套 byType 也不复用入参引用', () => {
  const stats = {
    total: 2,
    correct: 1,
    wrong: 1,
    rate: 0.5,
    exams: 1,
    byType: { [TYPE_A]: entry(2, 1) },
  };
  const state = { q: { '2014-1': { seen: 1, wrong: 0 } } };

  const attempted = addAttempt(stats, TYPE_A, true);
  const practice = practiceStats(state, BANK);
  const merged = mergeStats(stats, practice);
  const normalized = normalizeMockStats(stats, TYPES);
  const rows = statsRows(stats, [TYPE_A]);
  const empty1 = emptyStats();
  const empty2 = emptyStats();

  assert.notEqual(attempted, stats);
  assert.notEqual(attempted.byType, stats.byType);
  assert.notEqual(attempted.byType[TYPE_A], stats.byType[TYPE_A]);

  assert.notEqual(practice, state);
  assert.notEqual(practice.byType[TYPE_A], state.q['2014-1']);

  assert.notEqual(merged, stats);
  assert.notEqual(merged.byType, stats.byType);
  assert.notEqual(merged.byType[TYPE_A], stats.byType[TYPE_A]);

  assert.notEqual(normalized, stats);
  assert.notEqual(normalized.byType, stats.byType);
  assert.notEqual(normalized.byType[TYPE_A], stats.byType[TYPE_A]);

  assert.notEqual(rows, stats.byType);
  assert.notEqual(rows[0], stats.byType[TYPE_A]);
  assert.notEqual(empty1, empty2);
  assert.notEqual(empty1.byType, empty2.byType);
});
