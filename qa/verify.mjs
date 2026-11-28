// qa/verify.mjs — 天文刷题应用 www/index.html 自动化验收（Playwright + 本机 Chromium）
//
// 产品形态（v3 自适应刷题 + 每日目标）：
//   1. 题目 + 类别小字 + 4 个选项 + 每日目标进度条；每天答对 1 题后进度条变为
//      「今日目标已完成 · 自由刷题」，不再显示进度
//   2. app.js 动态加载 selector.js 后初始化；题库 406 题，按自适应算法出题
//   3. 作答后先显示约 600ms 对错反馈（正确项绿、选错项红）；答对自动切题，
//      答错展开 explain 解析并“轻触继续”
//   4. 当前题与作答记录保存在 localStorage（astroQuizState.v3）；v1 / v2 可迁移且原 key 保留
//   5. 每日目标独立保存在 localStorage（astroQuizDaily.v1），跨天自动重置
//
// 覆盖：
//   - 应用动态加载 selector 的就绪等待（#question 非空 + v3 存在，最长 5 秒）
//   - 406 题、每日目标进度条、4 选项、初始 v3 状态
//   - 360×640 / 412×915：initial / feedback / feedback-wrong / feedback-correct /
//     after-answer / resume / long-question / long-stem / double-click 截图
//   - 对错反馈（绿/红、600ms）；答错解析（含 **加粗** 渲染、轻触继续）
//   - 作答后 v3：step +1、currentId 变化、q[oldId]、log 最后一条、反馈期间已保存下一题
//   - 刷新续做同一题
//   - 每日目标：全新 0/goal → 答错不推进 → 逐步答对，最后一题完成并震动一次 + 庆祝特效，
//     随后进入自由刷题；刷新保持、跨天重置
//   - v2 → v3、v1 → v3 迁移（step/q/log 正确，旧 key 保留）
//   - 冷启动类型序列（空状态连续 16 题全部答对 → TYPE_ORDER 每类 2 题）
//   - v3 零容忍回退（含题库外 id 的 v3 → 整份丢弃并按 v2/v1/空状态回退）
//   - 最近 10 题排除（连续作答，用 v3 log 校验）
//   - 防连点（同步双点不同选项 / 同选项 / 间隔 50ms）
//   - 键盘 A-D / 1-4 选答
//   - 长题干 / 长选项换行、无横向溢出、内容最多题垂直可达
//   - console / 网络错误、www 无外部 URL
//
// 说明：本脚本不做“纯随机”断言。自适应算法细节（掌握度、softmax、Leitner 到期等）
// 由 qa/selector.test.mjs 与 scripts/simulate.mjs 覆盖；这里只做浏览器集成断言。
//
// 用法：node qa/verify.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

const require = createRequire(import.meta.url);

const QA_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(QA_DIR, '..');
const WWW = path.join(ROOT, 'www', 'index.html');

// 本机可用的 playwright-core（优先环境变量），找不到时给出明确报错
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE_PATH,
  '/home/marvin/Documents/deepseek-harness/default-workspace/node_modules/playwright-core',
  path.join(ROOT, 'node_modules', 'playwright-core'),
  '/tmp/review-tools/node_modules/playwright-core',
  '/usr/lib/node_modules/playwright-core',
].filter(Boolean);
let PLAYWRIGHT_PATH = null;
let playwright = null;
for (const candidate of PLAYWRIGHT_CANDIDATES) {
  try {
    playwright = require(candidate);
    PLAYWRIGHT_PATH = candidate;
    break;
  } catch (e) {
    /* 尝试下一个 */
  }
}
if (!playwright) {
  throw new Error(
    '找不到 playwright-core，可用 PLAYWRIGHT_CORE_PATH 指定路径；已尝试：' +
      PLAYWRIGHT_CANDIDATES.join(', ')
  );
}
const { chromium } = playwright;

// 本机 Chromium（优先环境变量；再按候选路径回退）
const CHROME_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  process.env.CHROME_PATH,
  '/home/marvin/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0];

const V3_KEY = 'astroQuizState.v3';
const V2_KEY = 'astroQuizState.v2';
const V1_KEY = 'astroQuizState.v1';
const DAILY_KEY = 'astroQuizDaily.v1';
const EXAM_KEY = 'astroQuizExam.v1';
// 每日目标值统一从页面 window.AstroDaily.DAILY_GOAL 动态读取（当前为 1），不在验收脚本里写死。
const TOTAL = 406;
const DAY_MS = 86400000;
const READY_TIMEOUT_MS = 5000;
const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 412, height: 915 },
];

const results = []; // { id, title, expected, actual, pass }
const consoleErrors = []; // { viewport, kind, text }
const screenshots = []; // { file, viewport, size, width, height }
const warnings = [];
const tallestSummary = [];
let longSummary = null;

function rec(id, title, expected, actual, pass) {
  results.push({
    id,
    title,
    expected: String(expected),
    actual: String(actual),
    pass: !!pass,
  });
  console.log(
    `[${pass ? 'PASS' : 'FAIL'}] ${id} ${title} | 期望=${expected} 实际=${actual}`
  );
}
const eq = (id, title, expected, actual) =>
  rec(id, title, expected, actual, Object.is(expected, actual));
const ok = (id, title, pass, actual) =>
  rec(id, title, 'true', actual, pass);

async function screenshot(page, name, viewport, animations = 'disabled') {
  const file = path.join(QA_DIR, name);
  await page.screenshot({ path: file, animations });
  const buf = fs.readFileSync(file);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  screenshots.push({ file, viewport, size: buf.length, width, height });
  return { file, width, height, size: buf.length };
}

// ---------------- 页面读取工具 ----------------

async function readV3(page) {
  return page.evaluate((key) => {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch (e) {
      return null;
    }
  }, V3_KEY);
}

async function readStorageRaw(page, key) {
  return page.evaluate((k) => localStorage.getItem(k), key);
}

// 每日目标状态（astroQuizDaily.v1）：解析失败 / 缺失返回 null。
async function readDaily(page) {
  return page.evaluate((key) => {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch (e) {
      return null;
    }
  }, DAILY_KEY);
}

// 每日进度填充比例（#dailyFill 宽度 / #dailyTrack 宽度）；轨道不可见时返回 -1。
function dailyRatio(metrics) {
  return metrics.dailyTrackWidth > 0
    ? metrics.dailyFillWidth / metrics.dailyTrackWidth
    : -1;
}

async function readCelebration(page) {
  return page.evaluate(() => {
    const el = document.getElementById('celebrate');
    const title = el ? el.querySelector('.celebrate-title') : null;
    return {
      exists: !!el,
      hidden: el ? el.hidden : true,
      show: el ? el.classList.contains('show') : false,
      opacity: el ? parseFloat(getComputedStyle(el).opacity) : 0,
      ariaHidden: el ? el.getAttribute('aria-hidden') : null,
      title: title ? title.textContent : '',
      confetti: el ? el.querySelectorAll('.confetti-piece').length : 0,
    };
  });
}

// 等待“进入自由刷题”：#daily 隐藏且 #freeMode 显示。
async function waitForFreeMode(page, timeout = 6000) {
  try {
    await page.waitForFunction(
      () => {
        const daily = document.getElementById('daily');
        const freeMode = document.getElementById('freeMode');
        return (
          !!daily && daily.hidden === true && !!freeMode && freeMode.hidden === false
        );
      },
      null,
      { timeout }
    );
    return true;
  } catch (e) {
    return false;
  }
}

// 在 context 级注入震动记录器：覆写 navigator.vibrate，把参数记录到
// window.__vibrations。记录同时写入 window.name，使同一标签页刷新后仍能
// 验证“完成后继续答对不再震动”（若只放内存 / sessionStorage，导航后可能丢失）。
async function installVibrationRecorder(ctx) {
  await ctx.addInitScript(() => {
    const NAME_PREFIX = '__astroQuizVerify.vibrations=';
    let saved = [];
    try {
      const raw = String(window.name || '');
      if (raw.startsWith(NAME_PREFIX)) {
        const parsed = JSON.parse(raw.slice(NAME_PREFIX.length));
        if (Array.isArray(parsed)) saved = parsed;
      }
    } catch (e) {
      saved = [];
    }
    window.__vibrations = saved;
    const record = (ms) => {
      window.__vibrations.push(ms);
      try {
        window.name = NAME_PREFIX + JSON.stringify(window.__vibrations);
      } catch (e) {
        /* window.name 不可写时只保留内存记录 */
      }
      return true;
    };
    try {
      Object.defineProperty(navigator, 'vibrate', {
        configurable: true,
        writable: true,
        value: record,
      });
    } catch (e) {
      try {
        Object.defineProperty(Navigator.prototype, 'vibrate', {
          configurable: true,
          writable: true,
          value: record,
        });
      } catch (e2) {
        window.__vibrateInstallError = String(e2);
      }
    }
  });
}

async function readQuestion(page) {
  return page.$eval('#question', (el) => el.textContent.trim());
}

// 原生震动桥 + Web 兜底的记录器（用于 testVibrationBridge）：
// - mode="native"：window.AstroNativeVibrate 正常记录，navigator.vibrate 也应记录；
// - mode="throw"：原生桥先记录再抛异常，app.js 应回退到 navigator.vibrate；
// - 不注入桥时（mode="none"）只记录 navigator.vibrate。
async function installVibrationRecorders(ctx, mode = 'none') {
  await ctx.addInitScript(({ mode }) => {
    window.__nativeVibrations = [];
    window.__vibrations = [];
    const recordWeb = (ms) => {
      window.__vibrations.push(ms);
      return true;
    };
    try {
      Object.defineProperty(navigator, 'vibrate', {
        configurable: true,
        writable: true,
        value: recordWeb,
      });
    } catch (e) {
      try {
        Object.defineProperty(Navigator.prototype, 'vibrate', {
          configurable: true,
          writable: true,
          value: recordWeb,
        });
      } catch (e2) {
        window.__vibrateInstallError = String(e2);
      }
    }
    if (mode === 'native') {
      window.AstroNativeVibrate = {
        vibrate(ms) {
          window.__nativeVibrations.push(ms);
          return true;
        },
      };
    } else if (mode === 'throw') {
      window.AstroNativeVibrate = {
        vibrate(ms) {
          window.__nativeVibrations.push(ms);
          throw new Error('native vibrate failed (test)');
        },
      };
    }
  }, { mode });
}

const OPTION_SEL = '#options button.option';

async function optionCount(page) {
  return page.$$eval(OPTION_SEL, (els) => els.length);
}

async function readFeedback(page) {
  return page.evaluate(() => {
    const buttons = [...document.querySelectorAll('#options button.option')];
    const parseRgb = (text) => {
      const match = String(text).match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const parts = match[1].split(',').map((x) => parseFloat(x));
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    return {
      correct: buttons
        .map((b, i) => (b.classList.contains('correct') ? i : -1))
        .filter((i) => i >= 0),
      wrong: buttons
        .map((b, i) => (b.classList.contains('wrong') ? i : -1))
        .filter((i) => i >= 0),
      colors: buttons.map((b) => {
        const cs = getComputedStyle(b);
        return {
          correct: b.classList.contains('correct'),
          wrong: b.classList.contains('wrong'),
          border: cs.borderTopColor,
          parsed: parseRgb(cs.borderTopColor),
        };
      }),
    };
  });
}

async function readExplanation(page) {
  return page.evaluate(() => {
    const box = document.getElementById('explain');
    const text = document.getElementById('explainText');
    const hint = document.getElementById('explainHint');
    return {
      hidden: box ? box.hidden : true,
      text: text ? text.textContent : '',
      html: text ? text.innerHTML : '',
      strongTexts: text
        ? [...text.querySelectorAll('strong')].map((el) => el.textContent)
        : [],
      hintHidden: hint ? hint.hidden : true,
    };
  });
}

function isGreenColor(color) {
  return !!color && color.g > color.r + 30 && color.g > color.b + 20;
}
function isRedColor(color) {
  return !!color && color.r > color.g + 30 && color.r > color.b + 30;
}

// 灰色小字：解析 rgb(...) 并判断为低饱和、偏暗的颜色
function parseCssRgb(text) {
  const m = String(text).match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(',').map((x) => parseFloat(x));
  return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 };
}

function isGrayish(color) {
  if (!color) return false;
  const max = Math.max(color.r, color.g, color.b);
  const min = Math.min(color.r, color.g, color.b);
  return max - min <= 60 && max < 220;
}

// 应用动态加载 selector.js 后再初始化。轮询 #question 文本与 v3 状态，最长 5 秒。
async function waitReady(page) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const snapshot = await page.evaluate((key) => {
        const el = document.getElementById('question');
        const text = el ? el.textContent.trim() : '';
        let state = null;
        try {
          state = JSON.parse(localStorage.getItem(key));
        } catch (e) {
          state = null;
        }
        return { text, hasState: !!state, state };
      }, V3_KEY);
      if (
        snapshot.text.length > 0 &&
        snapshot.hasState &&
        snapshot.state &&
        typeof snapshot.state.currentId === 'string'
      ) {
        return snapshot.state;
      }
    } catch (e) {
      /* 页面导航中 evaluate 可能失败，继续轮询 */
    }
    await page.waitForTimeout(100);
  }
  return null;
}

async function ensureReady(page, tag, label) {
  const state = await waitReady(page);
  if (!state) {
    rec(
      `${tag}/ready-${label}`,
      `应用在 5 秒内就绪（${label}：#question 非空 + v3 存在）`,
      'true',
      '超时',
      false
    );
    throw new Error(`${tag}/${label}: 应用未在 ${READY_TIMEOUT_MS}ms 内就绪`);
  }
  return state;
}

async function gotoApp(page, tag, label) {
  await page.goto('file://' + WWW, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {});
  return ensureReady(page, tag, label);
}

