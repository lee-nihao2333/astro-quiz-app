// qa/exam.test.mjs
// 全真模拟模块（src/exam.js）单元测试：EXAM_STORAGE_KEY / buildPapers / createExam /
// normalizeExam / selectAnswer / moveTo / answeredCount / isComplete / submit / score / review。
// 运行方式：node qa/exam.test.mjs
// 失败时 node:test 会把退出码置为非 0。
//
// 说明：
// - 使用自造的两年题库（2014 年 5 题、2020 年 4 题），不依赖 data/ 或 www/；
// - 时间一律由测试传入固定 now，不读取系统时钟，可重复；
// - src/exam.js 是纯函数模块，测试末尾会临时屏蔽 DOM / 存储 / Date / Math.random，
//   验证整个 API 在没有任何环境依赖时仍可工作。

import test from 'node:test';
import assertBase from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAM_PATH = path.resolve(HERE, '..', 'src', 'exam.js');

let exam;
try {
  exam = require(EXAM_PATH);
} catch (err) {
  console.error(`[fatal] 无法加载 ${EXAM_PATH}: ${err && err.message}`);
  process.exit(1);
}

const {
  EXAM_STORAGE_KEY,
  buildPapers,
  createExam,
  normalizeExam,
  selectAnswer,
  moveTo,
  answeredCount,
  isComplete,
  submit,
  score,
  review,
} = exam;

// 载入自检：缺少导出时给出清晰错误，而不是在测试里等到 undefined is not a function。
for (const [name, value] of [
  ['buildPapers', buildPapers],
  ['createExam', createExam],
  ['normalizeExam', normalizeExam],
  ['selectAnswer', selectAnswer],
  ['moveTo', moveTo],
  ['answeredCount', answeredCount],
  ['isComplete', isComplete],
  ['submit', submit],
  ['score', score],
  ['review', review],
]) {
  if (typeof value !== 'function') {
    console.error(`[fatal] src/exam.js 的 ${name} 必须是函数`);
    process.exit(1);
  }
}
if (typeof EXAM_STORAGE_KEY !== 'string') {
  console.error('[fatal] src/exam.js 的 EXAM_STORAGE_KEY 必须是字符串');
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
// 测试基础设施：固定时间与自造题库
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 4, 20, 9, 30, 0, 0);
const SUBMIT_NOW = NOW + 60_000;

/**
 * 造一道题：options 使用带 id 的唯一文本，便于断言 review 的 choiceText/answerText。
 * exam.js 只使用 id / options / answer，其余字段用于验证题库不被修改。
 */
function makeItem(id, answer) {
  return {
    id,
    q: `${id} 的题干`,
    options: [`${id}-A`, `${id}-B`, `${id}-C`, `${id}-D`],
    answer,
    type: '天象与时间历法',
    ai: false,
    explain: `${id} 的解析`,
  };
}

// 故意打乱输入顺序：2014-10 排在 2014-2 前面，用来验证按题号数字排序。
const BANK = [
  makeItem('2014-2', 0),
  makeItem('2020-3', 2),
  makeItem('2014-10', 1),
  makeItem('2014-1', 1),
  makeItem('2020-1', 0),
  makeItem('2014-4', 3),
  makeItem('2020-4', 1),
  makeItem('2020-2', 3),
  makeItem('2014-3', 2),
];

const BANK_BY_ID = new Map(BANK.map((item) => [item.id, item]));
const BANK_ID_ORDER = BANK.map((item) => item.id);

const IDS_2014 = ['2014-1', '2014-2', '2014-3', '2014-4', '2014-10'];
const IDS_2020 = ['2020-1', '2020-2', '2020-3', '2020-4'];
const CORRECT_2014 = IDS_2014.map((id) => BANK_BY_ID.get(id).answer);
const CORRECT_2020 = IDS_2020.map((id) => BANK_BY_ID.get(id).answer);

/** 对给定年份 createExam，并断言成功。 */
function examOf(year = '2014', now = NOW) {
  const state = createExam(BANK, year, now);
  assert.ok(state, `createExam(BANK, ${year}) 不应返回 null`);
  return state;
}

/** 按 choices 依次作答；null 表示保持未答。 */
function withAnswers(year, choices) {
  let state = examOf(year);
  for (let i = 0; i < choices.length; i += 1) {
    state = selectAnswer(state, i, choices[i]);
  }
  return state;
}

// ---------------------------------------------------------------------------
// 1. 常量与导出
// ---------------------------------------------------------------------------

test('常量与导出: EXAM_STORAGE_KEY 为 astroQuizExam.v1，API 均为函数', () => {
  assert.equal(EXAM_STORAGE_KEY, 'astroQuizExam.v1', '存储 key 必须与 app 约定一致');
  assert.equal(typeof EXAM_STORAGE_KEY, 'string');
  for (const name of [
    'buildPapers',
    'createExam',
    'normalizeExam',
    'selectAnswer',
    'moveTo',
    'answeredCount',
    'isComplete',
    'submit',
    'score',
    'review',
  ]) {
    assert.equal(typeof exam[name], 'function', `${name} 必须导出为函数`);
  }
});

