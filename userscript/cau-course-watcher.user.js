// ==UserScript==
// @name         中国农业大学教务选课余量监控助手
// @namespace    local.cau.course-watcher
// @version      1.6.0
// @description  支持单课程或最多四门课程轮询，发现余量后使用页面原生流程选课。
// @author       apshiap05
// @license      Apache-2.0
// @homepageURL  https://github.com/apshiap05/cau_course_watcher
// @supportURL   https://github.com/apshiap05/cau_course_watcher/issues
// @downloadURL  https://raw.githubusercontent.com/apshiap05/cau_course_watcher/main/userscript/cau-course-watcher.user.js
// @updateURL    https://raw.githubusercontent.com/apshiap05/cau_course_watcher/main/userscript/cau-course-watcher.user.js
// @match        https://newjw.cau.edu.cn/jsxsd/xsxk
// @match        https://newjw.cau.edu.cn/jsxsd/xsxk/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_ID = 'cau-course-watcher';
  const STORAGE_KEY = `${SCRIPT_ID}:config:v1`;
  const BRIDGE_ID = `${SCRIPT_ID}-page-bridge`;
  const BRIDGE_REQUEST_EVENT = `${SCRIPT_ID}:select-request`;
  const BRIDGE_RESPONSE_EVENT = `${SCRIPT_ID}:select-response`;
  const PAGE = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const MAX_COURSES = 4;
  const TARGET_ORIGIN = 'https://newjw.cau.edu.cn';
  const TARGET_PATH_PREFIX = '/jsxsd/xsxk';

  const PHASES = Object.freeze({
    STOPPED: 'STOPPED', CHECKING_CONFIG: 'CHECKING_CONFIG', WAITING_PAGE: 'WAITING_PAGE',
    QUERYING: 'QUERYING', WAITING_NEXT: 'WAITING_NEXT', CANDIDATE_FOUND: 'CANDIDATE_FOUND',
    SUBMITTING: 'SUBMITTING', WAITING_DIALOGS: 'WAITING_DIALOGS', VERIFYING: 'VERIFYING',
    SUCCESS: 'SUCCESS', SLOT_LOST: 'SLOT_LOST', UNCERTAIN: 'UNCERTAIN', ERROR_PAUSED: 'ERROR_PAUSED',
  });
  const PHASE_LABELS = Object.freeze({
    [PHASES.STOPPED]: '已停止', [PHASES.CHECKING_CONFIG]: '配置检查中', [PHASES.WAITING_PAGE]: '等待页面就绪',
    [PHASES.QUERYING]: '查询中', [PHASES.WAITING_NEXT]: '等待下一轮', [PHASES.CANDIDATE_FOUND]: '发现候选课程',
    [PHASES.SUBMITTING]: '提交选课', [PHASES.WAITING_DIALOGS]: '等待弹窗结束', [PHASES.VERIFYING]: '验证选课结果',
    [PHASES.SUCCESS]: '选课成功', [PHASES.SLOT_LOST]: '余量被抢走', [PHASES.UNCERTAIN]: '结果不确定',
    [PHASES.ERROR_PAUSED]: '异常暂停',
  });

  const DEFAULT_COURSE = Object.freeze({
    id: 'course-1',
    courseName: '',
    matchMode: 'exact',
    courseCode: '',
    teacher: '',
    classNumber: '',
    campus: '',
    timeKeyword: '',
    minRemaining: 1,
    selectionStrategy: 'maxRemaining',
  });

  const DEFAULT_CONFIG = Object.freeze({
    mode: 'normal',
    courses: Object.freeze([DEFAULT_COURSE]),
    intervalMs: 5000,
    jitterMs: 900,
    maxAttempts: 0,
    showFullCourses: true,
    autoConfirmAllPrompts: true,
    desktopNotification: true,
    sound: true,
    successPolicy: 'stop-on-first',
  });

  const state = {
    running: false,
    inFlight: false,
    attempts: 0,
    timer: null,
    countdownTimer: null,
    nextRunAt: 0,
    consecutiveErrors: 0,
    transientFailures: 0,
    courseIndex: 0,
    stopRequested: false,
    config: loadConfig(),
    audioContext: null,
    lastRows: [],
    phase: PHASES.STOPPED,
    courseRuntime: new Map(),
    selectedCourseIds: new Set(),
    configDirty: false,
    autoSaveTimer: null,
    writingConfig: false,
    health: null,
    confirming: false,
    submitting: false,
    submissionErrors: 0,
    revision: 0,
    saveQueue: Promise.resolve(),
  };

  let ui = null;

  function loadConfig() {
    try {
      let saved;
      if (typeof GM_getValue === 'function') {
        saved = GM_getValue(STORAGE_KEY, null);
      } else {
        saved = localStorage.getItem(STORAGE_KEY);
      }
      if (!saved) return sanitizeConfig(DEFAULT_CONFIG);
      const parsed = typeof saved === 'string' ? JSON.parse(saved) : saved;
      const merged = { ...DEFAULT_CONFIG, ...parsed };
      merged.courses = Array.isArray(parsed.courses) ? parsed.courses : [parsed];
      if (
        !Object.prototype.hasOwnProperty.call(parsed, 'autoConfirmAllPrompts') &&
        Object.prototype.hasOwnProperty.call(parsed, 'autoConfirmFirstPrompt')
      ) {
        merged.autoConfirmAllPrompts = Boolean(parsed.autoConfirmFirstPrompt);
      }
      return sanitizeConfig(merged);
    } catch (error) {
      console.warn('[CAU Course Watcher] 无法读取配置，将使用默认值。', error);
      return sanitizeConfig(DEFAULT_CONFIG);
    }
  }

  function saveConfig(config) {
    const clean = sanitizeConfig(config);
    const serialized = JSON.stringify(clean);
    if (typeof GM_setValue === 'function') {
      GM_setValue(STORAGE_KEY, serialized);
    } else {
      localStorage.setItem(STORAGE_KEY, serialized);
    }
    return clean;
  }

  function sanitizeConfig(input) {
    const number = (value, fallback, min, max) => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return fallback;
      return Math.min(max, Math.max(min, parsed));
    };
    const sanitizeCourse = (course = {}, index = 0) => ({
      id: /^[A-Za-z0-9_-]{1,80}$/.test(String(course.id || '')) ? String(course.id) : `course-${index + 1}`,
      courseName: String(course.courseName || '').trim(),
      matchMode: course.matchMode === 'contains' ? 'contains' : 'exact',
      courseCode: String(course.courseCode || '').trim(),
      teacher: String(course.teacher || '').trim(),
      classNumber: String(course.classNumber || '').trim(),
      campus: String(course.campus || '').trim(),
      timeKeyword: String(course.timeKeyword || '').trim(),
      minRemaining: number(course.minRemaining, DEFAULT_COURSE.minRemaining, 1, 9999),
      selectionStrategy: course.selectionStrategy === 'first' ? 'first' : 'maxRemaining',
    });
    const rawCourses = Array.isArray(input.courses) ? input.courses : [input];
    const courses = rawCourses.slice(0, MAX_COURSES).map(sanitizeCourse);
    if (!courses.length) courses.push(sanitizeCourse(DEFAULT_COURSE));
    return {
      mode: input.mode === 'multi' ? 'multi' : 'normal',
      courses,
      intervalMs: number(input.intervalMs, DEFAULT_CONFIG.intervalMs, 3000, 120000),
      jitterMs: number(input.jitterMs, DEFAULT_CONFIG.jitterMs, 0, 10000),
      maxAttempts: number(input.maxAttempts, DEFAULT_CONFIG.maxAttempts, 0, 1000000),
      showFullCourses: Boolean(input.showFullCourses),
      autoConfirmAllPrompts: Boolean(input.autoConfirmAllPrompts),
      desktopNotification: Boolean(input.desktopNotification),
      sound: Boolean(input.sound),
      successPolicy: input.successPolicy === 'continue-until-all-selected'
        ? 'continue-until-all-selected'
        : 'stop-on-first',
    };
  }

  function activeCourseConfigs(config) {
    const courses = config.mode === 'multi' ? config.courses : config.courses.slice(0, 1);
    return courses.map((course, targetIndex) => ({ ...config, ...course, targetIndex }));
  }

  function isTargetUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      return url.origin === TARGET_ORIGIN &&
        (url.pathname === TARGET_PATH_PREFIX || url.pathname.startsWith(`${TARGET_PATH_PREFIX}/`));
    } catch (_) {
      return false;
    }
  }

  function getCourseControlState(mode, courseCount, busy) {
    const isMulti = mode === 'multi';
    const count = Math.max(1, Math.min(MAX_COURSES, Number(courseCount) || 1));
    const isBusy = Boolean(busy);
    return {
      isMulti,
      visibleCourseCount: isMulti ? count : 1,
      tabsDisabled: isBusy,
      addHidden: !isMulti,
      addDisabled: isBusy || count >= MAX_COURSES,
      removeHidden: !isMulti,
      removeDisabled: isBusy || count <= 1,
      queryLabel: isMulti ? '仅轮询一轮' : '仅查询一次',
    };
  }

  function targetLabel(config) {
    const total = activeCourseConfigs(state.config).length;
    return total > 1 ? `课程 ${config.targetIndex + 1}/${total}“${config.courseName}”` : `“${config.courseName}”`;
  }

  function normalize(value) {
    return String(value ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function compact(value) {
    return normalize(value).replace(/\s+/g, '').toLocaleLowerCase('zh-CN');
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  function ensureCourseRuntime(course) {
    if (!state.courseRuntime.has(course.id)) {
      state.courseRuntime.set(course.id, { text: '未查询', tone: 'gray', attempts: 0, matches: 0 });
    }
    return state.courseRuntime.get(course.id);
  }

  function setCourseStatus(course, text, tone = 'gray', details = {}) {
    if (!course?.id) return;
    const current = ensureCourseRuntime(course);
    const next = { ...current, outcome: null, ...details, text, tone };
    state.courseRuntime.set(course.id, next);
    if (!ui) return;
    const block = ui.courseList.querySelector(`[data-course-id="${course.id}"]`);
    if (!block) return;
    block.dataset.tone = tone;
    const badge = block.querySelector('[data-course-status]');
    if (badge) {
      badge.className = `cau-cw-course-state ${tone}`;
      badge.textContent = text;
      badge.title = text;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitUntil(predicate, timeoutMs, stepMs = 120) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const result = predicate();
        if (result) return result;
      } catch (error) {
        lastError = error;
      }
      await sleep(stepMs);
    }
    if (lastError) throw lastError;
    throw new Error(`等待页面响应超时（${Math.round(timeoutMs / 1000)} 秒）`);
  }

  function injectStyle() {
    const style = document.createElement('style');
    style.id = `${SCRIPT_ID}-style`;
    style.textContent = `
      #${SCRIPT_ID}-panel, #${SCRIPT_ID}-panel * { box-sizing: border-box; }
      #${SCRIPT_ID}-panel [hidden] { display: none !important; }
      #${SCRIPT_ID}-panel {
        position: fixed; top: 18px; right: 18px; z-index: 2147483646;
        width: 440px; max-height: calc(100vh - 36px); overflow: auto;
        color: #203129; background: #f8fbf9; border: 1px solid #9bc8aa;
        border-radius: 12px; box-shadow: 0 14px 40px rgba(13, 63, 34, .24);
        font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      }
      #${SCRIPT_ID}-panel.cau-cw-collapsed .cau-cw-body { display: none; }
      #${SCRIPT_ID}-panel .cau-cw-header {
        position: sticky; top: 0; z-index: 2; display: flex; align-items: center;
        gap: 8px; padding: 11px 13px; color: white; background: #25824b;
        border-radius: 11px 11px 0 0;
      }
      #${SCRIPT_ID}-panel .cau-cw-title { flex: 1; font-size: 15px; font-weight: 700; }
      #${SCRIPT_ID}-panel .cau-cw-icon-btn {
        width: 28px; height: 26px; padding: 0; color: white; background: rgba(255,255,255,.14);
        border: 1px solid rgba(255,255,255,.32); border-radius: 6px; cursor: pointer;
      }
      #${SCRIPT_ID}-panel .cau-cw-body { padding: 12px; }
      #${SCRIPT_ID}-panel .cau-cw-tabs {
        display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-bottom: 10px;
        padding: 4px; background: #e4eee7; border-radius: 9px;
      }
      #${SCRIPT_ID}-panel .cau-cw-mode-tab {
        min-height: 34px; border: 0; border-radius: 7px; color: #45604d;
        background: transparent; font-weight: 700; cursor: pointer;
      }
      #${SCRIPT_ID}-panel .cau-cw-mode-tab.active { color: white; background: #25824b; }
      #${SCRIPT_ID}-panel .cau-cw-mode-tab:disabled { opacity: .58; cursor: not-allowed; }
      #${SCRIPT_ID}-panel .cau-cw-status {
        display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 10px;
        padding: 9px; background: #edf6f0; border-radius: 8px;
      }
      #${SCRIPT_ID}-panel .cau-cw-status b { color: #126936; }
      #${SCRIPT_ID}-panel .cau-cw-section {
        margin: 9px 0; padding: 10px; background: white; border: 1px solid #d9e8de; border-radius: 8px;
      }
      #${SCRIPT_ID}-panel .cau-cw-section-title { margin-bottom: 7px; font-weight: 700; color: #176f3b; }
      #${SCRIPT_ID}-panel .cau-cw-section-heading {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        margin-bottom: 8px; padding: 1px 1px 8px; border-bottom: 1px solid #e3eee6;
      }
      #${SCRIPT_ID}-panel .cau-cw-section-heading .cau-cw-section-title { margin: 0; }
      #${SCRIPT_ID}-panel .cau-cw-add-btn {
        display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; gap: 5px;
        min-width: 96px; height: 30px; padding: 0 13px 0 10px; border: 1px solid #8ebfa0;
        border-radius: 999px; color: #176f3b; background: #edf6f0;
        font: 650 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        cursor: pointer; transition: color .16s ease, background .16s ease, border-color .16s ease, box-shadow .16s ease, transform .16s ease;
      }
      #${SCRIPT_ID}-panel .cau-cw-add-btn .cau-cw-add-symbol {
        font-size: 18px; font-weight: 500; line-height: 1; transform: translateY(-1px);
      }
      #${SCRIPT_ID}-panel .cau-cw-add-btn:hover:not(:disabled) {
        color: white; background: #25824b; border-color: #25824b; box-shadow: 0 3px 9px rgba(37,130,75,.2);
        transform: translateY(-1px);
      }
      #${SCRIPT_ID}-panel .cau-cw-add-btn:focus-visible {
        outline: 0; box-shadow: 0 0 0 3px rgba(45,140,82,.2);
      }
      #${SCRIPT_ID}-panel .cau-cw-add-btn:disabled { opacity: .45; cursor: not-allowed; }
      #${SCRIPT_ID}-panel .cau-cw-course-block {
        margin-top: 8px; padding: 9px; background: #f7faf8; border: 1px solid #d4e4d9; border-radius: 8px;
      }
      #${SCRIPT_ID}-panel .cau-cw-course-block:first-child { margin-top: 0; }
      #${SCRIPT_ID}-panel .cau-cw-course-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 7px; }
      #${SCRIPT_ID}-panel .cau-cw-course-head b { color: #315e40; }
      #${SCRIPT_ID}-panel .cau-cw-small-btn {
        min-width: 30px; height: 28px; padding: 0 8px; border: 1px solid #9bc8aa;
        border-radius: 6px; color: #176f3b; background: #edf6f0; font-size: 18px; line-height: 1; cursor: pointer;
      }
      #${SCRIPT_ID}-panel .cau-cw-small-btn.cau-cw-remove { color: #a3322a; border-color: #e1b6b1; background: #fff1ef; }
      #${SCRIPT_ID}-panel .cau-cw-small-btn:disabled { opacity: .45; cursor: not-allowed; }
      #${SCRIPT_ID}-panel .cau-cw-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      #${SCRIPT_ID}-panel label { display: block; color: #41574a; }
      #${SCRIPT_ID}-panel label > span { display: block; margin-bottom: 3px; }
      #${SCRIPT_ID}-panel input[type="text"],
      #${SCRIPT_ID}-panel input[type="number"],
      #${SCRIPT_ID}-panel select {
        width: 100%; height: 32px; padding: 4px 7px; color: #203129; background: white;
        border: 1px solid #b9cfc0; border-radius: 6px; outline: none;
      }
      #${SCRIPT_ID}-panel input:focus, #${SCRIPT_ID}-panel select:focus {
        border-color: #2d8c52; box-shadow: 0 0 0 2px rgba(45,140,82,.13);
      }
      #${SCRIPT_ID}-panel .cau-cw-check { display: flex; align-items: flex-start; gap: 7px; margin: 7px 0; }
      #${SCRIPT_ID}-panel .cau-cw-check input { margin-top: 3px; }
      #${SCRIPT_ID}-panel .cau-cw-arm {
        padding: 8px; background: #fff8e4; border: 1px solid #ecd78f; border-radius: 7px;
      }
      #${SCRIPT_ID}-panel .cau-cw-actions { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 7px; }
      #${SCRIPT_ID}-panel .cau-cw-btn {
        min-height: 34px; padding: 6px 9px; border: 0; border-radius: 7px; cursor: pointer;
        color: white; background: #287e4a; font-weight: 650;
      }
      #${SCRIPT_ID}-panel .cau-cw-btn:hover { filter: brightness(1.07); }
      #${SCRIPT_ID}-panel .cau-cw-btn:disabled { opacity: .48; cursor: not-allowed; }
      #${SCRIPT_ID}-panel .cau-cw-btn-secondary { color: #245538; background: #e4f1e8; }
      #${SCRIPT_ID}-panel .cau-cw-btn-danger { background: #b64b42; }
      #${SCRIPT_ID}-panel .cau-cw-hint { margin: 7px 0 0; color: #687970; font-size: 12px; }
      #${SCRIPT_ID}-panel .cau-cw-log {
        height: 132px; margin: 0; padding: 7px 7px 7px 24px; overflow: auto;
        color: #30483a; background: #f4f8f5; border: 1px solid #d6e5da; border-radius: 7px;
      }
      #${SCRIPT_ID}-panel .cau-cw-log li { margin: 2px 0; word-break: break-word; }
      #${SCRIPT_ID}-panel .cau-cw-log .error { color: #ad2e24; }
      #${SCRIPT_ID}-panel .cau-cw-log .success { color: #087333; font-weight: 700; }
      #${SCRIPT_ID}-panel .cau-cw-running { color: #fff3ad; }
      #${SCRIPT_ID}-panel .cau-cw-paused { color: #e3f3e8; }
      #${SCRIPT_ID}-toast {
        position: fixed; left: 50%; top: 22px; z-index: 2147483647; transform: translateX(-50%);
        max-width: min(720px, 86vw); padding: 11px 16px; color: white; background: #246d43;
        border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.22); font: 14px/1.45 "Microsoft YaHei", sans-serif;
      }
      #${SCRIPT_ID}-panel { width: 468px; border: 0; border-radius: 16px; background: linear-gradient(180deg,#f6faf7 0,#fbfdfb 100%); box-shadow: 0 20px 55px rgba(12,61,32,.22),0 2px 10px rgba(12,61,32,.12); }
      #${SCRIPT_ID}-panel .cau-cw-header { padding: 14px 16px; background: linear-gradient(135deg,#1f7443,#348a55); border-radius: 16px 16px 0 0; }
      #${SCRIPT_ID}-panel .cau-cw-title small { display: inline-block; margin-left: 4px; }
      #${SCRIPT_ID}-panel .cau-cw-body { padding: 14px; }
      #${SCRIPT_ID}-panel .cau-cw-section { border-radius: 12px; box-shadow: 0 2px 8px rgba(31,116,67,.04); }
      #${SCRIPT_ID}-panel .cau-cw-health { margin-bottom: 10px; padding: 10px 11px; border: 1px solid #d6e6db; border-radius: 11px; background: rgba(255,255,255,.82); }
      #${SCRIPT_ID}-panel .cau-cw-health-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:8px; }
      #${SCRIPT_ID}-panel .cau-cw-health-head strong { color:#1c653a; }
      #${SCRIPT_ID}-panel .cau-cw-health-summary { color:#78867d; font-size:12px; }
      #${SCRIPT_ID}-panel .cau-cw-health-grid { display:grid; grid-template-columns:1fr 1fr; gap:6px; }
      #${SCRIPT_ID}-panel .cau-cw-health-item { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 8px; border-radius:8px; color:#4c6053; background:#f2f7f3; }
      #${SCRIPT_ID}-panel .cau-cw-health-item::before { content:''; width:7px; height:7px; flex:0 0 7px; border-radius:50%; background:#a7b1aa; }
      #${SCRIPT_ID}-panel .cau-cw-health-item.ok::before { background:#2b9a57; box-shadow:0 0 0 3px rgba(43,154,87,.12); }
      #${SCRIPT_ID}-panel .cau-cw-health-item.warn::before { background:#dfa326; box-shadow:0 0 0 3px rgba(223,163,38,.12); }
      #${SCRIPT_ID}-panel .cau-cw-health-item.bad::before { background:#d34e45; box-shadow:0 0 0 3px rgba(211,78,69,.12); }
      #${SCRIPT_ID}-panel .cau-cw-health-item span { flex:1; }
      #${SCRIPT_ID}-panel .cau-cw-health-item b { font-size:12px; }
      #${SCRIPT_ID}-panel .cau-cw-status { border:1px solid #d9e8de; background:linear-gradient(135deg,#edf7f0,#f5faf6); }
      #${SCRIPT_ID}-panel .cau-cw-course-block { position:relative; padding:11px; border-radius:11px; transition:border-color .18s,box-shadow .18s; }
      #${SCRIPT_ID}-panel .cau-cw-course-block[data-tone="yellow"] { border-color:#e7c76c; box-shadow:0 0 0 2px rgba(231,199,108,.12); }
      #${SCRIPT_ID}-panel .cau-cw-course-block[data-tone="red"] { border-color:#df8c84; box-shadow:0 0 0 2px rgba(223,140,132,.12); }
      #${SCRIPT_ID}-panel .cau-cw-course-block[data-tone="green"] { border-color:#75bd8c; box-shadow:0 0 0 2px rgba(117,189,140,.13); }
      #${SCRIPT_ID}-panel .cau-cw-course-title { display:flex; min-width:0; align-items:center; gap:8px; }
      #${SCRIPT_ID}-panel .cau-cw-course-title b { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      #${SCRIPT_ID}-panel .cau-cw-course-state { max-width:190px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:3px 8px; border-radius:999px; color:#69776d; background:#e8eeea; font-size:11px; font-weight:700; }
      #${SCRIPT_ID}-panel .cau-cw-course-state.yellow { color:#7a5707; background:#fff2c8; }
      #${SCRIPT_ID}-panel .cau-cw-course-state.red { color:#9d3028; background:#fde6e3; }
      #${SCRIPT_ID}-panel .cau-cw-course-state.green { color:#176a37; background:#dff3e6; }
      #${SCRIPT_ID}-panel .cau-cw-save-note { display:inline-flex; align-items:center; gap:5px; color:#6b7c70; font-size:11px; }
      #${SCRIPT_ID}-panel .cau-cw-save-note::before { content:'✓'; color:#27824b; font-weight:900; }
      #${SCRIPT_ID}-panel .cau-cw-btn { border-radius:9px; transition:transform .15s,filter .15s,box-shadow .15s; }
      #${SCRIPT_ID}-panel .cau-cw-btn:hover:not(:disabled) { transform:translateY(-1px); box-shadow:0 4px 10px rgba(31,116,67,.14); }
      #${SCRIPT_ID}-panel .cau-cw-log li { padding:2px 0; border-bottom:1px dashed rgba(73,105,83,.12); }
      #${SCRIPT_ID}-panel .cau-cw-log .phase { color:#176f3b; font-weight:700; }
      #${SCRIPT_ID}-modal { position:fixed; inset:0; z-index:2147483647; display:grid; place-items:center; padding:22px; background:rgba(11,31,19,.46); backdrop-filter:blur(3px); }
      #${SCRIPT_ID}-modal[hidden] { display:none !important; }
      #${SCRIPT_ID}-modal .cau-cw-dialog { width:min(560px,94vw); max-height:86vh; overflow:auto; padding:20px; color:#203129; background:#fff; border:1px solid #cfe1d5; border-radius:16px; box-shadow:0 22px 70px rgba(5,32,15,.3); font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; }
      #${SCRIPT_ID}-modal h2 { margin:0 0 5px; color:#195f36; font-size:19px; }
      #${SCRIPT_ID}-modal p { margin:4px 0 12px; color:#6b786f; }
      #${SCRIPT_ID}-modal .cau-cw-confirm-summary { margin:12px 0; padding:12px; border-radius:10px; background:#f1f7f3; }
      #${SCRIPT_ID}-modal .cau-cw-confirm-summary div { margin:4px 0; }
      #${SCRIPT_ID}-modal .cau-cw-confirm-actions { display:flex; justify-content:flex-end; gap:9px; margin-top:15px; }
      #${SCRIPT_ID}-modal button { min-width:100px; min-height:38px; border:0; border-radius:9px; color:#244d32; background:#e5efe8; font-weight:700; cursor:pointer; }
      #${SCRIPT_ID}-modal button[data-confirm] { color:white; background:#267b49; }
      @media (max-width:720px) { #${SCRIPT_ID}-panel { inset:8px 8px auto auto; width:calc(100vw - 16px); max-height:calc(100vh - 16px); } }

/* BEGIN SHARED GLASS CSS */
/* Native text above a refracting backdrop. Tints retain the original CAU green. */
#cau-course-watcher-modal, #cau-course-watcher-modal * { box-sizing: border-box; }
#cau-course-watcher-panel,
#cau-course-watcher-modal .cau-cw-dialog {
  --glass-x: 50%; --glass-y: 0px; --glass-light: 0;
  --glass-optics: blur(0px);
  background: radial-gradient(ellipse 340px 260px at var(--glass-x) var(--glass-y), rgba(255,255,255,calc(.06 + var(--glass-light) * .28)), transparent 75%),
    linear-gradient(145deg, rgba(247,255,250,.62), rgba(236,248,240,.32) 48%, rgba(245,255,248,.48));
  border: 1px solid rgba(255,255,255,.76);
  border-radius: 24px;
  -webkit-backdrop-filter: blur(8px) saturate(1.2);
  backdrop-filter: var(--glass-optics) blur(8px) saturate(1.2);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.95), inset 1px 0 0 rgba(255,226,235,.4), inset -1px 0 0 rgba(213,244,255,.4),
    inset 0 -1px 0 rgba(75,132,94,.16), 0 24px 64px rgba(16,65,36,.19), 0 4px 14px rgba(16,65,36,.08);
  animation: cau-glass-arrive .55s cubic-bezier(.2,.75,.25,1) both;
}
#cau-course-watcher-panel {
  display: flex; flex-direction: column; overflow: hidden;
  width: 480px; color: #203129;
}
#cau-course-watcher-panel .cau-cw-header {
  position: relative; top: auto; flex-shrink: 0;
  padding: 17px 18px; border-radius: 23px 23px 0 0;
  background: radial-gradient(ellipse at var(--glass-x) 0, rgba(207,255,217,.2), transparent 75%),
    linear-gradient(125deg, rgba(31,116,67,.9), rgba(52,138,85,.7));
  border-bottom: 1px solid rgba(255,255,255,.45);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.45), 0 5px 18px rgba(25,94,49,.1);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
}
#cau-course-watcher-panel .cau-cw-title { letter-spacing: .015em; }
#cau-course-watcher-panel .cau-cw-title small { font-size: 10px; font-weight: 500; opacity: .85; }
#cau-course-watcher-panel .cau-cw-body {
  min-height: 0; overflow-x: hidden; overflow-y: auto; padding: 16px;
  overscroll-behavior: contain; scroll-padding-top: 16px;
  scrollbar-width: thin; scrollbar-color: rgba(46,119,71,.32) transparent;
}
#cau-course-watcher-panel .cau-cw-body::-webkit-scrollbar { width: 5px; }
#cau-course-watcher-panel .cau-cw-body::-webkit-scrollbar-thumb { background: rgba(46,119,71,.32); border-radius: 9px; }
#cau-course-watcher-panel .cau-cw-body::-webkit-scrollbar-button { display: none; height: 0; }
@supports selector(::-webkit-scrollbar) {
  #cau-course-watcher-panel .cau-cw-body { scrollbar-width: auto; scrollbar-color: auto; }
}
#cau-course-watcher-panel .cau-cw-tabs {
  position: relative; isolation: isolate; gap: 6px; padding: 5px; border-radius: 16px;
  background: rgba(213,235,220,.35); border: 1px solid rgba(255,255,255,.7);
  box-shadow: inset 0 1px 4px rgba(22,75,41,.07);
}
#cau-course-watcher-panel .cau-cw-mode-tab {
  position: relative; z-index: 1; min-height: 37px; border-radius: 11px;
  transition: color .25s, box-shadow .25s, translate .4s cubic-bezier(.2,.9,.2,1.3);
}
#cau-course-watcher-panel .cau-cw-tabs::before {
  content: ''; position: absolute; z-index: 0; top: 5px; bottom: 5px; left: 5px;
  width: calc(50% - 8px); border-radius: 11px;
  background: linear-gradient(135deg, rgba(37,130,75,.92), rgba(55,147,91,.74));
  border: 1px solid rgba(255,255,255,.54);
  box-shadow: 0 3px 9px rgba(27,102,53,.18), inset 0 1px 0 rgba(255,255,255,.35);
  transition: transform .48s cubic-bezier(.2,.85,.25,1.15);
}
#cau-course-watcher-panel[data-mode="multi"] .cau-cw-tabs::before { transform: translateX(calc(100% + 6px)); }
#cau-course-watcher-panel .cau-cw-mode-tab.active { background: transparent; }
#cau-course-watcher-panel :is(.cau-cw-health,.cau-cw-status,.cau-cw-section) {
  position: relative; border: 1px solid rgba(255,255,255,.72); border-radius: 17px;
  background: linear-gradient(135deg, rgba(255,255,255,.42), rgba(240,252,244,.18));
  box-shadow: inset 0 1px 0 rgba(255,255,255,.76), 0 3px 10px rgba(21,85,43,.035);
}
#cau-course-watcher-panel .cau-cw-section { margin: 12px 0; padding: 13px; }
#cau-course-watcher-panel .cau-cw-health { padding: 12px; }
#cau-course-watcher-panel .cau-cw-status { padding: 12px; font-size: 12px; }
#cau-course-watcher-panel .cau-cw-section-heading { border-color: rgba(74,134,94,.14); }
#cau-course-watcher-panel .cau-cw-section-title { letter-spacing: .03em; }
#cau-course-watcher-panel .cau-cw-health-item {
  background: rgba(231,245,235,.42); border: 1px solid rgba(255,255,255,.36); border-radius: 10px;
}
#cau-course-watcher-panel .cau-cw-health-summary { color: #526959; }
#cau-course-watcher-panel .cau-cw-course-block {
  background: rgba(246,255,249,.19); border-color: rgba(107,163,124,.3); border-radius: 14px;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.8);
  transition: border-color .25s, box-shadow .25s, background .25s;
  animation: cau-glass-arrive .4s cubic-bezier(.2,.75,.25,1) both;
}
#cau-course-watcher-panel .cau-cw-course-block:hover {
  border-color: rgba(62,145,89,.52); background: rgba(246,255,249,.29);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.85), 0 5px 16px rgba(35,108,57,.06);
}
#cau-course-watcher-panel .cau-cw-course-block:focus-within {
  border-color: rgba(45,140,82,.6); box-shadow: 0 0 0 3px rgba(45,140,82,.08);
}
#cau-course-watcher-panel :is(input[type="text"],input[type="number"],select) {
  min-width: 0; height: 35px; border-radius: 9px; background: rgba(255,255,255,.42);
  border: 1px solid rgba(89,142,106,.32); box-shadow: inset 0 1px 3px rgba(31,81,45,.035), 0 1px 0 rgba(255,255,255,.6);
  transition: background .2s, border-color .2s, box-shadow .2s;
}
#cau-course-watcher-panel input::placeholder { color: #667b6c; }
#cau-course-watcher-panel select option { background: #f4faf6; color: #203129; }
#cau-course-watcher-panel :is(input,select):focus {
  background: rgba(255,255,255,.78); border-color: #2d8c52; box-shadow: 0 0 0 3px rgba(45,140,82,.14);
}
#cau-course-watcher-panel input[type="checkbox"] { accent-color: #25824b; width: 15px; height: 15px; flex: 0 0 15px; }
#cau-course-watcher-panel .cau-cw-check { gap: 8px; line-height: 1.6; }
#cau-course-watcher-panel .cau-cw-arm {
  padding: 11px; background: rgba(255,242,194,.58); border-color: rgba(199,161,53,.4); border-radius: 12px;
}
#cau-course-watcher-panel button,
#cau-course-watcher-modal button {
  position: relative; overflow: hidden; isolation: isolate;
  transition: background .2s, box-shadow .2s, transform .22s, translate .4s cubic-bezier(.2,.9,.2,1.3);
}
#cau-course-watcher-panel button::after,
#cau-course-watcher-modal button::after {
  content: ''; pointer-events: none; position: absolute; inset: 0; border-radius: inherit;
  background: linear-gradient(150deg, rgba(255,255,255,.24), transparent 48%, rgba(255,255,255,.08));
  box-shadow: inset 0 1px 0 rgba(255,255,255,.4);
}
#cau-course-watcher-panel :is(.cau-cw-btn,.cau-cw-add-btn,.cau-cw-small-btn),
#cau-course-watcher-modal button {
  border: 1px solid rgba(255,255,255,.65); box-shadow: 0 3px 8px rgba(30,100,52,.08);
}
#cau-course-watcher-panel .cau-cw-btn { min-height: 38px; border-radius: 12px; background: rgba(40,126,74,.9); }
#cau-course-watcher-panel .cau-cw-btn-secondary,
#cau-course-watcher-modal button { color: #245538; background: rgba(216,240,224,.62); }
#cau-course-watcher-panel .cau-cw-btn-danger { background: rgba(182,75,66,.88); }
#cau-course-watcher-panel .cau-cw-add-btn { background: rgba(227,247,234,.55); }
#cau-course-watcher-panel .cau-cw-small-btn { border-radius: 10px; background: rgba(227,247,234,.5); }
#cau-course-watcher-panel .cau-cw-small-btn.cau-cw-remove { background: rgba(255,229,223,.6); }
#cau-course-watcher-panel .cau-cw-icon-btn { border-radius: 9px; }
#cau-course-watcher-panel button:hover:not(:disabled),
#cau-course-watcher-modal button:hover:not(:disabled) { box-shadow: 0 5px 14px rgba(31,116,67,.16), inset 0 1px 0 rgba(255,255,255,.65); }
#cau-course-watcher-panel button:active:not(:disabled),
#cau-course-watcher-modal button:active:not(:disabled) { transform: translateY(1px) scale(.975); }
#cau-course-watcher-panel :is(button,input,select):focus-visible,
#cau-course-watcher-modal button:focus-visible { outline: 2px solid #25824b; outline-offset: 3px; }
#cau-course-watcher-panel .cau-cw-icon-btn:focus-visible { outline-color: white; }
#cau-course-watcher-panel .cau-cw-log { background: rgba(234,246,237,.3); border-color: rgba(103,157,118,.24); border-radius: 11px; }
#cau-course-watcher-panel :is(.cau-cw-hint,.cau-cw-save-note) { color: #4c6353; }
#cau-course-watcher-panel .cau-cw-course-state { background: rgba(221,234,224,.7); }
#cau-course-watcher-panel .cau-cw-course-state.yellow { background: rgba(255,238,184,.8); }
#cau-course-watcher-panel .cau-cw-course-state.red { background: rgba(253,220,215,.8); }
#cau-course-watcher-panel .cau-cw-course-state.green { background: rgba(203,240,215,.8); }
#cau-course-watcher-modal { background: rgba(16,45,27,.16); -webkit-backdrop-filter: none; backdrop-filter: none; }
#cau-course-watcher-modal .cau-cw-dialog { position: relative; padding: 26px; background-color: rgba(242,253,245,.34); }
#cau-course-watcher-modal .cau-cw-confirm-summary {
  background: rgba(230,246,235,.46); border: 1px solid rgba(255,255,255,.68); border-radius: 14px;
}
#cau-course-watcher-modal button[data-confirm] { background: rgba(38,123,73,.9); }
#cau-course-watcher-toast {
  background: rgba(36,109,67,.86); border: 1px solid rgba(255,255,255,.6); border-radius: 16px;
  -webkit-backdrop-filter: blur(12px) saturate(1.2); backdrop-filter: blur(12px) saturate(1.2);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.3), 0 12px 30px rgba(15,62,31,.2);
  animation: cau-glass-toast .35s ease-out both;
}
.cau-cw-glass-ripple {
  pointer-events: none; position: absolute; z-index: 2; width: 12px; height: 12px;
  margin: -6px; border-radius: 50%; background: rgba(255,255,255,.4);
  animation: cau-glass-ripple .65s ease-out forwards;
}
@keyframes cau-glass-arrive { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
@keyframes cau-glass-toast { from { opacity: 0; translate: 0 -8px; } to { opacity: 1; translate: 0 0; } }
@keyframes cau-glass-ripple { to { transform: scale(24); opacity: 0; } }
@media (max-width: 720px) {
  #cau-course-watcher-panel { left: 8px; right: 8px; width: auto; border-radius: 20px; }
  #cau-course-watcher-panel .cau-cw-header { padding: 13px; border-radius: 19px 19px 0 0; }
  #cau-course-watcher-panel .cau-cw-body { padding: 10px; }
  #cau-course-watcher-panel .cau-cw-title { font-size: 13px; }
  #cau-course-watcher-panel .cau-cw-title small { display: block; margin-left: 0; }
  #cau-course-watcher-panel .cau-cw-course-state { max-width: 130px; }
  #cau-course-watcher-modal { padding: 12px; }
  #cau-course-watcher-modal .cau-cw-dialog { padding: 18px; }
}
/* Keep primary controls in view while the course list scrolls. */
#cau-course-watcher-panel .cau-cw-header { padding: 13px 16px; gap: 8px; }
#cau-course-watcher-panel #cau-cw-run-state { font-size: 12px; white-space: nowrap; }
#cau-course-watcher-panel #cau-cw-pause {
  min-height: 30px; padding: 4px 10px; border-radius: 9px; background: #ab3933; color: white;
}
#cau-course-watcher-panel .cau-cw-body { padding: 12px 14px 0; }
#cau-course-watcher-panel .cau-cw-health { padding: 9px 12px; }
#cau-course-watcher-panel .cau-cw-health-head { margin: 0; cursor: pointer; gap: 8px; list-style: none; }
#cau-course-watcher-panel .cau-cw-health-head strong { flex: none; }
#cau-course-watcher-panel .cau-cw-health-summary { margin-left: auto; overflow-wrap: anywhere; }
#cau-course-watcher-panel .cau-cw-health-grid { margin-top: 8px; }
#cau-course-watcher-panel .cau-cw-health-item { font-size: 12px; padding: 4px 7px; gap: 5px; }
#cau-course-watcher-panel .cau-cw-status {
  grid-template-columns: repeat(3,minmax(0,1fr)); padding: 10px 12px; gap: 8px; color: #475f51;
  font-variant-numeric: tabular-nums;
}
#cau-course-watcher-panel .cau-cw-status div:not(:first-child,:last-child) {
  padding-left: 12px; border-left: 1px solid #327a5129;
}
#cau-course-watcher-panel .cau-cw-status b { display: block; font-size: 14px; margin-top: 2px; overflow-wrap: anywhere; }
#cau-course-watcher-panel .cau-cw-result-line {
  grid-column: 1 / -1; display: grid; grid-template-columns: auto 1fr; align-items: baseline;
  gap: 10px; border-top: 1px solid #327a5129; padding-top: 6px;
}
#cau-course-watcher-panel .cau-cw-result-line b { font-size: 12px; margin: 0; }
#cau-course-watcher-panel .cau-cw-section-heading { margin-bottom: 6px; padding-bottom: 0; border: 0; }
#cau-course-watcher-panel #cau-cw-count { font-size: 12px; color: #506859; margin-left: 5px; }
#cau-course-watcher-panel .cau-cw-course-block { padding: 8px 11px; background-color: rgba(250,255,252,.48); }
#cau-course-watcher-panel .cau-cw-course-head { margin: 0; gap: 9px; }
#cau-course-watcher-panel .cau-cw-course-title {
  flex: 1; text-align: left; font: inherit; padding: 2px 3px 2px 0; min-height: 30px;
  background: transparent; border: none; cursor: pointer; color: #24573a; border-radius: 6px;
}
#cau-course-watcher-panel .cau-cw-course-title::after, #cau-course-watcher-panel .cau-cw-link::after { display: none; }
#cau-course-watcher-panel .cau-cw-course-title::before,
#cau-course-watcher-panel .cau-cw-health-head::before {
  content: ''; order: 5; flex: none; width: 6px; height: 6px; margin: 0 4px 3px;
  border-right: 1.6px solid #467457; border-bottom: 1.6px solid #467457; transform: rotate(45deg);
}
#cau-course-watcher-panel .cau-cw-course-title[aria-expanded=true]::before,
#cau-course-watcher-panel details[open] .cau-cw-health-head::before { transform: rotate(225deg); margin: 4px 4px 0; }
#cau-course-watcher-panel .cau-cw-index {
  flex: none; display: grid; place-items: center; width: 24px; height: 24px;
  color: #1a7042; background: #daefe1; border-radius: 8px; font-weight: bold;
}
#cau-course-watcher-panel .cau-cw-course-title b { flex: 1; font-size: 14px; }
#cau-course-watcher-panel .cau-cw-course-state { max-width: 58%; white-space: normal; overflow-wrap: anywhere; }
#cau-course-watcher-panel .cau-cw-grid { grid-template-columns: repeat(2,minmax(0,1fr)); }
#cau-course-watcher-panel .cau-cw-fields { margin: 9px 0 4px; border-top: 1px solid #327a5120; padding-top: 10px; }
#cau-course-watcher-panel .cau-cw-grid label { min-width: 0; font-size: 12px; }
#cau-course-watcher-panel .cau-cw-grid :is(input,select) { font-size: 13px; }
#cau-course-watcher-panel .cau-cw-timing { grid-template-columns: repeat(3,minmax(0,1fr)); }
#cau-course-watcher-panel .cau-cw-link {
  font: inherit; font-weight: 600; padding: 4px; border: none; background: none; color: #1e6742; cursor: pointer;
}
#cau-course-watcher-panel .cau-cw-options { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; padding: 0 5px; }
#cau-course-watcher-panel .cau-cw-options .cau-cw-check { margin: 0; }
#cau-course-watcher-panel #cau-cw-enter { margin-left: auto; }
#cau-course-watcher-panel .cau-cw-log { list-style: none; padding: 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
#cau-course-watcher-panel .cau-cw-footer {
  flex: none; background: rgba(246,253,248,.85); padding: 10px 14px;
  box-shadow: 0 -5px 20px #285a4110; border-top: 1px solid #ffffffba;
}
#cau-course-watcher-panel .cau-cw-arm { margin: 0 0 9px; padding: 7px 10px; font-size: 12px; color: #604708; }
#cau-course-watcher-panel .cau-cw-check span { margin: 0; }
#cau-course-watcher-panel .cau-cw-actions { grid-template-columns: 1fr 1.15fr 1.35fr; }
#cau-course-watcher-panel .cau-cw-actions button { padding: 5px; font-size: 13px; }
#cau-course-watcher-panel #cau-cw-save-note { text-align: center; color: #516957; font-size: 11px; margin-top: 6px; }
#cau-course-watcher-panel.cau-cw-collapsed .cau-cw-footer,
#cau-course-watcher-panel.cau-cw-monitoring :is(.cau-cw-settings,.cau-cw-actions,.cau-cw-tabs,.cau-cw-remove,#cau-cw-enter,#cau-cw-add-course,#cau-cw-target-hint) { display: none; }
#cau-course-watcher-panel.cau-cw-monitoring .cau-cw-options { margin-top: 12px; }
#cau-course-watcher-panel.cau-cw-monitoring .cau-cw-fields :disabled { color: #304c38; opacity: 1; }
#cau-course-watcher-modal .cau-cw-confirm-summary { overflow-wrap: anywhere; }
#cau-course-watcher-modal .cau-cw-confirm-summary small { font-size: 12px; color: #42614d; }
#cau-course-watcher-modal .cau-cw-confirm-summary div:has(small) { padding: 8px 0; border-bottom: 1px solid #327a5126; }
@media (max-width: 500px) {
  #cau-course-watcher-panel .cau-cw-header { padding: 11px 9px; gap: 5px; }
  #cau-course-watcher-panel .cau-cw-body, #cau-course-watcher-panel .cau-cw-footer { padding: 9px; }
  #cau-course-watcher-panel .cau-cw-health-item { flex-wrap: wrap; }
  #cau-course-watcher-panel .cau-cw-course-title { gap: 5px; }
  #cau-course-watcher-panel .cau-cw-course-state { max-width: 46%; }
  #cau-course-watcher-panel .cau-cw-options { gap: 6px; font-size: 12px; }
  #cau-course-watcher-panel .cau-cw-actions button { font-size: 12px; }
}
@media (max-height: 440px) {
  #cau-course-watcher-panel .cau-cw-footer { max-height: 38vh; overflow-y: auto; }
}
@media (prefers-reduced-motion: reduce) {
  #cau-course-watcher-panel, #cau-course-watcher-panel *,
  #cau-course-watcher-panel *::before, #cau-course-watcher-panel *::after,
  #cau-course-watcher-modal *, #cau-course-watcher-toast { animation: none !important; transition: none !important; }
  #cau-course-watcher-panel button, #cau-course-watcher-modal button { translate: none !important; transform: none !important; }
}
@media (prefers-reduced-transparency: reduce) {
  #cau-course-watcher-panel, #cau-course-watcher-modal .cau-cw-dialog { background: #f2f9f4; backdrop-filter: none; -webkit-backdrop-filter: none; }
  #cau-course-watcher-panel .cau-cw-header { background: #25824b; }
}
@supports not (backdrop-filter: blur(1px)) {
  #cau-course-watcher-panel, #cau-course-watcher-modal .cau-cw-dialog { background: rgba(242,249,244,.96); }
}
@media (forced-colors: active) {
  #cau-course-watcher-panel, #cau-course-watcher-modal .cau-cw-dialog { background: Canvas; color: CanvasText; border-color: CanvasText; backdrop-filter: none; }
  #cau-course-watcher-panel button, #cau-course-watcher-modal button { border: 1px solid ButtonText; }
  #cau-course-watcher-panel .cau-cw-tabs::before { background: Highlight; }
  #cau-course-watcher-panel .cau-cw-mode-tab.active { color: HighlightText; }
}
/* END SHARED GLASS CSS */
    `;
    document.documentElement.appendChild(style);
  }

  // BEGIN SHARED GLASS ENGINE
  // Shared native-DOM material. Inlined into both distributions by tools/build-ui.cjs.
  // Inspired by the edge optics and layered interaction in the projects credited in ui/README.md.
  function installLiquidGlass(panel, modal = null) {
    if (!panel || panel.dataset.glassReady) return;
    panel.dataset.glassReady = 'true';
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const reducedTransparency = window.matchMedia('(prefers-reduced-transparency: reduce)');
    const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.cssText = 'position:fixed;pointer-events:none;overflow:hidden';
    svg.id = `${panel.id}-optics`;
    const defs = document.createElementNS(ns, 'defs');
    svg.appendChild(defs);
    document.documentElement.appendChild(svg);
    const surfaces = [panel, modal?.querySelector('.cau-cw-dialog')].filter(Boolean);
    const entries = [];
    const removers = [];
    let suspended = document.hidden;
    let disposed = false;
    const listen = (target, name, handler, options) => {
      target.addEventListener(name, handler, options);
      removers.push(() => target.removeEventListener(name, handler, options));
    };
    // SVG backdrop displacement is supported by Chromium. Keep a plain blur in other engines.
    const refracts = /Chrome|Chromium|Edg\//.test(navigator.userAgent)
      && window.CSS?.supports('backdrop-filter', 'url("#glass")');

    function reset(entry) {
      cancelAnimationFrame(entry.frame);
      entry.frame = 0;
      entry.active = false;
      entry.surface.style.setProperty('--glass-light', '0');
      entry.surface.style.setProperty('--glass-x', '50%');
      entry.surface.style.setProperty('--glass-y', '0px');
      if (entry.button) entry.button.style.removeProperty('translate');
      entry.button = null;
    }

    function makeMap(entry) {
      if (disposed || suspended || !refracts || reducedTransparency.matches) return;
      // Layout dimensions stay stable while the entrance animation scales the surface.
      const rect = { width: entry.surface.offsetWidth, height: entry.surface.offsetHeight };
      if (!rect.width || !rect.height) return;
      const key = `${Math.round(rect.width)}x${Math.round(rect.height)}`;
      if (entry.size === key) return;
      entry.size = key;
      // Downsample the optical map only; page text always remains native DOM.
      const ratio = Math.min(1, 384 / Math.max(rect.width, rect.height));
      const width = Math.max(2, Math.round(rect.width * ratio));
      const height = Math.max(2, Math.round(rect.height * ratio));
      const radius = Math.min(parseFloat(getComputedStyle(entry.surface).borderRadius) || 24, rect.width / 2, rect.height / 2) * ratio;
      const bezel = 20 * ratio;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const pixels = ctx.createImageData(width, height);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const px = x + .5 - width / 2;
          const py = y + .5 - height / 2;
          const qx = Math.abs(px) - (width / 2 - radius);
          const qy = Math.abs(py) - (height / 2 - radius);
          const ox = Math.max(qx, 0);
          const oy = Math.max(qy, 0);
          const length = Math.hypot(ox, oy);
          const distance = length + Math.min(Math.max(qx, qy), 0) - radius;
          const envelope = Math.pow(Math.max(0, 1 - Math.abs(distance) / bezel), 2);
          const nx = length ? ox / length : (qx > qy ? 1 : 0);
          const ny = length ? oy / length : (qx > qy ? 0 : 1);
          const index = (y * width + x) * 4;
          pixels.data[index] = Math.round(128 + Math.sign(px) * nx * envelope * 106);
          pixels.data[index + 1] = Math.round(128 + Math.sign(py) * ny * envelope * 106);
          pixels.data[index + 2] = 128;
          pixels.data[index + 3] = 255;
        }
      }
      ctx.putImageData(pixels, 0, 0);
      entry.image.setAttribute('href', canvas.toDataURL());
      entry.surface.style.setProperty('--glass-optics', `url("#${entry.filter.id}")`);
      entry.surface.dataset.glassOptics = 'refraction';
    }

    surfaces.forEach((surface, index) => {
      const filter = document.createElementNS(ns, 'filter');
      filter.id = `${panel.id}-refraction-${index}`;
      filter.setAttribute('x', '0%');
      filter.setAttribute('y', '0%');
      filter.setAttribute('width', '100%');
      filter.setAttribute('height', '100%');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      const image = document.createElementNS(ns, 'feImage');
      image.setAttribute('x', '0');
      image.setAttribute('y', '0');
      image.setAttribute('width', '100%');
      image.setAttribute('height', '100%');
      image.setAttribute('preserveAspectRatio', 'none');
      image.setAttribute('result', 'edge-map');
      const displacement = document.createElementNS(ns, 'feDisplacementMap');
      displacement.setAttribute('in', 'SourceGraphic');
      displacement.setAttribute('in2', 'edge-map');
      displacement.setAttribute('scale', '16');
      displacement.setAttribute('xChannelSelector', 'R');
      displacement.setAttribute('yChannelSelector', 'G');
      filter.append(image, displacement);
      defs.appendChild(filter);
      const entry = { surface, filter, image, size: '', frame: 0, active: false, x: 0, y: 0, tx: 0, ty: 0, light: 0, button: null };
      entries.push(entry);
      surface.dataset.glassOptics = 'blur';

      function animate() {
        entry.frame = 0;
        if (disposed || suspended || reducedMotion.matches || !surface.isConnected) { reset(entry); return; }
        entry.x += (entry.tx - entry.x) * .17;
        entry.y += (entry.ty - entry.y) * .17;
        const targetLight = entry.active ? 1 : 0;
        entry.light += (targetLight - entry.light) * .14;
        surface.style.setProperty('--glass-x', `${entry.x.toFixed(1)}px`);
        surface.style.setProperty('--glass-y', `${entry.y.toFixed(1)}px`);
        surface.style.setProperty('--glass-light', entry.light.toFixed(3));
        if (Math.abs(entry.x - entry.tx) + Math.abs(entry.y - entry.ty) + Math.abs(entry.light - targetLight) > .025) {
          entry.frame = requestAnimationFrame(animate);
        } else {
          entry.light = targetLight;
          surface.style.setProperty('--glass-light', String(targetLight));
        }
      }
      const wake = () => { if (!entry.frame) entry.frame = requestAnimationFrame(animate); };
      listen(surface, 'pointermove', (event) => {
        if (suspended || reducedMotion.matches || !finePointer.matches || event.pointerType === 'touch') return;
        const rect = surface.getBoundingClientRect();
        entry.tx = event.clientX - rect.left;
        entry.ty = event.clientY - rect.top;
        if (!entry.active) { entry.x = entry.tx; entry.y = entry.ty; }
        entry.active = true;
        const button = event.target.closest('button:not(:disabled)');
        if (entry.button && entry.button !== button) entry.button.style.removeProperty('translate');
        entry.button = button;
        if (button) {
          const box = button.getBoundingClientRect();
          const x = Math.max(-1.8, Math.min(1.8, (event.clientX - box.left - box.width / 2) * .045));
          const y = Math.max(-1.4, Math.min(1.4, (event.clientY - box.top - box.height / 2) * .06));
          button.style.translate = `${x.toFixed(2)}px ${y.toFixed(2)}px`;
        }
        wake();
      }, { passive: true });
      listen(surface, 'pointerleave', () => {
        entry.active = false;
        if (entry.button) entry.button.style.removeProperty('translate');
        entry.button = null;
        if (!suspended && !reducedMotion.matches) wake();
      });
      listen(surface, 'pointerdown', (event) => {
        const button = event.target.closest('button:not(:disabled)');
        if (!button || reducedMotion.matches || suspended) return;
        const rect = button.getBoundingClientRect();
        const ripple = document.createElement('span');
        ripple.className = 'cau-cw-glass-ripple';
        ripple.setAttribute('aria-hidden', 'true');
        ripple.style.left = `${event.clientX - rect.left}px`;
        ripple.style.top = `${event.clientY - rect.top}px`;
        button.appendChild(ripple);
        ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
        setTimeout(() => ripple.remove(), 800);
      }, { passive: true });
    });

    let resizeFrame = 0;
    const updateMaps = () => entries.forEach((entry) => {
      try { makeMap(entry); } catch (_) {
        // CSP/canvas restrictions should never prevent using the monitor.
        entry.surface.style.removeProperty('--glass-optics');
        entry.surface.dataset.glassOptics = 'blur';
      }
    });
    const refresh = () => {
      if (resizeFrame || disposed || suspended) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        updateMaps();
      });
    };
    const resizeObserver = new ResizeObserver(refresh);
    surfaces.forEach((surface) => resizeObserver.observe(surface));
    const preferencesChanged = () => {
      entries.forEach((entry) => {
        reset(entry);
        if (reducedTransparency.matches) {
          entry.surface.style.removeProperty('--glass-optics');
          entry.surface.dataset.glassOptics = 'blur';
          entry.size = '';
        }
      });
      refresh();
    };
    listen(reducedMotion, 'change', preferencesChanged);
    listen(reducedTransparency, 'change', preferencesChanged);
    listen(finePointer, 'change', preferencesChanged);
    listen(document, 'visibilitychange', () => {
      suspended = document.hidden;
      if (suspended) entries.forEach(reset);
      else refresh();
    });
    // Preserve the material when a page returns from the browser back/forward cache.
    listen(window, 'pagehide', (event) => {
      entries.forEach(reset);
      cancelAnimationFrame(resizeFrame);
      resizeFrame = 0;
      if (event.persisted) { suspended = true; return; }
      disposed = true;
      resizeObserver.disconnect();
      svg.remove();
      removers.forEach((remove) => remove());
    });
    listen(window, 'pageshow', () => { suspended = document.hidden; refresh(); });
    updateMaps();
  }
  // END SHARED GLASS ENGINE

  function createPanel() {
    if (document.getElementById(`${SCRIPT_ID}-panel`)) return;
    injectStyle();
    const panel = document.createElement('aside');
    panel.id = `${SCRIPT_ID}-panel`;
    panel.innerHTML = `
      <div class="cau-cw-header">
        <div class="cau-cw-title">选课余量监控助手 <small>v1.6.0</small></div>
        <span id="cau-cw-run-state" class="cau-cw-paused">已停止</span>
        <button id="cau-cw-pause" type="button" class="cau-cw-btn cau-cw-btn-danger" hidden>立即停止</button>
        <button id="cau-cw-collapse" type="button" class="cau-cw-icon-btn" title="收起面板" aria-expanded="true">−</button>
      </div>
      <div class="cau-cw-body">
        <div class="cau-cw-tabs" role="tablist" aria-label="监控模式">
          <button class="cau-cw-mode-tab" type="button" role="tab" data-mode="normal">正常模式</button>
          <button class="cau-cw-mode-tab" type="button" role="tab" data-mode="multi">多选模式</button>
        </div>
        <details class="cau-cw-health" aria-label="页面健康状态" open>
          <summary class="cau-cw-health-head"><strong>页面健康状态</strong><span id="cau-cw-health-summary" class="cau-cw-health-summary">正在检测…</span></summary>
          <div class="cau-cw-health-grid">
            <div class="cau-cw-health-item" data-health="page"><span>页面状态</span><b>检测中</b></div>
            <div class="cau-cw-health-item" data-health="entry"><span>选课入口</span><b>检测中</b></div>
            <div class="cau-cw-health-item" data-health="table"><span>课程表</span><b>检测中</b></div>
            <div class="cau-cw-health-item" data-health="native"><span>原生选课函数</span><b>检测中</b></div>
            <div class="cau-cw-health-item" data-health="bridge"><span>弹窗桥接</span><b>检测中</b></div>
          </div>
        </details>
        <div class="cau-cw-status">
          <div>当前页面<b id="cau-cw-page-state">检测中</b></div>
          <div>累计查询<b id="cau-cw-attempts">0 次</b></div>
          <div>下次查询<b id="cau-cw-next">—</b></div>
          <div class="cau-cw-result-line">最近结果<b id="cau-cw-result">尚未查询</b></div>
        </div>

        <div class="cau-cw-targets">
          <div class="cau-cw-section-heading">
            <div class="cau-cw-section-title">待选课程 <small id="cau-cw-count"></small></div>
            <button id="cau-cw-add-course" class="cau-cw-add-btn" type="button" title="增加待选课程" aria-label="增加待选课程">
              <span class="cau-cw-add-symbol" aria-hidden="true">＋</span><span>添加课程</span>
            </button>
          </div>
          <div id="cau-cw-course-list"></div>
          <p id="cau-cw-target-hint" class="cau-cw-hint"></p>
        </div>

        <div class="cau-cw-section cau-cw-settings">
          <div class="cau-cw-section-title">查询设置</div>
          <div class="cau-cw-grid cau-cw-timing">
            <label><span>间隔（秒）</span><input id="cau-cw-interval" type="number" min="3" max="120" step="0.5"></label>
            <label><span>抖动（毫秒）</span><input id="cau-cw-jitter" type="number" min="0" max="10000" step="100"></label>
            <label><span>次数上限</span><input id="cau-cw-max-attempts" type="number" min="0" max="1000000" step="1" title="0 表示不限"></label>
          </div>
          <p class="cau-cw-hint">间隔至少 3 秒，次数上限填 0 表示不限。<span id="cau-cw-shared">多门课程共用间隔和总次数。</span></p>
          <label class="cau-cw-check"><input id="cau-cw-show-full" type="checkbox"><span>显示已满课程（关闭后沿用页面设置）</span></label>
          <label class="cau-cw-check"><input id="cau-cw-auto-confirm" type="checkbox"><span>自动确认本次选课的全部弹窗，含班级和课程组确认</span></label>
          <label id="cau-cw-continue-row" class="cau-cw-check"><input id="cau-cw-continue-all" type="checkbox"><span>成功后继续，直到全部待选课程都选中</span></label>
        </div>
        <div class="cau-cw-options">
          <label class="cau-cw-check"><input id="cau-cw-notify" type="checkbox">桌面通知</label>
          <label class="cau-cw-check"><input id="cau-cw-sound" type="checkbox">提示音</label>
          <button id="cau-cw-enter" type="button" class="cau-cw-link">进入自由选课</button>
        </div>
        <div class="cau-cw-section">
          <div class="cau-cw-section-heading">
            <div class="cau-cw-section-title">运行日志</div>
            <button id="cau-cw-clear-log" class="cau-cw-link" type="button">清空日志</button>
          </div>
          <ol id="cau-cw-log" class="cau-cw-log"></ol>
          <p class="cau-cw-hint">按 Esc 停止后续操作。遇到验证码或登录失效会暂停，结果不确定时提醒并继续监控。</p>
        </div>
      </div>
      <div class="cau-cw-footer">
        <label class="cau-cw-check cau-cw-arm"><input id="cau-cw-arm" type="checkbox"><span><b>本次授权</b>　允许按确认的条件自动提交选课。取消勾选可停止后续操作，刷新后需重新授权。</span></label>
        <div class="cau-cw-actions">
          <button id="cau-cw-save" type="button" class="cau-cw-btn cau-cw-btn-secondary">立即保存</button>
          <button id="cau-cw-query" type="button" class="cau-cw-btn cau-cw-btn-secondary">仅查询一次</button>
          <button id="cau-cw-start" type="button" class="cau-cw-btn">开始监控</button>
        </div>
        <div id="cau-cw-save-note" role="status">修改后移出面板自动保存</div>
      </div>
    `;
    document.body.appendChild(panel);

    const modal = document.createElement('div');
    modal.id = `${SCRIPT_ID}-modal`;
    modal.hidden = true;
    modal.innerHTML = `
      <div class="cau-cw-dialog" role="dialog" aria-modal="true" aria-labelledby="cau-cw-confirm-title">
        <h2 id="cau-cw-confirm-title">确认开始监控</h2>
        <p>请最后核对课程条件。点击“确认并开始”后，发现余量将按授权自动提交。</p>
        <div id="cau-cw-confirm-summary" class="cau-cw-confirm-summary"></div>
        <div class="cau-cw-confirm-actions">
          <button type="button" data-cancel>返回修改</button>
          <button type="button" data-confirm>确认并开始</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    ui = {
      panel,
      runState: panel.querySelector('#cau-cw-run-state'),
      pageState: panel.querySelector('#cau-cw-page-state'),
      attempts: panel.querySelector('#cau-cw-attempts'),
      result: panel.querySelector('#cau-cw-result'),
      next: panel.querySelector('#cau-cw-next'),
      log: panel.querySelector('#cau-cw-log'),
      start: panel.querySelector('#cau-cw-start'),
      pause: panel.querySelector('#cau-cw-pause'),
      arm: panel.querySelector('#cau-cw-arm'),
      courseList: panel.querySelector('#cau-cw-course-list'),
      addCourse: panel.querySelector('#cau-cw-add-course'),
      modeTabs: [...panel.querySelectorAll('.cau-cw-mode-tab')],
      targetHint: panel.querySelector('#cau-cw-target-hint'),
      modal,
      confirmSummary: modal.querySelector('#cau-cw-confirm-summary'),
      healthSummary: panel.querySelector('#cau-cw-health-summary'),
      healthItems: Object.fromEntries([...panel.querySelectorAll('[data-health]')].map((item) => [item.dataset.health, item])),
    };

    writeConfigToPanel(state.config);
    bindPanelEvents();
    updateButtons();
    installLiquidGlass(panel, modal);
    updatePageStatus();
    log('助手已就绪。可先查询核对目标班级，单次查询和单轮轮询均不会选课。');
  }

  function field(id) {
    return document.getElementById(id);
  }

  function courseBlockTemplate(index, course) {
    const runtime = state.courseRuntime.get(course.id) || { text: '未查询', tone: 'gray', attempts: 0, matches: 0 };
    const name = escapeHtml(course.courseName || '未填写课程');
    const expanded = index === 0;
    return `
      <div class="cau-cw-course-block" data-course-index="${index}" data-course-id="${course.id}" data-tone="${runtime.tone}">
        <div class="cau-cw-course-head">
          <button type="button" class="cau-cw-course-title" aria-expanded="${expanded}" aria-controls="cau-cw-fields-${course.id}">
            <span class="cau-cw-index">${index + 1}</span>
            <b>${name}</b><span class="cau-cw-course-state ${runtime.tone}" data-course-status title="${escapeHtml(runtime.text)}">${escapeHtml(runtime.text)}</span>
          </button>
          <button class="cau-cw-small-btn cau-cw-remove" type="button" data-remove-course="${index}" aria-label="删除待选课程 ${index + 1}" title="删除这门课程">−</button>
        </div>
        <div class="cau-cw-grid cau-cw-fields" id="cau-cw-fields-${course.id}" ${expanded ? '' : 'hidden'}>
          <label style="grid-column: 1 / -1"><span>课程名称（必填）</span><input data-course-field="courseName" type="text" placeholder="例如：羽毛球"></label>
          <label><span>教师（可选）</span><input data-course-field="teacher" type="text" placeholder="包含匹配"></label>
          <label><span>课序号（可选）</span><input data-course-field="classNumber" type="text" placeholder="例如：507"></label>
          <label><span>名称匹配</span><select data-course-field="matchMode"><option value="exact">智能精确（推荐）</option><option value="contains">包含关键词</option></select></label>
          <label><span>课程编号（可选）</span><input data-course-field="courseCode" type="text" placeholder="例如：70013084"></label>
          <label><span>校区（可选）</span><input data-course-field="campus" type="text" placeholder="例如：烟台研究院"></label>
          <label><span>时间关键词（可选）</span><input data-course-field="timeKeyword" type="text" placeholder="例如：星期六 1-2节"></label>
          <label><span>最低余量</span><input data-course-field="minRemaining" type="number" min="1" max="9999" step="1"></label>
          <label><span>多班选择策略</span><select data-course-field="selectionStrategy"><option value="maxRemaining">剩余容量最多</option><option value="first">页面中的第一班</option></select></label>
        </div>
      </div>
    `;
  }

  function expandCourse(block, expanded) {
    block.querySelector('.cau-cw-course-title').setAttribute('aria-expanded', String(expanded));
    block.querySelector('.cau-cw-fields').hidden = !expanded;
  }

  function focusCourse(index) {
    const block = ui.courseList.children[index];
    if (!block) return;
    for (const item of ui.courseList.children) expandCourse(item, item === block);
    const input = block.querySelector('[data-course-field="courseName"]');
    if (input.disabled) queueMicrotask(() => input.focus());
    else input.focus({ preventScroll: true });
    block.scrollIntoView({ block: 'nearest' });
  }

  function renderCourseBlocks(courses) {
    const cleanCourses = sanitizeConfig({ ...state.config, courses }).courses;
    cleanCourses.forEach((course) => ensureCourseRuntime(course));
    ui.courseList.innerHTML = cleanCourses.map((course, index) => courseBlockTemplate(index, course)).join('');
    [...ui.courseList.querySelectorAll('.cau-cw-course-block')].forEach((block, index) => {
      const course = cleanCourses[index];
      Object.entries(course).forEach(([key, value]) => {
        const input = block.querySelector(`[data-course-field="${key}"]`);
        if (input) input.value = String(value);
      });
    });
    updateCourseControls();
  }

  function readCourseBlocks() {
    return [...ui.courseList.querySelectorAll('.cau-cw-course-block')].map((block) => ({
      id: block.dataset.courseId,
      courseName: block.querySelector('[data-course-field="courseName"]').value,
      matchMode: block.querySelector('[data-course-field="matchMode"]').value,
      courseCode: block.querySelector('[data-course-field="courseCode"]').value,
      teacher: block.querySelector('[data-course-field="teacher"]').value,
      classNumber: block.querySelector('[data-course-field="classNumber"]').value,
      campus: block.querySelector('[data-course-field="campus"]').value,
      timeKeyword: block.querySelector('[data-course-field="timeKeyword"]').value,
      minRemaining: block.querySelector('[data-course-field="minRemaining"]').value,
      selectionStrategy: block.querySelector('[data-course-field="selectionStrategy"]').value,
    }));
  }

  function updateCourseControls() {
    if (!ui) return;
    const mode = ui.panel.dataset.mode === 'multi' ? 'multi' : 'normal';
    const blocks = [...ui.courseList.querySelectorAll('.cau-cw-course-block')];
    const controls = getCourseControlState(mode, blocks.length, busy());
    field('cau-cw-count').textContent = controls.isMulti ? `${blocks.length} / ${MAX_COURSES}` : '';
    field('cau-cw-shared').hidden = !controls.isMulti;
    ui.modeTabs.forEach((tab) => {
      const active = tab.dataset.mode === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.disabled = controls.tabsDisabled;
    });
    ui.addCourse.hidden = controls.addHidden;
    ui.addCourse.disabled = controls.addDisabled;
    const addCourseDescription = blocks.length >= MAX_COURSES ? `最多可配置 ${MAX_COURSES} 门课程` : '增加待选课程';
    ui.addCourse.title = addCourseDescription;
    ui.addCourse.setAttribute('aria-label', addCourseDescription);
    blocks.forEach((block, index) => {
      block.hidden = index >= controls.visibleCourseCount;
      const remove = block.querySelector('[data-remove-course]');
      remove.hidden = controls.removeHidden;
      remove.disabled = controls.removeDisabled;
    });
    ui.targetHint.textContent = controls.isMulti
      ? '可配置 1–4 门课程并按顺序交替查询；每门课程都可独立设置最低余量和多班策略。'
      : '同名多班时，可用教师、课序号或时间指定目标。';
    field('cau-cw-query').textContent = controls.queryLabel;
    field('cau-cw-continue-row').hidden = !controls.isMulti;
  }

  function writeConfigToPanel(config) {
    state.writingConfig = true;
    ui.panel.dataset.mode = config.mode;
    renderCourseBlocks(config.courses);
    field('cau-cw-interval').value = String(config.intervalMs / 1000);
    field('cau-cw-jitter').value = String(config.jitterMs);
    field('cau-cw-max-attempts').value = String(config.maxAttempts);
    field('cau-cw-show-full').checked = config.showFullCourses;
    field('cau-cw-auto-confirm').checked = config.autoConfirmAllPrompts;
    field('cau-cw-notify').checked = config.desktopNotification;
    field('cau-cw-sound').checked = config.sound;
    field('cau-cw-continue-all').checked = config.successPolicy === 'continue-until-all-selected';
    state.writingConfig = false;
  }

  function readConfigFromPanel() {
    return sanitizeConfig({
      mode: ui.panel.dataset.mode,
      courses: readCourseBlocks(),
      intervalMs: Number(field('cau-cw-interval').value) * 1000,
      jitterMs: field('cau-cw-jitter').value,
      maxAttempts: field('cau-cw-max-attempts').value,
      showFullCourses: field('cau-cw-show-full').checked,
      autoConfirmAllPrompts: field('cau-cw-auto-confirm').checked,
      desktopNotification: field('cau-cw-notify').checked,
      sound: field('cau-cw-sound').checked,
      successPolicy: field('cau-cw-continue-all').checked ? 'continue-until-all-selected' : 'stop-on-first',
    });
  }

  function busy() {
    return state.running || state.inFlight || state.confirming;
  }

  function markConfigDirty() {
    if (state.writingConfig) return;
    state.revision += 1;
    state.configDirty = true;
    field('cau-cw-save-note').textContent = '有修改待保存';
    clearTimeout(state.autoSaveTimer);
    state.autoSaveTimer = setTimeout(() => flushAutoSave(true), 1800);
  }

  // Serialize storage writes. An older completion must not clear a newer edit.
  async function persistPanel(config, automatic = false) {
    clearTimeout(state.autoSaveTimer);
    const revision = state.revision;
    const note = field('cau-cw-save-note');
    note.textContent = '正在保存…';
    const write = state.saveQueue.then(() => saveConfig(config));
    state.saveQueue = write.catch(() => {});
    try {
      const clean = await write;
      if (revision === state.revision) {
        state.configDirty = false;
        note.textContent = `已保存 · ${timeLabel()}`;
        if (automatic) toast('配置已自动保存', false, 3000);
      }
      return clean;
    } catch (error) {
      if (revision === state.revision) {
        state.configDirty = true;
        note.textContent = '保存失败，请重试';
      }
      throw error;
    }
  }

  async function flushAutoSave(showNotice = true) {
    if (!state.configDirty || !ui) return;
    try {
      await persistPanel(readConfigFromPanel(), showNotice);
    } catch (error) {
      handleFatal(error, '自动保存配置失败', false);
    }
  }

  function configurationSummary(config, health) {
    const courses = activeCourseConfigs(config);
    const courseLines = courses.map((course, index) => {
      const filters = [
        course.matchMode === 'contains' ? '包含关键词' : '智能精确',
        strategyLabel(course.selectionStrategy),
        course.teacher && `教师：${course.teacher}`,
        course.classNumber && `课序号：${course.classNumber}`,
        course.courseCode && `课程编号：${course.courseCode}`,
        course.campus && `校区：${course.campus}`,
        course.timeKeyword && `时间：${course.timeKeyword}`,
      ].filter(Boolean).join('；');
      return `<div><strong>${index + 1}. ${escapeHtml(course.courseName)}</strong> · 最低余量 ${course.minRemaining}${filters ? `<br><small>${escapeHtml(filters)}</small>` : ''}</div>`;
    }).join('');
    const policy = config.mode === 'multi' && config.successPolicy === 'continue-until-all-selected'
      ? '全部课程选中后停止'
      : '任意一门成功后停止';
    const healthText = health?.healthy ? '页面健康检查通过' : '页面健康状态异常';
    return `
      <div><strong>模式：</strong>${config.mode === 'multi' ? `多选模式（${courses.length} 门）` : '正常模式'}</div>
      ${courseLines}
      <div><strong>刷新：</strong>${formatSeconds(config.intervalMs)} + 0–${config.jitterMs} ms 随机抖动</div>
      <div><strong>查询上限：</strong>${config.maxAttempts ? config.maxAttempts + ' 次（合计）' : '不限'} · ${config.showFullCourses ? '显示已满课程' : '沿用页面筛选'}</div>
      <div><strong>提醒：</strong>${config.desktopNotification ? '桌面通知开' : '桌面通知关'} · ${config.sound ? '提示音开' : '提示音关'}</div>
      <div><strong>成功策略：</strong>${policy}</div>
      <div><strong>弹窗：</strong>${config.autoConfirmAllPrompts ? '自动确认本次选课流程中的全部确认框' : '手动处理确认框'}</div>
      <div><strong>页面：</strong>${healthText}</div>`;
  }

  function confirmStart(config, health) {
    ui.confirmSummary.innerHTML = configurationSummary(config, health);
    ui.modal.hidden = false;
    const confirmButton = ui.modal.querySelector('[data-confirm]');
    ui.panel.inert = true;
    ui.modal.querySelector('.cau-cw-dialog').scrollTop = 0;
    confirmButton.focus({ preventScroll: true });
    return new Promise((resolve) => {
      const finish = (answer) => {
        ui.modal.hidden = true;
        ui.panel.inert = false;
        ui.modal.removeEventListener('click', onClick);
        document.removeEventListener('keydown', onKey, true);
        resolve(answer);
      };
      const onClick = (event) => {
        if (event.target.closest('[data-confirm]')) finish(true);
        else if (event.target.closest('[data-cancel]') || event.target === ui.modal) finish(false);
      };
      const onKey = (event) => {
        if (event.key === 'Escape') finish(false);
      };
      ui.modal.addEventListener('click', onClick);
      document.addEventListener('keydown', onKey, true);
    });
  }

  function bindPanelEvents() {
    field('cau-cw-collapse').addEventListener('click', () => {
      const collapsed = ui.panel.classList.toggle('cau-cw-collapsed');
      const button = field('cau-cw-collapse');
      button.textContent = collapsed ? '+' : '−';
      button.title = collapsed ? '展开面板' : '收起面板';
      button.setAttribute('aria-expanded', String(!collapsed));
    });

    ui.modeTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        if (busy() || ui.panel.dataset.mode === tab.dataset.mode) return;
        clearSummary();
        const config = readConfigFromPanel();
        config.mode = tab.dataset.mode === 'multi' ? 'multi' : 'normal';
        state.config = sanitizeConfig(config);
        writeConfigToPanel(state.config);
        markConfigDirty();
        log(`已切换到${state.config.mode === 'multi' ? '多选模式' : '正常模式'}。`);
      });
    });

    ui.addCourse.addEventListener('click', () => {
      if (busy() || ui.panel.dataset.mode !== 'multi') return;
      const courses = readCourseBlocks();
      if (courses.length >= MAX_COURSES) {
        toast(`最多只能监控 ${MAX_COURSES} 门课程`, true);
        return;
      }
      courses.push({ ...DEFAULT_COURSE, id: `course-${Date.now().toString(36)}` });
      renderCourseBlocks(courses);
      focusCourse(courses.length - 1);
      clearSummary();
      markConfigDirty();
      log(`已增加待选课程块，当前共 ${courses.length} 门。`);
    });

    ui.courseList.addEventListener('click', (event) => {
      const toggle = event.target.closest('.cau-cw-course-title');
      if (toggle) {
        expandCourse(toggle.closest('.cau-cw-course-block'), toggle.getAttribute('aria-expanded') !== 'true');
        return;
      }
      const button = event.target.closest('[data-remove-course]');
      if (!button || busy() || ui.panel.dataset.mode !== 'multi') return;
      const courses = readCourseBlocks();
      if (courses.length <= 1) return;
      const index = Number(button.dataset.removeCourse);
      if (!Number.isInteger(index) || index < 0 || index >= courses.length) return;
      const [removed] = courses.splice(index, 1);
      state.courseRuntime.delete(removed.id);
      renderCourseBlocks(courses);
      focusCourse(Math.min(index, courses.length - 1));
      clearSummary();
      markConfigDirty();
      log(`已删除${removed.courseName ? `“${removed.courseName}”` : `待选课程 ${index + 1}`}，当前共 ${courses.length} 门。`);
    });

    field('cau-cw-save').addEventListener('click', async () => {
      if (busy()) return;
      try {
        const revision = state.revision;
        await persistPanel(readConfigFromPanel());
        if (revision === state.revision) toast('配置已保存');
      } catch (error) {
        handleFatal(error, '保存配置失败', false);
      }
    });

    function onEdit(event) {
      const input = event.target;
      if (input === ui.arm || state.writingConfig) return;
      if (input === field('cau-cw-notify') || input === field('cau-cw-sound')) {
        state.config.desktopNotification = field('cau-cw-notify').checked;
        state.config.sound = field('cau-cw-sound').checked;
        if (state.config.sound) ensureAudioContext();
      } else if (busy()) return;
      markConfigDirty();
      const block = input.closest('.cau-cw-course-block');
      if (!block) return;
      const id = block.dataset.courseId;
      state.selectedCourseIds.delete(id);
      setCourseStatus({ id }, '未查询', 'gray', { attempts: 0, matches: 0 });
      clearSummary();
      if (input.dataset.courseField === 'courseName') {
        block.querySelector('.cau-cw-course-title b').textContent = input.value.trim() || '未填写课程';
      }
    }
    ui.panel.addEventListener('input', onEdit);
    ui.panel.addEventListener('change', onEdit);
    ui.arm.addEventListener('change', () => {
      if (!ui.arm.checked && (state.running || state.confirming)) pauseMonitoring('本次授权已取消。');
    });
    ui.panel.addEventListener('pointerleave', () => {
      if (state.configDirty) flushAutoSave(true);
    });

    field('cau-cw-start').addEventListener('click', startMonitoring);
    field('cau-cw-pause').addEventListener('click', () => pauseMonitoring('用户手动停止。'));
    field('cau-cw-enter').addEventListener('click', async () => {
      if (busy()) return;
      try {
        await enterFreeCoursePage();
        log('已进入自由选课页面。', 'success');
      } catch (error) {
        handleFatal(error, '无法进入自由选课页面');
      }
    });
    field('cau-cw-query').addEventListener('click', queryOnceManually);
    field('cau-cw-clear-log').addEventListener('click', () => {
      ui.log.replaceChildren();
      log('日志已清空。');
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && busy() && ui.modal.hidden && !state.stopRequested) pauseMonitoring('已通过 Esc 紧急停止。');
    }, true);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.running) {
        log('页面进入后台；浏览器可能降低定时器频率，建议保持此标签页可见。');
      }
    });
  }

  function clearSummary() {
    state.lastRows = [];
    ui.result.textContent = '尚未查询';
    setPhase(PHASES.STOPPED, '', { silent: true });
  }

  function validateConfig(config, requireAuthorization) {
    const courses = activeCourseConfigs(config);
    courses.forEach((course, index) => {
      if (!course.courseName) {
        focusCourse(index);
        throw new Error(`必须填写第 ${index + 1} 门课程的课程名称。`);
      }
    });
    if (config.intervalMs < 3000) throw new Error('刷新间隔不能低于 3 秒。');
    if (requireAuthorization && !ui.arm.checked) {
      throw new Error('开始自动监控前，请勾选“本次授权”。');
    }
  }

  function setPhase(phase, detail = '', options = {}) {
    const previous = state.phase;
    state.phase = phase;
    if (ui) {
      ui.runState.textContent = PHASE_LABELS[phase] || phase;
      ui.runState.className = phase === PHASES.ERROR_PAUSED ? 'cau-cw-running' :
        phase === PHASES.STOPPED ? 'cau-cw-paused' : 'cau-cw-running';
    }
    if (options.silent || (!detail && previous === phase)) return;
    const label = PHASE_LABELS[phase] || phase;
    const message = detail ? `${label} · ${detail}` : label;
    log(message, options.level || (phase === PHASES.ERROR_PAUSED ? 'error' : phase === PHASES.SUCCESS ? 'success' : 'phase'), {
      course: options.course,
    });
  }

  async function queryOnceManually() {
    if (busy()) return;
    state.stopRequested = false;
    state.inFlight = true;
    state.selectedCourseIds.clear();
    updateButtons();
    try {
      setPhase(PHASES.CHECKING_CONFIG);
      const config = await persistPanel(readConfigFromPanel());
      if (state.stopRequested) return;
      state.config = config;
      writeConfigToPanel(config);
      updateButtons();
      validateConfig(config, false);
      const courses = activeCourseConfigs(config);
      ensureAudioContext();
      setPhase(PHASES.WAITING_PAGE);
      let doc;
      try { doc = await enterFreeCoursePage(); } catch (error) {
        if (!state.stopRequested) stopForPageMismatch({ message: friendlyError(error) });
        return;
      }
      if (state.stopRequested) return;
      const health = await checkPageHealth();
      if (state.stopRequested) return;
      if (!health.healthy) {
        stopForPageMismatch(health);
        return;
      }
      updateButtons();
      for (let index = 0; index < courses.length; index += 1) {
        if (index > 0 && !(await waitForSharedInterval(config))) break;
        if (state.stopRequested) break;
        const courseConfig = courses[index];
        const rows = await performQuery(doc, courseConfig);
        if (state.stopRequested) return;
        state.lastRows = rows;
        renderQuerySummary(rows, courseConfig);
        displayAvailability(rows, courseConfig);
      }
      if (!state.stopRequested && courses.length > 1) log(`已完成 ${courses.length} 门课程的单轮查询。`, 'success');
    } catch (error) {
      if (!state.stopRequested) handleFatal(error, '单次查询失败', false);
    } finally {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
      state.nextRunAt = 0;
      state.inFlight = false;
      state.stopRequested = false;
      if (state.phase !== PHASES.ERROR_PAUSED) setPhase(PHASES.STOPPED, '', { silent: true });
      ui.next.textContent = '—';
      updateButtons();
    }
  }

  async function waitForSharedInterval(config) {
    const jitter = Math.floor(Math.random() * (config.jitterMs + 1));
    state.nextRunAt = Date.now() + config.intervalMs + jitter;
    setPhase(PHASES.WAITING_NEXT, `下一次查询约 ${formatSeconds(config.intervalMs + jitter)} 后开始`);
    updateCountdown();
    clearInterval(state.countdownTimer);
    state.countdownTimer = setInterval(updateCountdown, 250);
    while (Date.now() < state.nextRunAt) {
      if (state.stopRequested) return false;
      await sleep(Math.min(150, Math.max(20, state.nextRunAt - Date.now())));
    }
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
    state.nextRunAt = 0;
    return !state.stopRequested;
  }

  async function startMonitoring() {
    if (busy()) return;
    state.stopRequested = false;
    state.confirming = true;
    updateButtons();
    try {
      setPhase(PHASES.CHECKING_CONFIG);
      const config = await persistPanel(readConfigFromPanel());
      if (state.stopRequested) return;
      state.config = config;
      writeConfigToPanel(config);
      updateButtons();
      validateConfig(config, true);
      ensureAudioContext();
      setPhase(PHASES.WAITING_PAGE);
      try { await enterFreeCoursePage(); } catch (error) {
        if (!state.stopRequested) stopForPageMismatch({ message: friendlyError(error) });
        return;
      }
      if (state.stopRequested) return;
      const health = await checkPageHealth();
      if (state.stopRequested) return;
      if (!health.healthy) {
        stopForPageMismatch(health);
        return;
      }
      const confirmed = await confirmStart(config, health);
      if (state.stopRequested) return;
      if (!confirmed || !ui.arm.checked) {
        setPhase(PHASES.STOPPED, '用户返回修改配置。');
        return;
      }
      state.running = true;
      state.attempts = 0;
      state.submissionErrors = 0;
      ui.attempts.textContent = '0 次';
      for (const block of ui.courseList.children) expandCourse(block, false);
      ui.panel.querySelector('.cau-cw-body').scrollTop = 0;
      state.consecutiveErrors = 0;
      state.transientFailures = 0;
      state.courseIndex = 0;
      state.stopRequested = false;
      state.selectedCourseIds.clear();
      activeCourseConfigs(config).forEach((course) => setCourseStatus(course, '等待查询', 'yellow', { attempts: 0, matches: 0 }));
      ui.result.textContent = '等待首次查询';
      const courses = activeCourseConfigs(config);
      log(`开始${config.mode === 'multi' ? `轮询 ${courses.length} 门课程：${courses.map((course) => `“${course.courseName}”`).join('、')}` : `监控“${courses[0].courseName}”`}，共享基础间隔 ${formatSeconds(config.intervalMs)}。`, 'success');
      updateButtons();
      scheduleNext(0);
    } catch (error) {
      if (state.stopRequested) return;
      toast(error.message, true);
      setPhase(PHASES.ERROR_PAUSED, friendlyError(error), { level: 'error' });
    } finally {
      state.confirming = false;
      updateButtons();
    }
  }

  function pauseMonitoring(reason, options = {}) {
    const wasActive = state.running || state.inFlight;
    if (wasActive && !options.success && !options.error && !options.limit) {
      if (state.submitting) reason += ' 已提交的请求无法撤回，正在核对结果。';
      ui.result.textContent = reason;
    }
    state.stopRequested = true;
    clearTimeout(state.timer);
    clearInterval(state.countdownTimer);
    state.timer = null;
    state.countdownTimer = null;
    state.running = false;
    state.nextRunAt = 0;
    if (ui) {
      if (wasActive) {
        activeCourseConfigs(state.config).forEach((course) => {
          if (state.selectedCourseIds.has(course.id)) return;
          if (options.limit) {
            const status = ensureCourseRuntime(course);
            if (status.attempts === 0) setCourseStatus(course, '未查询', 'gray');
            else if (status.outcome === PHASES.SLOT_LOST) setCourseStatus(course, '余量被抢走 · 已达上限', 'gray');
            else if (status.outcome === PHASES.UNCERTAIN) setCourseStatus(course, '结果不确定 · 已达上限', 'red');
            return;
          }
          setCourseStatus(course, options.success ? '因其他课程成功而停止' : '已暂停', options.success ? 'gray' : 'red');
        });
      }
      ui.next.textContent = '—';
      setPhase(options.phase || (options.success ? PHASES.SUCCESS : options.error ? PHASES.ERROR_PAUSED : PHASES.STOPPED), reason, {
        level: options.success ? 'success' : options.error ? 'error' : '',
      });
      updateButtons();
    }
  }

  function updateButtons() {
    if (!ui) return;
    const locked = busy();
    const monitoring = state.running || state.submitting;
    ui.panel.classList.toggle('cau-cw-monitoring', monitoring);
    ui.pause.hidden = !locked;
    ui.pause.disabled = state.stopRequested;
    ui.pause.textContent = state.stopRequested && locked ? '停止中' : '立即停止';
    ui.start.disabled = locked;
    ui.arm.disabled = state.stopRequested && locked;
    for (const input of ui.panel.querySelectorAll('.cau-cw-fields input, .cau-cw-fields select, .cau-cw-settings input')) {
      input.disabled = locked;
    }
    for (const id of ['save', 'query', 'enter']) field('cau-cw-' + id).disabled = locked;
    field('cau-cw-notify').disabled = field('cau-cw-sound').disabled = locked && !state.running;
    updateCourseControls();
  }

  function atQueryLimit() {
    return state.config.maxAttempts > 0 && state.attempts >= state.config.maxAttempts;
  }

  function scheduleNext(delayOverride = null) {
    if (!state.running || state.stopRequested) return;
    if (atQueryLimit()) {
      ui.result.textContent += ' · 已达查询上限';
      pauseMonitoring(`已达到最多查询次数（${state.config.maxAttempts}），监控停止。`, { limit: true });
      return;
    }
    clearTimeout(state.timer);
    clearInterval(state.countdownTimer);
    const jitter = Math.floor(Math.random() * (state.config.jitterMs + 1));
    const failures = state.submitting ? state.submissionErrors : state.consecutiveErrors;
    const errorBackoff = Math.min(60000, failures * failures * 1500);
    const transientBackoff = Math.min(15000, state.transientFailures * 2500);
    const delay = delayOverride ?? (state.config.intervalMs + jitter + errorBackoff + transientBackoff);
    setPhase(PHASES.WAITING_NEXT, delay === 0 ? '准备首次查询' : `下一轮将在 ${formatSeconds(delay)} 后开始`);
    state.nextRunAt = Date.now() + delay;
    updateCountdown();
    state.countdownTimer = setInterval(updateCountdown, 250);
    state.timer = setTimeout(() => {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
      tick();
    }, delay);
  }

  function updateCountdown() {
    if ((!state.running && !state.inFlight) || !state.nextRunAt) {
      if (ui) ui.next.textContent = '—';
      return;
    }
    const seconds = Math.max(0, (state.nextRunAt - Date.now()) / 1000);
    ui.next.textContent = `${seconds.toFixed(1)} 秒`;
  }

  async function tick() {
    if (!state.running || state.inFlight || state.stopRequested) return;
    state.inFlight = true;
    ui.next.textContent = '—';
    updateButtons();

    const courses = activeCourseConfigs(state.config);
    if (state.courseIndex >= courses.length) state.courseIndex = 0;
    const courseConfig = courses[state.courseIndex];

    try {
      setPhase(PHASES.WAITING_PAGE, targetLabel(courseConfig));
      const doc = await enterFreeCoursePage();
      if (state.stopRequested) return;
      const health = await checkPageHealth();
      if (state.stopRequested) return;
      if (!health.healthy) {
        stopForPageMismatch(health);
        return;
      }
      const rows = await performQuery(doc, courseConfig);
      if (state.stopRequested || !state.running) return;
      state.lastRows = rows;
      state.consecutiveErrors = 0;
      renderQuerySummary(rows, courseConfig);
      const eligible = chooseEligibleRows(rows, courseConfig);
      if (!eligible.length) {
        displayAvailability(rows, courseConfig);
        state.transientFailures = 0;
        advanceCourseIndex();
        scheduleNext();
        return;
      }

      const target = eligible[0];
      setCourseStatus(courseConfig, `找到 ${eligible.length} 个可选班级`, 'green', { matches: eligible.length });
      setPhase(PHASES.CANDIDATE_FOUND, describeRow(target), { course: courseConfig });
      const descriptor = describeRow(target);
      if (eligible.length > 1) {
        log(`${targetLabel(courseConfig)}：发现 ${eligible.length} 个有余量的匹配班级，将按“${strategyLabel(courseConfig.selectionStrategy)}”选择：${descriptor}`);
      } else {
        log(`${targetLabel(courseConfig)}：发现余量，准备选择：${descriptor}`, 'success');
      }

      if (isAlreadySelected(target)) {
        const stopped = finishSuccess(`检测到目标班级已经在选课结果中：${descriptor}`, courseConfig);
        if (!stopped) {
          advanceCourseIndex();
          scheduleNext();
        }
        return;
      }

      if (!ui.arm.checked) {
        pauseMonitoring('本次授权已取消。');
        return;
      }
      state.submitting = true;
      const result = await selectCourse(target);
      state.submissionErrors = 0;
      if (state.stopRequested) return;
      if (result === 'retry' || result === 'continue') {
        state.transientFailures = result === 'retry' ? state.transientFailures + 1 : 0;
        advanceCourseIndex();
        scheduleNext();
      }
    } catch (error) {
      if (state.stopRequested) {
        if (state.submitting) importantNotice('请核对已提交的选课', friendlyError(error));
        return;
      }
      const failures = state.submitting ? ++state.submissionErrors : ++state.consecutiveErrors;
      const operation = state.submitting ? '提交' : '查询';
      setCourseStatus(courseConfig, `异常：${friendlyError(error)}`, 'red');
      log(`${operation}异常：${friendlyError(error)}`, 'error', { course: courseConfig });
      if (isStructureError(error)) {
        stopForPageMismatch({ message: friendlyError(error) });
      } else if (isSessionError(error)) {
        handleFatal(error, '登录会话可能已失效');
      } else if (failures >= 5) {
        handleFatal(error, `连续 5 次${operation}异常，已暂停`);
      } else {
        ui.result.textContent = `${operation}异常 ${failures} 次`;
        advanceCourseIndex();
        scheduleNext();
      }
    } finally {
      state.submitting = false;
      state.inFlight = false;
      updateButtons();
    }
  }

  function advanceCourseIndex() {
    const courses = activeCourseConfigs(state.config);
    const count = courses.length;
    if (!count) {
      state.courseIndex = 0;
      return;
    }
    for (let offset = 1; offset <= count; offset += 1) {
      const candidate = (state.courseIndex + offset) % count;
      if (!state.selectedCourseIds.has(courses[candidate].id)) {
        state.courseIndex = candidate;
        return;
      }
    }
    state.courseIndex = 0;
  }

  function getMainFrame() {
    return PAGE.document.getElementById('mainFrame');
  }

  function getFrameDocument() {
    const frame = getMainFrame();
    if (!frame) throw new Error('找不到选课内容框架 mainFrame。');
    try {
      const doc = frame.contentDocument || frame.contentWindow?.document;
      if (!doc) throw new Error('选课框架尚未加载。');
      return doc;
    } catch (error) {
      throw new Error('无法读取选课内容，可能已跳转到登录页或页面结构发生变化。', { cause: error });
    }
  }

  function pageLooksLoggedOut(doc) {
    let path = '';
    try { path = doc.location.pathname; } catch (_) { return true; }
    return Boolean(
      doc.querySelector('#userAccount, input[name="userAccount"]') ||
      /\/login/i.test(path) ||
      /欢迎登录|请先登录系统/.test(normalize(doc.body?.innerText).slice(0, 600))
    );
  }

  function isFreeCoursePage(doc) {
    let path = '';
    try { path = String(doc?.location?.pathname || '').replace(/\/+$/, ''); } catch (_) { return false; }
    return /\/jsxsd\/xsxkkc\/comeInFawxk$/i.test(path) &&
      Boolean(doc?.querySelector?.('#kcxx') && findQueryButton(doc));
  }

  function findFreeCourseLink(frameDoc) {
    const documents = [PAGE.document, frameDoc].filter(Boolean);
    const candidates = documents.flatMap((doc) => [...doc.querySelectorAll('a[href], a[onclick], button[onclick]')]);
    return candidates.find((link) => {
      if (link.disabled || link.getAttribute('aria-disabled') === 'true' || !isElementVisible(link)) return false;
      const source = `${link.getAttribute('href') || ''} ${link.getAttribute('onclick') || ''}`;
      const label = normalize(link.textContent || link.value || '');
      return /comeInFawxk/i.test(source) || label === '自由选课' || label.includes('自由选课');
    }) || null;
  }

  function activateFreeCourseLink(link) {
    if (typeof link?.click === 'function') {
      link.click();
      return;
    }
    const ownerWindow = link?.ownerDocument?.defaultView || PAGE;
    link?.dispatchEvent?.(new ownerWindow.MouseEvent('click', { bubbles: true, cancelable: true, view: ownerWindow }));
  }

  async function enterFreeCoursePage() {
    let doc = getFrameDocument();
    if (pageLooksLoggedOut(doc)) throw new Error('登录会话已失效，请重新登录后再开始。');
    if (isFreeCoursePage(doc)) {
      updatePageStatus('自由选课', true);
      return doc;
    }

    const link = findFreeCourseLink(doc);
    if (!link) throw new Error('找不到顶部“自由选课”入口。');
    updatePageStatus('正在切换', false);
    activateFreeCourseLink(link);
    doc = await waitUntil(() => {
      const candidate = getFrameDocument();
      if (busy() && state.stopRequested) return candidate;
      if (pageLooksLoggedOut(candidate)) throw new Error('切换页面时登录会话失效。');
      return isFreeCoursePage(candidate) ? candidate : null;
    }, 12000, 150);
    if (!busy() || !state.stopRequested) updatePageStatus('自由选课', true);
    return doc;
  }

  function updatePageStatus(label = null, ok = null) {
    if (!ui) return;
    if (label) {
      ui.pageState.textContent = label;
      ui.pageState.style.color = ok ? '#087333' : '#8a6410';
      return;
    }
    try {
      const doc = getFrameDocument();
      if (pageLooksLoggedOut(doc)) return updatePageStatus('需要登录', false);
      if (isFreeCoursePage(doc)) return updatePageStatus('自由选课', true);
      updatePageStatus('其他选课页', false);
    } catch (_) {
      updatePageStatus('未就绪', false);
    }
  }

  function renderHealth(health) {
    if (!ui || !health) return;
    const items = {
      page: [health.pageRecognized, health.pageRecognized ? '已识别' : '未识别'],
      entry: [health.entryReady, health.entryReady ? '正常' : '未就绪'],
      table: [health.tableReady, health.tableReady ? '已加载' : '未加载'],
      native: [health.nativeReady, health.nativeReady ? '可用' : '不可用'],
      bridge: [health.bridgeReady, health.bridgeReady ? '可用' : '不可用'],
    };
    Object.entries(items).forEach(([key, [ok, label]]) => {
      const element = ui.healthItems[key];
      if (!element) return;
      element.className = `cau-cw-health-item ${ok ? 'ok' : health.pageRecognized ? 'warn' : 'bad'}`;
      element.querySelector('b').textContent = label;
    });
    ui.healthSummary.textContent = health.healthy ? '全部正常' : health.message;
    ui.healthSummary.style.color = health.healthy ? '#237b48' : '#a06d09';
    state.health = health;
  }

  async function checkPageHealth() {
    const health = {
      pageRecognized: isTargetUrl(location.href), entryReady: false, tableReady: false,
      nativeReady: false, bridgeReady: false, healthy: false, message: '页面结构未识别',
    };
    if (!health.pageRecognized) { renderHealth(health); return health; }
    try {
      const doc = getFrameDocument();
      health.pageRecognized = !pageLooksLoggedOut(doc);
      health.entryReady = isFreeCoursePage(doc);
      health.tableReady = Boolean(doc.querySelector('#dataView'));
      const bridge = ensurePageSelectionBridge(doc);
      health.nativeReady = bridge.dataset.nativeReady === '1' || typeof doc.defaultView?.xsxkFun === 'function';
      health.bridgeReady = Boolean(bridge);
      health.healthy = health.pageRecognized && health.entryReady && health.tableReady && health.nativeReady && health.bridgeReady;
      health.message = health.healthy ? '全部正常' : '部分组件未就绪';
    } catch (error) {
      health.message = `检查失败：${friendlyError(error)}`;
    }
    renderHealth(health);
    return health;
  }

  function stopForPageMismatch(health) {
    const detail = health?.message ? `（${health.message}）` : '';
    const message = `页面结构未识别，已停止自动操作。请检查脚本版本或确认选课页面正确。${detail}`;
    pauseMonitoring(message, { error: true, phase: PHASES.ERROR_PAUSED });
    toast(message, true, 5200);
    return message;
  }

  function setInputValue(element, value) {
    element.value = value;
    const EventConstructor = element.ownerDocument.defaultView.Event;
    element.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    element.dispatchEvent(new EventConstructor('change', { bubbles: true }));
  }

  function findQueryButton(doc) {
    return [...doc.querySelectorAll('input[type="button"], button')]
      .find((element) => normalize(element.value || element.textContent) === '查询');
  }

  function isElementVisible(element) {
    if (!element) return false;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  }

  async function performQuery(doc, config) {
    if (pageLooksLoggedOut(doc)) throw new Error('登录会话已失效，请重新登录。');
    const input = doc.querySelector('#kcxx');
    const button = findQueryButton(doc);
    if (!input || !button) throw new Error('找不到课程输入框或查询按钮，页面结构可能已变化。');

    setInputValue(input, config.courseName);
    const hideFullCheckbox = doc.querySelector('#sfym');
    if (config.showFullCourses && hideFullCheckbox?.checked) {
      hideFullCheckbox.checked = false;
      const EventConstructor = hideFullCheckbox.ownerDocument.defaultView.Event;
      hideFullCheckbox.dispatchEvent(new EventConstructor('change', { bubbles: true }));
    }

    if (state.stopRequested) return [];
    const attempts = ensureCourseRuntime(config).attempts + 1;
    state.attempts += 1;
    ui.attempts.textContent = `${state.attempts} 次`;
    ui.next.textContent = '查询中';
    ui.result.textContent = `正在查询 ${targetLabel(config)}`;
    setCourseStatus(config, `第 ${attempts} 次查询中`, 'yellow', { attempts });
    setPhase(PHASES.QUERYING, targetLabel(config));
    const queryStartedAt = performance.now();
    button.click();
    await sleep(280);
    await waitUntil(() => {
      if (state.stopRequested) return true;
      if (pageLooksLoggedOut(doc)) throw new Error('查询过程中登录会话失效。');
      const table = doc.querySelector('#dataView');
      if (!table) return false;
      const processing = doc.querySelector('#dataView_processing');
      if (isElementVisible(processing)) return false;
      const info = doc.querySelector('#dataView_info');
      const bodyRows = table.querySelectorAll('tbody tr');
      return Boolean(info && bodyRows.length > 0 && performance.now() - queryStartedAt >= 350);
    }, 15000, 120);

    if (state.stopRequested) return [];
    const rows = parseCourseRows(doc);
    log(`第 ${state.attempts || 1} 次查询完成：${targetLabel(config)}，返回 ${rows.length} 个班级。`);
    return rows;
  }

  function parseCourseRows(doc) {
    const table = doc.querySelector('#dataView');
    if (!table) throw new Error('查询结束后未找到课程表。');
    const headers = [...table.querySelectorAll('thead th')].map((cell) => normalize(cell.textContent));
    const indexOf = (name) => headers.findIndex((header) => header.includes(name));
    const indexes = {
      noticeId: indexOf('通知单号'),
      courseCode: indexOf('课程编号'),
      courseName: indexOf('课程名'),
      classNumber: indexOf('课序号'),
      teacher: indexOf('上课教师'),
      time: indexOf('上课时间'),
      campus: indexOf('上课校区'),
      remaining: indexOf('剩余容量'),
      operation: indexOf('操作'),
    };
    const required = ['noticeId', 'courseCode', 'courseName', 'remaining', 'operation'];
    if (required.some((key) => indexes[key] < 0)) {
      throw new Error(`课程表列与预期不符：${headers.join('、')}`);
    }

    return [...table.querySelectorAll('tbody tr')].flatMap((row, order) => {
      const cells = [...row.cells];
      if (!cells.length || row.querySelector('.dataTables_empty')) return [];
      const textAt = (key) => indexes[key] >= 0 ? normalize(cells[indexes[key]]?.innerText) : '';
      const remainingText = textAt('remaining');
      const match = remainingText.match(/-?\d+/);
      const remaining = match ? Number(match[0]) : Number.NaN;
      const operationCell = cells[indexes.operation];
      const selectLink = operationCell?.querySelector('a[href*="xsxkFun"], a[onclick*="xsxkFun"]') || null;
      return [{
        row,
        order,
        noticeId: textAt('noticeId'),
        courseCode: textAt('courseCode'),
        courseName: textAt('courseName'),
        classNumber: textAt('classNumber'),
        teacher: textAt('teacher'),
        time: textAt('time'),
        campus: textAt('campus'),
        remaining,
        remainingText,
        selectLink,
      }];
    });
  }

  function rowMatches(row, config) {
    const expectedName = compact(config.courseName);
    const actualName = compact(row.courseName);
    const numericSuffix = /[（(][0-9一二三四五六七八九十]+[)）]$/u;
    const nameMatches = config.matchMode === 'contains'
      ? actualName.includes(expectedName)
      : actualName === expectedName ||
        (!numericSuffix.test(expectedName) && actualName.replace(numericSuffix, '') === expectedName);
    if (!nameMatches) return false;
    if (config.courseCode && compact(row.courseCode) !== compact(config.courseCode)) return false;
    if (config.teacher && !compact(row.teacher).includes(compact(config.teacher))) return false;
    if (config.classNumber && compact(row.classNumber) !== compact(config.classNumber)) return false;
    if (config.campus && !compact(row.campus).includes(compact(config.campus))) return false;
    if (config.timeKeyword && !compact(row.time).includes(compact(config.timeKeyword))) return false;
    return true;
  }

  function matchingRows(rows, config) {
    return rows.filter((row) => rowMatches(row, config));
  }

  function chooseEligibleRows(rows, config) {
    const eligible = matchingRows(rows, config)
      .filter((row) => Number.isFinite(row.remaining) && row.remaining >= config.minRemaining && row.selectLink);
    if (config.selectionStrategy === 'maxRemaining') {
      eligible.sort((a, b) => (b.remaining - a.remaining) || (a.order - b.order));
    } else {
      eligible.sort((a, b) => a.order - b.order);
    }
    return eligible;
  }

  function displayAvailability(rows, config) {
    const matches = matchingRows(rows, config);
    const available = chooseEligibleRows(rows, config);
    const capacities = matches.map(row => row.remaining).filter(Number.isFinite);
    const max = Math.max(...capacities);
    let message;
    let tone = 'yellow';
    if (!matches.length) {
      message = '无匹配';
      tone = 'gray';
    } else if (available.length) {
      message = `${matches.length} 班匹配 · ${available.length} 班可选`;
      tone = 'green';
    } else if (max >= config.minRemaining) {
      message = '达到余量要求，未找到选课入口';
      tone = 'red';
    } else if (capacities.length !== matches.length) {
      message = '无法完整读取余量';
      tone = 'red';
    } else if (max > 0) {
      message = `最高余量 ${max}，低于要求 ${config.minRemaining}`;
    } else {
      message = `${matches.length} 班暂无余量`;
    }
    const attempts = ensureCourseRuntime(config).attempts;
    setCourseStatus(config, `第 ${attempts} 次 · ${message}`, tone, { matches: matches.length });
  }

  function renderQuerySummary(rows, config) {
    const matches = matchingRows(rows, config);
    const prefix = activeCourseConfigs(state.config).length > 1 ? `第 ${config.targetIndex + 1} 门：` : '';
    if (!matches.length) {
      ui.result.textContent = `${prefix}没有匹配课程`;
      log(`${targetLabel(config)}：本次没有找到符合全部条件的课程。`);
      return;
    }
    const available = matches.filter((row) => Number.isFinite(row.remaining) && row.remaining >= config.minRemaining && row.selectLink);
    if (available.length) {
      const max = Math.max(...available.map((row) => row.remaining));
      ui.result.textContent = `${prefix}${available.length} 班有余量（最多 ${max}）`;
    } else {
      const capacities = matches.map((row) => row.remainingText || '?').join(', ');
      ui.result.textContent = `${prefix}${matches.length} 班匹配，余量 ${capacities}`;
    }
  }

  function strategyLabel(strategy) {
    return strategy === 'first' ? '页面中的第一班' : '剩余容量最多';
  }

  function describeRow(row) {
    const parts = [row.courseName];
    if (row.classNumber) parts.push(`课序号 ${row.classNumber}`);
    if (row.teacher) parts.push(row.teacher);
    parts.push(`余量 ${row.remainingText || '?'}`);
    return parts.join(' / ');
  }

  function isAlreadySelected(target) {
    try {
      const kbDoc = PAGE.document.getElementById('kbFrame')?.contentDocument;
      if (!kbDoc) return false;
      return [...kbDoc.querySelectorAll('tr')].some((row) => {
        const firstCell = normalize(row.cells?.[0]?.innerText);
        return firstCell === target.noticeId && /选中|退选/.test(normalize(row.innerText));
      });
    } catch (_) {
      return false;
    }
  }

  async function verifySelected(target, timeoutMs = 10000) {
    try {
      return await waitUntil(() => isAlreadySelected(target), timeoutMs, 300);
    } catch (_) {
      return false;
    }
  }

  function captchaIsVisible(doc) {
    return isElementVisible(doc.querySelector('#verifyCodeDiv'));
  }

  function parseSelectionArguments(target) {
    const link = target.selectLink;
    const source = `${link?.getAttribute('href') || ''} ${link?.getAttribute('onclick') || ''}`;
    const match = source.match(
      /xsxkFun\s*\(\s*['"]([A-Za-z0-9_-]+)['"]\s*,\s*['"]([A-Za-z0-9_-]+)['"]\s*,\s*['"]([A-Za-z0-9_-]*)['"]\s*\)/,
    );
    if (!match) throw new Error('无法安全解析页面原生选课参数，已停止而不会猜测参数。');
    const args = { jx0404id: match[1], kcid: match[2], cfbs: match[3] };
    if (args.jx0404id !== target.noticeId) {
      throw new Error('选课按钮参数与当前课程通知单号不一致，已停止。');
    }
    return args;
  }

  function ensurePageSelectionBridge(doc) {
    let bridge = doc.getElementById(BRIDGE_ID);
    if (!bridge) {
      bridge = doc.createElement('span');
      bridge.id = BRIDGE_ID;
      bridge.hidden = true;
      (doc.body || doc.documentElement).appendChild(bridge);
    }
    if (bridge.dataset.installed === '1') return bridge;

    // Tampermonkey 带 @grant 时运行在隔离环境。把这段固定代码注入页面环境，
    // 才能可靠调用学校页面自己的全局函数，并截获同一环境中的 alert/confirm。
    const script = doc.createElement('script');
    script.textContent = `(() => {
      'use strict';
      const bridgeId = ${JSON.stringify(BRIDGE_ID)};
      const requestEvent = ${JSON.stringify(BRIDGE_REQUEST_EVENT)};
      const responseEvent = ${JSON.stringify(BRIDGE_RESPONSE_EVENT)};
      const bridge = document.getElementById(bridgeId);
      if (!bridge || bridge.dataset.installed === '1') return;
      bridge.dataset.installed = '1';
      bridge.dataset.nativeReady = typeof window.xsxkFun === 'function' ? '1' : '0';
      bridge.addEventListener(requestEvent, async () => {
        if (bridge.dataset.busy === '1') return;
        bridge.dataset.busy = '1';
        const token = bridge.dataset.token || '';
        const jx0404id = bridge.dataset.jx0404id || '';
        const kcid = bridge.dataset.kcid || '';
        const cfbs = bridge.dataset.cfbs || '';
        const mode = bridge.dataset.mode || '';
        const allowedRequired = /^[A-Za-z0-9_-]{1,128}$/;
        const allowedOptional = /^[A-Za-z0-9_-]{0,128}$/;
        const messages = [];
        const confirmations = [];
        const originalAlert = window.alert;
        const originalConfirm = window.confirm;
        let lastDialogAt = Date.now();
        let error = '';
        try {
          if (!allowedRequired.test(jx0404id) || !allowedRequired.test(kcid) || !allowedOptional.test(cfbs)) {
            throw new Error('选课参数未通过安全校验');
          }
          window.alert = (message) => {
            messages.push(String(message ?? ''));
            lastDialogAt = Date.now();
          };
          if (mode === 'auto-confirm-all') {
            window.confirm = (message) => {
              confirmations.push(String(message ?? ''));
              lastDialogAt = Date.now();
              return true;
            };
          }
          if (typeof window.xsxkFun !== 'function') {
            throw new Error('页面原生 xsxkFun 函数不存在');
          }
          window.xsxkFun(jx0404id, kcid, cfbs);
          lastDialogAt = Date.now();
          const startedAt = Date.now();
          while (Date.now() - startedAt < 15000 && Date.now() - lastDialogAt < 2500) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        } catch (caught) {
          error = caught && caught.message ? String(caught.message) : String(caught);
        } finally {
          window.alert = originalAlert;
          window.confirm = originalConfirm;
          bridge.dataset.result = JSON.stringify({ token, messages, confirmations, error });
          bridge.dataset.busy = '0';
          bridge.dispatchEvent(new Event(responseEvent));
        }
      });
    })();`;
    (doc.head || doc.documentElement).appendChild(script);
    script.remove();

    if (bridge.dataset.installed !== '1') {
      throw new Error('页面安全策略阻止了选课桥接代码，无法可靠自动处理确认框。');
    }
    return bridge;
  }

  function invokeNativeSelection(doc, args, autoConfirmAll) {
    const bridge = ensurePageSelectionBridge(doc);
    if (bridge.dataset.busy === '1') {
      throw new Error('页面原生选课流程仍在执行，请稍后再试。');
    }
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    bridge.dataset.token = token;
    bridge.dataset.jx0404id = args.jx0404id;
    bridge.dataset.kcid = args.kcid;
    bridge.dataset.cfbs = args.cfbs;
    bridge.dataset.mode = autoConfirmAll ? 'auto-confirm-all' : 'normal';
    bridge.dataset.result = '';

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        bridge.removeEventListener(BRIDGE_RESPONSE_EVENT, onResponse);
        callback();
      };
      const onResponse = () => {
        let result;
        try {
          result = JSON.parse(bridge.dataset.result || '{}');
        } catch (error) {
          finish(() => reject(new Error(`无法读取页面选课结果：${friendlyError(error)}`)));
          return;
        }
        if (result.token !== token) return;
        finish(() => {
          if (result.error) reject(new Error(result.error));
          else resolve({
            messages: Array.isArray(result.messages) ? result.messages.map(normalize) : [],
            confirmations: Array.isArray(result.confirmations) ? result.confirmations.map(normalize) : [],
          });
        });
      };
      const timeout = setTimeout(() => {
        finish(() => reject(new Error('页面原生选课流程 60 秒内没有返回结果。')));
      }, 60000);
      bridge.addEventListener(BRIDGE_RESPONSE_EVENT, onResponse);
      const EventConstructor = doc.defaultView.Event;
      bridge.dispatchEvent(new EventConstructor(BRIDGE_REQUEST_EVENT));
    });
  }

  async function selectCourse(target) {
    const link = target.selectLink;
    if (!link?.isConnected) throw new Error('选课按钮已失效，课程表可能刚刚刷新。');
    const doc = link.ownerDocument;
    const args = parseSelectionArguments(target);
    let outcome;

    try {
      const courseConfig = activeCourseConfigs(state.config)[state.courseIndex];
      setPhase(PHASES.SUBMITTING, describeRow(target), { course: courseConfig });
      if (state.config.autoConfirmAllPrompts) {
        log('已按本次授权启用本次选课流程的全部“确定”弹窗自动确认。');
      } else {
        log('正在调用学校原生选课流程，请手动处理全部确认框。');
      }
      setPhase(PHASES.WAITING_DIALOGS, '正在处理学校页面的确认与结果弹窗', { course: courseConfig });
      outcome = await invokeNativeSelection(doc, args, state.config.autoConfirmAllPrompts);
      outcome.confirmations.forEach((text) => {
        log(`已自动点击“确定”：${text}`);
      });
      outcome.messages.forEach((text) => {
        log(`教务系统返回：${text}`, /成功|已选/.test(text) ? 'success' : '');
      });
    } catch (error) {
      throw new Error(`调用页面原生选课流程失败：${friendlyError(error)}`);
    }

    await sleep(450);
    if (captchaIsVisible(doc)) {
      const message = '教务系统要求验证码。脚本已暂停，请在页面中手动完成验证码，然后重新开始监控。';
      pauseMonitoring(message, { error: true });
      importantNotice('需要手动验证码', message);
      return 'stop';
    }

    const combined = outcome.messages.join('；');
    if (/请先登录|重新登录|登录超时|会话.*失效/.test(combined)) {
      const error = new Error(combined || '登录会话已失效。');
      handleFatal(error, '登录会话已失效');
      return 'stop';
    }

    const responseSaysSuccess = /选课成功|成功选上|操作成功|已选中|已经选择|已选过|重复选择/.test(combined);
    const courseConfig = activeCourseConfigs(state.config)[state.courseIndex];
    if (!state.stopRequested) setPhase(PHASES.VERIFYING, '正在核对选课结果区域', { course: courseConfig });
    const verified = await verifySelected(target, responseSaysSuccess ? 3000 : 10000);
    if (state.stopRequested) {
      const success = verified || responseSaysSuccess;
      const detail = success ? '选课成功' : combined || '结果不确定，请核对选课结果';
      ui.result.textContent = detail;
      setCourseStatus(courseConfig, detail, success ? 'green' : 'red');
      log(detail, success ? 'success' : 'error', { course: courseConfig });
      importantNotice('已停止 · 本次提交结果', detail, success);
      return 'stop';
    }
    if (verified || responseSaysSuccess) {
      const stopped = finishSuccess(
        `选课成功：${describeRow(target)}${combined ? `；系统消息：${combined}` : ''}`,
        courseConfig,
      );
      return stopped ? 'success' : 'continue';
    }

    if (/已满|容量不足|没有余量|无课余量|余量不足|名额.*满|人数.*满/.test(combined)) {
      setPhase(PHASES.SLOT_LOST, atQueryLimit() ? '提交时已满' : '将退避后继续监控', { course: courseConfig });
      setCourseStatus(courseConfig, '余量被抢走 · 等待重试', 'yellow', { outcome: PHASES.SLOT_LOST });
      ui.result.textContent = '提交时已满';
      return 'retry';
    }

    if (/冲突|限选|学分|未到选课时间|不允许|培养方案|不能选择|禁止/.test(combined)) {
      const message = combined || '教务系统拒绝了本次选课。';
      setCourseStatus(courseConfig, '教务规则拒绝 · 已暂停', 'red');
      pauseMonitoring(`不可重试的选课结果：${message}`, { error: true, phase: PHASES.ERROR_PAUSED });
      importantNotice('选课助手已暂停', message);
      return 'stop';
    }

    const message = combined || '页面没有给出可验证的成功结果。';
    const nextStep = atQueryLimit() ? '已达查询上限，请核对选课结果。' : '继续监控，再次提交前核对目标班级。';
    ui.result.textContent = '结果不确定';
    setPhase(PHASES.UNCERTAIN, `${message} ${nextStep}`, { course: courseConfig, level: 'error' });
    setCourseStatus(courseConfig, '结果不确定 · 将继续核对', 'red', { outcome: PHASES.UNCERTAIN });
    importantNotice('选课结果不确定', `${message} ${nextStep}`);
    return 'retry';
  }

  function finishSuccess(message, courseConfig) {
    if (courseConfig?.id) state.selectedCourseIds.add(courseConfig.id);
    setCourseStatus(courseConfig, '已选中', 'green');
    ui.result.textContent = '选课成功';
    const courses = activeCourseConfigs(state.config);
    const continueAll = state.config.mode === 'multi' &&
      state.config.successPolicy === 'continue-until-all-selected' &&
      state.selectedCourseIds.size < courses.length;
    if (continueAll) {
      setPhase(PHASES.SUCCESS, message, { course: courseConfig, level: 'success' });
      importantNotice('选课成功', message, true);
      const remaining = courses.length - state.selectedCourseIds.size;
      ui.result.textContent = `已成功 ${state.selectedCourseIds.size} 门，继续 ${remaining} 门`;
      log(`已按“全部选中后停止”策略继续监控，剩余 ${remaining} 门。`, 'success');
      return false;
    }
    pauseMonitoring(message, { success: true, phase: PHASES.SUCCESS });
    importantNotice('选课成功', message, true);
    return true;
  }

  function isSessionError(error) {
    return /登录|会话|userAccount|跨域/.test(friendlyError(error));
  }

  function isStructureError(error) {
    return /找不到|页面结构|内容框架|课程框架|课程输入框|查询按钮|课程表列|原生 xsxkFun|桥接/.test(friendlyError(error));
  }

  function friendlyError(error) {
    if (!error) return '未知错误';
    return normalize(error.message || error);
  }

  function handleFatal(error, prefix, stopRunning = true) {
    const message = `${prefix}：${friendlyError(error)}`;
    if (stopRunning && state.running) pauseMonitoring(message, { error: true });
    else log(message, 'error');
    ui.result.textContent = prefix;
    importantNotice(prefix, message);
  }

  function formatSeconds(ms) {
    const seconds = ms / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} 秒`;
  }

  function timeLabel() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }

  function log(message, level = '', meta = {}) {
    if (!ui) return;
    const item = document.createElement('li');
    if (level) item.className = level;
    const course = meta.course?.courseName ? `[${meta.course.courseName}] ` : '';
    item.textContent = `[${timeLabel()}] ${course}${message}`;
    ui.log.appendChild(item);
    while (ui.log.children.length > 120) ui.log.firstElementChild.remove();
    ui.log.scrollTop = ui.log.scrollHeight;
  }

  let toastTimer = null;
  function toast(message, isError = false, durationMs = 3000) {
    document.getElementById(`${SCRIPT_ID}-toast`)?.remove();
    clearTimeout(toastTimer);
    const element = document.createElement('div');
    element.id = `${SCRIPT_ID}-toast`;
    element.textContent = message;
    if (isError) element.style.background = '#a63d35';
    document.body.appendChild(element);
    toastTimer = setTimeout(() => element.remove(), durationMs);
  }

  function ensureAudioContext() {
    if (!state.config.sound || state.audioContext) return;
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) state.audioContext = new AudioContext();
    } catch (_) {
      // 音频不可用不影响核心功能。
    }
  }

  function beep(success = false) {
    if (!state.config.sound) return;
    ensureAudioContext();
    const context = state.audioContext;
    if (!context) return;
    try {
      if (context.state === 'suspended') context.resume();
      const frequencies = success ? [660, 880, 1100] : [780, 520, 780];
      frequencies.forEach((frequency, index) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const start = context.currentTime + index * 0.18;
        oscillator.frequency.value = frequency;
        oscillator.type = 'sine';
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.16);
      });
    } catch (_) {
      // 提示音失败不影响通知和日志。
    }
  }

  function importantNotice(title, message, success = false) {
    toast(`${title}：${message}`, !success);
    beep(success);
    if (!state.config.desktopNotification) return;
    try {
      if (typeof GM_notification === 'function') {
        GM_notification({ title, text: message, timeout: 12000 });
      } else if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body: message });
      }
    } catch (error) {
      log(`桌面通知发送失败：${friendlyError(error)}`);
    }
  }

  function init() {
    if (!document.body) {
      window.addEventListener('DOMContentLoaded', init, { once: true });
      return;
    }
    createPanel();
    setInterval(updatePageStatus, 2500);
    checkPageHealth();
    setInterval(() => {
      if (!state.inFlight) checkPageHealth();
    }, 4000);
  }

  init();
})();