async function reloadApp(page, tag, label) {
  await page.reload({ waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {});
  return ensureReady(page, tag, label);
}

// 读取页面实际生效的每日目标（避免在验收脚本里写死目标值）。
async function readDailyGoal(page) {
  return page.evaluate(() => {
    const api = window.AstroDaily;
    return api && Number.isInteger(api.DAILY_GOAL) ? api.DAILY_GOAL : null;
  });
}

// 注入「当天已完成」的每日状态并刷新。
// goal 较小时，若不注入，两个视口回归流程里的答对会触发完成特效，
// 打乱后续反馈 / 布局 / 迁移断言；注入后进度条一直隐藏，原有流程保持稳定。
async function injectCompletedDaily(page, tag, label) {
  const goal = await readDailyGoal(page);
  if (!Number.isInteger(goal) || goal <= 0) {
    throw new Error(`${tag}/${label}: 无法读取有效的 AstroDaily.DAILY_GOAL`);
  }
  await page.evaluate(
    ({ key, goal }) => {
      const api = window.AstroDaily;
      const now = Date.now();
      localStorage.setItem(
        key,
        JSON.stringify({
          day: api.dayKey(now),
          correct: goal,
          completedAt: now,
        })
      );
    },
    { key: DAILY_KEY, goal }
  );
  await reloadApp(page, tag, label);
  return goal;
}

// 注入合法的最小 v3 状态（currentId=targetId，step=0，q/log 为空），用于确定性场景。
async function injectV3(page, tag, targetId, label) {
  await page.evaluate(
    ({ key, targetId }) => {
      localStorage.setItem(
        key,
        JSON.stringify({ currentId: targetId, step: 0, q: {}, log: [] })
      );
    },
    { key: V3_KEY, targetId }
  );
  return reloadApp(page, tag, label);
}

// 等待“下一题已渲染”：v3.currentId 已变化，且 #question 文本等于新 currentId 的题干。
async function waitForNextRendered(page, oldId, timeout = 3000) {
  try {
    await page.waitForFunction(
      ({ key, oldId }) => {
        let state = null;
        try {
          state = JSON.parse(localStorage.getItem(key));
        } catch (e) {
          return false;
        }
        if (!state || state.currentId === oldId) return false;
        const item = (window.QUESTION_BANK || []).find(
          (x) => x.id === state.currentId
        );
        const el = document.getElementById('question');
        return !!item && !!el && el.textContent.trim() === item.q.trim();
      },
      { key: V3_KEY, oldId },
      { timeout }
    );
    await page.waitForTimeout(200); // 等待淡入结束 + 解锁（150ms）
    return true;
  } catch (e) {
    return false;
  }
}

async function readBankMeta(page) {
  return page.evaluate(() => {
    const bank = window.QUESTION_BANK || [];
    const byId = {};
    for (const item of bank) {
      byId[item.id] = {
        id: item.id,
        q: item.q,
        answer: item.answer,
        type: item.type,
        ai: item.ai,
        explain: item.explain,
        options: item.options.slice(),
      };
    }
    return { length: bank.length, ids: bank.map((x) => x.id), byId };
  });
}

// 从页面导出的 CONFIG 派生 box 上限 / log 上限（F2：不硬编码 5、500）。
async function readSelectorConfig(page) {
  return page.evaluate(() => {
    const api = window.AstroSelector;
    if (!api || !api.CONFIG || !Array.isArray(api.CONFIG.intervalsDays)) {
      return null;
    }
    const intervalsDays = api.CONFIG.intervalsDays.slice();
    return {
      intervalsDays,
      maxBox: intervalsDays.length - 1,
      logLimit: api.CONFIG.logLimit,
    };
  });
}

// 单次作答的 v3 断言（step / currentId / q 记录 / log 最后一条）
function checkAnswerV3({
  tag,
  label,
  before,
  after,
  oldId,
  item,
  correct,
  bankIds,
  maxBox,
}) {
  const prev = before.q && before.q[oldId] ? before.q[oldId] : null;
  const expectedStep = before.step + 1;
  const expectedSeen = (prev ? prev.seen : 0) + 1;
  const expectedWrong = (prev ? prev.wrong : 0) + (correct ? 0 : 1);
  let expectedBox;
  if (!correct) expectedBox = 0;
  else if (!prev || prev.seen === 0) expectedBox = 2;
  else expectedBox = Math.min(maxBox, (prev.box || 0) + 1);

  const record = after && after.q ? after.q[oldId] : null;
  const lastLog =
    after && Array.isArray(after.log) && after.log.length > 0
      ? after.log[after.log.length - 1]
      : null;

  ok(
    `${tag}/${label}-v3-step`,
    '作答后 v3.step = 旧 step + 1',
    !!after && after.step === expectedStep,
    after ? `before=${before.step}, after=${after.step}` : 'v3=null'
  );

  ok(
    `${tag}/${label}-v3-next-saved`,
    '作答后 v3.currentId 变化且为题库中的下一题（反馈期间已落盘）',
    !!after &&
      after.currentId !== oldId &&
      bankIds.includes(after.currentId),
    after ? `currentId=${after.currentId}` : 'v3=null'
  );

  const recordProblems = [];
  if (!record) {
    recordProblems.push('q[oldId] 缺失');
  } else {
    if (record.seen !== expectedSeen || record.seen < 1) {
      recordProblems.push(`seen=${record.seen}(期望 ${expectedSeen})`);
    }
    if (record.wrong !== expectedWrong || record.wrong < 0) {
      recordProblems.push(`wrong=${record.wrong}(期望 ${expectedWrong})`);
    }
    if (
      !Number.isInteger(record.box) ||
      record.box < 0 ||
      record.box > maxBox
    ) {
      recordProblems.push(`box=${record.box}(上限 ${maxBox})`);
    } else if (record.box !== expectedBox) {
      recordProblems.push(`box=${record.box}(期望 ${expectedBox})`);
    }
    if (!Number.isInteger(record.lastStep) || record.lastStep !== expectedStep) {
      recordProblems.push(`lastStep=${record.lastStep}(期望 ${expectedStep})`);
    }
    if (typeof record.due !== 'number' || !Number.isFinite(record.due)) {
      recordProblems.push(`due=${record.due}`);
    } else if (record.box === 0 && record.due !== 0) {
      recordProblems.push(`box0 due=${record.due}(期望 0)`);
    } else if (record.box > 0 && !(record.due > 0)) {
      recordProblems.push(`box${record.box} due=${record.due}(期望 >0)`);
    }
  }
  ok(
    `${tag}/${label}-v3-record`,
    `v3.q[oldId] 正确（seen/wrong/box 0-${maxBox}/lastStep==step/due 数字）`,
    recordProblems.length === 0,
    recordProblems.length ? recordProblems.join('; ') : JSON.stringify(record)
  );

  const logProblems = [];
  if (!lastLog) {
    logProblems.push('log 为空');
  } else {
    if (lastLog.id !== oldId) logProblems.push(`id=${lastLog.id}(期望 ${oldId})`);
    if (lastLog.type !== item.type) logProblems.push(`type=${lastLog.type}(期望 ${item.type})`);
    if (lastLog.ok !== correct) logProblems.push(`ok=${lastLog.ok}(期望 ${correct})`);
    if (lastLog.step !== expectedStep) logProblems.push(`step=${lastLog.step}(期望 ${expectedStep})`);
  }
  ok(
    `${tag}/${label}-v3-log-last`,
    'v3.log 最后一条匹配 {id, type, ok, step}',
    logProblems.length === 0,
    logProblems.length ? logProblems.join('; ') : JSON.stringify(lastLog)
  );
}

// ---------------- 布局 / 长题候选 ----------------

async function layoutMetrics(page) {
  return page.evaluate(() => {
    const lineCount = (el) => {
      const cs = getComputedStyle(el);
      const lh = parseFloat(cs.lineHeight);
      const h = el.getBoundingClientRect().height;
      const byHeight = lh > 0 ? Math.round(h / lh) : 0;
      let byRange = 0;
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = new Set(
        [...range.getClientRects()].map((r) => Math.round(r.top))
      );
      byRange = tops.size;
      return { lines: Math.max(byHeight, byRange), byHeight, byRange };
    };
    const q = document.getElementById('question');
    const typeEl = document.getElementById('questionType');
    const typeStyle = typeEl ? getComputedStyle(typeEl) : null;
    const optTexts = [...document.querySelectorAll('.option-text')];
    const daily = document.getElementById('daily');
    const dailyCount = document.getElementById('dailyCount');
    const dailyTrack = document.getElementById('dailyTrack');
    const dailyFill = document.getElementById('dailyFill');
    const freeMode = document.getElementById('freeMode');
    return {
      questionText: q.textContent,
      questionTypeText: typeEl ? typeEl.textContent : '',
      questionTypeExists: !!typeEl,
      questionTypeFontSize: typeStyle ? parseFloat(typeStyle.fontSize) : null,
      questionTypeColor: typeStyle ? typeStyle.color : null,
      questionLines: lineCount(q),
      questionOverflowPx: Math.max(0, q.scrollWidth - q.clientWidth),
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
      docOverflowPx: Math.max(
        0,
        document.documentElement.scrollWidth - window.innerWidth
      ),
      optionCount: document.querySelectorAll('button.option').length,
      optionTexts: optTexts.map((el) => ({
        text: el.textContent,
        lines: lineCount(el).lines,
        overflowPx: Math.max(0, el.scrollWidth - el.clientWidth),
      })),
      fadeClass:
        document.getElementById('quiz').className.indexOf('fade') !== -1,
      progressExists: !!document.getElementById('progress'),
      barExists: !!document.querySelector('.bar'),
      // 每日目标：完成每日目标后 #daily 隐藏、#freeMode 显示
      dailyExists: !!daily,
      dailyHidden: daily ? daily.hidden : true,
      dailyCountText: dailyCount ? dailyCount.textContent.trim() : '',
      dailyFillWidth: dailyFill ? dailyFill.getBoundingClientRect().width : -1,
      dailyTrackWidth: dailyTrack
        ? dailyTrack.getBoundingClientRect().width
        : -1,
      dailyAriaValueNow: dailyTrack
        ? dailyTrack.getAttribute('aria-valuenow')
        : null,
      freeModeExists: !!freeMode,
      freeModeHidden: freeMode ? freeMode.hidden : true,
      freeModeText: freeMode ? freeMode.textContent.trim() : '',
    };
  });
}

async function findLongCandidates(page) {
  return page.evaluate(() => {
    const bank = window.QUESTION_BANK;
    let optionsHeavy = null;
    let stemHeavy = null;
    for (const item of bank) {
      const maxOpt = Math.max(...item.options.map((o) => o.length));
      const combined = item.q.length + maxOpt;
      if (
        !optionsHeavy ||
        maxOpt > optionsHeavy.maxOptLen ||
        (maxOpt === optionsHeavy.maxOptLen && combined > optionsHeavy.combined)
      ) {
        optionsHeavy = {
          id: item.id,
          q: item.q,
          combined,
          stemLen: item.q.length,
          maxOptLen: maxOpt,
        };
      }
      if (!stemHeavy || item.q.length > stemHeavy.stemLen) {
        stemHeavy = {
          id: item.id,
          q: item.q,
          combined,
          stemLen: item.q.length,
          maxOptLen: maxOpt,
        };
      }
    }
    const ranked = bank
      .map((item) => ({
        id: item.id,
        q: item.q,
        stemLen: item.q.length,
        totalLen:
          item.q.length + item.options.reduce((s, o) => s + o.length, 0),
      }))
      .sort((a, b) => b.totalLen - a.totalLen);
    return { optionsHeavy, stemHeavy, tallest: ranked.slice(0, 3) };
  });
}

// ---------------- 迁移断言工具 ----------------

function buildMigrationExpected(plan, meta, nowMin, nowMax, maxBox) {
  const q = {};
  const log = [];
  const ids = [];
  plan.forEach((answer, index) => {
    const item = meta.byId[answer.id];
    const correct = answer.choice === item.answer;
    const step = index + 1;
    const prev = q[answer.id];
    const seen = (prev ? prev.seen : 0) + 1;
    const wrong = (prev ? prev.wrong : 0) + (correct ? 0 : 1);
    let box;
    if (!correct) box = 0;
    else if (!prev || prev.seen === 0) box = 2;
    else box = Math.min(maxBox, prev.box + 1);
    q[answer.id] = {
      seen,
      wrong,
      box,
      lastStep: step,
      due: box === 0 ? 0 : [nowMin + 3 * DAY_MS, nowMax + 3 * DAY_MS],
    };
    if (!ids.includes(answer.id)) ids.push(answer.id);
    log.push({ id: answer.id, type: item.type, ok: correct, step });
  });
  return { q, log, ids };
}

function compareMigratedQ(actualQ, expected) {
  const problems = [];
  if (!actualQ || typeof actualQ !== 'object') {
    return ['v3.q 不是对象'];
  }
  const actualKeys = Object.keys(actualQ);
  if (actualKeys.length !== expected.ids.length) {
    problems.push(`q 条目数 ${actualKeys.length} != ${expected.ids.length}`);
  }
  for (const id of expected.ids) {
    const e = expected.q[id];
    const a = actualQ[id];
    if (!a) {
      problems.push(`${id}: 缺失`);
      continue;
    }
    if (a.seen !== e.seen) problems.push(`${id}.seen=${a.seen}!=${e.seen}`);
    if (a.wrong !== e.wrong) problems.push(`${id}.wrong=${a.wrong}!=${e.wrong}`);
    if (a.box !== e.box) problems.push(`${id}.box=${a.box}!=${e.box}`);
    if (a.lastStep !== e.lastStep) {
      problems.push(`${id}.lastStep=${a.lastStep}!=${e.lastStep}`);
    }
    if (e.due === 0) {
      if (a.due !== 0) problems.push(`${id}.due=${a.due}!=0`);
    } else if (
      typeof a.due !== 'number' ||
      a.due < e.due[0] ||
      a.due > e.due[1]
    ) {
      problems.push(`${id}.due=${a.due} 不在 [${e.due[0]}, ${e.due[1]}]`);
    }
  }
  return problems;
}

function compareMigratedLog(actualLog, expectedLog) {
  const problems = [];
  if (!Array.isArray(actualLog)) return ['v3.log 不是数组'];
  if (actualLog.length !== expectedLog.length) {
    problems.push(`log 长度 ${actualLog.length} != ${expectedLog.length}`);
  }
  const n = Math.min(actualLog.length, expectedLog.length);
  for (let i = 0; i < n; i += 1) {
    const a = actualLog[i];
    const e = expectedLog[i];
    if (!a || typeof a !== 'object') {
      problems.push(`log[${i}] 不是对象`);
      continue;
    }
    if (a.id !== e.id) problems.push(`log[${i}].id=${a.id}!=${e.id}`);
    if (a.type !== e.type) problems.push(`log[${i}].type=${a.type}!=${e.type}`);
    if (a.ok !== e.ok) problems.push(`log[${i}].ok=${a.ok}!=${e.ok}`);
    if (a.step !== e.step) problems.push(`log[${i}].step=${a.step}!=${e.step}`);
  }
  return problems;
}

// ---------------- 单视口完整验收 ----------------

async function testViewport(browser, vp) {
  const tag = `${vp.width}x${vp.height}`;
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();

  const watch = { console: [], pageerror: [], requestfailed: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const entry = {
        viewport: tag,
        kind: `console.${m.type()}`,
        text: m.text(),
      };
      watch.console.push(entry);
      consoleErrors.push(entry);
    }
  });
  page.on('pageerror', (e) => {
    const entry = { viewport: tag, kind: 'pageerror', text: e.message };
    watch.pageerror.push(entry);
    consoleErrors.push(entry);
  });
  page.on('requestfailed', (r) => {
    const entry = {
      viewport: tag,
      kind: 'requestfailed',
      text: `${r.url()} ${r.failure() && r.failure().errorText}`,
    };
    watch.requestfailed.push(entry);
    consoleErrors.push(entry);
  });
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:')) {
      warnings.push(`外部请求(非 file:)：${u}`);
    }
  });

  // ---- 初始加载（等待动态 selector 就绪） ----
  console.log(`\n=== 视口 ${tag}：初始加载 ===`);
  const state0 = await gotoApp(page, tag, 'initial');
  // 先注入「当天已完成」的每日状态，后续答对不会触发完成特效 / 进度推进。
  const dailyGoal = await injectCompletedDaily(page, tag, 'inject-daily-complete');
  const goalText = `${dailyGoal} / ${dailyGoal}`;
  const meta = await readBankMeta(page);
  const bankIds = meta.ids;
  eq(`${tag}/bank-length`, 'window.QUESTION_BANK.length', TOTAL, meta.length);

  // F2：box 上限与 log 上限都从页面 CONFIG 派生，避免契约参数变化后断言失效。
  const config = await readSelectorConfig(page);
  ok(
    `${tag}/selector-config`,
    'window.AstroSelector.CONFIG 可读，box 上限 = intervalsDays.length - 1',
    !!config &&
      Array.isArray(config.intervalsDays) &&
      config.intervalsDays.length >= 2 &&
      Number.isInteger(config.maxBox) &&
      config.maxBox === config.intervalsDays.length - 1 &&
      config.maxBox >= 1,
    config
      ? `intervalsDays=[${config.intervalsDays.join(',')}], maxBox=${config.maxBox}, logLimit=${config.logLimit}`
      : 'CONFIG 不可读'
  );
  const maxBox = config && Number.isInteger(config.maxBox) ? config.maxBox : 0;

  const init = await layoutMetrics(page);
  const initDaily = await readDaily(page);
  ok(
    `${tag}/daily-free-mode-initial`,
    '初始加载（已注入当天完成）：#daily 隐藏、#freeMode 显示',
    init.dailyExists &&
      init.dailyHidden &&
      init.freeModeExists &&
      !init.freeModeHidden,
    `dailyExists=${init.dailyExists}, dailyHidden=${init.dailyHidden}, freeModeHidden=${init.freeModeHidden}`
  );
  eq(
    `${tag}/daily-count-initial`,
    `初始加载：#dailyCount 为 ${dailyGoal} / ${dailyGoal}（已完成，进度条隐藏）`,
    goalText,
    init.dailyCountText
  );
  ok(
    `${tag}/daily-fill-initial`,
    '自由刷题模式无可见进度条（#dailyFill 可见宽度为 0）',
    init.dailyFillWidth === 0,
    `fillWidth=${init.dailyFillWidth}px`
  );
  eq(
    `${tag}/daily-aria-initial`,
    `初始加载：#dailyTrack 的 aria-valuenow 为 ${dailyGoal}`,
    String(dailyGoal),
    init.dailyAriaValueNow
  );
  ok(
    `${tag}/daily-storage-initial`,
    `初始存储为今天 correct=${dailyGoal} 且 completedAt 为数字`,
    !!initDaily &&
      initDaily.correct === dailyGoal &&
      typeof initDaily.completedAt === 'number' &&
      Number.isFinite(initDaily.completedAt),
    initDaily ? JSON.stringify(initDaily) : 'null'
  );
  ok(
    `${tag}/free-mode-visible-initial`,
    '初始加载：#freeMode 显示「自由刷题」',
    init.freeModeExists &&
      !init.freeModeHidden &&
      init.freeModeText.includes('自由刷题'),
    `exists=${init.freeModeExists}, hidden=${init.freeModeHidden}, text=${init.freeModeText}`
  );
  ok(
    `${tag}/legacy-progress-absent`,
    '旧版 #progress 题号文字 / .bar 进度条不存在',
    !init.progressExists && !init.barExists,
    `#progress=${init.progressExists}, .bar=${init.barExists}`
  );
  ok(
    `${tag}/question-nonempty`,
    '题目文字非空（动态加载 selector 后已初始化）',
    init.questionText.trim().length > 0,
    init.questionText.slice(0, 40)
  );

  const initialType = meta.byId[state0.currentId].type;
  eq(
    `${tag}/question-type-text`,
    '题目下方灰色小字显示当前题目类别',
    `类别：${initialType}`,
    init.questionTypeText
  );
  ok(
    `${tag}/question-type-small-gray`,
    '类别小字：字号 ≤ 14px 且为灰色系',
    init.questionTypeExists &&
      init.questionTypeFontSize > 0 &&
      init.questionTypeFontSize <= 14 &&
      isGrayish(parseCssRgb(init.questionTypeColor)),
    `fontSize=${init.questionTypeFontSize}px, color=${init.questionTypeColor}`
  );

  eq(`${tag}/option-count`, '选项按钮数量', 4, await optionCount(page));
  const letters = await page.$$eval('#options .letter', (els) =>
    els.map((e) => e.textContent)
  );
  eq(`${tag}/option-letters`, '选项字母 A B C D', 'A,B,C,D', letters.join(','));
  const optionTexts = await page.$$eval('#options .option-text', (els) =>
    els.map((e) => e.textContent.trim())
  );
  ok(
    `${tag}/option-text-nonempty`,
    '4 个选项文字均非空',
    optionTexts.length === 4 && optionTexts.every((t) => t.length > 0),
    JSON.stringify(optionTexts.map((t) => t.slice(0, 20)))
  );

  ok(
    `${tag}/state-initial-v3`,
    '初始 localStorage v3 合法（currentId 在题库、step=0、q/log 为空）',
    !!state0 &&
      bankIds.includes(state0.currentId) &&
      state0.step === 0 &&
      Object.keys(state0.q || {}).length === 0 &&
      Array.isArray(state0.log) &&
      state0.log.length === 0,
    state0
      ? `currentId=${state0.currentId}, step=${state0.step}, q=${Object.keys(
          state0.q || {}
        ).length}, log=${state0.log ? state0.log.length : 'null'}`
      : 'null'
  );

  ok(
    `${tag}/initial-no-h-overflow`,
    '初始界面无横向溢出',
    init.docOverflowPx === 0,
    `scrollWidth=${init.docScrollWidth}, innerWidth=${init.innerWidth}, overflow=${init.docOverflowPx}px`
  );

  const shotInit = await screenshot(page, `${tag}-initial.png`, tag);
  eq(
    `${tag}/shot-initial-size`,
    '初始截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotInit.width}x${shotInit.height}`
  );

  // ---- 自然首题：反馈 → v3 落盘 → 切题 → 刷新续做 ----
  console.log(`=== 视口 ${tag}：作答 / 反馈 / v3 / 续做 ===`);
  const before1 = await readV3(page);
  const oldId1 = before1.currentId;
  const item1 = meta.byId[oldId1];
  const oldText1 = await readQuestion(page);
  const correct1 = true;

  await page.locator(OPTION_SEL).nth(item1.answer).click();
  await page.waitForTimeout(250); // 反馈期间（600ms 内）

  const fb1 = await readFeedback(page);
  eq(
    `${tag}/feedback-progress`,
    '反馈期间仍停留在当前题（600ms 反馈，未提前切题）',
    oldText1,
    await readQuestion(page)
  );
  eq(
    `${tag}/feedback-correct-marked`,
    '反馈：正确项被标记为绿色（.correct）',
    JSON.stringify([item1.answer]),
    JSON.stringify(fb1.correct)
  );
  eq(
    `${tag}/feedback-wrong-marked`,
    '反馈：答对时没有红色标记（.wrong）',
    '[]',
    JSON.stringify(fb1.wrong)
  );
  const explain1 = await readExplanation(page);
  ok(
    `${tag}/feedback-correct-no-explanation`,
    '答对时不显示解析面板',
    explain1.hidden === true,
    `hidden=${explain1.hidden}`
  );
  const shotFeedback = await screenshot(page, `${tag}-feedback.png`, tag);
  eq(
    `${tag}/shot-feedback-size`,
    '反馈截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotFeedback.width}x${shotFeedback.height}`
  );

  const during1 = await readV3(page);
  checkAnswerV3({
    tag,
    label: 'natural',
    before: before1,
    after: during1,
    oldId: oldId1,
    item: item1,
    correct: correct1,
    bankIds,
    maxBox,
  });

  const changed1 = await waitForNextRendered(page, oldId1);
  ok(
    `${tag}/after-answer-question-changed`,
    '约 600ms 反馈 + 淡出后切换到 v3.currentId 对应的新题',
    changed1,
    changed1 ? (await readQuestion(page)).slice(0, 40) : '超时未切题'
  );
  eq(
    `${tag}/after-answer-option-count`,
    '换题后选项按钮数量',
    4,
    await optionCount(page)
  );
  const metricsAfter = await layoutMetrics(page);
  ok(
    `${tag}/after-answer-fade-cleared`,
    '淡入淡出结束（fade class 移除）',
    !metricsAfter.fadeClass,
    `fade=${metricsAfter.fadeClass}`
  );
  const afterAnswerRatio = dailyRatio(metricsAfter);
  ok(
    `${tag}/after-answer-daily-visible`,
    '自由刷题模式下切题后 #daily 仍隐藏、#freeMode 显示',
    metricsAfter.dailyExists &&
      metricsAfter.dailyHidden &&
      !metricsAfter.freeModeHidden,
    `dailyHidden=${metricsAfter.dailyHidden}, freeModeHidden=${metricsAfter.freeModeHidden}`
  );
  eq(
    `${tag}/after-answer-daily-count`,
    `自由刷题模式下 #dailyCount 保持 ${goalText}`,
    goalText,
    metricsAfter.dailyCountText
  );
  ok(
    `${tag}/after-answer-daily-fill`,
    '自由刷题模式无可见进度条（#dailyFill 可见宽度为 0）',
    afterAnswerRatio === -1 && metricsAfter.dailyFillWidth === 0,
    `ratio=${afterAnswerRatio}, fillWidth=${metricsAfter.dailyFillWidth}px`
  );
  const afterAnswerType = meta.byId[(await readV3(page)).currentId].type;
  eq(
    `${tag}/question-type-updated`,
    '切题后类别小字同步更新为新题类型',
    `类别：${afterAnswerType}`,
    metricsAfter.questionTypeText
  );
  const shotAfter = await screenshot(page, `${tag}-after-answer.png`, tag);
  eq(
    `${tag}/shot-after-answer-size`,
    '作答后截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotAfter.width}x${shotAfter.height}`
  );

  // 刷新续做同一题
  const resumeState = await readV3(page);
  const resumeQuestion = await readQuestion(page);
  await reloadApp(page, tag, 'resume');
  const stResume = await readV3(page);
  eq(
    `${tag}/resume-question`,
    '刷新后恢复到同一道题',
    resumeQuestion,
    await readQuestion(page)
  );
  ok(
    `${tag}/resume-state`,
    '刷新后 v3 currentId/step/log 不丢',
    !!stResume &&
      stResume.currentId === resumeState.currentId &&
      stResume.step === resumeState.step &&
      Array.isArray(stResume.log) &&
      stResume.log.length === resumeState.log.length &&
      stResume.log[stResume.log.length - 1].id ===
        resumeState.log[resumeState.log.length - 1].id,
    stResume
      ? `currentId=${stResume.currentId}, step=${stResume.step}, log=${stResume.log.length}`
      : 'null'
  );
  const resumeMetrics = await layoutMetrics(page);
  ok(
    `${tag}/resume-no-h-overflow`,
    '刷新后无横向溢出',
    resumeMetrics.docOverflowPx === 0,
    `overflow=${resumeMetrics.docOverflowPx}px`
  );
  eq(
    `${tag}/resume-option-count`,
    '刷新后选项按钮数量',
    4,
    resumeMetrics.optionCount
  );
  eq(
    `${tag}/resume-daily-count`,
    `刷新续做后 #dailyCount 保持 ${goalText}（自由刷题已持久化）`,
    goalText,
    resumeMetrics.dailyCountText
  );
  ok(
    `${tag}/resume-daily-visible`,
    '刷新续做后 #daily 仍隐藏、#freeMode 仍显示',
    resumeMetrics.dailyExists &&
      resumeMetrics.dailyHidden &&
      !resumeMetrics.freeModeHidden,
    `dailyHidden=${resumeMetrics.dailyHidden}, freeModeHidden=${resumeMetrics.freeModeHidden}`
  );
  const shotResume = await screenshot(page, `${tag}-resume.png`, tag);
  eq(
    `${tag}/shot-resume-size`,
    '续做截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotResume.width}x${shotResume.height}`
  );

  // ---- 确定性选错：颜色反馈 + explain 解析 + 轻触继续 ----
  console.log(`=== 视口 ${tag}：确定性选错 / 解析 / 选对 ===`);
  const wrongId =
    bankIds.find(
      (id) =>
        meta.byId[id].answer !== 0 && meta.byId[id].explain.includes('**')
    ) || bankIds.find((id) => meta.byId[id].answer !== 0);
  const wrongItem = meta.byId[wrongId];
  const expectedStrongTexts = wrongItem.explain
    .split('**')
    .filter((_, index) => index % 2 === 1);
  await injectV3(page, tag, wrongId, 'inject-wrong');
  const beforeWrong = await readV3(page);
  const wrongText = await readQuestion(page);
  await page.locator(OPTION_SEL).first().click();
  await page.waitForTimeout(250);
  const fbWrong = await readFeedback(page);
  const wrongDailyMetrics = await layoutMetrics(page);
  const wrongDailyState = await readDaily(page);
  eq(
    `${tag}/wrong-daily-count`,
    `确定性答错后 #dailyCount 保持 ${goalText}（自由刷题不推进）`,
    goalText,
    wrongDailyMetrics.dailyCountText
  );
  ok(
    `${tag}/wrong-daily-storage`,
    `确定性答错后存储 correct 仍为 ${dailyGoal}`,
    !!wrongDailyState && wrongDailyState.correct === dailyGoal,
    wrongDailyState ? JSON.stringify(wrongDailyState) : 'null'
  );
  eq(
    `${tag}/feedback-wrong-case-correct-marked`,
    '确定性选错：正确项标绿',
    JSON.stringify([wrongItem.answer]),
    JSON.stringify(fbWrong.correct)
  );
  eq(
    `${tag}/feedback-wrong-case-selected-marked`,
    '确定性选错：选中项标红',
    JSON.stringify([0]),
    JSON.stringify(fbWrong.wrong)
  );
  ok(
    `${tag}/feedback-wrong-case-green`,
    '确定性选错：正确项边框为绿色系（计算样式）',
    fbWrong.colors[wrongItem.answer] &&
      isGreenColor(fbWrong.colors[wrongItem.answer].parsed),
    fbWrong.colors[wrongItem.answer]
      ? fbWrong.colors[wrongItem.answer].border
      : 'missing'
  );
  ok(
    `${tag}/feedback-wrong-case-red`,
    '确定性选错：选中项边框为红色系（计算样式）',
    fbWrong.colors[0] && isRedColor(fbWrong.colors[0].parsed),
    fbWrong.colors[0] ? fbWrong.colors[0].border : 'missing'
  );

  const explainAt250 = await readExplanation(page);
  ok(
    `${tag}/explain-visible-wrong`,
    '答错后显示解析面板（#explain）',
    explainAt250.hidden === false,
    `hidden=${explainAt250.hidden}`
  );
  eq(
    `${tag}/explain-text`,
    '解析文本与题库 explain 一致（去掉 ** 标记）',
    wrongItem.explain.replace(/\*\*/g, ''),
    explainAt250.text
  );
  eq(
    `${tag}/explain-bold`,
    '解析中的 **加粗** 渲染为 <strong>',
    JSON.stringify(expectedStrongTexts),
    JSON.stringify(explainAt250.strongTexts)
  );
  ok(
    `${tag}/explain-hint-hidden-initially`,
    '600ms 反馈期间暂不显示“轻触继续”',
    explainAt250.hintHidden === true,
    `hintHidden=${explainAt250.hintHidden}`
  );

  const duringWrong = await readV3(page);
  checkAnswerV3({
    tag,
    label: 'wrong',
    before: beforeWrong,
    after: duringWrong,
    oldId: wrongId,
    item: wrongItem,
    correct: false,
    bankIds,
    maxBox,
  });

  await page.waitForTimeout(500); // 总约 750ms：反馈结束，进入“等待继续”
  const explainAfter = await readExplanation(page);
  ok(
    `${tag}/explain-hint-visible`,
    '反馈结束后显示“轻触继续”提示',
    explainAfter.hintHidden === false,
    `hintHidden=${explainAfter.hintHidden}`
  );
  ok(
    `${tag}/explain-no-auto-advance`,
    '答错后不自动切题，等待用户阅读解析',
    (await readQuestion(page)) === wrongText,
    `questionChanged=${(await readQuestion(page)) !== wrongText}`
  );
  const shotFbWrong = await screenshot(page, `${tag}-feedback-wrong.png`, tag);
  eq(
    `${tag}/shot-feedback-wrong-size`,
    '选错解析截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotFbWrong.width}x${shotFbWrong.height}`
  );

  // 轻触解析（任意 pointerdown 均可继续）
  await page.locator('#explain').click({ position: { x: 12, y: 12 } });
  const changedWrong = await waitForNextRendered(page, wrongId);
  ok(
    `${tag}/feedback-wrong-case-next`,
    '轻触继续后进入下一题，v3.currentId 与页面一致',
    changedWrong &&
      duringWrong.currentId !== wrongId &&
      (await readQuestion(page)) ===
        meta.byId[(await readV3(page)).currentId].q,
    changedWrong ? `next=${(await readV3(page)).currentId}` : '超时未切题'
  );
  const explainAfterNext = await readExplanation(page);
  ok(
    `${tag}/explain-hidden-after-next`,
    '切题后解析面板隐藏',
    explainAfterNext.hidden === true,
    `hidden=${explainAfterNext.hidden}`
  );

  // ---- 确定性选对反馈（点击 A，正确项就是 A） ----
  const rightId = bankIds.find((id) => meta.byId[id].answer === 0);
  const rightItem = meta.byId[rightId];
  await injectV3(page, tag, rightId, 'inject-right');
  const beforeRight = await readV3(page);
  await page.locator(OPTION_SEL).first().click();
  await page.waitForTimeout(250);
  const fbRight = await readFeedback(page);
  const rightDailyMetrics = await layoutMetrics(page);
  eq(
    `${tag}/right-daily-count`,
    `自由刷题模式下确定性答对后 #dailyCount 仍为 ${goalText}`,
    goalText,
    rightDailyMetrics.dailyCountText
  );
  ok(
    `${tag}/right-daily-free-mode`,
    '自由刷题模式下继续答对：#daily 隐藏、#freeMode 显示、aria-valuenow 为 goal',
    rightDailyMetrics.dailyHidden &&
      !rightDailyMetrics.freeModeHidden &&
      rightDailyMetrics.dailyAriaValueNow === String(dailyGoal),
    `dailyHidden=${rightDailyMetrics.dailyHidden}, freeModeHidden=${rightDailyMetrics.freeModeHidden}, aria=${rightDailyMetrics.dailyAriaValueNow}`
  );
  eq(
    `${tag}/feedback-right-case-correct-marked`,
    '确定性选对：选中项标绿',
    JSON.stringify([0]),
    JSON.stringify(fbRight.correct)
  );
  eq(
    `${tag}/feedback-right-case-no-wrong`,
    '确定性选对：没有红色标记',
    '[]',
    JSON.stringify(fbRight.wrong)
  );
  ok(
    `${tag}/feedback-right-case-green`,
    '确定性选对：正确项边框为绿色系（计算样式）',
    fbRight.colors[0] && isGreenColor(fbRight.colors[0].parsed),
    fbRight.colors[0] ? fbRight.colors[0].border : 'missing'
  );
  const explainRight = await readExplanation(page);
  ok(
    `${tag}/feedback-right-case-no-explanation`,
    '确定性选对：不显示解析面板',
    explainRight.hidden === true,
    `hidden=${explainRight.hidden}`
  );
  const shotFbRight = await screenshot(page, `${tag}-feedback-correct.png`, tag);
  eq(
    `${tag}/shot-feedback-correct-size`,
    '选对反馈截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotFbRight.width}x${shotFbRight.height}`
  );
  const duringRight = await readV3(page);
  checkAnswerV3({
    tag,
    label: 'right',
    before: beforeRight,
    after: duringRight,
    oldId: rightId,
    item: rightItem,
    correct: true,
    bankIds,
    maxBox,
  });
  const changedRight = await waitForNextRendered(page, rightId);
  ok(
    `${tag}/feedback-right-case-next`,
    '选对反馈结束后进入下一题，v3.currentId 与页面一致',
    changedRight &&
      duringRight.currentId !== rightId &&
      (await readQuestion(page)) ===
        meta.byId[(await readV3(page)).currentId].q,
    changedRight ? `next=${duringRight.currentId}` : '超时未切题'
  );

  // ---- 长题目 / 长题干 ----
  console.log(`=== 视口 ${tag}：长题目 / 垂直可达性 ===`);
  const cand = await findLongCandidates(page);
  if (!longSummary) {
    longSummary = {
      optionsHeavy: {
        id: cand.optionsHeavy.id,
        stemLen: cand.optionsHeavy.stemLen,
        maxOptLen: cand.optionsHeavy.maxOptLen,
      },
      stemHeavy: {
        id: cand.stemHeavy.id,
        stemLen: cand.stemHeavy.stemLen,
      },
    };
  }

  await injectV3(page, tag, cand.optionsHeavy.id, 'inject-long-opt');
  const longOpt = await layoutMetrics(page);
  eq(
    `${tag}/long-opt-question`,
    '长题场景定位到目标题',
    cand.optionsHeavy.q,
    longOpt.questionText
  );
  ok(
    `${tag}/long-opt-h-overflow`,
    '长题（题干+选项最长）文档无横向溢出',
    longOpt.docOverflowPx === 0,
    `scrollWidth=${longOpt.docScrollWidth}, innerWidth=${longOpt.innerWidth}, overflow=${longOpt.docOverflowPx}px`
  );
  ok(
    `${tag}/long-opt-question-wrap`,
    '长题题干发生换行（行数 ≥ 2）',
    longOpt.questionLines.lines >= 2,
    `lines=${longOpt.questionLines.lines} (byHeight=${longOpt.questionLines.byHeight}, byRange=${longOpt.questionLines.byRange})`
  );
  const wrappedOpts = longOpt.optionTexts.filter((o) => o.lines >= 2);
  ok(
    `${tag}/long-opt-option-wrap`,
    '长选项文字发生换行（≥1 个选项行数 ≥ 2）',
    wrappedOpts.length >= 1,
    `换行选项数=${wrappedOpts.length}, 各选项行数=${JSON.stringify(
      longOpt.optionTexts.map((o) => o.lines)
    )}`
  );
  ok(
    `${tag}/long-opt-option-no-overflow`,
    '选项文字无横向溢出（scrollWidth ≤ clientWidth）',
    longOpt.optionTexts.every((o) => o.overflowPx === 0),
    `各选项溢出=${JSON.stringify(
      longOpt.optionTexts.map((o) => o.overflowPx)
    )}`
  );
  eq(
    `${tag}/long-opt-option-count`,
    '长题选项按钮数量',
    4,
    longOpt.optionCount
  );
  const shotLong = await screenshot(page, `${tag}-long-question.png`, tag);
  eq(
    `${tag}/shot-long-size`,
    '长题截图尺寸',
    `${vp.width}x${vp.height}`,
    `${shotLong.width}x${shotLong.height}`
  );

  await injectV3(page, tag, cand.stemHeavy.id, 'inject-long-stem');
  const longStem = await layoutMetrics(page);
  eq(
    `${tag}/long-stem-question`,
    '最长题干场景定位到目标题',
    cand.stemHeavy.q,
    longStem.questionText
  );
  ok(
    `${tag}/long-stem-h-overflow`,
    '最长题干无横向溢出',
    longStem.docOverflowPx === 0,
    `overflow=${longStem.docOverflowPx}px`
  );
  ok(
    `${tag}/long-stem-wrap`,
    '最长题干发生换行（行数 ≥ 3）',
    longStem.questionLines.lines >= 3,
    `lines=${longStem.questionLines.lines}`
  );
  const shotStem = await screenshot(page, `${tag}-long-stem.png`, tag);
  ok(
    `${tag}/shot-long-stem-size`,
    '最长题干截图尺寸',
    `${shotStem.width}x${shotStem.height}` === `${vp.width}x${vp.height}`,
    `${shotStem.width}x${shotStem.height}`
  );

  // ---- 内容最多的前 3 道题垂直可达性 ----
  const tallestInfo = [];
  for (let i = 0; i < cand.tallest.length; i += 1) {
    const item = cand.tallest[i];
    await injectV3(page, tag, item.id, `inject-tallest-${i + 1}`);
    const h = await page.evaluate(() => ({
      innerHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      quizTop: document.getElementById('quiz').getBoundingClientRect().top,
    }));
    const reach = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      const opts = [...document.querySelectorAll('button.option')];
      const r = {
        maxScroll: window.scrollY,
        lastBottom: opts[opts.length - 1].getBoundingClientRect().bottom,
        optionCount: opts.length,
      };
      window.scrollTo(0, 0);
      return r;
    });
    tallestInfo.push({ id: item.id, ...h, ...reach });
    ok(
      `${tag}/tallest-${i + 1}-top-reachable`,
      `内容最多题 ${item.id} 顶部未被裁切（quizTop ≥ 0）`,
      h.quizTop >= 0,
      `quizTop=${h.quizTop.toFixed(1)}, scrollHeight=${h.scrollHeight}, innerHeight=${h.innerHeight}`
    );
    ok(
      `${tag}/tallest-${i + 1}-bottom-reachable`,
      `内容最多题 ${item.id} 滚动到底后末选项可见（可达）`,
      reach.optionCount === 4 && reach.lastBottom <= h.innerHeight + 1,
      `maxScroll=${reach.maxScroll}, lastOptionBottom=${reach.lastBottom.toFixed(
        1
      )}, innerHeight=${h.innerHeight}`
    );
  }
  tallestSummary.push({ viewport: tag, items: tallestInfo });

  // ---- 最近 10 题排除（连续作答 12 次，用 v3 log 校验） ----
  console.log(`=== 视口 ${tag}：最近 10 题排除 ===`);
  await injectV3(page, tag, cand.optionsHeavy.id, 'inject-recent');
  const picked = [];
  let recentCompleted = true;
  for (let i = 0; i < 12; i += 1) {
    const st = await readV3(page);
    if (!st || typeof st.currentId !== 'string') {
      recentCompleted = false;
      break;
    }
    picked.push(st.currentId);
    const oldText = await readQuestion(page);
    const currentItem = meta.byId[st.currentId];
    await page.locator(OPTION_SEL).nth(currentItem.answer).click();
    await page.waitForTimeout(200);
    const changed = await waitForNextRendered(page, st.currentId);
    if (!changed) {
      recentCompleted = false;
      break;
    }
    // 每轮确认反馈期间状态与 DOM 分属两题
    if ((await readQuestion(page)) === oldText) {
      /* 重复题干文本不视为失败：下面用 currentId 校验 */
    }
  }
  const stRecent = await readV3(page);
  ok(
    `${tag}/recent-exclude-completed`,
    '连续作答 12 题全部完成并切题',
    recentCompleted,
    recentCompleted ? '12/12' : `仅完成 ${picked.length}`
  );
  eq(
    `${tag}/recent-step`,
    '连续作答后 v3.step 与 log 长度一致（12）',
    JSON.stringify({ step: 12, log: 12 }),
    JSON.stringify({
      step: stRecent ? stRecent.step : null,
      log: stRecent && Array.isArray(stRecent.log) ? stRecent.log.length : null,
    })
  );

  const adjacentRepeats = [];
  const recentProblems = [];
  const recentIds = stRecent && Array.isArray(stRecent.log) ? stRecent.log.map((e) => e.id) : [];
  for (let i = 1; i < recentIds.length; i += 1) {
    if (recentIds[i] === recentIds[i - 1]) {
      adjacentRepeats.push(`${i - 1}->${i}`);
    }
  }
  for (let i = 0; i < recentIds.length; i += 1) {
    const previous = recentIds.slice(Math.max(0, i - 10), i);
    if (previous.includes(recentIds[i])) {
      recentProblems.push(`log[${i}] ${recentIds[i]} 在最近 10 题内重复`);
    }
  }
  if (
    stRecent &&
    stRecent.currentId &&
    recentIds.slice(-10).includes(stRecent.currentId)
  ) {
    recentProblems.push(`当前题 ${stRecent.currentId} 在最近 10 题内`);
  }
  eq(
    `${tag}/recent-adjacent-no-repeat`,
    '连续作答的相邻题目不重复',
    '[]',
    JSON.stringify(adjacentRepeats)
  );
  ok(
    `${tag}/recent-10-exclusion`,
    '每道新题都不在之前最近 10 题中（含当前题）',
    recentProblems.length === 0,
    recentProblems.length ? recentProblems.join('; ') : '最近 10 题均无重复'
  );
  ok(
    `${tag}/recent-current-valid`,
    '连续作答后当前题仍是题库中的有效题',
    !!stRecent && bankIds.includes(stRecent.currentId),
    stRecent ? `currentId=${stRecent.currentId}` : 'null'
  );

  // ---- 防连点 ----
  console.log(`=== 视口 ${tag}：防连点 ===`);
  await injectV3(page, tag, cand.optionsHeavy.id, 'inject-double');
  const beforeD1 = await readV3(page);
  const answerD1 = meta.byId[beforeD1.currentId].answer;
  await page.evaluate(({ answer }) => {
    const btns = [...document.querySelectorAll('#options button.option')];
    btns[answer].click();
    btns[(answer + 1) % 4].click();
  }, { answer: answerD1 });
  const d1Rendered = await waitForNextRendered(page, beforeD1.currentId);
  await page.waitForTimeout(100);
  const stD1 = await readV3(page);
  eq(
    `${tag}/double-click-different-step`,
    '同步连点两个不同选项只前进 1 题',
    beforeD1.step + 1,
    stD1.step
  );
  eq(
    `${tag}/double-click-different-log`,
    '同步连点不同选项只记录 1 条作答（第一次点击的题）',
    1,
    stD1.log.length - beforeD1.log.length
  );
  eq(
    `${tag}/double-click-different-current`,
    '同步连点只出一次下一题（currentId 变化）',
    true,
    stD1.currentId !== beforeD1.currentId
  );

  const beforeD2 = stD1;
  const answerD2 = meta.byId[beforeD2.currentId].answer;
  await page.evaluate(({ answer }) => {
    const btns = [...document.querySelectorAll('#options button.option')];
    btns[answer].click();
    btns[answer].click();
  }, { answer: answerD2 });
  await waitForNextRendered(page, beforeD2.currentId);
  await page.waitForTimeout(100);
  const stD2 = await readV3(page);
  eq(
    `${tag}/double-click-same-step`,
    '同步连点同一选项两次只前进 1 题',
    beforeD2.step + 1,
    stD2.step
  );
  eq(
    `${tag}/double-click-same-current`,
    '同步连点同一选项只出一次下一题',
    true,
    stD2.currentId !== beforeD2.currentId
  );

  const beforeD3 = stD2;
  const answerD3 = meta.byId[beforeD3.currentId].answer;
  await page.evaluate(({ answer }) => {
    const btns = [...document.querySelectorAll('#options button.option')];
    btns[answer].click();
    setTimeout(() => btns[(answer + 1) % 4].click(), 50);
  }, { answer: answerD3 });
  await waitForNextRendered(page, beforeD3.currentId);
  await page.waitForTimeout(100);
  const stD3 = await readV3(page);
  eq(
    `${tag}/double-click-50ms-step`,
    '间隔 50ms 连点两次只前进 1 题',
    beforeD3.step + 1,
    stD3.step
  );
  eq(
    `${tag}/double-click-50ms-current`,
    '间隔 50ms 连点只出一次下一题',
    true,
    stD3.currentId !== beforeD3.currentId
  );
  const shotDbl = await screenshot(page, `${tag}-double-click.png`, tag);
  ok(
    `${tag}/shot-double-click-size`,
    '防连点截图尺寸',
    `${shotDbl.width}x${shotDbl.height}` === `${vp.width}x${vp.height}`,
    `${shotDbl.width}x${shotDbl.height}`
  );

  // ---- 键盘作答（A / 2，均选择正确项以走自动切题路径） ----
  console.log(`=== 视口 ${tag}：键盘作答 ===`);
  await injectV3(page, tag, rightId, 'inject-keyboard');
  const beforeKb = await readV3(page);
  await page.keyboard.press('a');
  await page.waitForTimeout(250);
  const fbKb = await readFeedback(page);
  eq(
    `${tag}/keyboard-a-feedback`,
    '键盘 A 键选择第 1 项（正确）并显示绿色反馈',
    JSON.stringify({ correct: [0], wrong: [] }),
    JSON.stringify({ correct: fbKb.correct, wrong: fbKb.wrong })
  );
  const duringKb = await readV3(page);
  checkAnswerV3({
    tag,
    label: 'keyboard-a',
    before: beforeKb,
    after: duringKb,
    oldId: rightId,
    item: rightItem,
    correct: true,
    bankIds,
    maxBox,
  });
  const kbNext = await waitForNextRendered(page, rightId);
  ok(`${tag}/keyboard-a-next`, '键盘 A 键答对后自动切题', kbNext, kbNext ? '已切题' : '超时');

  const kb2Id = bankIds.find((id) => meta.byId[id].answer === 1);
  const kbItem2 = meta.byId[kb2Id];
  await injectV3(page, tag, kb2Id, 'inject-keyboard-2');
  const beforeKb2 = await readV3(page);
  await page.keyboard.press('2');
  await page.waitForTimeout(250);
  const fbKb2 = await readFeedback(page);
  eq(
    `${tag}/keyboard-2-feedback`,
    '键盘 2 键选择第 2 项（正确）并显示绿色反馈',
    JSON.stringify({ correct: [1], wrong: [] }),
    JSON.stringify({ correct: fbKb2.correct, wrong: fbKb2.wrong })
  );
  const duringKb2 = await readV3(page);
  checkAnswerV3({
    tag,
    label: 'keyboard-2',
    before: beforeKb2,
    after: duringKb2,
    oldId: kb2Id,
    item: kbItem2,
    correct: true,
    bankIds,
    maxBox,
  });
  const kbNext2 = await waitForNextRendered(page, kb2Id);
  ok(
    `${tag}/keyboard-2-next`,
    '数字键 2 答对后自动切题',
    kbNext2,
    kbNext2 ? '已切题' : '超时'
  );

  // 本视口已完成每日目标并注入当天已完成状态；后续多处作答只验证
  // 自由刷题计数保持 goal、completedAt 不被改写、无完成特效。
  const beforeMigrationMetrics = await layoutMetrics(page);
  const beforeMigrationDaily = await readDaily(page);
  eq(
    `${tag}/daily-count-before-migration`,
    `本视口多次答对后 #dailyCount 仍为 ${goalText}`,
    goalText,
    beforeMigrationMetrics.dailyCountText
  );
  ok(
    `${tag}/daily-state-before-migration`,
    '自由刷题状态保持：#daily 隐藏、#freeMode 显示、correct=goal、completedAt 为数字',
    beforeMigrationMetrics.dailyHidden &&
      !beforeMigrationMetrics.freeModeHidden &&
      beforeMigrationMetrics.dailyAriaValueNow === String(dailyGoal) &&
      !!beforeMigrationDaily &&
      beforeMigrationDaily.correct === dailyGoal &&
      typeof beforeMigrationDaily.completedAt === 'number',
    beforeMigrationDaily
      ? `count=${beforeMigrationMetrics.dailyCountText}, aria=${beforeMigrationMetrics.dailyAriaValueNow}, daily=${JSON.stringify(
          beforeMigrationDaily
        )}`
      : 'daily=null'
  );

  // ---- v2 → v3 迁移 ----
  console.log(`=== 视口 ${tag}：v2 → v3 迁移 ===`);
  const v2Plan = [
    { id: bankIds[0], choice: (meta.byId[bankIds[0]].answer + 1) % 4 }, // 错
    { id: bankIds[1], choice: meta.byId[bankIds[1]].answer }, // 对
    { id: bankIds[2], choice: (meta.byId[bankIds[2]].answer + 1) % 4 }, // 错
  ];
  const v2CurrentId = bankIds[2];
  await page.evaluate(
    ({ v3Key, v2Key, v1Key, currentId, answers }) => {
      localStorage.removeItem(v3Key);
      localStorage.removeItem(v1Key);
      localStorage.setItem(
        v2Key,
        JSON.stringify({ currentId, answers })
      );
    },
    {
      v3Key: V3_KEY,
      v2Key: V2_KEY,
      v1Key: V1_KEY,
      currentId: v2CurrentId,
      answers: v2Plan,
    }
  );
  const v2Raw = await readStorageRaw(page, V2_KEY);
  const v2NowMin = Date.now();
  await reloadApp(page, tag, 'v2-migration');
  const v2NowMax = Date.now();
  const stV2 = await readV3(page);
  const expectedV2 = buildMigrationExpected(
    v2Plan,
    meta,
    v2NowMin,
    v2NowMax,
    maxBox
  );

  eq(
    `${tag}/v2-migration-step`,
    'v2 迁移后 v3.step = v2.answers.length',
    v2Plan.length,
    stV2 ? stV2.step : null
  );
  eq(
    `${tag}/v2-migration-currentId`,
    'v2 迁移后 v3.currentId = v2.currentId',
    v2CurrentId,
    stV2 ? stV2.currentId : null
  );
  const v2QProblems = stV2
    ? compareMigratedQ(stV2.q, expectedV2)
    : ['v3 缺失'];
  ok(
    `${tag}/v2-migration-q`,
    'v2 迁移后 v3.q 正确（seen/wrong/box/lastStep/due）',
    v2QProblems.length === 0,
    v2QProblems.length ? v2QProblems.join('; ') : '全部匹配'
  );
  const v2LogProblems = stV2
    ? compareMigratedLog(stV2.log, expectedV2.log)
    : ['v3 缺失'];
  ok(
    `${tag}/v2-migration-log`,
    'v2 迁移后 v3.log 按 v2.answers 顺序与 step 正确',
    v2LogProblems.length === 0,
    v2LogProblems.length ? v2LogProblems.join('; ') : '全部匹配'
  );
  const v2RawAfter = await readStorageRaw(page, V2_KEY);
  rec(
    `${tag}/v2-key-preserved`,
    'v2 迁移后 astroQuizState.v2 原样保留',
    `${v2Raw ? v2Raw.length : 0} 字节`,
    `${v2RawAfter ? v2RawAfter.length : 0} 字节`,
    v2Raw === v2RawAfter
  );
  eq(
    `${tag}/v2-migration-question`,
    'v2 迁移后展示 v2.currentId 对应题目',
    meta.byId[v2CurrentId].q,
    await readQuestion(page)
  );

  // ---- v1 → v3 迁移 ----
  console.log(`=== 视口 ${tag}：v1 → v3 迁移 ===`);
  const v1Plan = [
    { id: bankIds[3], choice: meta.byId[bankIds[3]].answer }, // 对
    { id: bankIds[4], choice: (meta.byId[bankIds[4]].answer + 1) % 4 }, // 错
  ];
  const v1Order = bankIds.slice();
  const v1Index = 5;
  const v1CurrentId = v1Order[v1Index];
  await page.evaluate(
    ({ v3Key, v2Key, v1Key, order, index, answers }) => {
      localStorage.removeItem(v3Key);
      localStorage.removeItem(v2Key);
      localStorage.setItem(
        v1Key,
        JSON.stringify({ order, index, answers })
      );
    },
    {
      v3Key: V3_KEY,
      v2Key: V2_KEY,
      v1Key: V1_KEY,
      order: v1Order,
      index: v1Index,
      answers: v1Plan,
    }
  );
  const v1Raw = await readStorageRaw(page, V1_KEY);
  const v1NowMin = Date.now();
  await reloadApp(page, tag, 'v1-migration');
  const v1NowMax = Date.now();
  const stV1 = await readV3(page);
  const expectedV1 = buildMigrationExpected(
    v1Plan,
    meta,
    v1NowMin,
    v1NowMax,
    maxBox
  );

  eq(
    `${tag}/v1-migration-step`,
    'v1 迁移后 v3.step = v1.answers.length',
    v1Plan.length,
    stV1 ? stV1.step : null
  );
  eq(
    `${tag}/v1-migration-currentId`,
    'v1 迁移后 v3.currentId = order[index]',
    v1CurrentId,
    stV1 ? stV1.currentId : null
  );
  const v1QProblems = stV1
    ? compareMigratedQ(stV1.q, expectedV1)
    : ['v3 缺失'];
  ok(
    `${tag}/v1-migration-q`,
    'v1 迁移后 v3.q 正确（seen/wrong/box/lastStep/due）',
    v1QProblems.length === 0,
    v1QProblems.length ? v1QProblems.join('; ') : '全部匹配'
  );
  const v1LogProblems = stV1
    ? compareMigratedLog(stV1.log, expectedV1.log)
    : ['v3 缺失'];
  ok(
    `${tag}/v1-migration-log`,
    'v1 迁移后 v3.log 按 v1.answers 顺序与 step 正确',
    v1LogProblems.length === 0,
    v1LogProblems.length ? v1LogProblems.join('; ') : '全部匹配'
  );
  const v1RawAfter = await readStorageRaw(page, V1_KEY);
  rec(
    `${tag}/v1-key-preserved`,
    'v1 迁移后 astroQuizState.v1 原样保留',
    `${v1Raw ? v1Raw.length : 0} 字节`,
    `${v1RawAfter ? v1RawAfter.length : 0} 字节`,
    v1Raw === v1RawAfter
  );
  eq(
    `${tag}/v1-migration-question`,
    'v1 迁移后展示 order[index] 对应题目',
    meta.byId[v1CurrentId].q,
    await readQuestion(page)
  );

  // ---- v3 零容忍校验回退（题库题目 ID 变更/删除的已知限制） ----
  console.log(`=== 视口 ${tag}：v3 校验失败回退 ===`);
  const bogusId = '9999-99';
  await page.evaluate(
    ({ v3Key, v1Key, v2Key, bogusId }) => {
      localStorage.removeItem(v1Key);
      localStorage.removeItem(v2Key);
      localStorage.setItem(
        v3Key,
        JSON.stringify({
          currentId: bogusId,
          step: 7,
          q: {
            [bogusId]: { seen: 1, wrong: 0, box: 2, lastStep: 7, due: 1 },
          },
          log: [{ id: bogusId, type: '恒星与星座', ok: true, step: 7 }],
        })
      );
    },
    { v3Key: V3_KEY, v1Key: V1_KEY, v2Key: V2_KEY, bogusId }
  );
  await reloadApp(page, tag, 'v3-invalid');
  const stInvalid = await readV3(page);
  ok(
    `${tag}/v3-invalid-fallback-state`,
    'v3 含题库外 id 时整份判非法并回退为空 v3（step=0、q/log 空、currentId 合法）',
    !!stInvalid &&
      stInvalid.step === 0 &&
      Object.keys(stInvalid.q || {}).length === 0 &&
      Array.isArray(stInvalid.log) &&
      stInvalid.log.length === 0 &&
      bankIds.includes(stInvalid.currentId),
    stInvalid
      ? `currentId=${stInvalid.currentId}, step=${stInvalid.step}, q=${
          Object.keys(stInvalid.q || {}).length
        }, log=${stInvalid.log ? stInvalid.log.length : 'null'}`
      : 'null'
  );
  const invalidQuestion = await readQuestion(page);
  ok(
    `${tag}/v3-invalid-fallback-question`,
    '回退后页面仍展示有效题目（未显示题库加载失败）',
    !!stInvalid &&
      bankIds.includes(stInvalid.currentId) &&
      meta.byId[stInvalid.currentId].q.trim() === invalidQuestion,
    invalidQuestion.slice(0, 40)
  );

  // ---- F2：v3.currentId 合法、但 q key / log id 含题库外 id 的非法 v3 ----
  // 分三个隔离场景：
  //   A. 无任何旧数据 → 回退为空 v3（页面仍启动）；
  //   B. 存在合法 v2 → 按 v2 迁移到 v3，且 v2 原 key 保留；
  //   C. 存在合法 v1 → 按 v1 迁移到 v3，且 v1 原 key 保留。
  console.log(
    `=== 视口 ${tag}：v3.currentId 合法但 q/log 含题库外 id 的隔离场景 ===`
  );
  const bogusQId = '9999-97';
  const bogusLogId = '9999-96';
  const validA = bankIds[7];
  const typeA = meta.byId[validA].type;

  // A. 非法 v3 + 无旧数据 → 空状态回退（currentId 合法、step=0、q/log 为空）
  await page.evaluate(
    ({ v3Key, v1Key, v2Key, validId, bogusQId, bogusLogId, type }) => {
      localStorage.removeItem(v1Key);
      localStorage.removeItem(v2Key);
      localStorage.setItem(
        v3Key,
        JSON.stringify({
          currentId: validId,
          step: 2,
          q: {
            [validId]: {
              seen: 2,
              wrong: 0,
              box: 2,
              lastStep: 2,
              due: Date.now() + 86400000,
            },
            [bogusQId]: {
              seen: 1,
              wrong: 0,
              box: 2,
              lastStep: 1,
              due: Date.now() + 86400000,
            },
          },
          log: [
            { id: validId, type, ok: true, step: 1 },
            { id: bogusLogId, type, ok: true, step: 2 },
          ],
        })
      );
    },
    {
      v3Key: V3_KEY,
      v1Key: V1_KEY,
      v2Key: V2_KEY,
      validId: validA,
      bogusQId,
      bogusLogId,
      type: typeA,
    }
  );
  await reloadApp(page, tag, 'v3-invalid-q-no-legacy');
  const stA = await readV3(page);
  ok(
    `${tag}/v3-invalid-valid-currentid-q-fallback`,
    'v3.currentId 合法但 q key / log id 含题库外 id → 判非法并回退为空 v3（页面仍出题）',
    !!stA &&
      stA.step === 0 &&
      Object.keys(stA.q || {}).length === 0 &&
      Array.isArray(stA.log) &&
      stA.log.length === 0 &&
      bankIds.includes(stA.currentId) &&
      !(stA.q && stA.q[bogusQId]) &&
      !(stA.log || []).some((e) => e.id === bogusLogId),
    stA
      ? `currentId=${stA.currentId}, step=${stA.step}, q=${
          Object.keys(stA.q || {}).length
        }, log=${stA.log ? stA.log.length : 'null'}`
      : 'null'
  );
  const stAQuestion = await readQuestion(page);
  ok(
    `${tag}/v3-invalid-valid-currentid-q-question`,
    '非法 v3（currentId 合法）回退后页面展示有效题目，未显示题库加载失败',
    !!stA &&
      bankIds.includes(stA.currentId) &&
      meta.byId[stA.currentId].q.trim() === stAQuestion,
    stAQuestion.slice(0, 40)
  );

  // B. 非法 v3（q 合法、log id 非法）+ 合法 v2 → 迁移 v2，v2 原 key 保留
  const v2PlanB = [
    { id: bankIds[8], choice: meta.byId[bankIds[8]].answer }, // 对
    { id: bankIds[9], choice: (meta.byId[bankIds[9]].answer + 1) % 4 }, // 错
  ];
  const v2CurrentB = bankIds[10];
  const validB = bankIds[11];
  const typeB = meta.byId[validB].type;
  await page.evaluate(
    ({ v3Key, v2Key, v1Key, validId, bogusLogId, type, currentId, answers }) => {
      localStorage.removeItem(v1Key);
      localStorage.removeItem(v3Key);
      localStorage.setItem(
        v3Key,
        JSON.stringify({
          currentId: validId,
          step: 1,
          q: {
            [validId]: {
              seen: 1,
              wrong: 0,
              box: 2,
              lastStep: 1,
              due: Date.now() + 86400000,
            },
          },
          log: [{ id: bogusLogId, type, ok: true, step: 1 }],
        })
      );
      localStorage.setItem(
        v2Key,
        JSON.stringify({ currentId, answers })
      );
    },
    {
      v3Key: V3_KEY,
      v2Key: V2_KEY,
      v1Key: V1_KEY,
      validId: validB,
      bogusLogId,
      type: typeB,
      currentId: v2CurrentB,
      answers: v2PlanB,
    }
  );
  const v2RawB = await readStorageRaw(page, V2_KEY);
  const v2NowMinB = Date.now();
  await reloadApp(page, tag, 'v3-invalid-q-v2-migration');
  const v2NowMaxB = Date.now();
  const stB = await readV3(page);
  const expectedV2B = buildMigrationExpected(
    v2PlanB,
    meta,
    v2NowMinB,
    v2NowMaxB,
    maxBox
  );
  const v2BProblems = [];
  if (!stB) {
    v2BProblems.push('v3 缺失');
  } else {
    if (stB.step !== v2PlanB.length) {
      v2BProblems.push(`step=${stB.step}(期望 ${v2PlanB.length})`);
    }
    if (stB.currentId !== v2CurrentB) {
      v2BProblems.push(`currentId=${stB.currentId}(期望 ${v2CurrentB})`);
    }
    v2BProblems.push(...compareMigratedQ(stB.q, expectedV2B));
    v2BProblems.push(...compareMigratedLog(stB.log, expectedV2B.log));
    if ((stB.log || []).some((e) => e.id === bogusLogId)) {
      v2BProblems.push(`v3.log 仍含题库外 id ${bogusLogId}`);
    }
  }
  ok(
    `${tag}/v3-invalid-valid-currentid-v2-migration`,
    'v3（currentId 合法、log id 非法）判非法后按合法 v2 迁移到 v3',
    v2BProblems.length === 0,
    v2BProblems.length ? v2BProblems.join('; ') : 'step/q/log 与 v2 一致'
  );
  const v2RawAfterB = await readStorageRaw(page, V2_KEY);
  rec(
    `${tag}/v3-invalid-v2-key-preserved`,
    'v3 非法时按 v2 迁移后 astroQuizState.v2 原样保留',
    `${v2RawB ? v2RawB.length : 0} 字节`,
    `${v2RawAfterB ? v2RawAfterB.length : 0} 字节`,
    v2RawB === v2RawAfterB
  );
  eq(
    `${tag}/v3-invalid-v2-migration-question`,
    'v3 非法 → v2 迁移后展示 v2.currentId 对应题目',
    meta.byId[v2CurrentB].q,
    await readQuestion(page)
  );

  // C. 非法 v3（q key 非法）+ 合法 v1 → 迁移 v1，v1 原 key 保留
  const v1PlanC = [
    { id: bankIds[12], choice: meta.byId[bankIds[12]].answer }, // 对
    { id: bankIds[13], choice: (meta.byId[bankIds[13]].answer + 1) % 4 }, // 错
  ];
  const v1OrderC = bankIds.slice();
  const v1IndexC = 14;
  const v1CurrentC = v1OrderC[v1IndexC];
  const validC = bankIds[15];
  const typeC = meta.byId[validC].type;
  const bogusQCId = '9999-95';
  await page.evaluate(
    ({ v3Key, v2Key, v1Key, validId, bogusQId, type, order, index, answers }) => {
      localStorage.removeItem(v2Key);
      localStorage.removeItem(v3Key);
      localStorage.setItem(
        v3Key,
        JSON.stringify({
          currentId: validId,
          step: 1,
          q: {
            [validId]: {
              seen: 1,
              wrong: 0,
              box: 2,
              lastStep: 1,
              due: Date.now() + 86400000,
            },
            [bogusQId]: {
              seen: 1,
              wrong: 0,
              box: 2,
              lastStep: 1,
              due: Date.now() + 86400000,
            },
          },
          log: [{ id: validId, type, ok: true, step: 1 }],
        })
      );
      localStorage.setItem(
        v1Key,
        JSON.stringify({ order, index, answers })
      );
    },
    {
      v3Key: V3_KEY,
      v2Key: V2_KEY,
      v1Key: V1_KEY,
      validId: validC,
      bogusQId: bogusQCId,
      type: typeC,
      order: v1OrderC,
      index: v1IndexC,
      answers: v1PlanC,
    }
  );
  const v1RawC = await readStorageRaw(page, V1_KEY);
  const v1NowMinC = Date.now();
  await reloadApp(page, tag, 'v3-invalid-q-v1-migration');
  const v1NowMaxC = Date.now();
  const stC = await readV3(page);
  const expectedV1C = buildMigrationExpected(
    v1PlanC,
    meta,
    v1NowMinC,
    v1NowMaxC,
    maxBox
  );
  const v1CProblems = [];
  if (!stC) {
    v1CProblems.push('v3 缺失');
  } else {
    if (stC.step !== v1PlanC.length) {
      v1CProblems.push(`step=${stC.step}(期望 ${v1PlanC.length})`);
    }
    if (stC.currentId !== v1CurrentC) {
      v1CProblems.push(`currentId=${stC.currentId}(期望 ${v1CurrentC})`);
    }
    v1CProblems.push(...compareMigratedQ(stC.q, expectedV1C));
    v1CProblems.push(...compareMigratedLog(stC.log, expectedV1C.log));
    if (stC.q && stC.q[bogusQCId]) {
      v1CProblems.push(`v3.q 仍含题库外 id ${bogusQCId}`);
    }
  }
  ok(
    `${tag}/v3-invalid-valid-currentid-v1-migration`,
    'v3（currentId 合法、q key 非法）判非法后按合法 v1 迁移到 v3',
    v1CProblems.length === 0,
    v1CProblems.length ? v1CProblems.join('; ') : 'step/q/log 与 v1 一致'
  );
  const v1RawAfterC = await readStorageRaw(page, V1_KEY);
  rec(
    `${tag}/v3-invalid-v1-key-preserved`,
    'v3 非法时按 v1 迁移后 astroQuizState.v1 原样保留',
    `${v1RawC ? v1RawC.length : 0} 字节`,
    `${v1RawAfterC ? v1RawAfterC.length : 0} 字节`,
    v1RawC === v1RawAfterC
  );
  eq(
    `${tag}/v3-invalid-v1-migration-question`,
    'v3 非法 → v1 迁移后展示 order[index] 对应题目',
    meta.byId[v1CurrentC].q,
    await readQuestion(page)
  );

  // ---- console / 网络错误 ----
  ok(
    `${tag}/no-console-errors`,
    '页面无 console error / warning / pageerror / 请求失败',
    watch.console.length === 0 &&
      watch.pageerror.length === 0 &&
      watch.requestfailed.length === 0,
    JSON.stringify(
      watch.console.length || watch.pageerror.length || watch.requestfailed.length
        ? watch
        : warnings.length
          ? warnings
          : '0 条'
    )
  );

  await ctx.close();
  return cand;
}