// ---------------------------------------------------------------------------
// 2. buildPapers
// ---------------------------------------------------------------------------

test('buildPapers: 年份升序、题号按数字升序，total/ids 正确', () => {
  const papers = buildPapers(BANK);

  assert.equal(papers.length, 2);
  assert.deepEqual(
    papers.map((paper) => paper.year),
    ['2014', '2020'],
    '年份必须升序',
  );
  assert.deepEqual(papers[0], { year: '2014', total: 5, ids: IDS_2014 });
  assert.deepEqual(papers[1], { year: '2020', total: 4, ids: IDS_2020 });

  // 关键回归：2014-2 必须排在 2014-10 前（按数字而不是字符串排序）。
  assert.ok(
    papers[0].ids.indexOf('2014-2') < papers[0].ids.indexOf('2014-10'),
    '2014-2 应排在 2014-10 之前',
  );
  assert.deepEqual(
    papers[0].ids.map((id) => Number(id.split('-')[1])),
    [1, 2, 3, 4, 10],
    '2014 年题号必须按数字升序',
  );
  assert.deepEqual(
    papers[1].ids.map((id) => Number(id.split('-')[1])),
    [1, 2, 3, 4],
  );
});

test('buildPapers: 忽略非法 id / 非对象条目，且不修改 bank', () => {
  const invalidEntries = [
    null,
    undefined,
    {},
    { id: null },
    { id: '' },
    { id: '2014' },
    { id: '2014-' },
    { id: '14-1' },
    { id: 'abcd-1' },
    { id: '2014-1x' },
    { id: ' 2014-1' },
    '2014-5',
    42,
    true,
  ];
  const bankWithInvalid = BANK.concat(invalidEntries);
  const snapshot = structuredClone(bankWithInvalid);

  const papers = buildPapers(bankWithInvalid);
  assert.deepEqual(papers, buildPapers(BANK), '非法条目不应进入试卷');
  assert.deepEqual(bankWithInvalid, snapshot, 'buildPapers 不应修改 bank');

  // 返回的 ids 是新数组，修改它不应影响 bank。
  assert.notEqual(papers[0].ids, BANK[0].ids);
  papers[0].ids.push('2014-99');
  assert.equal(
    BANK.some((item) => item.id === '2014-99'),
    false,
    '修改返回的 ids 不应影响 bank',
  );
  assert.deepEqual(bankWithInvalid, snapshot);
});

test('buildPapers: 空题库 / 非数组 / 全是非法条目返回 []', () => {
  assert.deepEqual(buildPapers([]), []);
  assert.deepEqual(buildPapers(null), []);
  assert.deepEqual(buildPapers(undefined), []);
  assert.deepEqual(buildPapers('not-a-bank'), []);
  assert.deepEqual(buildPapers([null, undefined, {}, { id: 'bad' }, 42]), []);
});

// ---------------------------------------------------------------------------
// 3. createExam
// ---------------------------------------------------------------------------

test('createExam: 生成全 null answers、index=0、submitted=false、startedAt=now', () => {
  const state = createExam(BANK, '2014', NOW);

  assert.deepEqual(state, {
    version: 1,
    year: '2014',
    ids: IDS_2014,
    answers: [null, null, null, null, null],
    index: 0,
    submitted: false,
    submittedAt: null,
    startedAt: NOW,
  });
  assert.ok(
    state.answers.every((answer) => answer === null),
    '新模拟的每道题答案都必须是 null',
  );
  assert.equal(state.index, 0);
  assert.equal(state.submitted, false);
  assert.equal(state.submittedAt, null);
  assert.equal(state.startedAt, NOW, 'startedAt 必须等于传入的 now');
});

test('createExam: 每次返回独立对象/数组，修改返回值不影响题库或其它模拟', () => {
  const a = examOf('2020');
  const b = examOf('2020');
  assert.notEqual(a, b, '两次 createExam 不应复用同一对象');
  assert.notEqual(a.answers, b.answers, 'answers 必须是新数组');
  assert.notEqual(a.ids, b.ids, 'ids 必须是新数组');
  assert.deepEqual(a.ids, IDS_2020);
  assert.deepEqual(b.ids, IDS_2020);

  a.answers[0] = 3;
  a.ids[0] = '2020-99';
  assert.equal(b.answers[0], null, '修改一次模拟不应影响另一次');
  assert.equal(b.ids[0], '2020-1');
  assert.deepEqual(BANK.map((item) => item.id), BANK_ID_ORDER, '题库不应被修改');
});

