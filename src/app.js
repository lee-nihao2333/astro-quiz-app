(function () {
  "use strict";

  // 自适应刷题 + 每日目标：选题 / 复习算法在 selector.js，每日进度在 daily.js。
  // selector.js 在运行时动态插入脚本加载（daily.js 由 index.html 静态引入）。
  // 当前题目与作答/复习状态保存在 localStorage（astroQuizState.v3），用于关闭应用后断点续做；
  // 每日目标进度单独保存在 localStorage（astroQuizDaily.v1）。
  const V3_KEY = "astroQuizState.v3";
  const V2_KEY = "astroQuizState.v2";
  const V1_KEY = "astroQuizState.v1";
  const LETTERS = ["A", "B", "C", "D"];
  const FEEDBACK_MS = 600; // 答完后显示对错的时间
  const FADE_MS = 150; // 淡出 / 淡入各自的时长
  const LOAD_FAILED_TEXT = "题库加载失败";
  const CELEBRATE_DELAY_MS = 450; // 完成目标后，先让进度条走满再弹特效
  const CELEBRATE_HOLD_MS = 1600; // 特效停留时间
  const CELEBRATE_FADE_MS = 250; // 特效淡出时间
  const VIBRATE_MS = 200; // 完成目标时震动一下（毫秒）

  const $quiz = document.getElementById("quiz");
  const $question = document.getElementById("question");
  const $questionType = document.getElementById("questionType");
  const $options = document.getElementById("options");
  const $explain = document.getElementById("explain");
  const $explainText = document.getElementById("explainText");
  const $explainHint = document.getElementById("explainHint");
  const $daily = document.getElementById("daily");
  const $dailyCount = document.getElementById("dailyCount");
  const $dailyTrack = document.getElementById("dailyTrack");
  const $dailyFill = document.getElementById("dailyFill");
  const $freeMode = document.getElementById("freeMode");
  const $celebrate = document.getElementById("celebrate");
  const $celebrateSub = document.getElementById("celebrateSub");
  const $confetti = document.getElementById("confetti");
  const $tabbar = document.getElementById("tabbar");
  const $tabPractice = document.getElementById("tabPractice");
  const $tabMock = document.getElementById("tabMock");
  const $tabStats = document.getElementById("tabStats");
  const $statsView = document.getElementById("statsView");
  const $statsRate = document.getElementById("statsRate");
  const $statsOverall = document.getElementById("statsOverall");
  const $statsOverallFill = document.getElementById("statsOverallFill");
  const $statsSources = document.getElementById("statsSources");
  const $statsList = document.getElementById("statsList");
  const $statsNote = document.getElementById("statsNote");
  const $mockView = document.getElementById("mockView");
  const $mockSelect = document.getElementById("mockSelect");
  const $mockExam = document.getElementById("mockExam");
  const $mockResult = document.getElementById("mockResult");
  const $resumeSlot = document.getElementById("resumeSlot");
  const $paperList = document.getElementById("paperList");
  const $examProgress = document.getElementById("examProgress");
  const $examProgressbar = document.getElementById("examProgressbar");
  const $examProgressFill = document.getElementById("examProgressFill");
  const $examQuestion = document.getElementById("examQuestion");
  const $examType = document.getElementById("examType");
  const $examMap = document.getElementById("examMap");
  const $examMenuBtn = document.getElementById("examMenuBtn");
  const $examSidebar = document.getElementById("examSidebar");
  const $examBackdrop = document.getElementById("examBackdrop");
  const $examSidebarClose = document.getElementById("examSidebarClose");
  const $examBack = document.getElementById("examBack");
  const $examOptions = document.getElementById("examOptions");
  const $examPrev = document.getElementById("examPrev");
  const $examNext = document.getElementById("examNext");
  const $examSubmit = document.getElementById("examSubmit");
  const $examHint = document.getElementById("examHint");
  const $resultTitle = document.getElementById("resultTitle");
  const $resultScore = document.getElementById("resultScore");
  const $resultMeta = document.getElementById("resultMeta");
  const $resultReview = document.getElementById("resultReview");
  const $retryExam = document.getElementById("retryExam");
  const $backToSelect = document.getElementById("backToSelect");

  let S = null; // window.AstroSelector（selector.js 加载后才有）
  let D = null; // window.AstroDaily（每日目标模块）
  let E = null; // window.AstroExam（全真模拟模块）
  let ST = null; // window.AstroStats（学习统计模块）
  let bank = null;
  let byId = null;
  let state = null;
  let daily = null;
  let exam = null;
  let papers = [];
  let mockScreen = "select"; // select | exam | result
  let mockStats = null;
  let examSidebarOpen = false;
  let examHintText = "";
  let mockBound = false;
  let activeTab = "practice"; // practice | mock
  let locked = false;
  let awaitingContinue = false; // 答错后展示解析，等待用户轻触继续
  let celebrating = false; // 正在播放“今日目标达成”特效
  let celebrationEnding = false; // 特效正在淡出（防止重复触发）
  let feedbackTimer = 0;
  let swapTimer = 0;
  let unlockTimer = 0;
  let celebrateTimer = 0;
  let midnightTimer = 0;

  // ---------------- 错误提示 ----------------

  function showLoadFailure(detail) {
    console.error("[app] " + detail);
    if ($question) $question.textContent = LOAD_FAILED_TEXT;
    if ($questionType) $questionType.textContent = "";
    if ($options) $options.textContent = "";
    if ($daily) $daily.hidden = true;
    if ($freeMode) $freeMode.hidden = true;
    if ($celebrate) $celebrate.hidden = true;
    if ($tabbar) $tabbar.hidden = true;
    if ($mockView) $mockView.hidden = true;
    if ($statsView) $statsView.hidden = true;
  }

  // ---------------- 启动校验（CONTRACT 8.1） ----------------

  // 校验题库每道题：id/q/options/answer 合法、type 属于 TYPE_ORDER、ai 是 boolean。
  // 返回 null 表示通过，否则返回错误描述。
  function validateBank(list) {
    if (!Array.isArray(list) || list.length === 0) {
      return "题库为空或不是数组";
    }
    const typeOrder = Array.isArray(S.TYPE_ORDER) ? S.TYPE_ORDER : [];
    const types = new Set(typeOrder);
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const where = "题库第 " + (i + 1) + " 题";
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return where + "不是对象";
      }
      if (typeof item.id !== "string" || item.id === "") {
        return where + " id 不合法";
      }
      if (typeof item.q !== "string" || item.q.trim() === "") {
        return where + " q 不合法";
      }
      if (!Array.isArray(item.options) || item.options.length !== 4) {
        return where + " options 必须恰好有 4 个选项";
      }
      for (let j = 0; j < item.options.length; j += 1) {
        if (typeof item.options[j] !== "string" || item.options[j].trim() === "") {
          return where + " options[" + j + "] 不合法";
        }
      }
      if (!Number.isInteger(item.answer) || item.answer < 0 || item.answer > 3) {
        return where + " answer 不合法";
      }
      if (typeof item.type !== "string" || !types.has(item.type)) {
        return where + " type 不合法：" + String(item.type);
      }
      if (typeof item.ai !== "boolean") {
        return where + " ai 必须是 boolean";
      }
      if (typeof item.explain !== "string" || item.explain.trim() === "") {
        return where + " explain 必须是非空字符串（答错时展示的解析）";
      }
    }
    return null;
  }

  // ---------------- 状态存取（CONTRACT 8.2） ----------------

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function readStored(key) {
    let raw = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch (err) {
      return null;
    }
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (err) {
      return null;
    }
  }

  // 只写 v3；v1 / v2 的原始数据保留，绝不删除或覆盖。
  function saveState() {
    try {
      window.localStorage.setItem(V3_KEY, JSON.stringify(state));
    } catch (err) {
      /* 隐私模式 / 存储被禁用时忽略，仍可继续做题 */
    }
  }

  // ---------------- 每日目标（daily.js） ----------------

  function isDailyApiValid(api) {
    return (
      !!api &&
      typeof api === "object" &&
      Number.isInteger(api.DAILY_GOAL) &&
      api.DAILY_GOAL > 0 &&
      typeof api.STORAGE_KEY === "string" &&
      api.STORAGE_KEY !== "" &&
      typeof api.dayKey === "function" &&
      typeof api.recordAnswer === "function" &&
      typeof api.normalizeDaily === "function" &&
      typeof api.progress === "function"
    );
  }

  function saveDaily() {
    try {
      window.localStorage.setItem(D.STORAGE_KEY, JSON.stringify(daily));
    } catch (err) {
      /* 存储不可用时忽略，本次运行仍可推进 */
    }
  }

  // 加载并归一化每日状态：跨天 / 非法数据会自动重置为今天 0 / 目标题数。
  function loadDaily(now) {
    daily = D.normalizeDaily(readStored(D.STORAGE_KEY), now);
    saveDaily();
  }

  // 把内存中的每日状态与「当前时间」对齐（跨天 / 非法数据修复）。
  // 返回是否发生变化；庆祝特效期间不直接渲染，等特效结束回调再统一渲染。
  function syncDaily(now) {
    if (!D || !daily) return false;
    const result = D.recordAnswer(daily, false, now);
    daily = result.state;
    if (!result.changed) return false;
    saveDaily();
    return true;
  }

  // 本地下一个 00:00 还有多少毫秒（用于前台跨天自动重置进度条）。
  function msUntilNextLocalMidnight(now) {
    const date = new Date(now);
    const next = new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate() + 1,
      0,
      0,
      0,
      0
    );
    return Math.max(0, next.getTime() - now);
  }

  // 应用一直停在后台/前台跨过 00:00 时，也要在第二天自动切回 0 / 目标题数。
  // 定时器可能在后台被系统冻结，回到前台时还会再同步一次（见 visibilitychange）。
  function scheduleMidnightReset() {
    clearTimeout(midnightTimer);
    const delay = msUntilNextLocalMidnight(Date.now()) + 1000;
    midnightTimer = setTimeout(function () {
      if (syncDaily(Date.now()) && !celebrating) renderDaily();
      scheduleMidnightReset();
    }, delay);
  }

  // 渲染每日进度：未完成显示进度条；已完成（且不在特效中）显示“自由刷题”小字。
  function renderDaily() {
    if (!daily || !$daily) return;
    const p = D.progress(daily);
    const freeMode = p.completed && !celebrating;
    $daily.hidden = freeMode;
    if ($freeMode) $freeMode.hidden = !freeMode;
    if ($dailyCount) $dailyCount.textContent = p.correct + " / " + p.goal;
    if ($dailyFill) $dailyFill.style.width = p.ratio * 100 + "%";
    if ($dailyTrack) {
      $dailyTrack.setAttribute("aria-valuemax", String(p.goal));
      $dailyTrack.setAttribute("aria-valuenow", String(p.correct));
      $dailyTrack.setAttribute(
        "aria-valuetext",
        "今日答对 " + p.correct + " / " + p.goal
      );
    }
    $daily.classList.toggle("complete", p.completed);
  }

  // 记录一次作答，返回是否「刚好」在本次答对后完成今日目标（用于只庆祝一次）。
  function recordDaily(ok, now) {
    const result = D.recordAnswer(daily, ok, now);
    daily = result.state;
    if (result.changed) saveDaily();
    if (result.completedNow) celebrating = true;
    renderDaily();
    return result.completedNow;
  }

  // 手机震动一下：优先调用 MainActivity 注入的原生桥 AstroNativeVibrate，
  // 直接驱动 Android Vibrator；桥不可用或调用失败时退回 navigator.vibrate。
  // Android WebView 的 navigator.vibrate 在静音模式、无用户手势或 WebView/ROM
  // 差异下可能返回 false 或静默忽略而不抛异常，因此不能只依赖它。
  function vibrateOnce() {
    try {
      const bridge = window.AstroNativeVibrate;
      if (bridge && typeof bridge.vibrate === "function") {
        bridge.vibrate(VIBRATE_MS);
        return;
      }
    } catch (err) {
      /* 原生桥不可用时继续尝试浏览器 API */
    }
    try {
      if (typeof navigator.vibrate === "function") {
        navigator.vibrate(VIBRATE_MS);
      }
    } catch (err) {
      /* 忽略震动失败，不影响答题流程 */
    }
  }

  // 完成特效：彩带 + 发光 + 弹出文字（纯 DOM / CSS，无外部资源）。
  function buildConfetti() {
    if (!$confetti) return;
    $confetti.textContent = "";
    const colors = [
      "#7c9cff",
      "#64e3c0",
      "#ffd166",
      "#ff8fab",
      "#c3b1ff",
      "#6ee7ff",
    ];
    for (let i = 0; i < 28; i += 1) {
      const piece = document.createElement("i");
      piece.className = "confetti-piece";
      piece.style.left = (Math.random() * 100).toFixed(2) + "%";
      piece.style.background = colors[i % colors.length];
      piece.style.width = (6 + Math.random() * 6).toFixed(1) + "px";
      piece.style.height = (8 + Math.random() * 8).toFixed(1) + "px";
      piece.style.setProperty(
        "--delay",
        (Math.random() * 0.45).toFixed(2) + "s"
      );
      piece.style.setProperty(
        "--duration",
        (1.1 + Math.random() * 0.9).toFixed(2) + "s"
      );
      piece.style.setProperty(
        "--drift",
        (Math.random() * 160 - 80).toFixed(0) + "px"
      );
      piece.style.setProperty(
        "--spin",
        (Math.random() * 720 - 360).toFixed(0) + "deg"
      );
      $confetti.appendChild(piece);
    }
  }

  function startCelebration() {
    if (!celebrating) return;
    if (!$celebrate) {
      finishCelebration();
      return;
    }
    celebrationEnding = false;
    if ($celebrateSub) {
      const p = D.progress(daily);
      $celebrateSub.textContent =
        p.correct + " / " + p.goal + " · 已进入自由刷题";
    }
    $celebrate.hidden = false;
    // 读取一次布局，确保 opacity / transform 过渡从初始状态开始
    void $celebrate.offsetWidth;
    $celebrate.classList.add("show");
    $celebrate.setAttribute("aria-hidden", "false");
    buildConfetti();
    clearTimeout(celebrateTimer);
    celebrateTimer = setTimeout(finishCelebration, CELEBRATE_HOLD_MS);
  }

  function finishCelebration() {
    if (!celebrating || celebrationEnding) return;
    celebrationEnding = true;
    clearTimeout(celebrateTimer);
    if ($celebrate) {
      $celebrate.classList.remove("show");
      $celebrate.setAttribute("aria-hidden", "true");
    }
    celebrateTimer = setTimeout(function () {
      celebrating = false;
      celebrationEnding = false;
      if ($celebrate) $celebrate.hidden = true;
      if ($confetti) $confetti.textContent = "";
      // 特效可能跨越本地 00:00：结束时再对齐一次日期，避免继续显示昨天的“自由刷题”
      syncDaily(Date.now());
      renderDaily(); // 隐藏进度条，切换为“自由刷题”（或跨天后重新显示 0 / 目标题数）
      goToNext();
    }, CELEBRATE_FADE_MS);
  }

  // ---------------- 全真模拟（exam.js + 底部 Tab） ----------------

  function isExamApiValid(api) {
    return (
      !!api &&
      typeof api === "object" &&
      typeof api.EXAM_STORAGE_KEY === "string" &&
      api.EXAM_STORAGE_KEY !== "" &&
      typeof api.buildPapers === "function" &&
      typeof api.createExam === "function" &&
      typeof api.normalizeExam === "function" &&
      typeof api.selectAnswer === "function" &&
      typeof api.moveTo === "function" &&
      typeof api.answeredCount === "function" &&
      typeof api.isComplete === "function" &&
      typeof api.submit === "function" &&
      typeof api.score === "function" &&
      typeof api.review === "function"
    );
  }

  // 解析文本里的 **加粗**；只构建 DOM，不把数据当 HTML 注入。
  function appendRichText(container, text) {
    container.textContent = "";
    String(text || "")
      .split("**")
      .forEach(function (part, index) {
        if (index % 2 === 1) {
          const strong = document.createElement("strong");
          strong.textContent = part;
          container.appendChild(strong);
        } else {
          container.appendChild(document.createTextNode(part));
        }
      });
  }

  function saveExam() {
    try {
      if (exam) {
        window.localStorage.setItem(
          E.EXAM_STORAGE_KEY,
          JSON.stringify(exam)
        );
      } else {
        window.localStorage.removeItem(E.EXAM_STORAGE_KEY);
      }
    } catch (err) {
      /* 存储不可用时忽略，本次运行仍可继续模拟 */
    }
  }

  function setExam(next) {
    exam = next;
    saveExam();
  }

  // 启动时恢复上次模拟：合法则恢复进度/成绩页，否则清掉坏数据回到选卷页。
  function loadExam() {
    const raw = readStored(E.EXAM_STORAGE_KEY);
    const normalized = E.normalizeExam(raw, bank);
    if (normalized) {
      exam = normalized;
      mockScreen = normalized.submitted ? "result" : "exam";
    } else {
      exam = null;
      mockScreen = "select";
      if (raw !== null) {
        try {
          window.localStorage.removeItem(E.EXAM_STORAGE_KEY);
        } catch (err) {
          /* 忽略 */
        }
      }
    }
  }

  function setExamHint(text) {
    examHintText = text || "";
    if (!$examHint) return;
    $examHint.textContent = examHintText;
    $examHint.hidden = examHintText === "";
  }

  function isStatsApiValid(api) {
    return (
      !!api &&
      typeof api === "object" &&
      typeof api.MOCK_STORAGE_KEY === "string" &&
      api.MOCK_STORAGE_KEY !== "" &&
      typeof api.emptyStats === "function" &&
      typeof api.addExamResult === "function" &&
      typeof api.practiceStats === "function" &&
      typeof api.mergeStats === "function" &&
      typeof api.normalizeMockStats === "function" &&
      typeof api.statsRows === "function" &&
      typeof api.formatPercent === "function"
    );
  }

  function saveMockStats() {
    try {
      if (mockStats) {
        window.localStorage.setItem(
          ST.MOCK_STORAGE_KEY,
          JSON.stringify(mockStats)
        );
      } else {
        window.localStorage.removeItem(ST.MOCK_STORAGE_KEY);
      }
    } catch (err) {
      /* 存储不可用时忽略，本次运行仍可统计 */
    }
  }

  function renderStats() {
    if (!ST || !S || !bank || !state) return;
    const practice = ST.practiceStats(state, bank);
    const mock = mockStats || ST.emptyStats();
    const overall = ST.mergeStats(practice, mock);
    $statsRate.textContent = ST.formatPercent(overall.rate);
    $statsOverall.textContent =
      overall.total > 0
        ? "答对 " + overall.correct + " / " + overall.total + " 题"
        : "还没有作答记录";
    $statsOverallFill.style.width = overall.rate * 100 + "%";

    $statsSources.textContent = "";
    [
      {
        label: "自由刷题",
        stats: practice,
        sub: "答对 " + practice.correct + " / " + practice.total + " 题",
      },
      {
        label: "全真模拟",
        stats: mock,
        sub:
          mock.exams +
          " 套已交卷 · 答对 " +
          mock.correct +
          " / " +
          mock.total,
      },
    ].forEach(function (item) {
      const card = document.createElement("div");
      card.className = "stats-source";
      const label = document.createElement("div");
      label.className = "stats-source-label";
      label.textContent = item.label;
      const value = document.createElement("div");
      value.className = "stats-source-value";
      value.textContent =
        item.stats.total > 0 ? ST.formatPercent(item.stats.rate) : "—";
      const sub = document.createElement("div");
      sub.className = "stats-source-sub";
      sub.textContent = item.stats.total > 0 ? item.sub : "暂无作答";
      card.append(label, value, sub);
      $statsSources.appendChild(card);
    });

    $statsList.textContent = "";
    ST.statsRows(overall, S.TYPE_ORDER).forEach(function (row) {
      const wrap = document.createElement("div");
      wrap.className = "stats-row";
      const head = document.createElement("div");
      head.className = "stats-row-head";
      const type = document.createElement("span");
      type.className = "stats-type";
      type.textContent = row.type;
      const value = document.createElement("span");
      value.className = "stats-value";
      value.textContent =
        row.total > 0
          ? ST.formatPercent(row.rate) +
            " · " +
            row.correct +
            "/" +
            row.total
          : "暂无作答";
      head.append(type, value);
      const bar = document.createElement("div");
      bar.className = "stats-bar";
      const fill = document.createElement("div");
      fill.className = "stats-bar-fill";
      fill.style.width = row.rate * 100 + "%";
      bar.appendChild(fill);
      wrap.append(head, bar);
      $statsList.appendChild(wrap);
    });

    $statsNote.hidden = overall.total > 0;
  }

  function setActiveTab(tab, options) {
    if (tab !== "practice" && tab !== "mock" && tab !== "stats") return;
    if (examSidebarOpen) closeExamSidebar();
    activeTab = tab;
    $quiz.hidden = tab !== "practice";
    $mockView.hidden = tab !== "mock";
    $statsView.hidden = tab !== "stats";
    $tabPractice.classList.toggle("is-active", tab === "practice");
    $tabMock.classList.toggle("is-active", tab === "mock");
    $tabStats.classList.toggle("is-active", tab === "stats");
    $tabPractice.setAttribute("aria-selected", String(tab === "practice"));
    $tabMock.setAttribute("aria-selected", String(tab === "mock"));
    $tabStats.setAttribute("aria-selected", String(tab === "stats"));
    if (tab === "mock") renderMock();
    else if (tab === "stats") renderStats();
    if (!options || options.scroll !== false) window.scrollTo(0, 0);
  }

  function bindMockEvents() {
    if (mockBound) return;
    mockBound = true;
    $tabPractice.addEventListener("click", function () {
      setActiveTab("practice");
    });
    $tabMock.addEventListener("click", function () {
      setActiveTab("mock");
    });
    $tabStats.addEventListener("click", function () {
      setActiveTab("stats");
    });
    $examMenuBtn.addEventListener("click", function () {
      if (examSidebarOpen) closeExamSidebar();
      else openExamSidebar();
    });
    $examSidebarClose.addEventListener("click", closeExamSidebar);
    $examBackdrop.addEventListener("click", closeExamSidebar);
    $examBack.addEventListener("click", function () {
      closeExamSidebar();
      mockScreen = "select";
      examHintText = "";
      renderMock();
      window.scrollTo(0, 0);
    });
    $examPrev.addEventListener("click", function () {
      goExam(exam ? exam.index - 1 : 0);
    });
    $examNext.addEventListener("click", function () {
      goExam(exam ? exam.index + 1 : 0);
    });
    $examSubmit.addEventListener("click", submitExam);
    $retryExam.addEventListener("click", retryExam);
    $backToSelect.addEventListener("click", function () {
      mockScreen = "select";
      examHintText = "";
      renderMock();
      window.scrollTo(0, 0);
    });
  }

  function openExamSidebar() {
    if (!exam || exam.submitted) return;
    examSidebarOpen = true;
    $examSidebar.classList.add("open");
    $examSidebar.setAttribute("aria-hidden", "false");
    $examBackdrop.hidden = false;
    $examMenuBtn.classList.add("is-open");
    $examMenuBtn.setAttribute("aria-expanded", "true");
    document.body.classList.add("sidebar-open");
    // 让当前题号在抽屉中可见
    const current = $examMap.querySelector(".exam-map-btn.current");
    if (current && current.scrollIntoView) {
      current.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function closeExamSidebar() {
    if (!examSidebarOpen) return;
    examSidebarOpen = false;
    $examSidebar.classList.remove("open");
    $examSidebar.setAttribute("aria-hidden", "true");
    $examBackdrop.hidden = true;
    $examMenuBtn.classList.remove("is-open");
    $examMenuBtn.setAttribute("aria-expanded", "false");
    document.body.classList.remove("sidebar-open");
  }

  function renderMock() {
    if (!E) return;
    if (!exam) {
      mockScreen = "select";
    } else if (mockScreen === "exam" && exam.submitted) {
      mockScreen = "result";
    } else if (mockScreen === "result" && !exam.submitted) {
      mockScreen = "exam";
    }
    $mockSelect.hidden = mockScreen !== "select";
    $mockExam.hidden = mockScreen !== "exam";
    $mockResult.hidden = mockScreen !== "result";
    if (mockScreen === "select") renderPapers();
    else if (mockScreen === "exam") renderExam();
    else renderResult();
  }

  function renderResumeCard() {
    $resumeSlot.textContent = "";
    if (!exam) {
      $resumeSlot.hidden = true;
      return;
    }
    $resumeSlot.hidden = false;
    const card = document.createElement("button");
    card.type = "button";
    card.className = "resume-card";
    const main = document.createElement("span");
    main.className = "resume-card-main";
    const title = document.createElement("span");
    title.className = "resume-card-title";
    const sub = document.createElement("span");
    sub.className = "resume-card-sub";
    const arrow = document.createElement("span");
    arrow.className = "resume-card-arrow";
    arrow.textContent = "›";
    if (exam.submitted) {
      const result = E.score(exam, bank);
      title.textContent = "查看上次成绩：" + exam.year + " 年";
      sub.textContent =
        "正确 " +
        result.correct +
        " / " +
        result.total +
        " · 正确率 " +
        Math.round(result.rate * 100) +
        "%";
      card.addEventListener("click", function () {
        mockScreen = "result";
        renderMock();
        window.scrollTo(0, 0);
      });
    } else {
      title.textContent = "继续上次模拟：" + exam.year + " 年";
      sub.textContent =
        "第 " +
        (exam.index + 1) +
        " / " +
        exam.ids.length +
        " 题 · 已答 " +
        E.answeredCount(exam);
      card.addEventListener("click", function () {
        mockScreen = "exam";
        renderMock();
        window.scrollTo(0, 0);
      });
    }
    main.append(title, sub);
    card.append(main, arrow);
    $resumeSlot.appendChild(card);
  }

  function renderPapers() {
    renderResumeCard();
    $paperList.textContent = "";
    papers.forEach(function (paper) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "paper-card";
      const year = document.createElement("span");
      year.className = "paper-year";
      year.textContent = paper.year + " 年";
      const count = document.createElement("span");
      count.className = "paper-count";
      count.textContent = paper.total + " 题";
      card.append(year, count);
      if (exam && exam.year === paper.year) {
        const status = document.createElement("span");
        status.className = "paper-status";
        status.textContent = exam.submitted
          ? "上次已交卷"
          : "进行中 " + E.answeredCount(exam) + " / " + paper.total;
        card.appendChild(status);
      }
      card.addEventListener("click", function () {
        startPaper(paper.year);
      });
      $paperList.appendChild(card);
    });
  }

  function startPaper(year) {
    if (!E) return;
    if (exam && !exam.submitted && exam.year === String(year)) {
      mockScreen = "exam";
      renderMock();
      closeExamSidebar();
      window.scrollTo(0, 0);
      return;
    }
    const next = E.createExam(bank, year, Date.now());
    if (!next) return;
    setExam(next);
    mockScreen = "exam";
    examHintText = "";
    renderMock();
    closeExamSidebar();
    window.scrollTo(0, 0);
  }

  function renderExam() {
    if (!exam) {
      mockScreen = "select";
      renderMock();
      return;
    }
    const total = exam.ids.length;
    const index = exam.index;
    const item = byId.get(exam.ids[index]);
    if (!item) {
      setExam(null);
      mockScreen = "select";
      renderMock();
      return;
    }
    const answered = E.answeredCount(exam);
    $examProgress.textContent =
      "第 " + (index + 1) + " / " + total + " 题 · 已答 " + answered;
    if ($examProgressFill) {
      $examProgressFill.style.width = (answered / total) * 100 + "%";
    }
    if ($examProgressbar) {
      $examProgressbar.setAttribute("aria-valuemax", String(total));
      $examProgressbar.setAttribute("aria-valuenow", String(answered));
      $examProgressbar.setAttribute(
        "aria-valuetext",
        "已答 " + answered + " / " + total
      );
    }
    $examQuestion.textContent = item.q;
    $examType.textContent = "类别：" + item.type;

    $examOptions.textContent = "";
    item.options.forEach(function (text, choice) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "option";
      if (exam.answers[index] === choice) button.classList.add("selected");
      const letter = document.createElement("span");
      letter.className = "letter";
      letter.textContent = LETTERS[choice];
      const label = document.createElement("span");
      label.className = "option-text";
      label.textContent = text;
      button.append(letter, label);
      button.addEventListener("click", function () {
        chooseExamOption(choice);
      });
      $examOptions.appendChild(button);
    });

    $examMap.textContent = "";
    exam.ids.forEach(function (id, i) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "exam-map-btn";
      if (i === index) button.classList.add("current");
      if (exam.answers[i] !== null) button.classList.add("answered");
      button.textContent = String(i + 1);
      button.setAttribute("aria-label", "第 " + (i + 1) + " 题");
      button.addEventListener("click", function () {
        goExam(i);
        closeExamSidebar();
      });
      $examMap.appendChild(button);
    });

    $examPrev.disabled = index === 0;
    $examNext.hidden = index === total - 1;
    $examSubmit.hidden = false;
    setExamHint(examHintText);
  }

  function chooseExamOption(choice) {
    if (!exam || exam.submitted) return;
    const next = E.selectAnswer(exam, exam.index, choice);
    if (next === exam) return;
    setExam(next);
    examHintText = "";
    renderExam();
  }

  function goExam(index) {
    if (!exam) return;
    const next = E.moveTo(exam, index);
    if (next === exam) return;
    setExam(next);
    examHintText = "";
    renderExam();
    window.scrollTo(0, 0);
  }

  function submitExam() {
    if (!exam) return;
    if (!E.isComplete(exam)) {
      const missing = exam.ids.length - E.answeredCount(exam);
      setExamHint("还有 " + missing + " 题未答，请完成全部题目后再交卷。");
      return;
    }
    const result = E.submit(exam, Date.now());
    if (!result.submittedNow) return;
    setExam(result.state);
    const nextStats = ST.addExamResult(mockStats, result.state, bank);
    if (nextStats !== mockStats) {
      mockStats = nextStats;
      saveMockStats();
    }
    mockScreen = "result";
    examHintText = "";
    renderMock();
    window.scrollTo(0, 0);
  }

  function renderResult() {
    if (!exam || !exam.submitted) {
      mockScreen = "select";
      renderMock();
      return;
    }
    const result = E.score(exam, bank);
    $resultTitle.textContent = exam.year + " 年 · 模拟结果";
    $resultScore.textContent = "正确 " + result.correct + " / " + result.total;
    $resultMeta.textContent =
      "正确率 " +
      Math.round(result.rate * 100) +
      "% · 答错 " +
      result.wrong +
      " · 未答 " +
      result.unanswered;
    $resultReview.textContent = "";
    E.review(exam, bank).forEach(function (row) {
      const wrap = document.createElement("div");
      wrap.className = "review-item " + (row.ok ? "ok" : "wrong");
      const question = document.createElement("div");
      question.className = "review-q";
      question.textContent =
        "第 " + (row.index + 1) + " 题 · " + (row.item ? row.item.q : "题目缺失");
      const choiceLine = document.createElement("div");
      choiceLine.className =
        "review-line " + (row.ok ? "ok-text" : "wrong-text");
      choiceLine.textContent =
        "你的答案：" +
        (row.choice === null
          ? "未作答"
          : LETTERS[row.choice] + ". " + (row.choiceText || ""));
      const answerLine = document.createElement("div");
      answerLine.className = "review-line";
      answerLine.textContent =
        "正确答案：" +
        (row.item
          ? LETTERS[row.item.answer] + ". " + (row.answerText || "")
          : "—");
      wrap.append(question, choiceLine, answerLine);
      if (row.item && row.item.explain) {
        const explain = document.createElement("div");
        explain.className = "review-explain";
        appendRichText(explain, row.item.explain);
        wrap.appendChild(explain);
      }
      $resultReview.appendChild(wrap);
    });
  }

  function retryExam() {
    if (!exam || !E) return;
    const next = E.createExam(bank, exam.year, Date.now());
    if (!next) return;
    setExam(next);
    mockScreen = "exam";
    examHintText = "";
    renderMock();
    closeExamSidebar();
    window.scrollTo(0, 0);
  }

  function isValidV3(value) {
    if (!isPlainObject(value)) return false;
    if (typeof value.currentId !== "string" || !byId.has(value.currentId)) {
      return false;
    }
    if (!Number.isInteger(value.step) || value.step < 0) {
      return false;
    }
    if (!isPlainObject(value.q)) return false;
    // box 上限从 CONFIG.intervalsDays 派生（不硬编码 5）
    const maxBox = S.CONFIG.intervalsDays.length - 1;
    const ids = Object.keys(value.q);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (!byId.has(id)) return false;
      const record = value.q[id];
      if (!isPlainObject(record)) return false;
      if (!Number.isInteger(record.seen) || record.seen < 1) return false;
      if (
        !Number.isInteger(record.wrong) ||
        record.wrong < 0 ||
        record.wrong > record.seen
      ) {
        return false;
      }
      if (!Number.isInteger(record.box) || record.box < 0 || record.box > maxBox) {
        return false;
      }
      if (!Number.isInteger(record.lastStep) || record.lastStep < 0) {
        return false;
      }
      if (typeof record.due !== "number" || !Number.isFinite(record.due)) {
        return false;
      }
      // CONTRACT §3：box 0 的 due 固定为 0；box > 0 的 due 必须 > 0。
      if (record.box === 0) {
        if (record.due !== 0) return false;
      } else if (!(record.due > 0)) {
        return false;
      }
    }
    if (!Array.isArray(value.log)) return false;
    // log 上限直接取 CONFIG.logLimit（不硬编码 500）
    const logLimit = S.CONFIG.logLimit;
    if (value.log.length > logLimit) return false;
    for (let i = 0; i < value.log.length; i += 1) {
      const entry = value.log[i];
      if (!isPlainObject(entry)) return false;
      if (typeof entry.id !== "string" || !byId.has(entry.id)) return false;
      if (typeof entry.type !== "string") return false;
      if (typeof entry.ok !== "boolean") return false;
      if (!Number.isInteger(entry.step) || entry.step < 0) return false;
    }
    return true;
  }

  // ---------------- v1 / v2 → v3 迁移 ----------------

  function emptyV3() {
    return { currentId: null, step: 0, q: {}, log: [] };
  }

  function isLegacyAnswer(answer) {
    return (
      isPlainObject(answer) &&
      typeof answer.id === "string" &&
      byId.has(answer.id) &&
      Number.isInteger(answer.choice) &&
      answer.choice >= 0 &&
      answer.choice <= 3
    );
  }

  // 用同一个 now 逐条 applyAnswer，从空 v3 开始重建状态。
  function migrateAnswers(answers, now) {
    let next = emptyV3();
    for (let i = 0; i < answers.length; i += 1) {
      const answer = answers[i];
      const item = byId.get(answer.id);
      const ok = answer.choice === item.answer;
      next = S.applyAnswer(next, item, ok, now);
    }
    return next;
  }

  // v2：{ currentId, answers:[{id, choice}] }
  function migrateV2(now) {
    const old = readStored(V2_KEY);
    if (!isPlainObject(old) || !Array.isArray(old.answers)) return null;
    const answers = old.answers.filter(isLegacyAnswer);
    const next = migrateAnswers(answers, now);
    const oldCurrentId =
      typeof old.currentId === "string" && byId.has(old.currentId)
        ? old.currentId
        : null;
    next.currentId = oldCurrentId || S.nextQuestion(bank, next, now, Math.random);
    return next;
  }

  // v1：{ order, index, answers }
  function migrateV1(now) {
    const old = readStored(V1_KEY);
    if (!isPlainObject(old) || !Array.isArray(old.order)) return null;
    const answers = Array.isArray(old.answers)
      ? old.answers.filter(isLegacyAnswer)
      : [];
    const next = migrateAnswers(answers, now);
    let oldCurrentId = null;
    if (
      Number.isInteger(old.index) &&
      old.index >= 0 &&
      old.index < old.order.length
    ) {
      const candidate = old.order[old.index];
      if (typeof candidate === "string" && byId.has(candidate)) {
        oldCurrentId = candidate;
      }
    }
    next.currentId = oldCurrentId || S.nextQuestion(bank, next, now, Math.random);
    return next;
  }

  // ---------------- 初始化 ----------------

  function initialize() {
    const api = window.AstroSelector;
    if (!api || typeof api !== "object") {
      showLoadFailure("selector.js 已加载，但 window.AstroSelector 缺失");
      return;
    }
    if (
      typeof api.nextQuestion !== "function" ||
      typeof api.applyAnswer !== "function" ||
      !Array.isArray(api.TYPE_ORDER) ||
      !isPlainObject(api.CONFIG) ||
      !Array.isArray(api.CONFIG.intervalsDays) ||
      api.CONFIG.intervalsDays.length === 0 ||
      !Number.isInteger(api.CONFIG.logLimit) ||
      api.CONFIG.logLimit < 1
    ) {
      showLoadFailure("window.AstroSelector 接口不完整");
      return;
    }
    S = api;

    const dailyApi = window.AstroDaily;
    if (!dailyApi) {
      showLoadFailure("daily.js 加载失败，window.AstroDaily 缺失");
      return;
    }
    if (!isDailyApiValid(dailyApi)) {
      showLoadFailure("window.AstroDaily 接口不完整");
      return;
    }
    D = dailyApi;

    const examApi = window.AstroExam;
    if (!examApi) {
      showLoadFailure("exam.js 加载失败，window.AstroExam 缺失");
      return;
    }
    if (!isExamApiValid(examApi)) {
      showLoadFailure("window.AstroExam 接口不完整");
      return;
    }
    E = examApi;

    const statsApi = window.AstroStats;
    if (!statsApi || !isStatsApiValid(statsApi)) {
      showLoadFailure("stats.js 加载失败或 window.AstroStats 接口不完整");
      return;
    }
    ST = statsApi;

    bank = window.QUESTION_BANK;
    const bankProblem = validateBank(bank);
    if (bankProblem) {
      showLoadFailure(bankProblem);
      return;
    }
    byId = new Map(
      bank.map(function (item) {
        return [item.id, item];
      })
    );

    const now = Date.now();

    // 启动顺序：合法 v3 → v2 迁移 → v1 迁移 → 新建空状态。
    const storedV3 = readStored(V3_KEY);
    if (isValidV3(storedV3)) {
      state = storedV3;
    } else {
      // v2 与 v1 分别容错：v2 迁移抛异常时仍要尝试 v1，二者都失败才新建空状态。
      let next = null;
      try {
        next = migrateV2(now);
      } catch (err) {
        console.error("[app] v2 状态迁移失败：", err);
        next = null;
      }
      if (!next) {
        try {
          next = migrateV1(now);
        } catch (err) {
          console.error("[app] v1 状态迁移失败：", err);
          next = null;
        }
      }
      if (!next) {
        next = emptyV3();
        next.currentId = S.nextQuestion(bank, next, now, Math.random);
      }
      state = next;
      saveState(); // 迁移 / 新建后立即写 v3；v1、v2 原数据保留
    }

    loadDaily(now);
    renderDaily();
    scheduleMidnightReset();
    render();

    loadExam();
    papers = E.buildPapers(bank);
    mockStats = ST.normalizeMockStats(
      readStored(ST.MOCK_STORAGE_KEY),
      S.TYPE_ORDER
    );
    saveMockStats();
    bindMockEvents();
    setActiveTab("practice", { scroll: false });
  }

  // ---------------- 渲染与作答 ----------------

  function currentItem() {
    return byId.get(state.currentId);
  }

  function render() {
    const item = currentItem();
    if (!item) {
      showLoadFailure("当前题目 id 不在题库中：" + String(state.currentId));
      return;
    }
    hideExplanation();
    $question.textContent = item.q;
    $questionType.textContent = "类别：" + item.type;

    $options.textContent = "";
    item.options.forEach(function (text, choice) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "option";

      const letter = document.createElement("span");
      letter.className = "letter";
      letter.textContent = LETTERS[choice];

      const label = document.createElement("span");
      label.className = "option-text";
      label.textContent = text;

      button.append(letter, label);
      button.addEventListener("click", function () {
        choose(choice);
      });
      $options.appendChild(button);
    });
  }

  // 在选项上标出正确 / 错误：正确项绿色，选错时选中项红色
  function showFeedback(answer, choice) {
    const buttons = $options.querySelectorAll(".option");
    buttons.forEach(function (button, index) {
      if (index === answer) {
        button.classList.add("correct");
      } else if (index === choice) {
        button.classList.add("wrong");
      }
    });
  }

  // 解析文本来自 data 的 explain，只含少量 **加粗** 标记；
  // 用 textContent 逐段构建，避免把数据当 HTML 注入。
  function setExplanation(text) {
    appendRichText($explainText, text);
    $explain.hidden = false;
    $explainHint.hidden = true;
    requestAnimationFrame(function () {
      $explain.scrollIntoView({ block: "nearest" });
    });
  }

  function hideExplanation() {
    if (!$explain) return;
    $explain.hidden = true;
    $explainText.textContent = "";
    $explainHint.hidden = true;
  }

  // 淡出 → 渲染下一题 → 淡入 → 解锁
  function goToNext() {
    clearTimeout(swapTimer);
    clearTimeout(unlockTimer);
    $quiz.classList.add("fade");
    swapTimer = setTimeout(function () {
      render(); // 自适应算法选出的下一题
      $quiz.classList.remove("fade");
      unlockTimer = setTimeout(function () {
        locked = false;
      }, FADE_MS);
    }, FADE_MS);
  }

  // 答错并展示解析后，轻触/按键继续（由用户控制阅读时间）
  function continueAfterExplanation(event) {
    if (!awaitingContinue || activeTab !== "practice") return;
    if (event) {
      if (
        event.type === "keydown" &&
        (event.repeat || event.ctrlKey || event.metaKey || event.altKey)
      ) {
        return;
      }
      if (event.cancelable) event.preventDefault();
    }
    awaitingContinue = false;
    clearTimeout(feedbackTimer);
    goToNext();
  }

  function choose(choice) {
    if (locked || !state || activeTab !== "practice") return;
    locked = true;

    const item = currentItem();
    if (!item) {
      locked = false;
      showLoadFailure("当前题目 id 不在题库中：" + String(state.currentId));
      return;
    }

    const now = Date.now();
    const ok = choice === item.answer;
    let next = S.applyAnswer(state, item, ok, now);
    next.currentId = S.nextQuestion(bank, next, now, Math.random);
    state = next;
    // 先落盘（含下一题 currentId），反馈 / 切换期间退出也不会丢进度
    saveState();

    // 只有答对才推进每日目标；达到每日目标题数时会触发震动 + 完成特效，随后进入自由刷题
    const completedNow = recordDaily(ok, now);

    // 先显示约 600ms 的对错反馈：
    // 答对 → 自动切下一题；答错 → 展开解析，等待用户轻触继续。
    // 完成今日目标 → 先走满进度条，再播放特效，结束后进入自由刷题。
    showFeedback(item.answer, choice);
    clearTimeout(feedbackTimer);
    clearTimeout(swapTimer);
    clearTimeout(unlockTimer);
    if (completedNow) {
      vibrateOnce();
      feedbackTimer = setTimeout(startCelebration, CELEBRATE_DELAY_MS);
    } else if (ok) {
      feedbackTimer = setTimeout(goToNext, FEEDBACK_MS);
    } else {
      setExplanation(item.explain);
      feedbackTimer = setTimeout(function () {
        $explainHint.hidden = false;
        awaitingContinue = true;
      }, FEEDBACK_MS);
    }
  }

  // 解析展示期间：点击任意处 / 按任意键继续（捕获阶段先于作答快捷键）
  document.addEventListener("pointerdown", continueAfterExplanation, true);
  document.addEventListener("keydown", continueAfterExplanation, true);

  // Esc 关闭题号抽屉
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && examSidebarOpen) {
      event.preventDefault();
      closeExamSidebar();
    }
  });

  // 完成特效展示期间：轻触可提前跳过（仍会淡出后进入自由刷题）
  if ($celebrate) {
    $celebrate.addEventListener("pointerdown", function (event) {
      if (!celebrating) return;
      if (event.cancelable) event.preventDefault();
      finishCelebration();
    });
  }

  // 从后台回到前台时检查跨天：第二天打开应重新显示「0 / 目标题数」的进度条。
  // 庆祝特效期间也同步日期（但不立即渲染，避免把特效中的「目标题数 / 目标题数」提前换掉）；
  // 同时重置 00:00 定时器，防止后台冻结导致的旧计时。
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible" || !daily || !D) return;
    if (syncDaily(Date.now()) && !celebrating) renderDaily();
    scheduleMidnightReset();
  });

  // 桌面/外接键盘快捷作答（A/B/C/D 或 1/2/3/4）：
  // 自由刷题 / 全真模拟答题页均可用；界面不展示额外文字。
  document.addEventListener("keydown", function (event) {
    if (examSidebarOpen || awaitingContinue) return;
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = String(event.key || "").toUpperCase();
    let choice = LETTERS.indexOf(key);
    if (choice === -1 && "1234".indexOf(key) !== -1) {
      choice = Number(key) - 1;
    }
    if (choice < 0 || choice >= 4) return;
    if (activeTab === "mock") {
      if (mockScreen !== "exam" || !exam || exam.submitted) return;
      event.preventDefault();
      chooseExamOption(choice);
      return;
    }
    if (activeTab === "practice") {
      event.preventDefault();
      choose(choice);
    }
  });

  // ---------------- 动态加载 selector.js（不改 index.html） ----------------

  function loadSelector() {
    const script = document.createElement("script");
    script.src = "selector.js";
    script.onload = function () {
      initialize();
    };
    script.onerror = function () {
      showLoadFailure("selector.js 加载失败");
    };
    document.head.appendChild(script);
  }

  loadSelector();
})();