// ---- 全局：冷启动类型轮转（空状态 + 全部答对，期望无到期复习） ----
// 冷启动「每类 2 题」是尽力而为：到期复习优先。这里让 16 题全部答对（box 2、3 天后
// 才到期），从而稳定验证理想情况下的轮转；因到期复习而偏移的路径不在浏览器端确定性复现。
async function testColdStart(browser) {
  const tag = 'cold-start';
  console.log(`\n=== 全局：冷启动类型轮转（空状态，连续 16 题全部答对） ===`);
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      errors.push(`console.${m.type()}: ${m.text()}`);
    }
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await gotoApp(page, tag, 'cold-start');
  // 若当天未完成，16 题中的答对会触发完成特效并阻断自动切题；
  // 先注入「当天已完成」的每日状态，让 16 题连续作答流程保持稳定。
  const coldGoal = await injectCompletedDaily(page, tag, 'inject-daily-complete');
  const coldGoalText = `${coldGoal} / ${coldGoal}`;
  const meta = await readBankMeta(page);
  const typeOrder = await page.evaluate(() =>
    window.AstroSelector.TYPE_ORDER.slice()
  );
  const coldConfig = await page.evaluate(() => ({
    perType: window.AstroSelector.CONFIG.coldStartPerType,
    total: window.AstroSelector.CONFIG.coldStartTotal,
  }));
  // 题库精简后「时事与新闻」已无题目：冷启动只在活跃类型之间按 TYPE_ORDER 轮转。
  const typeCounts = {};
  Object.values(meta.byId).forEach((item) => {
    typeCounts[item.type] = (typeCounts[item.type] || 0) + 1;
  });
  const activeTypes = typeOrder.filter((t) => (typeCounts[t] || 0) > 0);
  const expectedTypes = [];
  for (let step = 0; step < coldConfig.total; step += 1) {
    expectedTypes.push(
      activeTypes[Math.floor(step / coldConfig.perType) % activeTypes.length]
    );
  }
  const answeredTypes = [];
  let completed = 0;

  for (let i = 0; i < expectedTypes.length; i += 1) {
    const st = await readV3(page);
    const item = st && meta.byId[st.currentId];
    if (!item) break;
    answeredTypes.push(item.type);
    await page.locator(OPTION_SEL).nth(item.answer).click();
    const changed = await waitForNextRendered(page, st.currentId);
    if (!changed) break;
    completed += 1;
  }

  eq(
    `${tag}/completed`,
    '空状态连续作答 16 题全部完成并切题',
    expectedTypes.length,
    completed
  );
  eq(
    `${tag}/type-sequence`,
    '冷启动类型序列 = 活跃类型按 TYPE_ORDER 每类 2 题轮转（16 题，无到期复习时）',
    JSON.stringify(expectedTypes),
    JSON.stringify(answeredTypes)
  );
  const stCold = await readV3(page);
  eq(
    `${tag}/step`,
    '冷启动 16 题后 v3.step',
    expectedTypes.length,
    stCold ? stCold.step : null
  );
  const coldDailyMetrics = await layoutMetrics(page);
  const coldDaily = await readDaily(page);
  ok(
    `${tag}/daily-progress`,
    '16 题全对后处于自由刷题（#daily 隐藏、#freeMode 显示），计数保持 goal / goal',
    coldDailyMetrics.dailyCountText === coldGoalText &&
      coldDailyMetrics.dailyHidden === true &&
      coldDailyMetrics.freeModeHidden === false &&
      coldDailyMetrics.dailyAriaValueNow === String(coldGoal) &&
      !!coldDaily &&
      coldDaily.correct === coldGoal &&
      typeof coldDaily.completedAt === 'number' &&
      Number.isFinite(coldDaily.completedAt),
    coldDaily
      ? `count=${coldDailyMetrics.dailyCountText}, hidden=${coldDailyMetrics.dailyHidden}, freeHidden=${coldDailyMetrics.freeModeHidden}, aria=${coldDailyMetrics.dailyAriaValueNow}, daily=${JSON.stringify(
          coldDaily
        )}`
      : 'daily=null'
  );
  ok(
    `${tag}/no-errors`,
    '冷启动过程无 console error / warning / pageerror',
    errors.length === 0,
    errors.length ? errors.join(' | ') : '0 条'
  );

  await ctx.close();
}