test('createExam: 年份不存在或非法返回 null', () => {
  const invalidYears = [
    '2013',
    '2015',
    '2014-1',
    '02014',
    '',
    'abc',
    ' 2014',
    '2014 ',
    null,
    undefined,
    2013,
    2015,
    NaN,
    {},
    [],
  ];
  for (const year of invalidYears) {
    assert.equal(
      createExam(BANK, year, NOW),
      null,
      `year=${String(year)}（typeof ${typeof year}）时应返回 null`,
    );
  }
});

test('createExam: now 非法时 startedAt=null（不抛错）', () => {
  for (const now of [NaN, Infinity, -Infinity, undefined, null, '2026-05-20', true, {}, []]) {
    const state = createExam(BANK, '2014', now);
    assert.ok(state, `now=${String(now)} 时仍应生成状态`);
    assert.equal(state.startedAt, null, `now=${String(now)} 非法时 startedAt 应为 null`);
  }
  // 0 是合法的有限数字时间戳，应原样保留。
  assert.equal(createExam(BANK, '2014', 0).startedAt, 0);
});

// ---------------------------------------------------------------------------
// 4. normalizeExam
// ---------------------------------------------------------------------------

test('normalizeExam: 合法状态值相等且返回新对象，不修改入参', () => {
  const state = withAnswers('2014', [1, null, 2, null, null]);
  const snapshot = structuredClone(state);

  const normalized = normalizeExam(state, BANK);
  assert.ok(normalized, '合法状态不应返回 null');
  assert.deepEqual(normalized, snapshot, '归一化后值必须与原状态相等');
  assert.notEqual(normalized, state, '应返回新对象');
  assert.notEqual(normalized.ids, state.ids, 'ids 应是新数组');
  assert.notEqual(normalized.answers, state.answers, 'answers 应是新数组');
  assert.deepEqual(state, snapshot, '不应修改入参');
});

test('normalizeExam: 已交卷的合法状态同样等值返回新对象', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const submitted = submit(complete, SUBMIT_NOW).state;
  const snapshot = structuredClone(submitted);

  const normalized = normalizeExam(submitted, BANK);
  assert.ok(normalized);
  assert.deepEqual(normalized, snapshot);
  assert.equal(normalized.submitted, true);
  assert.equal(normalized.submittedAt, SUBMIT_NOW);
  assert.notEqual(normalized, submitted);
  assert.notEqual(normalized.answers, submitted.answers);
  assert.deepEqual(submitted, snapshot, '不应修改入参');
});

test('normalizeExam: 非对象或 year 非法 / 题库中不存在 → null', () => {
  for (const state of [null, undefined, [], 'astro', 42, true, () => {}]) {
    assert.equal(
      normalizeExam(state, BANK),
      null,
      `状态 ${String(state)}（typeof ${typeof state}）应返回 null`,
    );
  }

  const base = examOf('2014');
  const invalidYears = ['2013', '2015', '2014-1', '02014', 'abcd', '', null, undefined, 2014, {}, []];
  for (const year of invalidYears) {
    const state = Object.assign({}, base, { year });
    const snapshot = structuredClone(state);
    assert.equal(
      normalizeExam(state, BANK),
      null,
      `year=${String(year)}（typeof ${typeof year}）应返回 null`,
    );
    assert.deepEqual(state, snapshot, '校验失败时也不应修改入参');
  }

  // 题库里找不到该年份 / 题库非法
  assert.equal(normalizeExam(base, []), null, '空题库应返回 null');
  assert.equal(normalizeExam(base, null), null, '题库非数组应返回 null');
  assert.equal(normalizeExam(base, BANK.slice(1)), null, '缺少对应年份的题库应返回 null');
});

test('normalizeExam: ids 缺失 / 顺序错误 / 长度或内容不符 → null', () => {
  const base = examOf('2014');
  const cases = [
    ['ids 非数组', { ids: null }],
    ['ids 是字符串', { ids: IDS_2014.join(',') }],
    ['ids 长度少一', { ids: IDS_2014.slice(0, 4) }],
    ['ids 长度多一', { ids: IDS_2014.concat('2014-99') }],
    ['ids 顺序颠倒', { ids: IDS_2014.slice().reverse() }],
    ['ids 交换前两位', { ids: ['2014-2', '2014-1', '2014-3', '2014-4', '2014-10'] }],
    ['ids 内容错误', { ids: ['2014-1', '2014-2', '2014-3', '2014-4', '2014-99'] }],
    ['ids 是数字数组', { ids: [2014, 1, 2, 3, 4] }],
  ];

  for (const [label, patch] of cases) {
    const state = Object.assign({}, base, patch);
    const snapshot = structuredClone(state);
    assert.equal(normalizeExam(state, BANK), null, `${label}：应返回 null`);
    assert.deepEqual(state, snapshot, `${label}：不应修改入参`);
  }
});