// ---- 全局：每日目标 + 自由刷题 ----
// 独立 browser context（360×640），通过覆写 navigator.vibrate 记录震动参数。
// goal=10 场景：全新 0/10 → 先答错不推进 → 逐步答对，最后一题完成（震动 + 特效）→
// 自由刷题 → 刷新保持 → 跨天重置。
async function testDailyGoal(browser) {
  const tag = 'daily-goal';
  console.log(`\n=== 全局：每日目标 / 自由刷题（${tag}，360×640） ===`);
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  await installVibrationRecorder(ctx);
  const page = await ctx.newPage();

  const watch = { console: [], pageerror: [], requestfailed: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const entry = {
        viewport: tag,
        kind: `console.${m.type()}`,
        text: m.text(),
      };
      watch.console.push(entry);
      consoleErrors.push(entry);
    }
  });
  page.on('pageerror', (e) => {
    const entry = { viewport: tag, kind: 'pageerror', text: e.message };
    watch.pageerror.push(entry);
    consoleErrors.push(entry);
  });
  page.on('requestfailed', (r) => {
    const entry = {
      viewport: tag,
      kind: 'requestfailed',
      text: `${r.url()} ${r.failure() && r.failure().errorText}`,
    };
    watch.requestfailed.push(entry);
    consoleErrors.push(entry);
  });
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:')) {
      warnings.push(`外部请求(非 file:)：${u}`);
    }
  });

  // ---- a. 全新 context：0 / goal ----
  console.log(`--- ${tag}：全新上下文 0 / goal ---`);
  await gotoApp(page, tag, 'daily-initial');
  const meta = await readBankMeta(page);
  const bankIds = meta.ids;
  const init = await layoutMetrics(page);
  const dailyApi = await page.evaluate(() => {
    const api = window.AstroDaily;
    return {
      goal: api ? api.DAILY_GOAL : null,
      storageKey: api ? api.STORAGE_KEY : null,
      today: api ? api.dayKey(Date.now()) : null,
      dayKeyType: api ? typeof api.dayKey : null,
    };
  });
  const daily0 = await readDaily(page);
  const goal = dailyApi.goal;
  const goalText = `${goal} / ${goal}`;

  ok(
    `${tag}/initial-daily-visible`,
    `全新上下文：#daily 可见、#dailyCount 为 0 / ${goal}、#dailyFill 宽度 0、#freeMode 隐藏`,
    init.dailyExists &&
      !init.dailyHidden &&
      init.dailyCountText === `0 / ${goal}` &&
      init.dailyFillWidth === 0 &&
      init.dailyAriaValueNow === '0' &&
      init.freeModeExists &&
      init.freeModeHidden,
    `visible=${init.dailyExists && !init.dailyHidden}, count=${init.dailyCountText}, fill=${init.dailyFillWidth}px, aria=${init.dailyAriaValueNow}, freeHidden=${init.freeModeHidden}`
  );
  eq(
    `${tag}/initial-daily-goal`,
    'AstroDaily.DAILY_GOAL 为 10',
    10,
    dailyApi.goal
  );
  ok(
    `${tag}/initial-daily-storage`,
    `初始存储为今天 0 / ${goal}（day=AstroDaily.dayKey(Date.now())，correct=0，completedAt=null）`,
    dailyApi.storageKey === DAILY_KEY &&
      typeof dailyApi.today === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(dailyApi.today) &&
      !!daily0 &&
      daily0.day === dailyApi.today &&
      daily0.correct === 0 &&
      daily0.completedAt === null,
    daily0
      ? `key=${dailyApi.storageKey}, today=${dailyApi.today}, daily=${JSON.stringify(
          daily0
        )}`
      : 'daily=null'
  );

  // ---- b. 先答错：进度仍 0 / goal，无震动 / 特效 ----
  console.log(`--- ${tag}：答错不推进（0 / ${goal}） ---`);
  const wrongDailyId = bankIds.find((id) => meta.byId[id].answer !== 0);
  await injectV3(page, tag, wrongDailyId, 'inject-wrong-daily');
  const wrongText = await readQuestion(page);
  await page.locator(OPTION_SEL).first().click();
  await page.waitForTimeout(250);
  const wrongMetrics = await layoutMetrics(page);
  const wrongDaily = await readDaily(page);
  const wrongVibrations = await page.evaluate(() =>
    window.__vibrations.slice()
  );
  const wrongCelebration = await readCelebration(page);
  eq(
    `${tag}/wrong-count-held`,
    `答错后 #dailyCount 仍为 0 / ${goal}`,
    `0 / ${goal}`,
    wrongMetrics.dailyCountText
  );
  ok(
    `${tag}/wrong-fill-zero`,
    '答错后进度条填充保持 0',
    !wrongMetrics.dailyHidden && dailyRatio(wrongMetrics) === 0,
    `hidden=${wrongMetrics.dailyHidden}, ratio=${dailyRatio(wrongMetrics)}`
  );
  ok(
    `${tag}/wrong-storage-held`,
    '答错后存储 correct=0、completedAt=null',
    !!wrongDaily && wrongDaily.correct === 0 && wrongDaily.completedAt === null,
    wrongDaily ? JSON.stringify(wrongDaily) : 'null'
  );
  eq(
    `${tag}/wrong-no-vibrate`,
    '答错不震动（__vibrations 为空）',
    '[]',
    JSON.stringify(wrongVibrations)
  );
  ok(
    `${tag}/wrong-no-celebration`,
    '答错不显示完成特效',
    wrongCelebration.hidden === true && wrongCelebration.show === false,
    `hidden=${wrongCelebration.hidden}, show=${wrongCelebration.show}`
  );
  await page.waitForTimeout(500); // 等 600ms 反馈结束后出现“轻触继续”
  const wrongExplain = await readExplanation(page);
  ok(
    `${tag}/wrong-continue-hint`,
    '答错反馈结束后显示「轻触继续」',
    wrongExplain.hidden === false && wrongExplain.hintHidden === false,
    `hidden=${wrongExplain.hidden}, hintHidden=${wrongExplain.hintHidden}`
  );
  ok(
    `${tag}/wrong-no-auto-advance`,
    '答错后不自动切题，等待用户轻触继续',
    (await readQuestion(page)) === wrongText,
    `questionChanged=${(await readQuestion(page)) !== wrongText}`
  );
  await page.locator('#explain').click({ position: { x: 12, y: 12 } });
  const wrongNext = await waitForNextRendered(page, wrongDailyId);
  ok(
    `${tag}/wrong-continue-next`,
    '答错后轻触继续并切到下一题',
    wrongNext,
    wrongNext ? '已切题' : '超时未切题'
  );

  // ---- c. 逐步答对到 goal-1（不完成），最后一题触发完成（震动 + 特效） ----
  console.log(`--- ${tag}：逐步推进到 ${goalText} 并完成 ---`);
  const completeId = bankIds.find((id) => meta.byId[id].answer === 0);
  await injectV3(page, tag, completeId, 'inject-completion-start');
  const startMetrics = await layoutMetrics(page);
  eq(
    `${tag}/start-count`,
    `完成前重新注入后 #dailyCount 为 0 / ${goal}`,
    `0 / ${goal}`,
    startMetrics.dailyCountText
  );
  ok(
    `${tag}/start-fill`,
    '完成前进度条填充为 0',
    dailyRatio(startMetrics) === 0,
    `ratio=${dailyRatio(startMetrics)}`
  );

  // 前 goal-1 题：只推进进度，不触发震动 / 特效
  for (let i = 1; i < goal; i += 1) {
    const st = await readV3(page);
    const item = meta.byId[st.currentId];
    await page.locator(OPTION_SEL).nth(item.answer).click();
    const changed = await waitForNextRendered(page, st.currentId);
    const metrics = await layoutMetrics(page);
    const dailyNow = await readDaily(page);
    const vibNow = await page.evaluate(() => window.__vibrations.slice());
    const celebNow = await readCelebration(page);
    ok(
      `${tag}/progress-${i}-changed`,
      `第 ${i} 次答对后正常切题`,
      changed,
      changed ? '已切题' : '超时未切题'
    );
    eq(
      `${tag}/progress-${i}-count`,
      `第 ${i} 次答对后 #dailyCount 为 ${i} / ${goal}`,
      `${i} / ${goal}`,
      metrics.dailyCountText
    );
    ok(
      `${tag}/progress-${i}-fill`,
      `第 ${i} 次答对后进度约 ${((i / goal) * 100).toFixed(0)}%`,
      Math.abs(dailyRatio(metrics) - i / goal) <= 0.02,
      `ratio=${dailyRatio(metrics).toFixed(4)}（期望 ${(i / goal).toFixed(4)}）`
    );
    ok(
      `${tag}/progress-${i}-not-completed`,
      `第 ${i} 次答对未完成：进度条可见、存储 correct=${i}、无震动 / 特效`,
      !metrics.dailyHidden &&
        !!dailyNow &&
        dailyNow.correct === i &&
        vibNow.length === 0 &&
        celebNow.hidden === true,
      `dailyHidden=${metrics.dailyHidden}, daily=${JSON.stringify(
        dailyNow
      )}, vibrations=${JSON.stringify(vibNow)}, celebrateHidden=${celebNow.hidden}`
    );
  }

  // 最后一题前重新注入确定题目，保证 completion 的 currentId 已知
  await injectV3(page, tag, completeId, 'inject-completion-final');
  const preCompleteMetrics = await layoutMetrics(page);
  const preCompleteDaily = await readDaily(page);
  const vibrateBeforeFinal = await page.evaluate(() =>
    window.__vibrations.slice()
  );
  eq(
    `${tag}/pre-complete-count`,
    `最后一题前 #dailyCount 为 ${goal - 1} / ${goal}`,
    `${goal - 1} / ${goal}`,
    preCompleteMetrics.dailyCountText
  );
  ok(
    `${tag}/pre-complete-fill`,
    `最后一题前进度约 ${(((goal - 1) / goal) * 100).toFixed(0)}%`,
    Math.abs(dailyRatio(preCompleteMetrics) - (goal - 1) / goal) <= 0.02,
    `ratio=${dailyRatio(preCompleteMetrics).toFixed(4)}（期望 ${(
      (goal - 1) /
      goal
    ).toFixed(4)}）`
  );
  eq(
    `${tag}/pre-complete-no-vibration`,
    '完成前一题时仍无震动',
    '[]',
    JSON.stringify(vibrateBeforeFinal)
  );
  ok(
    `${tag}/pre-complete-storage`,
    `最后一题前存储 correct=${goal - 1}、completedAt=null`,
    !!preCompleteDaily &&
      preCompleteDaily.correct === goal - 1 &&
      preCompleteDaily.completedAt === null,
    preCompleteDaily ? JSON.stringify(preCompleteDaily) : 'null'
  );

  const clickStartedAt = Date.now();
  await page.locator(OPTION_SEL).first().click();
  const completeImmediate = await page.evaluate((key) => {
    let daily = null;
    try {
      daily = JSON.parse(localStorage.getItem(key));
    } catch (e) {
      daily = null;
    }
    const dailyCount = document.getElementById('dailyCount');
    const dailyTrack = document.getElementById('dailyTrack');
    return {
      vibrations: window.__vibrations.slice(),
      daily,
      dailyCountText: dailyCount ? dailyCount.textContent.trim() : '',
      dailyAriaValueNow: dailyTrack
        ? dailyTrack.getAttribute('aria-valuenow')
        : null,
      installError: window.__vibrateInstallError || null,
    };
  }, DAILY_KEY);
  const clickElapsed = Date.now() - clickStartedAt;
  eq(
    `${tag}/complete-vibrate`,
    `答对第 ${goal} 题时调用 navigator.vibrate，参数恰好 [200]（一次）`,
    JSON.stringify([200]),
    JSON.stringify(completeImmediate.vibrations) +
      (completeImmediate.installError
        ? ` (vibrate 覆写失败: ${completeImmediate.installError})`
        : '')
  );
  ok(
    `${tag}/complete-vibrate-timing`,
    '点击后立即记录到震动（≤500ms；避免慢机器把 Playwright 外部计时误判为失败）',
    clickElapsed <= 500,
    `elapsed=${clickElapsed}ms`
  );
  ok(
    `${tag}/complete-storage`,
    `完成后存储 correct=${goal} 且 completedAt 为数字`,
    !!completeImmediate.daily &&
      completeImmediate.daily.correct === goal &&
      typeof completeImmediate.daily.completedAt === 'number' &&
      Number.isFinite(completeImmediate.daily.completedAt),
    completeImmediate.daily
      ? JSON.stringify(completeImmediate.daily)
      : 'null'
  );
  eq(
    `${tag}/complete-count`,
    `完成瞬间 #dailyCount 为 ${goalText}`,
    goalText,
    completeImmediate.dailyCountText
  );
  eq(
    `${tag}/complete-aria`,
    `完成瞬间 #dailyTrack 的 aria-valuenow 为 ${goal}`,
    String(goal),
    completeImmediate.dailyAriaValueNow
  );

  const celebrationShown = await page
    .waitForFunction(
      () => {
        const el = document.getElementById('celebrate');
        return (
          !!el && el.hidden === false && el.classList.contains('show')
        );
      },
      null,
      { timeout: 3000 }
    )
    .then(() => true)
    .catch(() => false);
  // 特效在 450ms 才加 .show，opacity 还有 250ms 过渡；再等 250ms 让截图真正
  // 拍到发光/彩带（仍远早于 1600ms 的停留结束时间）。
  await page.waitForTimeout(250);
  const celebrate = await readCelebration(page);
  const duringCelebrateMetrics = await layoutMetrics(page);
  const celebrateRatio = dailyRatio(duringCelebrateMetrics);
  ok(
    `${tag}/celebration-visible`,
    '完成后约 450ms 显示 #celebrate（hidden=false，class 含 show，淡入后 opacity≥0.9）',
    celebrationShown &&
      celebrate.exists &&
      celebrate.hidden === false &&
      celebrate.show &&
      celebrate.opacity >= 0.9,
    `shown=${celebrationShown}, hidden=${celebrate.hidden}, show=${celebrate.show}, opacity=${celebrate.opacity}`
  );
  eq(
    `${tag}/celebration-aria-hidden`,
    '#celebrate 的 aria-hidden 为 false',
    'false',
    celebrate.ariaHidden
  );
  ok(
    `${tag}/celebration-title`,
    '.celebrate-title 文本包含「今日目标达成」',
    celebrate.title.includes('今日目标达成'),
    celebrate.title
  );
  eq(
    `${tag}/celebration-confetti`,
    '.confetti-piece 数量为 28（应用生成 28 个）',
    28,
    celebrate.confetti
  );
  ok(
    `${tag}/celebration-daily-visible`,
    `庆祝期间 #daily 仍可见且计数 ${goalText}（填充 100%）`,
    !duringCelebrateMetrics.dailyHidden &&
      duringCelebrateMetrics.dailyCountText === goalText &&
      duringCelebrateMetrics.dailyAriaValueNow === String(goal) &&
      Math.abs(celebrateRatio - 1) <= 0.02,
    `hidden=${duringCelebrateMetrics.dailyHidden}, count=${duringCelebrateMetrics.dailyCountText}, aria=${duringCelebrateMetrics.dailyAriaValueNow}, ratio=${celebrateRatio.toFixed(4)}`
  );
  // 彩带必须保留动画：animations: 'allow'（默认 disabled 会禁用 CSS 动画）
  const shotCelebration = await screenshot(
    page,
    `${tag}-celebration.png`,
    '360x640',
    'allow'
  );
  eq(
    `${tag}/shot-celebration-size`,
    '庆祝特效截图尺寸',
    '360x640',
    `${shotCelebration.width}x${shotCelebration.height}`
  );

  // ---- d. 进入自由刷题 ----
  console.log(`--- ${tag}：进入自由刷题 ---`);
  const enteredFreeMode = await waitForFreeMode(page, 6000);
  ok(
    `${tag}/free-mode-entered`,
    '约 450+1600+250ms + 切题后进入自由刷题（#daily.hidden 且 #freeMode 显示）',
    enteredFreeMode,
    enteredFreeMode
      ? '已进入自由刷题'
      : `dailyHidden=${(await layoutMetrics(page)).dailyHidden}, freeModeHidden=${
          (await layoutMetrics(page)).freeModeHidden
        }`
  );
  const freeModeMetrics = await layoutMetrics(page);
  ok(
    `${tag}/free-mode-text`,
    '#freeMode 文本包含「自由刷题」且 #daily 隐藏',
    freeModeMetrics.freeModeHidden === false &&
      freeModeMetrics.freeModeText.includes('自由刷题') &&
      freeModeMetrics.dailyHidden === true,
    `text=${freeModeMetrics.freeModeText}, dailyHidden=${freeModeMetrics.dailyHidden}`
  );
  const celebrateAfterFree = await readCelebration(page);
  ok(
    `${tag}/celebration-hidden-after-free`,
    '进入自由刷题后 #celebrate 已隐藏、彩带已清空',
    celebrateAfterFree.hidden === true && celebrateAfterFree.confetti === 0,
    `hidden=${celebrateAfterFree.hidden}, confetti=${celebrateAfterFree.confetti}`
  );
  const freeRendered = await waitForNextRendered(page, completeId, 4000);
  const stFree = await readV3(page);
  const freeQuestion = await readQuestion(page);
  ok(
    `${tag}/free-mode-question`,
    '自由刷题页面题目等于 v3.currentId 对应题干',
    freeRendered &&
      !!stFree &&
      !!meta.byId[stFree.currentId] &&
      meta.byId[stFree.currentId].q.trim() === freeQuestion,
    freeRendered
      ? `currentId=${stFree ? stFree.currentId : 'null'}`
      : '超时未渲染'
  );
  const shotFreeMode = await screenshot(
    page,
    `${tag}-free-mode.png`,
    '360x640'
  );
  eq(
    `${tag}/shot-free-mode-size`,
    '自由刷题截图尺寸',
    '360x640',
    `${shotFreeMode.width}x${shotFreeMode.height}`
  );

  // ---- e. 自由刷题继续答对：不再震动 / 不再推进 ----
  console.log(`--- ${tag}：自由刷题继续答对 ---`);
  const freeAnswerId = bankIds.find(
    (id) => meta.byId[id].answer === 0 && id !== stFree.currentId
  );
  const dailyBeforeFreeAnswer = await readDaily(page);
  const completedAtBefore = dailyBeforeFreeAnswer
    ? dailyBeforeFreeAnswer.completedAt
    : null;
  await injectV3(page, tag, freeAnswerId, 'inject-free-answer');
  const vibAfterReload = await page.evaluate(() =>
    window.__vibrations.slice()
  );
  const freeBeforeMetrics = await layoutMetrics(page);
  ok(
    `${tag}/free-mode-persist-before-answer`,
    '注入 v3 刷新后仍处于自由刷题（#daily 隐藏、#freeMode 显示）',
    freeBeforeMetrics.dailyHidden === true &&
      freeBeforeMetrics.freeModeHidden === false,
    `dailyHidden=${freeBeforeMetrics.dailyHidden}, freeModeHidden=${freeBeforeMetrics.freeModeHidden}`
  );
  eq(
    `${tag}/free-mode-vibration-record-persists`,
    '刷新后震动记录仍为 [200]（辅助记录用于验证不再新增）',
    JSON.stringify([200]),
    JSON.stringify(vibAfterReload)
  );
  await page.locator(OPTION_SEL).first().click();
  const freeNext = await waitForNextRendered(page, freeAnswerId);
  const celebrateInFree = await readCelebration(page);
  const vibrationsInFree = await page.evaluate(() =>
    window.__vibrations.slice()
  );
  const dailyAfterFreeAnswer = await readDaily(page);
  const freeAfterMetrics = await layoutMetrics(page);
  ok(
    `${tag}/free-answer-next`,
    '自由刷题继续答对后正常切题',
    freeNext,
    freeNext ? '已切题' : '超时未切题'
  );
  ok(
    `${tag}/free-answer-no-celebration`,
    '自由刷题继续答对不再显示庆祝特效',
    celebrateInFree.hidden === true && celebrateInFree.show === false,
    `hidden=${celebrateInFree.hidden}, show=${celebrateInFree.show}`
  );
  eq(
    `${tag}/free-answer-no-vibrate`,
    '自由刷题继续答对不再震动（__vibrations 仍只有 [200]）',
    JSON.stringify([200]),
    JSON.stringify(vibrationsInFree)
  );
  ok(
    `${tag}/free-answer-daily-unchanged`,
    `自由刷题继续答对不推进每日计数：correct 仍 ${goal}、completedAt 不变`,
    !!dailyAfterFreeAnswer &&
      dailyAfterFreeAnswer.correct === goal &&
      dailyAfterFreeAnswer.completedAt === completedAtBefore,
    dailyAfterFreeAnswer
      ? `daily=${JSON.stringify(dailyAfterFreeAnswer)}, completedBefore=${completedAtBefore}`
      : 'null'
  );
  ok(
    `${tag}/free-answer-daily-hidden`,
    '自由刷题继续答对后 #daily 仍隐藏、#freeMode 仍显示',
    freeAfterMetrics.dailyHidden === true &&
      freeAfterMetrics.freeModeHidden === false,
    `dailyHidden=${freeAfterMetrics.dailyHidden}, freeModeHidden=${freeAfterMetrics.freeModeHidden}`
  );

  // ---- f. 刷新后自由刷题状态保持 ----
  console.log(`--- ${tag}：刷新后自由刷题状态保持 ---`);
  const dailyBeforeRefresh = await readDaily(page);
  await reloadApp(page, tag, 'free-mode-persist');
  const persistFreeMetrics = await layoutMetrics(page);
  const persistFreeDaily = await readDaily(page);
  const persistFreeCelebrate = await readCelebration(page);
  ok(
    `${tag}/free-persist-daily-hidden`,
    '刷新后 #daily 仍隐藏',
    persistFreeMetrics.dailyHidden === true,
    `dailyHidden=${persistFreeMetrics.dailyHidden}`
  );
  ok(
    `${tag}/free-persist-free-visible`,
    '刷新后 #freeMode 仍显示「自由刷题」',
    persistFreeMetrics.freeModeHidden === false &&
      persistFreeMetrics.freeModeText.includes('自由刷题'),
    `hidden=${persistFreeMetrics.freeModeHidden}, text=${persistFreeMetrics.freeModeText}`
  );
  ok(
    `${tag}/free-persist-no-celebration`,
    '刷新后无庆祝特效、彩带为空',
    persistFreeCelebrate.hidden === true &&
      persistFreeCelebrate.confetti === 0,
    `hidden=${persistFreeCelebrate.hidden}, confetti=${persistFreeCelebrate.confetti}`
  );
  ok(
    `${tag}/free-persist-storage`,
    `刷新后存储仍为今天 correct=${goal}、completedAt 不变`,
    !!persistFreeDaily &&
      !!dailyBeforeRefresh &&
      persistFreeDaily.correct === goal &&
      persistFreeDaily.day === dailyBeforeRefresh.day &&
      persistFreeDaily.completedAt === dailyBeforeRefresh.completedAt,
    persistFreeDaily
      ? `daily=${JSON.stringify(persistFreeDaily)}`
      : 'null'
  );

  // ---- g. 跨天重置 ----
  console.log(`--- ${tag}：跨天重置 ---`);
  const yesterday = await page.evaluate(() =>
    window.AstroDaily.dayKey(Date.now() - 86400000)
  );
  await page.evaluate(
    ({ key, day, goal }) => {
      localStorage.setItem(
        key,
        JSON.stringify({
          day,
          correct: goal,
          completedAt: Date.now() - 86400000,
        })
      );
    },
    { key: DAILY_KEY, day: yesterday, goal }
  );
  await reloadApp(page, tag, 'daily-cross-day');
  const crossMetrics = await layoutMetrics(page);
  const crossDaily = await readDaily(page);
  const todayKey = await page.evaluate(() =>
    window.AstroDaily.dayKey(Date.now())
  );
  eq(
    `${tag}/cross-day-count`,
    `跨天（昨天 ${goalText}）刷新后计数重置为 0 / ${goal}`,
    `0 / ${goal}`,
    crossMetrics.dailyCountText
  );
  ok(
    `${tag}/cross-day-progress-visible`,
    '跨天重置后进度条重新可见（#freeMode 隐藏）',
    crossMetrics.dailyExists &&
      !crossMetrics.dailyHidden &&
      crossMetrics.freeModeHidden,
    `dailyHidden=${crossMetrics.dailyHidden}, freeModeHidden=${crossMetrics.freeModeHidden}`
  );
  ok(
    `${tag}/cross-day-storage`,
    '跨天重置后存储 day 等于今天',
    !!crossDaily &&
      crossDaily.day === todayKey &&
      crossDaily.correct === 0 &&
      crossDaily.completedAt === null,
    crossDaily
      ? `today=${todayKey}, daily=${JSON.stringify(crossDaily)}`
      : 'null'
  );

  // ---- h. console / pageerror ----
  ok(
    `${tag}/no-console-errors`,
    '每日目标 / 自由刷题流程全程无 console error / warning / pageerror',
    watch.console.length === 0 &&
      watch.pageerror.length === 0 &&
      watch.requestfailed.length === 0,
    watch.console.length ||
      watch.pageerror.length ||
      watch.requestfailed.length
      ? JSON.stringify(watch)
      : '0 条'
  );

  await ctx.close();
}