test('normalizeExam: answers 越界 / 类型非法 / 长度不符 → null，null 合法', () => {
  const base = examOf('2014');
  const invalidAnswers = [
    ['-1', [-1, 0, 0, 0, 0]],
    ['4', [4, 0, 0, 0, 0]],
    ['数字字符串', ['1', 0, 0, 0, 0]],
    ['小数', [1.5, 0, 0, 0, 0]],
    ['NaN', [NaN, 0, 0, 0, 0]],
    ['Infinity', [Infinity, 0, 0, 0, 0]],
    ['boolean', [true, 0, 0, 0, 0]],
    ['对象', [{}, 0, 0, 0, 0]],
    ['undefined', [undefined, 0, 0, 0, 0]],
    ['长度少一', [1, 0, 0, 0]],
    ['长度多一', [1, 0, 0, 0, 0, 0]],
    ['非数组字符串', '1,0,0,0,0'],
    ['非数组 null', null],
  ];

  for (const [label, answers] of invalidAnswers) {
    const state = Object.assign({}, base, { answers });
    const snapshot = structuredClone(state);
    assert.equal(normalizeExam(state, BANK), null, `answers=${label} 时应返回 null`);
    assert.deepEqual(state, snapshot, `answers=${label} 时不应修改入参`);
  }

  // 全部 null 是合法状态（尚未作答）。
  const blank = Object.assign({}, base, { answers: [null, null, null, null, null] });
  assert.deepEqual(normalizeExam(blank, BANK).answers, [null, null, null, null, null]);
});

test('normalizeExam: index 越界或非整数 → null；边界 0 与 n-1 合法', () => {
  const base = examOf('2014');
  const invalidIndexes = [-1, 5, 6, 1.5, '0', null, undefined, NaN, Infinity, -Infinity, true, {}];
  for (const index of invalidIndexes) {
    const state = Object.assign({}, base, { index });
    const snapshot = structuredClone(state);
    assert.equal(
      normalizeExam(state, BANK),
      null,
      `index=${String(index)}（typeof ${typeof index}）应返回 null`,
    );
    assert.deepEqual(state, snapshot, 'index 非法时不应修改入参');
  }

  for (const index of [0, 4]) {
    const state = Object.assign({}, base, { index });
    const normalized = normalizeExam(state, BANK);
    assert.ok(normalized, `index=${index} 是合法边界`);
    assert.equal(normalized.index, index);
  }
});

test('normalizeExam: submitted 与 submittedAt 不一致 → null', () => {
  const base = examOf('2014');
  const cases = [
    ['未交卷却有 submittedAt', { submitted: false, submittedAt: NOW }],
    ['未交卷却有 submittedAt=0', { submitted: false, submittedAt: 0 }],
    ['已交卷但 submittedAt=null', { submitted: true, submittedAt: null }],
    ['已交卷但 submittedAt=NaN', { submitted: true, submittedAt: NaN }],
    ['已交卷但 submittedAt=Infinity', { submitted: true, submittedAt: Infinity }],
    ['已交卷但 submittedAt 是字符串', { submitted: true, submittedAt: '2026-05-20' }],
    ['已交卷但 submittedAt=undefined', { submitted: true, submittedAt: undefined }],
    ['已交卷但 submittedAt 是 boolean', { submitted: true, submittedAt: true }],
    ['submitted=0', { submitted: 0 }],
    ['submitted=1', { submitted: 1 }],
    ['submitted 是字符串', { submitted: 'false' }],
    ['submitted=null', { submitted: null }],
    ['submitted=undefined', { submitted: undefined }],
  ];

  for (const [label, patch] of cases) {
    const state = Object.assign({}, base, patch);
    const snapshot = structuredClone(state);
    assert.equal(normalizeExam(state, BANK), null, `${label}：应返回 null`);
    assert.deepEqual(state, snapshot, `${label}：不应修改入参`);
  }

  // 合法组合：未交卷 + null；已交卷 + 任意有限时间戳（含 0）。
  const unsubmitted = Object.assign({}, base, { submitted: false, submittedAt: null });
  assert.equal(normalizeExam(unsubmitted, BANK).submittedAt, null);
  const submittedAtZero = Object.assign({}, base, { submitted: true, submittedAt: 0 });
  assert.equal(normalizeExam(submittedAtZero, BANK).submittedAt, 0);
});