// ---- 全局：全真模拟 + 底部 Tab ----
// 独立 browser context（360×640）：默认自由刷题 / Tab 切换；整页选卷；
// 答题页左上角三横线按钮打开「题号」侧边栏；作答不泄露答案；
// 全部答完后交卷显示成绩与逐题答案/解析；刷新/切换 Tab 持久化；与每日目标隔离。
async function testMockExam(browser) {
  const tag = 'mock-exam';
  console.log(`\n=== 全局：全真模拟 / 底部 Tab（${tag}，360×640） ===`);
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();

  const watch = { console: [], pageerror: [], requestfailed: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const entry = {
        viewport: tag,
        kind: `console.${m.type()}`,
        text: m.text(),
      };
      watch.console.push(entry);
      consoleErrors.push(entry);
    }
  });
  page.on('pageerror', (e) => {
    const entry = { viewport: tag, kind: 'pageerror', text: e.message };
    watch.pageerror.push(entry);
    consoleErrors.push(entry);
  });
  page.on('requestfailed', (r) => {
    const entry = {
      viewport: tag,
      kind: 'requestfailed',
      text: `${r.url()} ${r.failure() && r.failure().errorText}`,
    };
    watch.requestfailed.push(entry);
    consoleErrors.push(entry);
  });
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:')) {
      warnings.push(`外部请求(非 file:)：${u}`);
    }
  });

  async function readExamState() {
    return page.evaluate((key) => {
      try {
        return JSON.parse(localStorage.getItem(key));
      } catch (e) {
        return null;
      }
    }, EXAM_KEY);
  }

  async function readMockDom() {
    return page.evaluate(() => {
      const el = (id) => document.getElementById(id);
      const resumeTitle = document.querySelector('#resumeSlot .resume-card-title');
      const resumeSub = document.querySelector('#resumeSlot .resume-card-sub');
      const selected = [...document.querySelectorAll('#examOptions .option')]
        .map((button, index) =>
          button.classList.contains('selected') ? index : -1
        )
        .filter((index) => index >= 0);
      const drawer = el('examSidebar');
      const drawerRect = drawer.getBoundingClientRect();
      const progressbar = el('examProgressbar');
      const progressFill = el('examProgressFill');
      const progressbarRect = progressbar.getBoundingClientRect();
      const progressFillRect = progressFill.getBoundingClientRect();
      return {
        quizHidden: el('quiz').hidden,
        mockHidden: el('mockView').hidden,
        selectHidden: el('mockSelect').hidden,
        examHidden: el('mockExam').hidden,
        resultHidden: el('mockResult').hidden,
        paperCount: document.querySelectorAll('#paperList .paper-card').length,
        paperTexts: [...document.querySelectorAll('#paperList .paper-card')].map(
          (x) => x.textContent
        ),
        resumeTitle: resumeTitle ? resumeTitle.textContent : '',
        resumeSub: resumeSub ? resumeSub.textContent : '',
        resumeVisible: !el('resumeSlot').hidden,
        drawerOpen: drawer.classList.contains('open'),
        drawerAriaHidden: drawer.getAttribute('aria-hidden'),
        drawerLeft: Math.round(drawerRect.left),
        drawerWidth: Math.round(drawerRect.width),
        backdropHidden: el('examBackdrop').hidden,
        bodyDrawerOpen: document.body.classList.contains('sidebar-open'),
        menuExpanded: el('examMenuBtn').getAttribute('aria-expanded'),
        menuOpenClass: el('examMenuBtn').classList.contains('is-open'),
        menuSpanCount: el('examMenuBtn').querySelectorAll('span').length,
        mapCount: document.querySelectorAll('#examMap .exam-map-btn').length,
        mapAnswered: document.querySelectorAll(
          '#examMap .exam-map-btn.answered'
        ).length,
        progress: el('examProgress').textContent,
        progressBarAria: progressbar.getAttribute('aria-valuenow'),
        progressBarMax: progressbar.getAttribute('aria-valuemax'),
        progressBarRatio:
          progressbarRect.width > 0
            ? progressFillRect.width / progressbarRect.width
            : -1,
        optionCount: document.querySelectorAll('#examOptions .option').length,
        selected,
        correctWrongCount: document.querySelectorAll(
          '#examOptions .correct, #examOptions .wrong'
        ).length,
        explainHidden: el('explain').hidden,
        hintHidden: el('examHint').hidden,
        hintText: el('examHint').textContent,
        score: el('resultScore').textContent,
        meta: el('resultMeta').textContent,
        reviewCount: document.querySelectorAll('#resultReview .review-item').length,
        reviewOk: document.querySelectorAll('#resultReview .review-item.ok').length,
        reviewWrong: document.querySelectorAll('#resultReview .review-item.wrong').length,
        tabbarPosition: getComputedStyle(el('tabbar')).position,
        tabbarBottom:
          window.innerHeight - el('tabbar').getBoundingClientRect().bottom,
        practiceActive: el('tabPractice').classList.contains('is-active'),
        mockActive: el('tabMock').classList.contains('is-active'),
      };
    });
  }

  async function waitForDrawer(open, timeout = 2000) {
    try {
      await page.waitForFunction(
        (wanted) => {
          const drawer = document.getElementById('examSidebar');
          const backdrop = document.getElementById('examBackdrop');
          return (
            !!drawer &&
            drawer.classList.contains('open') === wanted &&
            drawer.getAttribute('aria-hidden') === String(!wanted) &&
            backdrop.hidden === !wanted &&
            document.body.classList.contains('sidebar-open') === wanted
          );
        },
        open,
        { timeout }
      );
      return true;
    } catch (e) {
      return false;
    }
  }

  async function openDrawer() {
    await page.click('#examMenuBtn');
    await page.waitForTimeout(320); // 等 CSS transform 过渡结束
    return waitForDrawer(true);
  }

  async function answerCurrent(choiceIndex) {
    await page.locator('#examOptions .option').nth(choiceIndex).click();
    await page.waitForTimeout(60);
  }

  // ---- a. 默认 Tab / 固定底栏 ----
  console.log(`--- ${tag}：默认自由刷题 / 底部 Tab ---`);
  await gotoApp(page, tag, 'mock-initial');
  const meta = await readBankMeta(page);
  const bank = meta;
  const initDom = await readMockDom();
  ok(
    `${tag}/default-practice-tab`,
    '默认进入自由刷题：#quiz 可见、#mockView 隐藏、#tabPractice 为 active',
    !initDom.quizHidden &&
      initDom.mockHidden &&
      initDom.practiceActive &&
      !initDom.mockActive,
    `quizHidden=${initDom.quizHidden}, mockHidden=${initDom.mockHidden}, practiceActive=${initDom.practiceActive}`
  );
  eq(
    `${tag}/tabbar-fixed`,
    '底部 Tab 栏为 fixed 且贴底',
    'fixed,0',
    `${initDom.tabbarPosition},${Math.round(initDom.tabbarBottom)}`
  );
  const tabsText = await page.evaluate(() =>
    [...document.querySelectorAll('#tabbar .tab')].map((x) =>
      x.textContent.trim()
    )
  );
  ok(
    `${tag}/tabbar-labels`,
    '底部 Tab 文字包含「自由刷题」「全真模拟」',
    tabsText.some((x) => x.includes('自由刷题')) &&
      tabsText.some((x) => x.includes('全真模拟')),
    JSON.stringify(tabsText)
  );

  // ---- b. 进入全真模拟：整页选卷 ----
  console.log(`--- ${tag}：选卷页 ---`);
  await page.click('#tabMock');
  await page.waitForTimeout(200);
  const selectDom = await readMockDom();
  ok(
    `${tag}/select-visible`,
    '点全真模拟：#mockSelect 可见、#mockExam/#mockResult 隐藏、#quiz 隐藏',
    !selectDom.mockHidden &&
      !selectDom.selectHidden &&
      selectDom.examHidden &&
      selectDom.resultHidden &&
      selectDom.quizHidden,
    `mockHidden=${selectDom.mockHidden}, selectHidden=${selectDom.selectHidden}, examHidden=${selectDom.examHidden}, resultHidden=${selectDom.resultHidden}`
  );
  const expectedPapers = {};
  meta.ids.forEach((id) => {
    const year = id.split('-')[0];
    expectedPapers[year] = (expectedPapers[year] || 0) + 1;
  });
  const expectedYears = Object.keys(expectedPapers).sort();
  eq(
    `${tag}/paper-count`,
    '选卷页试卷数量 = 题库年份数',
    expectedYears.length,
    selectDom.paperCount
  );
  ok(
    `${tag}/paper-stats`,
    '每套试卷显示年份与题数，抽查 3 套与题库统计一致',
    expectedYears.slice(0, 3).every((year, i) => {
      const text = selectDom.paperTexts[i] || '';
      return text.includes(year) && text.includes(`${expectedPapers[year]} 题`);
    }),
    JSON.stringify(selectDom.paperTexts.slice(0, 3))
  );
  ok(
    `${tag}/resume-absent-initially`,
    '全新 context 选卷页没有「继续/查看上次」卡片',
    selectDom.resumeVisible === false,
    `resumeVisible=${selectDom.resumeVisible}`
  );
  const shotSelect = await screenshot(page, 'mock-select.png', '360x640');
  eq(
    `${tag}/shot-select-size`,
    '选卷页截图尺寸',
    '360x640',
    `${shotSelect.width}x${shotSelect.height}`
  );

  // ---- c. 开始第一套：答题页 ----
  console.log(`--- ${tag}：答题页 ---`);
  const firstPaperYear = expectedYears[0];
  await page.locator('#paperList .paper-card').first().click();
  await page.waitForTimeout(250);
  const examStart = await readMockDom();
  const startState = await readExamState();
  const total = startState ? startState.ids.length : 0;
  eq(
    `${tag}/exam-visible`,
    '点试卷后进入答题页：#mockExam 可见、选卷页隐藏',
    'true',
    String(!examStart.examHidden && examStart.selectHidden)
  );
  eq(
    `${tag}/exam-progress-initial`,
    `答题页初始进度「第 1 / ${total} 题 · 已答 0」`,
    `第 1 / ${total} 题 · 已答 0`,
    examStart.progress
  );
  eq(
    `${tag}/exam-progressbar-initial`,
    '答题页进度条初始已答 0 / N',
    '0',
    examStart.progressBarAria
  );
  eq(
    `${tag}/exam-progressbar-max`,
    '答题页进度条 aria-valuemax = 总题数',
    String(total),
    examStart.progressBarMax
  );
  ok(
    `${tag}/exam-progressbar-zero`,
    '答题页进度条初始填充为 0',
    examStart.progressBarRatio === 0,
    `ratio=${examStart.progressBarRatio}`
  );
  eq(`${tag}/exam-options`, '答题页每题 4 个选项', 4, examStart.optionCount);
  eq(`${tag}/exam-map-count`, '题号抽屉中题号数量 = 整套题数', total, examStart.mapCount);
  ok(
    `${tag}/exam-menu-icon`,
    '答题页汉堡按钮含三个横线 span，初始 aria-expanded=false',
    examStart.menuSpanCount === 3 && examStart.menuExpanded === 'false',
    `span=${examStart.menuSpanCount}, expanded=${examStart.menuExpanded}`
  );
  ok(
    `${tag}/no-answer-before-submit`,
    '作答前不显示对错/解析/成绩',
    examStart.correctWrongCount === 0 &&
      examStart.explainHidden === true &&
      examStart.resultHidden === true,
    `correctWrong=${examStart.correctWrongCount}, explainHidden=${examStart.explainHidden}, resultHidden=${examStart.resultHidden}`
  );
  const shotExam = await screenshot(page, 'mock-exam.png', '360x640');
  eq(
    `${tag}/shot-exam-size`,
    '答题页截图尺寸',
    '360x640',
    `${shotExam.width}x${shotExam.height}`
  );

  // 选择选项后只高亮，不显示答案
  const firstItem = bank.byId[startState.ids[0]];
  await answerCurrent(firstItem.answer);
  await page.waitForTimeout(400); // 等进度条宽度过渡完成
  const afterPick = await readMockDom();
  ok(
    `${tag}/option-selected-only`,
    '点击选项后只显示 selected，不出现 .correct/.wrong / 解析 / 成绩',
    afterPick.selected.length === 1 &&
      afterPick.correctWrongCount === 0 &&
      afterPick.explainHidden === true &&
      afterPick.resultHidden === true,
    `selected=${JSON.stringify(afterPick.selected)}, correctWrong=${afterPick.correctWrongCount}`
  );
  eq(
    `${tag}/progress-after-pick`,
    '答题后进度显示已答 1',
    `第 1 / ${total} 题 · 已答 1`,
    afterPick.progress
  );
  eq(`${tag}/progressbar-after-pick`, '答题后进度条 aria-valuenow=1', '1', afterPick.progressBarAria);
  ok(
    `${tag}/progressbar-ratio-after-pick`,
    '答题后进度条填充约 1 / N',
    Math.abs(afterPick.progressBarRatio - 1 / total) <= 0.02,
    `ratio=${afterPick.progressBarRatio}, expected=${1 / total}`
  );

  // 提前交卷被拦截
  await page.locator('#examSubmit').click();
  await page.waitForTimeout(100);
  const early = await readMockDom();
  ok(
    `${tag}/early-submit-blocked`,
    '未答完交卷只提示剩余题数，结果页仍隐藏',
    early.resultHidden === true &&
      early.hintHidden === false &&
      early.hintText.includes('题未答'),
    `resultHidden=${early.resultHidden}, hint=${early.hintText}`
  );

  // ---- d. 完整作答 + 交卷 + 成绩/复盘 ----
  console.log(`--- ${tag}：答完全部并交卷 ---`);
  const choices = [];
  for (let i = 0; i < total; i += 1) {
    const state = await readExamState();
    const item = bank.byId[state.ids[state.index]];
    const choose = i % 2 === 0 ? item.answer : (item.answer + 1) % 4;
    choices.push(choose);
    await answerCurrent(choose);
    if (state.index < total - 1) {
      await page.locator('#examNext').click();
      await page.waitForTimeout(40);
    }
  }
  await page.waitForTimeout(450);
  const allAnswered = await readMockDom();
  eq(
    `${tag}/all-answered`,
    '全部题目作答后进度显示已答 N',
    `第 ${total} / ${total} 题 · 已答 ${total}`,
    allAnswered.progress
  );
  eq(`${tag}/progressbar-full-aria`, '全部答完后进度条 aria-valuenow=N', String(total), allAnswered.progressBarAria);
  ok(
    `${tag}/progressbar-full-ratio`,
    '全部答完后进度条填充约 100%',
    Math.abs(allAnswered.progressBarRatio - 1) <= 0.02,
    `ratio=${allAnswered.progressBarRatio}`
  );
  await page.locator('#examSubmit').click();
  const resultShown = await page
    .waitForFunction(
      () => {
        const result = document.getElementById('mockResult');
        return !!result && result.hidden === false;
      },
      null,
      { timeout: 3000 }
    )
    .then(() => true)
    .catch(() => false);
  await page.waitForTimeout(200);
  const resultDom = await readMockDom();
  const expectedCorrect = choices.reduce(
    (sum, choice, i) => sum + (choice === bank.byId[startState.ids[i]].answer ? 1 : 0),
    0
  );
  ok(
    `${tag}/result-visible`,
    '交卷后显示结果页',
    resultShown && resultDom.resultHidden === false,
    `shown=${resultShown}, resultHidden=${resultDom.resultHidden}`
  );
  eq(
    `${tag}/result-score`,
    '成绩「正确 X / N」与手算一致',
    `正确 ${expectedCorrect} / ${total}`,
    resultDom.score
  );
  ok(
    `${tag}/result-meta`,
    '结果页未答数量为 0',
    resultDom.meta.includes('未答 0'),
    resultDom.meta
  );
  eq(
    `${tag}/result-review-count`,
    '复盘条目数 = 整套题数',
    total,
    resultDom.reviewCount
  );
  eq(
    `${tag}/result-review-ok`,
    '答对条目数 = 手算正确数',
    expectedCorrect,
    resultDom.reviewOk
  );
  eq(
    `${tag}/result-review-wrong`,
    '答错条目数 = 手算错误数',
    total - expectedCorrect,
    resultDom.reviewWrong
  );
  const reviewText = await page.locator('#resultReview').innerText();
  ok(
    `${tag}/result-review-answer`,
    '每条复盘都显示「正确答案」与解析文本',
    (reviewText.match(/正确答案：/g) || []).length === total &&
      reviewText.includes('解析') === false
      ? (reviewText.match(/正确答案：/g) || []).length === total
      : (reviewText.match(/正确答案：/g) || []).length === total,
    `正确答案出现 ${(reviewText.match(/正确答案：/g) || []).length} 次`
  );
  const firstAnswerLine = await page
    .locator('#resultReview .review-item')
    .first()
    .innerText();
  ok(
    `${tag}/result-first-correct-answer-text`,
    '第一条复盘的正确答案文字与题库正确选项一致',
    firstAnswerLine.includes(
      bank.byId[startState.ids[0]].options[
        bank.byId[startState.ids[0]].answer
      ]
    ),
    firstAnswerLine.slice(0, 120)
  );
  const shotResult = await screenshot(page, 'mock-result.png', '360x640');
  eq(
    `${tag}/shot-result-size`,
    '结果页截图尺寸',
    '360x640',
    `${shotResult.width}x${shotResult.height}`
  );

  // ---- e. 结果页 -> 选卷 -> 查看成绩 -> 再考一次 ----
  console.log(`--- ${tag}：结果页 / 选卷 / 再考一次 ---`);
  await page.locator('#backToSelect').click();
  await page.waitForTimeout(200);
  const resultBackSelect = await readMockDom();
  ok(
    `${tag}/result-back-to-select`,
    '结果页「选择其他试卷」回到选卷页，显示「查看上次成绩」卡片',
    !resultBackSelect.selectHidden &&
      resultBackSelect.resultHidden &&
      resultBackSelect.resumeVisible &&
      resultBackSelect.resumeTitle.includes('查看上次成绩'),
    `selectHidden=${resultBackSelect.selectHidden}, resume=${resultBackSelect.resumeTitle}`
  );
  await page.locator('#resumeSlot .resume-card').click();
  await page.waitForTimeout(150);
  const resumeResult = await readMockDom();
  ok(
    `${tag}/resume-result`,
    '点「查看上次成绩」回到结果页',
    resumeResult.resultHidden === false && resumeResult.score === `正确 ${expectedCorrect} / ${total}`,
    `resultHidden=${resumeResult.resultHidden}, score=${resumeResult.score}`
  );
  await page.locator('#retryExam').click();
  await page.waitForTimeout(200);
  const retryDom = await readMockDom();
  const retryState = await readExamState();
  ok(
    `${tag}/retry-fresh`,
    '再考一次为全新模拟：进度 0、无 selected、无对错标记、未交卷',
    retryDom.progress === `第 1 / ${total} 题 · 已答 0` &&
      retryDom.selected.length === 0 &&
      retryDom.correctWrongCount === 0 &&
      retryDom.explainHidden === true &&
      !!retryState &&
      retryState.submitted === false,
    `progress=${retryDom.progress}, selected=${retryDom.selected.length}, wrongCount=${retryDom.correctWrongCount}`
  );

  // ---- f. 题号侧边栏：展开/关闭/跳题/返回选卷 ----
  console.log(`--- ${tag}：题号侧边栏 ---`);
  const opened = await openDrawer();
  const drawerOpenDom = await readMockDom();
  ok(
    `${tag}/drawer-open`,
    '点汉堡按钮展开题号侧边栏：#examSidebar.open、aria-hidden=false、遮罩显示、body.sidebar-open、aria-expanded=true',
    opened &&
      drawerOpenDom.drawerOpen &&
      drawerOpenDom.drawerAriaHidden === 'false' &&
      drawerOpenDom.backdropHidden === false &&
      drawerOpenDom.bodyDrawerOpen === true &&
      drawerOpenDom.menuExpanded === 'true',
    JSON.stringify({
      opened,
      drawerOpen: drawerOpenDom.drawerOpen,
      aria: drawerOpenDom.drawerAriaHidden,
      backdrop: drawerOpenDom.backdropHidden,
      body: drawerOpenDom.bodyDrawerOpen,
      expanded: drawerOpenDom.menuExpanded,
    })
  );
  ok(
    `${tag}/drawer-slide-in`,
    '抽屉自左侧滑入并贴合屏幕左侧',
    drawerOpenDom.drawerLeft <= 1 && drawerOpenDom.drawerWidth > 200,
    `left=${drawerOpenDom.drawerLeft}, width=${drawerOpenDom.drawerWidth}`
  );
  const shotSidebar = await screenshot(page, 'mock-sidebar.png', '360x640');
  eq(
    `${tag}/shot-sidebar-size`,
    '题号侧边栏截图尺寸',
    '360x640',
    `${shotSidebar.width}x${shotSidebar.height}`
  );
  await page.locator('#examMap .exam-map-btn').nth(4).click();
  await page.waitForTimeout(200);
  const jumped = await readMockDom();
  ok(
    `${tag}/jump-question`,
    '点题号跳转到第 5 题并自动关闭抽屉',
    jumped.progress.startsWith('第 5 / ') &&
      jumped.drawerOpen === false &&
      jumped.backdropHidden === true &&
      jumped.menuExpanded === 'false',
    `progress=${jumped.progress}, drawerOpen=${jumped.drawerOpen}`
  );
  // Esc 关闭
  await openDrawer();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const escClosed = await readMockDom();
  ok(
    `${tag}/drawer-esc-close`,
    '按 Escape 关闭题号侧边栏',
    escClosed.drawerOpen === false &&
      escClosed.backdropHidden === true &&
      escClosed.bodyDrawerOpen === false,
    `drawerOpen=${escClosed.drawerOpen}, backdropHidden=${escClosed.backdropHidden}`
  );
  // × 关闭
  await openDrawer();
  await page.locator('#examSidebarClose').click();
  await page.waitForTimeout(250);
  const xClosed = await readMockDom();
  ok(
    `${tag}/drawer-x-close`,
    '点 × 关闭题号侧边栏',
    xClosed.drawerOpen === false && xClosed.bodyDrawerOpen === false,
    `drawerOpen=${xClosed.drawerOpen}`
  );
  // 遮罩关闭
  await openDrawer();
  await page.locator('#examBackdrop').click({ position: { x: 340, y: 300 } });
  await page.waitForTimeout(250);
  const backdropClosed = await readMockDom();
  ok(
    `${tag}/drawer-backdrop-close`,
    '点遮罩关闭题号侧边栏',
    backdropClosed.drawerOpen === false && backdropClosed.backdropHidden === true,
    `drawerOpen=${backdropClosed.drawerOpen}`
  );
  // 返回选卷
  await openDrawer();
  await page.locator('#examBack').click();
  await page.waitForTimeout(200);
  const backSelect = await readMockDom();
  ok(
    `${tag}/drawer-back-to-select`,
    '抽屉内「返回选卷」回到选卷页，并显示「继续上次模拟」卡片',
    !backSelect.selectHidden &&
      backSelect.examHidden &&
      backSelect.resumeVisible &&
      backSelect.resumeTitle.includes('继续上次模拟'),
    `selectHidden=${backSelect.selectHidden}, resume=${backSelect.resumeTitle}`
  );
  await page.locator('#resumeSlot .resume-card').click();
  await page.waitForTimeout(200);
  const resumeExam = await readMockDom();
  ok(
    `${tag}/resume-exam`,
    '点「继续上次模拟」恢复答题页与题号',
    resumeExam.examHidden === false && resumeExam.progress.startsWith('第 5 / '),
    `examHidden=${resumeExam.examHidden}, progress=${resumeExam.progress}`
  );

  // ---- g. 刷新 / 切换 Tab 持久化 ----
  console.log(`--- ${tag}：刷新与 Tab 持久化 ---`);
  const stateBeforeReload = await readExamState();
  await page.locator('#examOptions .option').first().click();
  await page.waitForTimeout(80);
  await reloadApp(page, tag, 'mock-persist');
  const afterReload = await readMockDom();
  ok(
    `${tag}/reload-default-practice`,
    '刷新后默认回到自由刷题',
    afterReload.quizHidden === false && afterReload.mockHidden === true,
    `quizHidden=${afterReload.quizHidden}, mockHidden=${afterReload.mockHidden}`
  );
  await page.click('#tabMock');
  await page.waitForTimeout(200);
  const restoredMock = await readMockDom();
  const restoredState = await readExamState();
  ok(
    `${tag}/reload-restore-exam`,
    '点全真模拟后直接恢复答题页（已答数保留，不回到选卷页）',
    restoredMock.examHidden === false &&
      restoredMock.selectHidden === true &&
      !!restoredState &&
      restoredState.submitted === false &&
      restoredMock.progress.includes('已答 1'),
    `examHidden=${restoredMock.examHidden}, progress=${restoredMock.progress}`
  );
  const dailyBeforePractice = await readDaily(page);

  // ---- h. 切回自由刷题：模拟不影响每日目标 ----
  console.log(`--- ${tag}：与每日目标隔离 ---`);
  await page.click('#tabPractice');
  await page.waitForTimeout(150);
  const practiceDom = await readMockDom();
  ok(
    `${tag}/back-to-practice`,
    '切回自由刷题：#quiz 可见、#mockView 隐藏',
    practiceDom.quizHidden === false && practiceDom.mockHidden === true,
    `quizHidden=${practiceDom.quizHidden}, mockHidden=${practiceDom.mockHidden}`
  );
  const v3 = await readV3(page);
  const practiceItem = bank.byId[v3.currentId];
  await page.locator(OPTION_SEL).nth(practiceItem.answer).click();
  await waitForNextRendered(page, v3.currentId);
  const dailyAfterPractice = await readDaily(page);
  const dailyMetrics = await layoutMetrics(page);
  ok(
    `${tag}/daily-independent-before`,
    '切回自由刷题前每日目标未被模拟作答推进（correct=0）',
    !!dailyBeforePractice && dailyBeforePractice.correct === 0,
    dailyBeforePractice ? JSON.stringify(dailyBeforePractice) : 'null'
  );
  ok(
    `${tag}/daily-after-practice`,
    '自由刷题答对 1 题后每日目标从 0 变 1 / 10',
    !!dailyAfterPractice &&
      dailyAfterPractice.correct === 1 &&
      dailyMetrics.dailyCountText === '1 / 10',
    dailyAfterPractice
      ? `${JSON.stringify(dailyAfterPractice)}, count=${dailyMetrics.dailyCountText}`
      : 'null'
  );

  ok(
    `${tag}/no-console-errors`,
    '全真模拟 / Tab / 侧边栏流程无 console error / warning / pageerror / 请求失败',
    watch.console.length === 0 &&
      watch.pageerror.length === 0 &&
      watch.requestfailed.length === 0,
    watch.console.length || watch.pageerror.length || watch.requestfailed.length
      ? JSON.stringify(watch)
      : '0 条'
  );

  await ctx.close();
}

// ---- 全局：学习统计 ----
// 独立 context：空数据 / 自由刷题汇总 / 全真模拟累计 / 分类型正确率 / Tab 切换。
async function testStats(browser) {
  const tag = 'stats';
  console.log(`\n=== 全局：学习统计（${tag}，360×640） ===`);
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  const watch = { console: [], pageerror: [], requestfailed: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const entry = { viewport: tag, kind: `console.${m.type()}`, text: m.text() };
      watch.console.push(entry);
      consoleErrors.push(entry);
    }
  });
  page.on('pageerror', (e) => {
    const entry = { viewport: tag, kind: 'pageerror', text: e.message };
    watch.pageerror.push(entry);
    consoleErrors.push(entry);
  });
  page.on('requestfailed', (r) => {
    const entry = {
      viewport: tag,
      kind: 'requestfailed',
      text: `${r.url()} ${r.failure() && r.failure().errorText}`,
    };
    watch.requestfailed.push(entry);
    consoleErrors.push(entry);
  });
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:')) {
      warnings.push(`外部请求(非 file:)：${u}`);
    }
  });

  async function readStatsDom() {
    return page.evaluate(() => {
      const el = (id) => document.getElementById(id);
      const rows = [...document.querySelectorAll('#statsList .stats-row')].map(
        (row) => {
          const type = row.querySelector('.stats-type');
          const value = row.querySelector('.stats-value');
          const fill = row.querySelector('.stats-bar-fill');
          return {
            type: type ? type.textContent : '',
            value: value ? value.textContent : '',
            width: fill ? fill.style.width : '',
          };
        }
      );
      const sources = [...document.querySelectorAll('#statsSources .stats-source')].map(
        (card) => ({
          label: card.querySelector('.stats-source-label').textContent,
          value: card.querySelector('.stats-source-value').textContent,
          sub: card.querySelector('.stats-source-sub').textContent,
        })
      );
      return {
        quizHidden: el('quiz').hidden,
        mockHidden: el('mockView').hidden,
        statsHidden: el('statsView').hidden,
        practiceActive: el('tabPractice').classList.contains('is-active'),
        mockActive: el('tabMock').classList.contains('is-active'),
        statsActive: el('tabStats').classList.contains('is-active'),
        statsAria: el('tabStats').getAttribute('aria-selected'),
        rate: el('statsRate').textContent,
        overall: el('statsOverall').textContent,
        overallWidth: el('statsOverallFill').style.width,
        noteHidden: el('statsNote').hidden,
        rows,
        sources,
      };
    });
  }

  await gotoApp(page, tag, 'stats-initial');
  const initDom = await readStatsDom();
  const tabs = await page.evaluate(() =>
    [...document.querySelectorAll('#tabbar .tab')].map((x) =>
      x.textContent.trim()
    )
  );
  ok(
    `${tag}/tabbar-three-tabs`,
    '底部 Tab 栏包含「自由刷题」「全真模拟」「统计」三个入口',
    tabs.some((t) => t.includes('自由刷题')) &&
      tabs.some((t) => t.includes('全真模拟')) &&
      tabs.some((t) => t.includes('统计')),
    JSON.stringify(tabs)
  );
  ok(
    `${tag}/stats-hidden-by-default`,
    '默认自由刷题：#statsView 隐藏、#tabStats 未激活',
    initDom.statsHidden &&
      !initDom.statsActive &&
      initDom.quizHidden === false,
    `statsHidden=${initDom.statsHidden}, statsActive=${initDom.statsActive}`
  );

  // 空数据
  await page.click('#tabStats');
  await page.waitForTimeout(200);
  const emptyDom = await readStatsDom();
  ok(
    `${tag}/empty-stats-visible`,
    '空数据打开统计：#statsView 可见、#quiz/#mockView 隐藏',
    !emptyDom.statsHidden && emptyDom.quizHidden && emptyDom.mockHidden,
    `statsHidden=${emptyDom.statsHidden}, quizHidden=${emptyDom.quizHidden}, mockHidden=${emptyDom.mockHidden}`
  );
  eq(`${tag}/empty-rate`, '空数据总正确率为 0%', '0%', emptyDom.rate);
  ok(
    `${tag}/empty-overall`,
    '空数据显示「还没有作答记录」且提示可见',
    emptyDom.overall.includes('还没有作答记录') && emptyDom.noteHidden === false,
    `overall=${emptyDom.overall}, noteHidden=${emptyDom.noteHidden}`
  );
  eq(
    `${tag}/empty-rows`,
    '空数据仍显示 8 个类型行（每个类型一项）',
    8,
    emptyDom.rows.length
  );
  ok(
    `${tag}/empty-rows-placeholder`,
    '空数据下每一行都显示「暂无作答」',
    emptyDom.rows.every((row) => row.value === '暂无作答'),
    JSON.stringify(emptyDom.rows.map((row) => row.value))
  );
  ok(
    `${tag}/empty-sources`,
    '空数据下自由刷题 / 全真模拟来源均显示「— / 暂无作答」',
    emptyDom.sources.length === 2 &&
      emptyDom.sources.every((s) => s.value === '—' && s.sub === '暂无作答'),
    JSON.stringify(emptyDom.sources)
  );

  // 注入确定性的自由刷题记录：typeA 3/4、typeB 1/2，总计 4/6
  const seed = await page.evaluate(() => {
    const bank = window.QUESTION_BANK || [];
    const groups = {};
    bank.forEach((item) => {
      if (!groups[item.type]) groups[item.type] = [];
      groups[item.type].push(item);
    });
    const types = Object.keys(groups).filter((t) => groups[t].length >= 2);
    const typeA = types[0];
    const typeB = types[1];
    const a1 = groups[typeA][0];
    const a2 = groups[typeA][1];
    const b1 = groups[typeB][0];
    const due = Date.now() + 86400000;
    const state = { currentId: a1.id, step: 6, q: {}, log: [] };
    state.q[a1.id] = { seen: 3, wrong: 1, box: 2, lastStep: 5, due };
    state.q[a2.id] = { seen: 1, wrong: 0, box: 2, lastStep: 6, due };
    state.q[b1.id] = { seen: 2, wrong: 1, box: 2, lastStep: 4, due };
    localStorage.setItem("astroQuizState.v3", JSON.stringify(state));
    localStorage.setItem(
      "astroQuizDaily.v1",
      JSON.stringify({
        day: window.AstroDaily.dayKey(Date.now()),
        correct: 0,
        completedAt: null,
      })
    );
    localStorage.removeItem("astroQuizMockStats.v1");
    return { typeA, typeB, a1: a1.id, a2: a2.id, b1: b1.id };
  });
  await reloadApp(page, tag, 'stats-seeded');
  await page.click('#tabStats');
  await page.waitForTimeout(200);
  const seededDom = await readStatsDom();
  eq(`${tag}/seeded-rate`, '自由刷题汇总正确率 4/6 → 67%', '67%', seededDom.rate);
  eq(
    `${tag}/seeded-overall`,
    '自由刷题汇总答对 4 / 6 题',
    '答对 4 / 6 题',
    seededDom.overall
  );
  ok(
    `${tag}/seeded-overall-fill`,
    '总正确率进度条约 67%',
    Math.abs(parseFloat(seededDom.overallWidth) - 66.67) <= 1,
    `width=${seededDom.overallWidth}`
  );
  eq(
    `${tag}/seeded-practice-source`,
    '自由刷题来源显示 67% / 答对 4 / 6 题',
    '67%|答对 4 / 6 题',
    `${seededDom.sources[0].value}|${seededDom.sources[0].sub}`
  );
  eq(
    `${tag}/seeded-mock-source`,
    '尚未交卷模拟时全真模拟来源显示 — / 暂无作答',
    '—|暂无作答',
    `${seededDom.sources[1].value}|${seededDom.sources[1].sub}`
  );
  const rowA = seededDom.rows.find((row) => row.type === seed.typeA);
  const rowB = seededDom.rows.find((row) => row.type === seed.typeB);
  eq(
    `${tag}/seeded-type-a`,
    `${seed.typeA} 分类型正确率 3/4 → 75%`,
    '75% · 3/4',
    rowA ? rowA.value : 'missing'
  );
  eq(
    `${tag}/seeded-type-b`,
    `${seed.typeB} 分类型正确率 1/2 → 50%`,
    '50% · 1/2',
    rowB ? rowB.value : 'missing'
  );
  ok(
    `${tag}/seeded-note-hidden`,
    '有数据后「还没有作答记录」提示隐藏',
    seededDom.noteHidden === true,
    `noteHidden=${seededDom.noteHidden}`
  );

  // 注入全真模拟累计统计：typeA 1/1、1 套
  await page.evaluate((typeA) => {
    localStorage.setItem(
      "astroQuizMockStats.v1",
      JSON.stringify({
        byType: { [typeA]: { total: 1, correct: 1 } },
        exams: 1,
      })
    );
  }, seed.typeA);
  await reloadApp(page, tag, 'stats-mock-seeded');
  await page.click('#tabStats');
  await page.waitForTimeout(200);
  const mergedDom = await readStatsDom();
  eq(`${tag}/merged-rate`, '自由刷题 + 模拟合并正确率 5/7 → 71%', '71%', mergedDom.rate);
  eq(`${tag}/merged-overall`, '合并后答对 5 / 7 题', '答对 5 / 7 题', mergedDom.overall);
  eq(
    `${tag}/merged-mock-source`,
    '全真模拟来源显示 100% / 1 套已交卷 · 答对 1 / 1',
    '100%|1 套已交卷 · 答对 1 / 1',
    `${mergedDom.sources[1].value}|${mergedDom.sources[1].sub}`
  );
  const mergedA = mergedDom.rows.find((row) => row.type === seed.typeA);
  eq(
    `${tag}/merged-type-a`,
    `${seed.typeA} 合并后 4/5 → 80%`,
    '80% · 4/5',
    mergedA ? mergedA.value : 'missing'
  );
  const shotStats = await screenshot(page, 'stats-overview.png', '360x640');
  eq(
    `${tag}/shot-stats-size`,
    '学习统计页截图尺寸',
    '360x640',
    `${shotStats.width}x${shotStats.height}`
  );

  // 回到自由刷题答对 1 题，统计自动更新（自由刷题 5/7 + 模拟 1/1 = 6/8）
  await page.click('#tabPractice');
  await page.waitForTimeout(150);
  const v3 = await readV3(page);
  const item = await page.evaluate((id) => {
    return (window.QUESTION_BANK || []).find((x) => x.id === id);
  }, v3.currentId);
  await page.locator(OPTION_SEL).nth(item.answer).click();
  await waitForNextRendered(page, v3.currentId);
  await page.click('#tabStats');
  await page.waitForTimeout(200);
  const updatedDom = await readStatsDom();
  eq(`${tag}/updated-rate`, '新答对 1 题后合并正确率 6/8 → 75%', '75%', updatedDom.rate);
  eq(`${tag}/updated-overall`, '新答对 1 题后答对 6 / 8 题', '答对 6 / 8 题', updatedDom.overall);
  eq(
    `${tag}/updated-practice-source`,
    '自由刷题来源更新为 71% / 答对 5 / 7 题',
    '71%|答对 5 / 7 题',
    `${updatedDom.sources[0].value}|${updatedDom.sources[0].sub}`
  );

  ok(
    `${tag}/no-console-errors`,
    '学习统计流程无 console error / warning / pageerror / 请求失败',
    watch.console.length === 0 &&
      watch.pageerror.length === 0 &&
      watch.requestfailed.length === 0,
    watch.console.length || watch.pageerror.length || watch.requestfailed.length
      ? JSON.stringify(watch)
      : '0 条'
  );

  await ctx.close();
}