test('normalizeExam: startedAt 非法 → null，合法有限数字或 null 保留', () => {
  const base = examOf('2014');
  const invalidStartedAts = [
    '2026-05-20',
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    {},
    [],
    undefined,
  ];
  for (const startedAt of invalidStartedAts) {
    const state = Object.assign({}, base, { startedAt });
    const snapshot = structuredClone(state);
    assert.equal(
      normalizeExam(state, BANK),
      null,
      `startedAt=${String(startedAt)}（typeof ${typeof startedAt}）应返回 null`,
    );
    assert.deepEqual(state, snapshot, 'startedAt 非法时不应修改入参');
  }

  // 属性缺失同样按非法处理（当前实现要求显式写 null 或有限数字）。
  const missing = Object.assign({}, base);
  delete missing.startedAt;
  assert.equal(normalizeExam(missing, BANK), null, '缺少 startedAt 应返回 null');

  for (const startedAt of [null, 0, 1.5, -100, NOW]) {
    const state = Object.assign({}, base, { startedAt });
    const normalized = normalizeExam(state, BANK);
    assert.ok(normalized, `startedAt=${startedAt} 应合法`);
    assert.equal(normalized.startedAt, startedAt, `startedAt=${startedAt} 应原样保留`);
  }
});

// ---------------------------------------------------------------------------
// 5. selectAnswer / answeredCount
// ---------------------------------------------------------------------------

test('selectAnswer: 设置答案返回新状态且不修改入参', () => {
  const state = examOf('2014');
  const snapshot = structuredClone(state);

  const next = selectAnswer(state, 2, 3);
  assert.deepEqual(next.answers, [null, null, 3, null, null]);
  assert.equal(next.answers[2], 3);
  assert.equal(next.index, 0, '选择答案不应改变当前题号');
  assert.equal(next.submitted, false);
  assert.equal(next.submittedAt, null);
  assert.equal(next.startedAt, NOW);
  assert.deepEqual(next.ids, IDS_2014);
  assert.notEqual(next, state, '应返回新对象');
  assert.notEqual(next.answers, state.answers, 'answers 应是新数组');
  assert.deepEqual(state, snapshot, '不应修改入参');
});

test('selectAnswer: 重复选择不改变，覆盖与 null 清空正确', () => {
  const first = selectAnswer(examOf('2014'), 0, 2);
  const same = selectAnswer(first, 0, 2);
  assert.deepEqual(same, first, '重复选择同一答案不应改变状态');
  assert.equal(same, first, '无变化时可直接返回原状态');
  assert.equal(first.answers[0], 2);

  const changed = selectAnswer(first, 0, 3);
  assert.equal(changed.answers[0], 3, '再次选择应覆盖旧答案');
  assert.equal(first.answers[0], 2, '覆盖不应修改旧状态');
  assert.notEqual(changed, first);

  const cleared = selectAnswer(changed, 0, null);
  assert.equal(cleared.answers[0], null, 'choice=null 应清空答案');
  assert.equal(changed.answers[0], 3, '清空不应修改旧状态');
  assert.equal(answeredCount(cleared), 0);
});

test('selectAnswer: 越界 index / 非法 choice / 非法状态不改变', () => {
  const state = withAnswers('2014', [1, null, 2, null, null]);
  const snapshot = structuredClone(state);

  const invalidIndexes = [-1, 5, 6, 1.5, '0', null, undefined, NaN, Infinity, true, {}];
  for (const index of invalidIndexes) {
    assert.equal(
      selectAnswer(state, index, 0),
      state,
      `index=${String(index)}（typeof ${typeof index}）时不应改变状态`,
    );
  }

  const invalidChoices = [-1, 4, 5, '1', 'A', 1.5, NaN, Infinity, undefined, true, false, {}, []];
  for (const choice of invalidChoices) {
    assert.equal(
      selectAnswer(state, 0, choice),
      state,
      `choice=${String(choice)}（typeof ${typeof choice}）非法时不应改变状态`,
    );
  }

  for (const bad of [null, undefined, {}, { answers: null }, { answers: 'x' }]) {
    assert.equal(selectAnswer(bad, 0, 0), bad, `非法状态 ${String(bad)} 应原样返回`);
  }

  assert.deepEqual(state, snapshot, '不应修改合法入参');
});

test('selectAnswer: 已交卷后选择答案无效', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const submitted = submit(complete, SUBMIT_NOW).state;
  const snapshot = structuredClone(submitted);

  const next = selectAnswer(submitted, 0, 0);
  assert.equal(next, submitted, '已交卷时应原样返回');
  assert.deepEqual(next.answers, snapshot.answers);
  assert.equal(next.submitted, true);
  assert.equal(next.submittedAt, SUBMIT_NOW);
  assert.deepEqual(submitted, snapshot, '不应修改已交卷状态');
});

test('answeredCount: 只统计非 null 答案，重复/覆盖/清空后正确', () => {
  let state = examOf('2014');
  assert.equal(answeredCount(state), 0);

  state = selectAnswer(state, 0, 1);
  state = selectAnswer(state, 2, 3);
  assert.equal(answeredCount(state), 2);

  state = selectAnswer(state, 0, 1); // 重复选择
  assert.equal(answeredCount(state), 2);
  state = selectAnswer(state, 0, 2); // 覆盖
  assert.equal(answeredCount(state), 2);

  state = selectAnswer(state, 0, null); // 清空
  assert.equal(answeredCount(state), 1);

  state = selectAnswer(state, 0, 1);
  state = selectAnswer(state, 1, 0);
  state = selectAnswer(state, 3, 3);
  state = selectAnswer(state, 4, 1);
  assert.equal(answeredCount(state), 5);

  for (const bad of [null, undefined, {}, { answers: null }, { answers: 'x' }]) {
    assert.equal(answeredCount(bad), 0, `非法状态 ${String(bad)} 应返回 0`);
  }
});

// ---------------------------------------------------------------------------
// 6. moveTo
// ---------------------------------------------------------------------------

test('moveTo: 切换到有效下标并夹到 [0, n-1]，不修改入参', () => {
  const state = examOf('2014');
  const snapshot = structuredClone(state);

  const moved = moveTo(state, 3);
  assert.equal(moved.index, 3);
  assert.notEqual(moved, state, '切换题号应返回新对象');
  assert.deepEqual(moved.ids, state.ids);
  assert.deepEqual(moved.answers, state.answers);
  assert.equal(moved.submitted, false);
  assert.equal(moved.startedAt, NOW);
  assert.equal(state.index, 0, '不应修改入参');

  assert.equal(moveTo(state, -5).index, 0, '负下标应夹到 0');
  assert.equal(moveTo(state, 99).index, 4, '超界下标应夹到 n-1');

  const middle = moveTo(state, 2);
  assert.equal(middle.index, 2);
  assert.equal(moveTo(middle, -1).index, 0);
  assert.equal(moveTo(middle, 99).index, 4);
  assert.equal(moveTo(middle, 4).index, 4);
  assert.equal(moveTo(middle, 0).index, 0);

  assert.deepEqual(state, snapshot, '所有 moveTo 调用后入参应保持不变');
});

test('moveTo: 非法 index / 非法状态返回原状态', () => {
  const state = moveTo(examOf('2014'), 2);
  const snapshot = structuredClone(state);

  const invalidIndexes = [1.5, '2', null, undefined, NaN, Infinity, -Infinity, true, {}];
  for (const index of invalidIndexes) {
    assert.equal(
      moveTo(state, index),
      state,
      `index=${String(index)}（typeof ${typeof index}）非法时应返回原状态`,
    );
  }
  assert.equal(moveTo(state, 2), state, '下标未变化时可直接返回原状态');

  for (const bad of [null, undefined, {}, { ids: null }, { ids: [] }, { ids: 'x' }]) {
    assert.equal(moveTo(bad, 0), bad, `非法状态 ${String(bad)} 应原样返回`);
  }

  assert.deepEqual(state, snapshot, '不应修改入参');
});

// ---------------------------------------------------------------------------
// 7. isComplete / submit
// ---------------------------------------------------------------------------

test('isComplete: 全部答案非 null 才为 true', () => {
  let state = examOf('2014');
  assert.equal(isComplete(state), false, '全新模拟未答完');

  state = selectAnswer(state, 0, 1);
  state = selectAnswer(state, 1, 0);
  state = selectAnswer(state, 2, 2);
  state = selectAnswer(state, 3, 3);
  assert.equal(isComplete(state), false, '还剩最后一题未答');

  state = selectAnswer(state, 4, 1);
  assert.equal(isComplete(state), true, '全部非 null 才为 true');

  const cleared = selectAnswer(state, 3, null);
  assert.equal(isComplete(cleared), false, '清空一题后应变为 false');
  assert.equal(isComplete(state), true, '清空不应影响旧状态');

  for (const bad of [null, undefined, {}, { answers: null }, { answers: 'x' }]) {
    assert.equal(isComplete(bad), false, `非法状态 ${String(bad)} 应返回 false`);
  }
});

test('submit: 未答完返回 submittedNow=false 且状态不变', () => {
  const fresh = examOf('2014');
  const freshSnapshot = structuredClone(fresh);
  const freshResult = submit(fresh, SUBMIT_NOW);
  assert.equal(freshResult.submittedNow, false);
  assert.equal(freshResult.state, fresh);
  assert.deepEqual(freshResult.state, freshSnapshot);
  assert.equal(freshResult.state.submitted, false);
  assert.equal(freshResult.state.submittedAt, null);

  const partial = withAnswers('2014', [1, 0, 2, null, null]);
  const partialSnapshot = structuredClone(partial);
  const partialResult = submit(partial, SUBMIT_NOW);
  assert.equal(partialResult.submittedNow, false, '未答完不应交卷');
  assert.deepEqual(partialResult.state, partialSnapshot);
  assert.deepEqual(partial, partialSnapshot, '不应修改入参');

  const none = submit(null, SUBMIT_NOW);
  assert.equal(none.submittedNow, false);
  assert.equal(none.state, null);
});