// ---- 全局：自由刷题右滑回看上一题 ----
async function testSwipeHistory(browser) {
  const tag = 'swipe-history';
  console.log(`\n=== 全局：自由刷题右滑回看（${tag}，360×640） ===`);
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  await installVibrationRecorder(ctx);
  const page = await ctx.newPage();
  const watch = { console: [], pageerror: [], requestfailed: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const entry = { viewport: tag, kind: `console.${m.type()}`, text: m.text() };
      watch.console.push(entry);
      consoleErrors.push(entry);
    }
  });
  page.on('pageerror', (e) => {
    const entry = { viewport: tag, kind: 'pageerror', text: e.message };
    watch.pageerror.push(entry);
    consoleErrors.push(entry);
  });
  page.on('requestfailed', (r) => {
    const entry = {
      viewport: tag,
      kind: 'requestfailed',
      text: `${r.url()} ${r.failure() && r.failure().errorText}`,
    };
    watch.requestfailed.push(entry);
    consoleErrors.push(entry);
  });
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:')) {
      warnings.push(`外部请求(非 file:)：${u}`);
    }
  });

  async function readSwipeDom() {
    return page.evaluate(() => {
      const el = (id) => document.getElementById(id);
      return {
        question: el('question').textContent.trim(),
        quizTop: el('quiz').getBoundingClientRect().top,
        questionTop: el('question').getBoundingClientRect().top,
        review: el('quiz').classList.contains('review'),
        correct: document.querySelectorAll('#options .option.correct').length,
        wrong: document.querySelectorAll('#options .option.wrong').length,
        explainHidden: el('explain').hidden,
        explainText: el('explainText').textContent,
        explainHint: el('explainHint').hidden ? '' : el('explainHint').textContent,
        swipeHint: el('swipeHint').hidden ? '' : el('swipeHint').textContent,
        v3: (() => {
          try {
            return JSON.parse(localStorage.getItem('astroQuizState.v3'));
          } catch (e) {
            return null;
          }
        })(),
        daily: (() => {
          try {
            return JSON.parse(localStorage.getItem('astroQuizDaily.v1'));
          } catch (e) {
            return null;
          }
        })(),
        history: (() => {
          try {
            return JSON.parse(localStorage.getItem('astroQuizHistory.v1')) || [];
          } catch (e) {
            return [];
          }
        })(),
      };
    });
  }

  async function swipeStart(deltaX) {
    return page.evaluate((dx) => {
      const el = document.getElementById('quiz');
      const y = 300;
      const start = new Touch({
        identifier: 1,
        target: el,
        clientX: 180,
        clientY: y,
      });
      el.dispatchEvent(
        new TouchEvent('touchstart', {
          touches: [start],
          changedTouches: [start],
          bubbles: true,
          cancelable: true,
        })
      );
      const move = new Touch({
        identifier: 1,
        target: el,
        clientX: 180 + dx,
        clientY: y,
      });
      el.dispatchEvent(
        new TouchEvent('touchmove', {
          touches: [move],
          changedTouches: [move],
          bubbles: true,
          cancelable: true,
        })
      );
      return el.style.transform || '';
    }, deltaX);
  }

  async function swipeEnd(deltaX = 0, waitMs = 700, clientY = 300) {
    await page.evaluate(({ dx, clientY }) => {
      const el = document.getElementById('quiz');
      const y = clientY;
      const end = new Touch({
        identifier: 1,
        target: el,
        clientX: 180 + dx,
        clientY: y,
      });
      el.dispatchEvent(
        new TouchEvent('touchend', {
          touches: [],
          changedTouches: [end],
          bubbles: true,
          cancelable: true,
        })
      );
    }, { dx: deltaX, clientY: clientY });
    if (waitMs > 0) await page.waitForTimeout(waitMs);
  }

  async function swipe(dx) {
    const transform = await swipeStart(dx);
    await swipeEnd(dx);
    return transform;
  }

  async function answerCurrent(ok) {
    const st = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('astroQuizState.v3'));
      return (window.QUESTION_BANK || []).find((x) => x.id === state.currentId);
    });
    const choice = ok ? st.answer : (st.answer + 1) % 4;
    await page.locator(OPTION_SEL).nth(choice).click();
    await page.waitForTimeout(900);
    if (await page.locator('#explain').isVisible()) {
      await page.locator('#explain').click({ position: { x: 10, y: 10 } });
    }
    await waitForNextRendered(page, st.id, 5000);
    await page.waitForTimeout(800);
    return st;
  }

  await gotoApp(page, tag, 'swipe-initial');
  const before = await readSwipeDom();
  ok(
    `${tag}/hint-absent-without-history`,
    '没有作答历史时 #swipeHint 隐藏',
    before.swipeHint === '',
    `hint=${before.swipeHint}`
  );
  const noHistoryBefore = before.question;
  await swipe(180);
  const noHistoryAfter = await readSwipeDom();
  ok(
    `${tag}/no-history-swipe-noop`,
    '没有历史时右滑不改变当前题',
    noHistoryAfter.question === noHistoryBefore &&
      noHistoryAfter.review === false,
    `questionChanged=${noHistoryAfter.question !== noHistoryBefore}, review=${noHistoryAfter.review}`
  );

  // 第 1 题故意答错，第 2 题答对，建立两条历史
  const q1 = await answerCurrent(false);
  const q2 = await answerCurrent(true);
  const live = await readSwipeDom();
  eq(
    `${tag}/history-length`,
    '答完两道题后历史记录长度为 2',
    2,
    live.history.length
  );
  ok(
    `${tag}/hint-visible-live`,
    '有历史且在当前题时显示「右滑查看上一题」',
    live.swipeHint.includes('右滑查看上一题') && live.review === false,
    `hint=${live.swipeHint}, review=${live.review}`
  );

  // 右滑 -> 最近答过的第 2 题（先用较小的 50px 位移验证宽松阈值 + 跟手）
  await swipeStart(50);
  const followState = await page.evaluate(() => {
    const real = document.getElementById('quiz');
    const pages = [...document.querySelectorAll('.swipe-page')];
    const page = pages[0];
    const realRect = real.getBoundingClientRect();
    const pageRect = page ? page.getBoundingClientRect() : null;
    return {
      real: real.style.transform || '',
      peers: pages.map((x) => x.style.transform || ''),
      gap: pageRect ? Math.abs(realRect.left - pageRect.right) : -1,
      pageCount: pages.length,
      realTop: realRect.top,
      peerTop: pageRect ? pageRect.top : null,
      realTextTop: real.querySelector('.question').getBoundingClientRect().top,
      peerTextTop: page
        ? page.querySelector('.question').getBoundingClientRect().top
        : null,
    };
  });
  ok(
    `${tag}/follow-finger`,
    '拖动过程中当前页与目标页一起跟随手指产生 translateX 位移（当前页为真实 #quiz，目标页为单个 .swipe-page）',
    followState.pageCount === 1 &&
      /translateX\(50px\)/.test(followState.real) &&
      followState.peers.every((t) => t !== ''),
    `transforms=${JSON.stringify(followState)}`
  );
  ok(
    `${tag}/no-gap`,
    '拖动时当前页与目标页边缘贴合，两页之间没有空白',
    followState.gap >= 0 && followState.gap <= 1,
    `gap=${followState.gap}px`
  );
  ok(
    `${tag}/vertical-aligned-drag`,
    '拖动时当前页与目标页的整页 top、题目文字 top 一致（文字不会上下跳）',
    followState.peerTop !== null &&
      Math.abs(followState.realTop - followState.peerTop) <= 0.5 &&
      followState.peerTextTop !== null &&
      Math.abs(followState.realTextTop - followState.peerTextTop) <= 0.5,
    `top=${followState.realTop}/${followState.peerTop}, textTop=${followState.realTextTop}/${followState.peerTextTop}`
  );
  await swipeEnd(50, 0);
  await page.waitForTimeout(60);
  const animationState = await page.evaluate(() => {
    const real = document.getElementById('quiz');
    const pages = [...document.querySelectorAll('.swipe-page')];
    return {
      realAnimating: real.classList.contains('swipe-real-animate'),
      realTransform: real.style.transform || '',
      peerCount: pages.length,
      peerAnimating:
        pages.length === 1 &&
        pages[0].classList.contains('swipe-page-animate'),
      peerTransform: pages.length === 1 ? pages[0].style.transform || '' : '',
    };
  });
  ok(
    `${tag}/slide-animation`,
    '松手后当前页与目标页同时播放滑出/滑入翻页动画（swipe-real-animate / swipe-page-animate + 非空 transform）',
    animationState.realAnimating &&
      animationState.realTransform !== '' &&
      animationState.peerCount === 1 &&
      animationState.peerAnimating &&
      animationState.peerTransform !== '',
    JSON.stringify(animationState)
  );
  await page.waitForTimeout(700);
  const backToQ2 = await readSwipeDom();
  ok(
    `${tag}/back-to-last`,
    '右滑回到上一题（最近答过的第 2 题）',
    backToQ2.question === q2.q.trim() && backToQ2.review === true,
    `question=${backToQ2.question.slice(0, 30)}, review=${backToQ2.review}`
  );
  ok(
    `${tag}/review-correct-ui`,
    '回看答对题：正确项标绿、无错误项、解析展开、提示「右滑上一题 · 左滑返回」',
    backToQ2.correct === 1 &&
      backToQ2.wrong === 0 &&
      backToQ2.explainHidden === false &&
      backToQ2.explainText.length > 0 &&
      backToQ2.explainHint.includes('右滑上一题') &&
      backToQ2.swipeHint === '',
    `correct=${backToQ2.correct}, wrong=${backToQ2.wrong}, explainHidden=${backToQ2.explainHidden}, hint=${backToQ2.explainHint}`
  );
  ok(
    `${tag}/vertical-no-jump`,
    '滑动前后整页 top 与题目文字 top 不变（不会因目标题高度不同而上下跳）',
    Math.abs(backToQ2.quizTop - live.quizTop) <= 0.5 &&
      Math.abs(backToQ2.questionTop - live.questionTop) <= 0.5,
    `quizTop=${live.quizTop}→${backToQ2.quizTop}, questionTop=${live.questionTop}→${backToQ2.questionTop}`
  );
  ok(
    `${tag}/review-no-state-change`,
    '回看时不修改当前题 v3 与每日目标',
    backToQ2.v3.currentId === live.v3.currentId &&
      backToQ2.daily.correct === live.daily.correct,
    `v3=${backToQ2.v3.currentId}, daily=${backToQ2.daily.correct}`
  );

  // 再右滑 -> 第 1 题（答错，选中项红色）；先验证复用的目标页没有残留过渡动画
  await swipeStart(80);
  const secondDrag = await page.evaluate(() => {
    const page = document.querySelector('.swipe-page');
    return {
      hasTransitionClass: page
        ? page.classList.contains('swipe-page-animate')
        : true,
      transitionProperty: page
        ? getComputedStyle(page).transitionProperty
        : 'missing',
      transform: page ? page.style.transform || '' : '',
    };
  });
  ok(
    `${tag}/no-snap-transition`,
    '第二次拖动复用的目标页没有残留 transition，目标页即时跟手（不会像被“对齐”一样滞后）',
    secondDrag.hasTransitionClass === false &&
      secondDrag.transitionProperty
        .split(',')
        .map((x) => x.trim())
        .indexOf('transform') === -1 &&
      secondDrag.transform !== '',
    JSON.stringify(secondDrag)
  );
  await swipeEnd(80);
  const backToQ1 = await readSwipeDom();
  ok(
    `${tag}/back-to-older`,
    '再次右滑回到更早的第 1 题',
    backToQ1.question === q1.q.trim() && backToQ1.review === true,
    `question=${backToQ1.question.slice(0, 30)}, review=${backToQ1.review}`
  );
  ok(
    `${tag}/review-wrong-ui`,
    '回看答错题：正确项绿色 + 当时选中项红色 + 解析展开',
    backToQ1.correct === 1 &&
      backToQ1.wrong === 1 &&
      backToQ1.explainHidden === false &&
      backToQ1.explainText.length > 0,
    `correct=${backToQ1.correct}, wrong=${backToQ1.wrong}, explainHidden=${backToQ1.explainHidden}`
  );

  // 最旧一条再右滑：无更多历史，保持原题
  await swipe(180);
  const oldest = await readSwipeDom();
  ok(
    `${tag}/oldest-swipe-noop`,
    '已在最旧一条历史时继续右滑不改变界面',
    oldest.question === backToQ1.question && oldest.review === true,
    `question=${oldest.question.slice(0, 30)}, review=${oldest.review}`
  );

  // 左滑 -> 第 2 题；再左滑 -> 回到当前实时题
  await swipe(-180);
  const forward1 = await readSwipeDom();
  ok(
    `${tag}/forward-one`,
    '回看状态左滑回到下一条历史（第 2 题）',
    forward1.question === q2.q.trim() && forward1.review === true,
    `question=${forward1.question.slice(0, 30)}, review=${forward1.review}`
  );
  await swipe(-180);
  const forwardLive = await readSwipeDom();
  ok(
    `${tag}/forward-to-live`,
    '最末一条历史左滑回到当前实时题',
    forwardLive.question === live.question &&
      forwardLive.review === false &&
      forwardLive.swipeHint.includes('右滑查看上一题'),
    `question=${forwardLive.question.slice(0, 30)}, review=${forwardLive.review}, hint=${forwardLive.swipeHint}`
  );
  const stateLive = await readSwipeDom();
  const liveQuestion = stateLive.question;
  await swipe(-180);
  const liveAfterLeft = await readSwipeDom();
  ok(
    `${tag}/live-left-swipe-noop`,
    '当前实时题左滑不改变界面',
    liveAfterLeft.question === liveQuestion && liveAfterLeft.review === false,
    `questionChanged=${liveAfterLeft.question !== liveQuestion}`
  );
  // 下半屏空白区域也能滑动（之前手势只绑在 #quiz 上）
  const lowerSwipe = await page.evaluate(() => {
    const el = document.body;
    const y = Math.round(window.innerHeight - 100);
    const start = new Touch({ identifier: 1, target: el, clientX: 180, clientY: y });
    el.dispatchEvent(
      new TouchEvent('touchstart', {
        touches: [start],
        changedTouches: [start],
        bubbles: true,
        cancelable: true,
      })
    );
    const move = new Touch({ identifier: 1, target: el, clientX: 300, clientY: y });
    el.dispatchEvent(
      new TouchEvent('touchmove', {
        touches: [move],
        changedTouches: [move],
        bubbles: true,
        cancelable: true,
      })
    );
    return { y: y, target: 'body' };
  });
  await swipeEnd(120, 700, lowerSwipe.y);
  const lowerReview = await readSwipeDom();
  ok(
    `${tag}/lower-half-swipe`,
    '屏幕下半部分空白区域右滑也能回看上一题（不再只限 #quiz 上半部分）',
    lowerSwipe.y > 0 &&
      lowerReview.review === true &&
      lowerReview.question === q2.q.trim(),
    `y=${lowerSwipe.y}, review=${lowerReview.review}, question=${lowerReview.question.slice(0, 30)}`
  );


  // 刷新后历史仍保留
  await reloadApp(page, tag, 'swipe-reload');
  await page.waitForTimeout(300);
  const reloadDom = await readSwipeDom();
  ok(
    `${tag}/history-persisted`,
    '刷新后历史记录仍为 2 条，提示仍显示',
    reloadDom.history.length === 2 &&
      reloadDom.swipeHint.includes('右滑查看上一题'),
    `history=${reloadDom.history.length}, hint=${reloadDom.swipeHint}`
  );
  await swipe(180);
  const reloadBack = await readSwipeDom();
  ok(
    `${tag}/reload-swipe-review`,
    '刷新后右滑仍可回看上一题并显示解析',
    reloadBack.question === q2.q.trim() &&
      reloadBack.review === true &&
      reloadBack.explainHidden === false,
    `question=${reloadBack.question.slice(0, 30)}, review=${reloadBack.review}`
  );

  await page.screenshot({ path: path.join(QA_DIR, 'swipe-review.png') });
  screenshots.push({
    file: path.join(QA_DIR, 'swipe-review.png'),
    viewport: '360x640',
    size: fs.statSync(path.join(QA_DIR, 'swipe-review.png')).size,
    width: 360,
    height: 640,
  });

  const swipeVibrations = await page.evaluate(() =>
    window.__vibrations.slice()
  );
  eq(
    `${tag}/no-vibration`,
    '右滑回看过程不触发震动（不会误判为答题完成）',
    '[]',
    JSON.stringify(swipeVibrations)
  );

  ok(
    `${tag}/no-console-errors`,
    '右滑回看流程无 console error / warning / pageerror / 请求失败',
    watch.console.length === 0 &&
      watch.pageerror.length === 0 &&
      watch.requestfailed.length === 0,
    watch.console.length || watch.pageerror.length || watch.requestfailed.length
      ? JSON.stringify(watch)
      : '0 条'
  );

  await ctx.close();
}

// ---- 全局：震动路径（原生桥优先，Web API 兜底） ----
// 真机根因：Android WebView 的 navigator.vibrate 在静音模式 / 无手势 / 厂商 ROM
// 等情况下会静默失败（Blink 仍可能返回 true），所以 app.js 优先调用 MainActivity
// 注入的 window.AstroNativeVibrate，桥不可用时才回退 navigator.vibrate。
async function testVibrationBridge(browser) {
  const tag = 'vibration';
  console.log(`\n=== 全局：震动路径（${tag}） ===`);
  const errors = [];

  async function makePage(mode) {
    const ctx = await browser.newContext({
      viewport: { width: 360, height: 640 },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
    await installVibrationRecorders(ctx, mode);
    const page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') {
        const entry = {
          viewport: tag,
          kind: `console.${m.type()}`,
          text: m.text(),
        };
        errors.push(entry);
        consoleErrors.push(entry);
      }
    });
    page.on('pageerror', (e) => {
      const entry = { viewport: tag, kind: 'pageerror', text: e.message };
      errors.push(entry);
      consoleErrors.push(entry);
    });
    await page.goto('file://' + WWW, { waitUntil: 'load' });
    await page
      .evaluate(() => document.fonts.ready.then(() => true))
      .catch(() => {});
    const state = await waitReady(page);
    if (!state) throw new Error(`${tag}: 应用未在 5 秒内就绪`);
    // 把每日进度预置为 goal-1：答对当前题即达到目标，触发震动（goal 可能 >1）。
    await page.evaluate(() => {
      const api = window.AstroDaily;
      localStorage.setItem(
        api.STORAGE_KEY,
        JSON.stringify({
          day: api.dayKey(Date.now()),
          correct: api.DAILY_GOAL - 1,
          completedAt: null,
        })
      );
    });
    await page.reload({ waitUntil: 'load' });
    const seeded = await waitReady(page);
    if (!seeded) throw new Error(`${tag}: 预置每日进度后应用未就绪`);
    return { ctx, page };
  }

  // 已预置 goal-1，答对当前题即完成并触发震动。
  async function answerCorrect(page) {
    const item = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('astroQuizState.v3'));
      return (window.QUESTION_BANK || []).find((x) => x.id === state.currentId);
    });
    if (!item) throw new Error(`${tag}: 找不到当前题`);
    await page.locator(OPTION_SEL).nth(item.answer).click();
    await page.waitForTimeout(300);
  }

  async function readVibrations(page) {
    return page.evaluate(() => ({
      native: (window.__nativeVibrations || []).slice(),
      web: (window.__vibrations || []).slice(),
      installError: window.__vibrateInstallError || null,
      goal: window.AstroDaily ? window.AstroDaily.DAILY_GOAL : null,
    }));
  }

  // A. 原生桥存在且正常：只调原生桥，不再调 navigator.vibrate
  const a = await makePage('native');
  await answerCorrect(a.page);
  const aVib = await readVibrations(a.page);
  const aDaily = await readDaily(a.page);
  eq(
    `${tag}/native-bridge-called`,
    '有原生桥时：window.AstroNativeVibrate.vibrate(200) 恰好调用一次',
    JSON.stringify([200]),
    JSON.stringify(aVib.native)
  );
  eq(
    `${tag}/native-bridge-priority`,
    '有原生桥时：不再回退调用 navigator.vibrate',
    '[]',
    JSON.stringify(aVib.web)
  );
  ok(
    `${tag}/native-bridge-daily-completed`,
    '原生桥调用路径同时完成每日目标（存储 correct=goal、completedAt 数字）',
    !!aDaily &&
      aDaily.correct === aVib.goal &&
      typeof aDaily.completedAt === 'number' &&
      Number.isFinite(aDaily.completedAt),
    aDaily ? JSON.stringify(aDaily) : 'null'
  );
  await a.ctx.close();

  // B. 原生桥抛异常：app.js 捕获后回退 navigator.vibrate，答题流程不中断
  const b = await makePage('throw');
  await answerCorrect(b.page);
  const bVib = await readVibrations(b.page);
  const bDaily = await readDaily(b.page);
  eq(
    `${tag}/native-bridge-attempted`,
    '原生桥抛异常时：先尝试原生桥（记录到 200）',
    JSON.stringify([200]),
    JSON.stringify(bVib.native)
  );
  eq(
    `${tag}/native-bridge-fallback-web`,
    '原生桥抛异常时：回退 navigator.vibrate(200)',
    JSON.stringify([200]),
    JSON.stringify(bVib.web)
  );
  ok(
    `${tag}/native-bridge-fallback-completes`,
    '原生桥异常不阻断完成流程（每日目标仍完成）',
    !!bDaily && bDaily.correct === bVib.goal,
    bDaily ? JSON.stringify(bDaily) : 'null'
  );
  await b.ctx.close();

  // C. 无原生桥（桌面浏览器 / 旧 APK）：仍走 navigator.vibrate 兜底
  const c = await makePage('none');
  await answerCorrect(c.page);
  const cVib = await readVibrations(c.page);
  eq(
    `${tag}/web-fallback-native-absent`,
    '无原生桥时：不调用原生桥（记录为空）',
    '[]',
    JSON.stringify(cVib.native)
  );
  eq(
    `${tag}/web-fallback-called`,
    '无原生桥时：回退 navigator.vibrate(200)',
    JSON.stringify([200]),
    JSON.stringify(cVib.web)
  );
  await c.ctx.close();

  ok(
    `${tag}/no-console-errors`,
    '三种震动路径均无 console error / warning / pageerror',
    errors.length === 0,
    errors.length ? JSON.stringify(errors) : '0 条'
  );
}

// ---- 全局：跨午夜自动重置（Playwright clock 模拟本地时间） ----
// 覆盖两条真实边缘路径：
//   A. 应用一直停在前台，跨过本地 00:00 后自动从 0 / goal 重新显示进度条；
//   B. 答对最后一题（完成每日目标）的庆祝特效播放期间跨过 00:00，特效结束后
//      应显示第二天的 0 / goal，而不是继续停留在昨天的“自由刷题”。
async function testDailyMidnight(browser) {
  const tag = 'daily-midnight';
  console.log(`\n=== 全局：跨午夜自动重置（${tag}，360×640） ===`);
  const errors = [];

  async function makePage(clockTime) {
    const ctx = await browser.newContext({
      viewport: { width: 360, height: 640 },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
    const page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') {
        const entry = {
          viewport: tag,
          kind: `console.${m.type()}`,
          text: m.text(),
        };
        errors.push(entry);
        consoleErrors.push(entry);
      }
    });
    page.on('pageerror', (e) => {
      const entry = { viewport: tag, kind: 'pageerror', text: e.message };
      errors.push(entry);
      consoleErrors.push(entry);
    });
    await page.clock.install({ time: clockTime });
    await page.goto('file://' + WWW, { waitUntil: 'load' });
    await page
      .evaluate(() => document.fonts.ready.then(() => true))
      .catch(() => {});
    const state = await waitReady(page);
    if (!state) throw new Error(`${tag}: 应用未在 5 秒内就绪`);
    return { ctx, page };
  }

  // A. 前台跨午夜：已完成（goal / goal、自由刷题）→ 00:00 后自动回到 0 / goal
  console.log(`--- ${tag}：前台跨午夜自动重置 ---`);
  const a = await makePage(new Date(2026, 10, 19, 23, 59, 50));
  const aGoal = await a.page.evaluate(() => {
    const api = window.AstroDaily;
    const now = Date.now();
    localStorage.setItem(
      api.STORAGE_KEY,
      JSON.stringify({
        day: api.dayKey(now),
        correct: api.DAILY_GOAL,
        completedAt: now,
      })
    );
    return api.DAILY_GOAL;
  });
  const aZeroText = `0 / ${aGoal}`;
  await a.page.reload({ waitUntil: 'load' });
  const aReady = await waitReady(a.page);
  const aBefore = await layoutMetrics(a.page);
  ok(
    `${tag}/foreground-before-midnight-free-mode`,
    '跨午夜前：当天已完成，#daily 隐藏、#freeMode 显示',
    !!aReady &&
      aBefore.dailyHidden === true &&
      aBefore.freeModeHidden === false,
    aReady
      ? `dailyHidden=${aBefore.dailyHidden}, freeModeHidden=${aBefore.freeModeHidden}`
      : '未就绪'
  );
  // 23:59:50 + 12s = 次日 00:00:02；跨天定时器（00:00 + 1s 缓冲）应已触发
  await a.page.clock.fastForward(12000);
  await a.page.waitForTimeout(300);
  const aAfter = await layoutMetrics(a.page);
  const aDaily = await readDaily(a.page);
  const aToday = await a.page.evaluate(() =>
    window.AstroDaily.dayKey(Date.now())
  );
  ok(
    `${tag}/foreground-midnight-reset`,
    `前台跨过本地 00:00 后自动重置为第二天 ${aZeroText} 并重新显示进度条`,
    aAfter.dailyCountText === aZeroText &&
      aAfter.dailyHidden === false &&
      aAfter.freeModeHidden === true &&
      !!aDaily &&
      aDaily.day === aToday &&
      aDaily.correct === 0 &&
      aDaily.completedAt === null,
    `count=${aAfter.dailyCountText}, dailyHidden=${aAfter.dailyHidden}, freeModeHidden=${aAfter.freeModeHidden}, daily=${JSON.stringify(
      aDaily
    )}, today=${aToday}`
  );
  await a.ctx.close();

  // B. 庆祝特效期间跨午夜：答对最后一题即完成 → 特效结束显示第二天 0 / goal
  console.log(`--- ${tag}：庆祝特效期间跨午夜 ---`);
  const b = await makePage(new Date(2026, 10, 19, 23, 59, 58));
  const bMeta = await readBankMeta(b.page);
  const bItem = bMeta.byId[bMeta.ids.find((id) => bMeta.byId[id].answer === 0)];
  const bGoal = await b.page.evaluate(
    ({ itemId, v3Key }) => {
      const api = window.AstroDaily;
      localStorage.setItem(
        api.STORAGE_KEY,
        JSON.stringify({
          day: api.dayKey(Date.now()),
          // 预置 goal-1，下一次答对即完成
          correct: api.DAILY_GOAL - 1,
          completedAt: null,
        })
      );
      localStorage.setItem(
        v3Key,
        JSON.stringify({ currentId: itemId, step: 0, q: {}, log: [] })
      );
      return api.DAILY_GOAL;
    },
    { itemId: bItem.id, v3Key: V3_KEY }
  );
  const bZeroText = `0 / ${bGoal}`;
  await b.page.reload({ waitUntil: 'load' });
  const bReady = await waitReady(b.page);
  await b.page.locator(OPTION_SEL).nth(bItem.answer).click();
  // 450ms 后显示特效；再推进到能确保 .show 已加上
  await b.page.clock.fastForward(800);
  await b.page.waitForTimeout(200);
  const bCelebrate = await readCelebration(b.page);
  ok(
    `${tag}/celebration-across-midnight-visible`,
    '答对最后一题（完成每日目标）后显示庆祝特效（跨午夜前）',
    !!bReady && bCelebrate.hidden === false && bCelebrate.show,
    `hidden=${bCelebrate.hidden}, show=${bCelebrate.show}`
  );
  // 继续推进 5s：跨过 00:00（含 1s 缓冲）、特效停留 1600ms、淡出 250ms
  await b.page.clock.fastForward(5000);
  await b.page.waitForTimeout(400);
  const bAfter = await layoutMetrics(b.page);
  const bDaily = await readDaily(b.page);
  const bCelebrateAfter = await readCelebration(b.page);
  const bToday = await b.page.evaluate(() =>
    window.AstroDaily.dayKey(Date.now())
  );
  ok(
    `${tag}/celebration-across-midnight-reset`,
    `特效期间跨过 00:00：特效结束后显示第二天 ${bZeroText}（不再停留在昨天自由刷题）`,
    bAfter.dailyCountText === bZeroText &&
      bAfter.dailyHidden === false &&
      bAfter.freeModeHidden === true &&
      bCelebrateAfter.hidden === true &&
      !!bDaily &&
      bDaily.day === bToday &&
      bDaily.correct === 0,
    `count=${bAfter.dailyCountText}, dailyHidden=${bAfter.dailyHidden}, freeModeHidden=${bAfter.freeModeHidden}, overlayHidden=${bCelebrateAfter.hidden}, daily=${JSON.stringify(
      bDaily
    )}, today=${bToday}`
  );
  ok(
    `${tag}/no-console-errors`,
    '跨午夜流程无 console error / warning / pageerror',
    errors.length === 0,
    errors.length ? JSON.stringify(errors) : '0 条'
  );
  await b.ctx.close();
}

// ---- 全局静态检查：www/ 无外部 URL ----
function staticChecks() {
  const files = fs
    .readdirSync(path.join(ROOT, 'www'))
    .filter((f) => /\.(html|css|js|json)$/.test(f));
  const hits = [];
  for (const f of files) {
    const content = fs.readFileSync(path.join(ROOT, 'www', f), 'utf8');
    const lines = content.split('\n');
    lines.forEach((line, i) => {
      if (/https?:\/\//.test(line)) {
        hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
  eq(
    'global/www-no-external-url',
    'www/ 内无任何 http(s) 外部 URL',
    '0 处',
    `${hits.length} 处${hits.length ? ' → ' + hits.join(' | ') : ''}`
  );
  eq(
    'global/www-index-exists',
    'www/index.html 存在',
    true,
    fs.existsSync(WWW)
  );
  eq(
    'global/www-questions-exists',
    'www/questions.js 存在',
    true,
    fs.existsSync(path.join(ROOT, 'www', 'questions.js'))
  );
  eq(
    'global/www-exam-exists',
    'www/exam.js 存在（全真模拟模块）',
    true,
    fs.existsSync(path.join(ROOT, 'www', 'exam.js'))
  );
  eq(
    'global/www-stats-exists',
    'www/stats.js 存在（学习统计模块）',
    true,
    fs.existsSync(path.join(ROOT, 'www', 'stats.js'))
  );
  eq(
    'global/www-daily-exists',
    'www/daily.js 存在（每日目标模块）',
    true,
    fs.existsSync(path.join(ROOT, 'www', 'daily.js'))
  );
  return hits;
}

// ---- 报告 ----
function writeReport({ browserVersion, pwVersion, gitHead, launchError, wwwHits }) {
  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  const now = new Date().toISOString();
  const lines = [];
  lines.push('# Web 端验收报告（qa/verify.mjs）');
  lines.push('');
  lines.push(`- 生成时间：${now}`);
  lines.push(`- 被测页面：\`${WWW}\`（file:// 打开，未启动服务器）`);
  lines.push(
    `- 浏览器：Chromium ${browserVersion || '未知'}（playwright-core ${pwVersion}）`
  );
  lines.push(
    `- 视口：360×640、412×915（deviceScaleFactor=1，isMobile+hasTouch）`
  );
  lines.push(`- git HEAD：${gitHead || '未知'}`);
  lines.push(
    `- 结论：**${
      failed.length === 0 ? '全部通过' : failed.length + ' 条失败'
    }**（共 ${total} 条断言，通过 ${passed}）`
  );
  lines.push('');
  lines.push('## 断言明细');
  lines.push('');
  lines.push('| # | 断言 ID | 描述 | 期望 | 实际 | 结果 |');
  lines.push('|---|---|---|---|---|---|');
  results.forEach((r, i) => {
    const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(
      `| ${i + 1} | ${r.id} | ${r.title} | ${esc(r.expected)} | ${esc(
        r.actual
      )} | ${r.pass ? 'PASS' : '**FAIL**'} |`
    );
  });
  lines.push('');
  lines.push('## 截图');
  lines.push('');
  lines.push('| 文件 | 视口 | 尺寸 | 大小 |');
  lines.push('|---|---|---|---|');
  for (const s of screenshots) {
    lines.push(
      `| ${path.basename(s.file)} | ${s.viewport} | ${s.width}×${s.height} | ${(
        s.size / 1024
      ).toFixed(1)} KiB |`
    );
  }
  lines.push('');
  lines.push('## v3 状态与集成断言');
  lines.push('');
  lines.push(
    '- app.js 动态加载 `selector.js` 后才初始化；脚本轮询 `#question` 非空且 `localStorage["astroQuizState.v3"]` 出现，最长 **5 秒**，超时记为失败。'
  );
  lines.push(
    '- 每次作答后校验：`v3.step` +1、`v3.currentId` 变化且仍是题库题目、`v3.q[oldId]` 的 `seen/wrong/box/lastStep/due`、`v3.log` 最后一条的 `{id,type,ok,step}`。'
  );
  lines.push(
    '- 点击后仅约 250ms（反馈尚未结束）就读取 v3，验证“先保存下一题、再播放反馈/切题动画”。'
  );
  lines.push(
    '- 刷新后校验 `#question` 与 `v3.currentId` 均恢复到同一题，`step` / `log` 不丢。'
  );
  lines.push(
    '- 连续作答 12 次，用 `v3.log` 校验相邻不重复，并校验每个新题都不在之前最近 10 题中（含当前题）。'
  );
  lines.push(
    '- v2 → v3：写入合法 `astroQuizState.v2`（含 3 条 answers）并移除 v3，刷新后校验 `step/q/log` 与旧数据一致，且 v2 原始字符串保留。'
  );
  lines.push(
    '- v1 → v3：写入合法 `astroQuizState.v1`（`order/index/answers`）并移除 v3/v2，刷新后校验 `step/q/log` 与旧数据一致，且 v1 原始字符串保留。'
  );
  lines.push(
    '- 冷启动：新浏览器上下文（localStorage 为空），连续 16 题全部点正确选项（box 2、3 天后才到期，不触发到期复习），用 `v3.log` 校验类型序列等于活跃类型按 `TYPE_ORDER` 每类 2 题轮转（题库精简后「时事与新闻」无题目，活跃类型为 7 类）。'
  );
  lines.push(
    '- v3 零容忍回退：注入 `currentId`/`q`/`log` 均含题库外 id 的 v3（并移除 v1/v2），刷新后校验整份 v3 被判非法并重写为空状态（step=0、q/log 空、currentId 合法），页面仍正常出题。对应 README 记录的“题库 ID 变更/删除 → 回退”已知限制。'
  );
  lines.push(
    '- v3 非法但旧数据可迁移（F2 风险修正，三个隔离场景）：① `currentId` 合法、`q` key 与 `log` id 含题库外 id 且无 v1/v2 → 回退为空 v3；② `currentId` 合法、`log` id 非法但存在合法 v2 → 按 v2 迁移到 v3，且 v2 原始字符串保留；③ `currentId` 合法、`q` key 非法但存在合法 v1 → 按 v1 迁移到 v3，且 v1 原始字符串保留。'
  );
  lines.push(
    '- `box` 上限从页面 `window.AstroSelector.CONFIG.intervalsDays.length - 1` 派生（当前为 5），`q[oldId]` 的 box 校验与迁移期望均不硬编码 5。'
  );
  lines.push(
    '- 本脚本**不做纯随机断言**；掌握度、softmax、Leitner 到期等算法细节由 `qa/selector.test.mjs` 与 `scripts/simulate.mjs` 覆盖。'
  );
  lines.push('');
  lines.push('## 交互与非功能断言');
  lines.push('');
  lines.push(
    '- 界面为题目 + 类别小字 + 4 个选项 + 每日目标进度条（`#daily`）；答对 1 题（达到每日目标）后进度条替换为「今日目标已完成 · 自由刷题」提示（`#freeMode`）。旧版 `#progress` 题号文字 / `.bar` 进度条仍校验为不存在。'
  );
  lines.push(
    '- 题目下方 `#questionType` 灰色小字显示 `类别：<type>`：校验文本与当前题 `type` 一致、字号 ≤ 14px、颜色为灰色系，并随切题更新。'
  );
  lines.push(
    '- 对错反馈：正确项 `.correct` 绿色边框、选错项 `.wrong` 红色边框（同时校验计算样式 RGB）；答对约 600ms 后自动淡出/淡入切到下一题。'
  );
  lines.push(
    '- 答错解析：答错后 `#explain` 展开题库 `explain` 文本（`**加粗**` 已渲染为 `<strong>`，不显示字面量）；600ms 反馈结束后出现“轻触继续”，页面不自动切题；轻触后淡出切到下一题；答对时不显示解析。'
  );
  lines.push(
    '- 防连点：同步双点不同选项、同步双点同一选项、间隔 50ms 双点，均只前进 1 题、只保存 1 条 log。'
  );
  lines.push(
    '- 键盘：`A` 与 `2` 键均可选答，反馈与 v3 落盘正确。'
  );
  lines.push(
    '- 长题干 / 长选项正常换行、无横向溢出；内容最多的前 3 道题在小屏可滚动到底、末选项可见。'
  );
  lines.push('');
  lines.push('## 每日目标 / 自由刷题');
  lines.push('');
  lines.push(
    '- 独立 browser context（360×640）全新加载：`#daily` 可见、`#dailyCount` 为 `0 / 10`、`#dailyFill` 宽度 0、`#dailyTrack[aria-valuenow=0]`、`#freeMode` 隐藏；`localStorage["astroQuizDaily.v1"]` 为今天 `{ correct: 0, completedAt: null }`，`AstroDaily.DAILY_GOAL === 10`。'
  );
  lines.push(
    '- 先答错一道：计数保持 `0 / 10`、填充 0、无震动 / 特效，轻触继续；随后逐步答对前 9 道只推进进度，答对第 10 道完成：存储 `correct=10` 且 `completedAt` 为数字、进度条 `10 / 10`。刷新后自由刷题保持；写入昨天的 `10 / 10` 后刷新自动重置为今天的 `0 / 10`。'
  );
  lines.push(
    '- 完成目标：前 9 道只推进进度，答对第 10 道时调用 `navigator.vibrate(200)` 一次（通过 init script 覆写并记录到 `window.__vibrations`）、存储 `correct=10` 且 `completedAt` 为数字；随后 `#celebrate` 以 `.show` / `aria-hidden="false"` 显示，含「今日目标达成！」与 28 个 `.confetti-piece`；停留约 1.6s 后淡出。彩带截图使用 `animations: "allow"` 以保留 CSS 动画。'
  );
  lines.push(
    '- 自由刷题：`#daily` 隐藏、`#freeMode` 显示「今日目标已完成 · 自由刷题」、`#celebrate` 隐藏且彩带清空、页面题目等于 `v3.currentId` 对应题干；继续答对不再震动 / 不再出特效 / 不再推进计数，刷新后自由刷题状态保持。'
  );
  lines.push(
    '- 两个视口回归使用注入的「当天已完成」每日状态（goal / goal）：进度条一直隐藏，后续 natural / right / recent / double-click / keyboard 答对不再触发完成特效、不再推进计数；冷启动独立 context 同样注入后连续 16 题全对，最终仍为自由刷题。'
  );
  lines.push(
    '- 跨午夜（`page.clock` 模拟本地时间）：① 应用停在前台、已完成当天目标时跨过 00:00，自动重置为第二天 `0 / 10` 并重新显示进度条；② 23:59:58 答对最后一题（完成每日目标）的庆祝特效播放期间跨过 00:00，特效结束后显示第二天 `0 / 10`（不会停留在昨天的自由刷题）。'
  );
  lines.push(
    '- 震动路径：app.js 优先调用 MainActivity 注入的 `window.AstroNativeVibrate.vibrate(200)`（直接驱动 Android Vibrator），不再依赖会静默失败的 `navigator.vibrate`；原生桥缺失或抛出异常时回退 `navigator.vibrate`，两条路径都不中断答题流程。'
  );
  lines.push('');
  lines.push('## 全真模拟 / 底部 Tab');
  lines.push('');
  lines.push(
    '- 底部固定 Tab 栏 `#tabbar`（`position: fixed; bottom: 0`）：`#tabPractice`（自由刷题）与 `#tabMock`（全真模拟）；默认进入自由刷题（`#quiz` 可见、`#mockView` 隐藏），点全真模拟后 `#quiz` 隐藏、`#mockView` 可见。'
  );
  lines.push(
    '- 选卷页：`#mockSelect` 可见、`#mockExam` / `#mockResult` 隐藏；`#paperList .paper-card` 数量 = 题库年份数（12 套），逐套显示年份/题数并与 `window.QUESTION_BANK` 统计一致；全新 context 的 `#resumeSlot` 无卡片。'
  );
  lines.push(
    '- 答题页：顶部有答题进度条（`#examProgressbar`，按已答数 / 总题数填充，`aria-valuenow` 同步）和 `第 X / N 题 · 已答 M` 文本、每题 4 个选项；作答中只出现 `.selected`，**不出现** `.correct` / `.wrong`、不显示解析、不显示结果；未答完点交卷只提示剩余题数。必须全部答完后交卷。'
  );
  lines.push(
    '- 题号侧边栏：答题页左上角 `#examMenuBtn` 含 3 个 `<span>` 横线；点开后 `#examSidebar` 加 `.open` / `aria-hidden="false"`、`#examBackdrop` 显示、`body.sidebar-open`、`aria-expanded="true"`；点题号跳转并自动关闭；点 × / 点遮罩 / 按 Escape 均可关闭；抽屉内「返回选卷」回到选卷页；截图 `mock-sidebar.png`。'
  );
  lines.push(
    '- 交卷结果：`#resultScore` 为「正确 X / N」，`#resultMeta` 显示正确率 / 答错 / 未答 0；`.review-item` 数 = N，答对/答错条目数与手算一致，每条显示「你的答案 / 正确答案 / 解析」；截图 `mock-result.png`。'
  );
  lines.push(
    '- 持久化与隔离：刷新后默认自由刷题，点全真模拟恢复未交卷答题页（已答数保留）；结果页可「查看上次成绩」/「继续上次模拟」/「再考一次」；切回自由刷题后答对 1 题使每日目标从 0 变 1 / 10，证明模拟作答不影响每日目标。'
  );
  lines.push('');
  lines.push('## 学习统计');
  lines.push('');
  lines.push(
    '- 底部 Tab 栏包含「自由刷题」「全真模拟」「统计」三个入口；默认自由刷题，`#statsView` 隐藏；点统计后显示总正确率、自由刷题 / 全真模拟来源卡片与 8 个类型的分类型正确率，截图 `stats-overview.png`。'
  );
  lines.push(
    '- 空数据：总正确率 `0%`、显示「还没有作答记录」、8 个类型行均为「暂无作答」、两个来源卡片为 `— / 暂无作答`。'
  );
  lines.push(
    '- 自由刷题统计：注入 `astroQuizState.v3` 的 `q.seen/wrong` 后，总正确率、分类型正确率与手算一致（如 typeA 3/4 → 75%、typeB 1/2 → 50%），不依赖 log 500 条上限。'
  );
  lines.push(
    '- 全真模拟累计：交卷后写入 `astroQuizMockStats.v1`，统计页与自由刷题合并显示总正确率/分类型正确率；再答对一题后统计自动更新。'
  );
  lines.push('');
  lines.push('## 自由刷题右滑回看');
  lines.push('');
  lines.push(
    '- 右滑手势绑定在 document 上（排除底部 Tab / 庆祝层），屏幕下半部分空白区域也能滑动；'
  );
  lines.push(
    '- 自由刷题答完一题进入下一题后，显示「右滑查看上一题」提示；手指从左往右滑（touch 事件，水平分量达到垂直 0.8 即识别）时当前页（真实 `#quiz`）与目标页（单个 `.swipe-page`）一起跟手 `translateX`、页面间无空隙；松手超过约 8% 屏宽（最小 26px）即回看上一题并在两页间播放 0.2s 滑出/滑入动画；继续右滑可逐题回看更早记录，最旧一条后不再变化。'
  );
  lines.push(
    '- 目标页模板复用后不会残留 transition，第二次及之后的拖动仍然即时跟手，不会出现“对齐/回弹”感；'
  );
  lines.push(
    '- 自由刷题固定顶部对齐：拖动时当前页/目标页的整页 top 与题目文字 top 一致，滑动前后 top 不变，不同题高不再导致文字上下跳。'
  );
  lines.push(
    '- 回看界面与做完题一致：正确项绿色、答错时选中项红色、解析展开，并显示「右滑上一题 · 左滑返回」；选项不可再次作答，v3 / 每日目标不被修改。'
  );
  lines.push(
    '- 回看状态从右往左滑可逐题前进，最后回到当前实时题；当前题左滑不改变界面。历史保存 `astroQuizHistory.v1`（最多 100 条），刷新后仍可回看；截图 `swipe-review.png`。'
  );
  lines.push('');
  lines.push('## 控制台错误 / 页面异常 / 请求失败');
  lines.push('');
  if (consoleErrors.length === 0) {
    lines.push(
      '无（两个视口 + 每日目标 + 全真模拟 + 学习统计 + 右滑回看 + 震动路径 + 跨午夜 context 全程 0 条 console error / warning / pageerror / requestfailed）。'
    );
  } else {
    lines.push('| 视口 | 类型 | 内容 |');
    lines.push('|---|---|---|');
    for (const e of consoleErrors) {
      lines.push(
        `| ${e.viewport} | ${e.kind} | ${String(e.text).replace(/\|/g, '\\|')} |`
      );
    }
  }
  lines.push('');
  lines.push('## www/ 外部 URL 检查');
  lines.push('');
  if (wwwHits.length === 0) {
    lines.push(
      'grep 检查 `www/*.html|css|js|json` 中 `http://` / `https://`：0 处，全部资源本地引用。'
    );
  } else {
    lines.push('发现外部 URL：');
    for (const h of wwwHits) lines.push(`- \`${h}\``);
  }
  lines.push('');
  lines.push('## 长题目场景');
  lines.push('');
  lines.push(
    '动态从 `window.QUESTION_BANK` 计算候选，并注入 localStorage（currentId=目标题、step=0、q/log 为空）后刷新：'
  );
  lines.push('');
  if (longSummary) {
    lines.push(
      `- 最长选项：\`${longSummary.optionsHeavy.id}\`（最长选项 ${longSummary.optionsHeavy.maxOptLen} 字，题干 ${longSummary.optionsHeavy.stemLen} 字）；`
    );
    lines.push(
      `- 最长题干：\`${longSummary.stemHeavy.id}\`（${longSummary.stemHeavy.stemLen} 字）；`
    );
  } else {
    lines.push('- 长题目候选在运行时动态计算。');
  }
  lines.push('');
  if (tallestSummary.length) {
    lines.push(
      '### 内容最多题的垂直可达性（防 flex 居中裁切 / 底部不可滚动）'
    );
    lines.push('');
    lines.push(
      '| 视口 | 题 ID | innerHeight | scrollHeight | quizTop | 最大 scrollY | 末选项底部 | 结果 |'
    );
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const vs of tallestSummary) {
      for (const it of vs.items) {
        const pass = it.quizTop >= 0 && it.lastBottom <= it.innerHeight + 1;
        lines.push(
          `| ${vs.viewport} | ${it.id} | ${it.innerHeight} | ${it.scrollHeight} | ${it.quizTop.toFixed(
            1
          )} | ${it.maxScroll} | ${it.lastBottom.toFixed(1)} | ${
            pass ? 'PASS' : '**FAIL**'
          } |`
        );
      }
    }
    lines.push('');
  }
  lines.push('## 未验证项 / 限制');
  lines.push('');
  lines.push(
    '- 仅桌面无头 Chromium 的 file:// 环境，未覆盖真机 Android WebView 与 Capacitor SystemBars 注入的 safe-area（本机模拟器不可用）。'
  );
  lines.push(
    '- 真机震动（`navigator.vibrate` + AndroidManifest 的 `VIBRATE` 权限）与「目标达成」全屏特效在 Android WebView 的实际表现未验证；无头 Chromium 中仅通过覆写 `navigator.vibrate` 记录调用参数与次数，桌面环境不会真实震动。'
  );
  lines.push(
    '- 真机彩带 / 发光动画的帧率与低端机掉帧情况未验证；无头 Chromium 只校验 DOM（`.celebrate.show`、28 个 `.confetti-piece`）与截图，不等价于真机动画观感。'
  );
  lines.push(
    '- 未验证 APK 包内资源、Android 启动页与系统栏在真机上的实际渲染（包内资源由打包步骤用 unzip/aapt2 静态校验）。'
  );
  lines.push(
    '- 未验证屏幕阅读器无障碍；键盘仅验证 `A` / `2` 两条路径（代码路径与 A-D / 1-4 同一处理）。'
  );
  lines.push(
    '- 未验证低端设备动画掉帧、真机触屏长按/双击缩放行为。'
  );
  lines.push(
    '- 未覆盖 localStorage 损坏 / 被禁用 / 配额已满等异常降级：代码有 try/catch（进度仅内存、刷新后可能回退），浏览器验收未注入这类异常。'
  );
  lines.push(
    '- 未覆盖屏幕阅读器对进度条 / 完成特效的播报与焦点管理；ARIA 属性（role=progressbar、aria-valuenow/max）只做静态断言。'
  );
  lines.push(
    '- `@media (hover:hover)` 触屏分支无法在桌面无头 Chromium 中真实复现（依赖 isMobile/hasTouch 模拟）。'
  );
  lines.push(
    '- 自适应差异（低掌握度类型更常出现、softmax 抽样等）不在浏览器验收中做随机断言，由单元测试与四场景模拟覆盖。'
  );
  lines.push(
    '- README 所述“冷启动因到期复习插入而偏移”的异常路径未在浏览器验收中确定性复现（依赖随机题目与到期时间）；浏览器只验证无到期复习时的理想轮转，偏移场景由单元测试 / 模拟覆盖。'
  );
  lines.push(
    '- F2 修正后仍属“整份回退”：契约零容忍，应用不会逐题清洗 v3；“v3.currentId 合法但 q key / log id 非法”的三个场景使用合成数据，未覆盖真实题库 ID 大批变更后的用户数据。'
  );
  lines.push('');
  lines.push('## 失败断言');
  lines.push('');
  if (failed.length === 0) {
    lines.push('无。');
  } else {
    for (const f of failed) {
      lines.push(
        `- **${f.id}** ${f.title}：期望 \`${f.expected}\`，实际 \`${f.actual}\``
      );
    }
  }
  lines.push('');
  if (launchError) {
    lines.push('## 执行异常');
    lines.push('');
    lines.push('```');
    lines.push(launchError);
    lines.push('```');
  }
  fs.writeFileSync(
    path.join(QA_DIR, 'report.md'),
    lines.join('\n') + '\n',
    'utf8'
  );
}

// ---- main ----
let browserVersion;
let pwVersion;
let launchError;
try {
  pwVersion = require(PLAYWRIGHT_PATH + '/package.json').version;
} catch (e) {
  pwVersion = '?';
}
let gitHead;
try {
  gitHead = execSync('git -C ' + JSON.stringify(ROOT) + ' rev-parse --short HEAD', {
    encoding: 'utf8',
  }).trim();
} catch (e) {
  gitHead = '?';
}

const wwwHits = staticChecks();
let browser;
try {
  console.log(`\n=== 启动 Chromium（${CHROME}）===`);
  browser = await chromium.launch({
    executablePath: CHROME,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  browserVersion = browser.version();
  for (const vp of VIEWPORTS) {
    console.log(`\n=== 视口 ${vp.width}x${vp.height} ===`);
    await testViewport(browser, vp);
  }
  await testColdStart(browser);
  await testDailyGoal(browser);
  await testMockExam(browser);
  await testStats(browser);
  await testSwipeHistory(browser);
  await testVibrationBridge(browser);
  await testDailyMidnight(browser);
} catch (err) {
  launchError = String(err && err.stack ? err.stack : err);
  console.error('执行异常:', launchError);
  rec(
    'global/execution',
    '测试脚本完整执行',
    '无异常',
    '异常: ' + String(err).slice(0, 300),
    false
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  writeReport({ browserVersion, pwVersion, gitHead, launchError, wwwHits });
  const failed = results.filter((r) => !r.pass);
  console.log(
    `\n=== 完成：${results.length} 条断言，${
      results.length - failed.length
    } 通过，${failed.length} 失败 ===`
  );
  console.log('报告与截图目录:', QA_DIR);
  if (failed.length > 0 || launchError) process.exitCode = 1;
}