test('submit: 全部答完后 now 非法抛 TypeError，状态不变', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const snapshot = structuredClone(complete);

  const invalidNows = [
    NaN,
    Infinity,
    -Infinity,
    undefined,
    null,
    '123',
    '2026-05-20',
    true,
    false,
    {},
    [],
    () => {},
  ];
  for (const now of invalidNows) {
    assert.throws(
      () => submit(complete, now),
      TypeError,
      `now=${String(now)}（typeof ${typeof now}）时应抛 TypeError`,
    );
  }
  assert.deepEqual(complete, snapshot, '抛错后入参不应被修改');
});

test('submit: 全部答完后提交成功，submitted/submittedAt/submittedNow 正确', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const snapshot = structuredClone(complete);

  const result = submit(complete, SUBMIT_NOW);
  assert.equal(result.submittedNow, true);
  assert.notEqual(result.state, complete, '交卷应返回新状态');
  assert.equal(result.state.submitted, true);
  assert.equal(result.state.submittedAt, SUBMIT_NOW, 'submittedAt 必须等于传入 now');
  assert.deepEqual(result.state.ids, complete.ids);
  assert.deepEqual(result.state.answers, complete.answers);
  assert.equal(result.state.index, complete.index);
  assert.equal(result.state.startedAt, NOW);
  assert.ok(isComplete(result.state), '交卷后的状态仍是全答状态');
  assert.deepEqual(complete, snapshot, '不应修改入参');
});

test('submit: 已交卷不重复提交，submittedAt 保持首次时间', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const first = submit(complete, SUBMIT_NOW);
  assert.equal(first.submittedNow, true);

  const second = submit(first.state, SUBMIT_NOW + 1000);
  assert.equal(second.submittedNow, false, '重复交卷不应再次标记');
  assert.equal(second.state, first.state);
  assert.equal(second.state.submitted, true);
  assert.equal(second.state.submittedAt, SUBMIT_NOW, 'submittedAt 必须保持首次时间');
});

// ---------------------------------------------------------------------------
// 8. score
// ---------------------------------------------------------------------------

test('score: 正确 / 错误 / 未答计数、rate 与 year 正确', () => {
  // 2014-1 对、2014-2 对、2014-3 错、2014-4 对、2014-10 未答。
  const state = withAnswers('2014', [1, 0, 3, 3, null]);
  const snapshot = structuredClone(state);

  const result = score(state, BANK);
  assert.deepEqual(result, {
    year: '2014',
    total: 5,
    answered: 4,
    correct: 3,
    wrong: 1,
    unanswered: 1,
    rate: 3 / 5,
  });
  assert.equal(result.year, state.year);
  assert.deepEqual(state, snapshot, '不应修改入参');
});

test('score: 全对 rate=1、全错 rate=0、全未答 rate=0', () => {
  const allCorrect = score(withAnswers('2014', CORRECT_2014), BANK);
  assert.equal(allCorrect.correct, 5);
  assert.equal(allCorrect.wrong, 0);
  assert.equal(allCorrect.unanswered, 0);
  assert.equal(allCorrect.answered, 5);
  assert.equal(allCorrect.rate, 1);

  const wrongChoices = IDS_2014.map((id) => (BANK_BY_ID.get(id).answer + 1) % 4);
  const allWrong = score(withAnswers('2014', wrongChoices), BANK);
  assert.equal(allWrong.correct, 0);
  assert.equal(allWrong.wrong, 5);
  assert.equal(allWrong.unanswered, 0);
  assert.equal(allWrong.answered, 5);
  assert.equal(allWrong.rate, 0);

  const allUnanswered = score(examOf('2014'), BANK);
  assert.deepEqual(allUnanswered, {
    year: '2014',
    total: 5,
    answered: 0,
    correct: 0,
    wrong: 0,
    unanswered: 5,
    rate: 0,
  });

  const year2020 = score(withAnswers('2020', CORRECT_2020), BANK);
  assert.equal(year2020.year, '2020');
  assert.equal(year2020.total, 4);
  assert.equal(year2020.rate, 1);
});

// ---------------------------------------------------------------------------
// 9. review
// ---------------------------------------------------------------------------

test('review: 行数 / 顺序 / choiceText / answerText / ok 正确，未答 choiceText=null', () => {
  // 2014-1 对、2014-2 对、2014-3 未答、2014-4 对、2014-10 错。
  const state = withAnswers('2014', [1, 0, null, 3, 2]);
  const snapshot = structuredClone(state);
  const bankSnapshot = structuredClone(BANK);

  const rows = review(state, BANK);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((row) => row.id), IDS_2014);
  assert.deepEqual(rows.map((row) => row.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(rows.map((row) => row.choice), [1, 0, null, 3, 2]);
  assert.deepEqual(rows.map((row) => row.ok), [true, true, false, true, false]);

  const item0 = BANK_BY_ID.get('2014-1');
  assert.equal(rows[0].item, item0, 'item 应直接引用 bank 中的题目对象');
  assert.equal(rows[0].choiceText, item0.options[1]);
  assert.equal(rows[0].answerText, item0.options[1]);

  const item1 = BANK_BY_ID.get('2014-2');
  assert.equal(rows[1].choiceText, item1.options[0]);
  assert.equal(rows[1].answerText, item1.options[0]);

  // 未答题：choice/choiceText 为 null，但仍给出正确答案文本。
  const item2 = BANK_BY_ID.get('2014-3');
  assert.equal(rows[2].choice, null);
  assert.equal(rows[2].ok, false);
  assert.equal(rows[2].choiceText, null, '未答题的 choiceText 必须是 null');
  assert.equal(rows[2].answerText, item2.options[2]);

  const item3 = BANK_BY_ID.get('2014-4');
  assert.equal(rows[3].item, item3);
  assert.equal(rows[3].choiceText, item3.options[3]);
  assert.equal(rows[3].answerText, item3.options[3]);

  // 错答题：choiceText 是所选文本，answerText 是正确文本。
  const item4 = BANK_BY_ID.get('2014-10');
  assert.equal(rows[4].choiceText, item4.options[2]);
  assert.equal(rows[4].answerText, item4.options[1]);
  assert.equal(rows[4].ok, false);

  assert.deepEqual(state, snapshot, 'review 不应修改状态');
  assert.deepEqual(BANK, bankSnapshot, 'review 不应修改 bank');
});

// ---------------------------------------------------------------------------
// 10. 不可变性与纯函数（无 DOM / 存储 / 时钟依赖）
// ---------------------------------------------------------------------------

test('不可变性: 所有 API 调用后 bank 与入参状态均未被修改', () => {
  const bankSnapshot = structuredClone(BANK);
  const state = withAnswers('2014', [1, null, 2, null, null]);
  const stateSnapshot = structuredClone(state);
  const complete = withAnswers('2014', CORRECT_2014);
  const completeSnapshot = structuredClone(complete);

  buildPapers(BANK);
  createExam(BANK, '2014', NOW);
  normalizeExam(state, BANK);
  selectAnswer(state, 0, 3);
  moveTo(state, 4);
  answeredCount(state);
  isComplete(state);
  score(state, BANK);
  review(state, BANK);
  submit(complete, SUBMIT_NOW);

  assert.deepEqual(BANK, bankSnapshot, 'bank 不应被任何 API 修改');
  assert.deepEqual(state, stateSnapshot, '未交卷状态不应被修改');
  assert.deepEqual(complete, completeSnapshot, '交卷入参不应被修改');

  // 返回新状态的 API 不得返回入参引用。
  assert.notEqual(selectAnswer(state, 0, 3), state);
  assert.notEqual(moveTo(state, 3), state);
  assert.notEqual(normalizeExam(state, BANK), state);
  assert.notEqual(submit(complete, SUBMIT_NOW).state, complete);
});

test('纯函数: 不依赖 DOM / 存储 / 系统时钟 / 随机数', () => {
  const complete = withAnswers('2014', CORRECT_2014);
  const saved = new Map();
  const trappedGlobals = ['document', 'window', 'localStorage', 'sessionStorage', 'indexedDB', 'Date'];
  const realRandom = Math.random;

  for (const name of trappedGlobals) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get() {
        throw new Error(`纯函数不应访问全局 ${name}`);
      },
    });
  }
  Math.random = () => {
    throw new Error('纯函数不应使用 Math.random');
  };

  let output;
  try {
    // 在没有任何环境依赖的情况下跑一遍完整流程；任何对 Date/DOM/存储/随机的访问都会抛错。
    output = {
      papers: buildPapers(BANK),
      created: createExam(BANK, '2014', NOW),
      normalized: normalizeExam(complete, BANK),
      selected: selectAnswer(complete, 0, 0),
      moved: moveTo(complete, 4),
      answered: answeredCount(complete),
      complete: isComplete(complete),
      submitted: submit(complete, SUBMIT_NOW),
      score: score(complete, BANK),
      review: review(complete, BANK),
    };
  } finally {
    Math.random = realRandom;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }

  assert.equal(output.papers.length, 2);
  assert.equal(output.created.year, '2014');
  assert.equal(output.created.startedAt, NOW);
  assert.equal(output.normalized.year, '2014');
  assert.equal(output.selected.answers[0], 0);
  assert.equal(output.moved.index, 4);
  assert.equal(output.answered, 5);
  assert.equal(output.complete, true);
  assert.equal(output.submitted.submittedNow, true);
  assert.equal(output.submitted.state.submittedAt, SUBMIT_NOW);
  assert.equal(output.score.correct, 5);
  assert.equal(output.review.length, 5);

  // 还原后环境仍可正常使用。
  assert.equal(typeof globalThis.Date, 'function');
  assert.equal(typeof Math.random(), 'number');
});
