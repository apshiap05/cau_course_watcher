'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the real scheduler, counters and cancellation with no browser or network.
async function check(file) {
  let clicks = 0;
  const doc = {
    location: { pathname: '/' },
    body: { innerText: '' },
    defaultView: { Event: class {} },
    querySelector: key => key === '#kcxx' ? { ownerDocument: doc, dispatchEvent() {} } : null,
    querySelectorAll: () => [{ value: '查询', click() { clicks++; } }],
  };
  const mocks = {
    doc, health: async () => ({ healthy: true }), rows: [],
    submit: async () => { throw new Error('submission failed'); },
    ui: { arm: { checked: true }, courseList: { querySelector: () => null }, result: {}, attempts: {}, next: {}, runState: {} },
  };
  const context = vm.createContext({
    mocks, window: {}, console, URL, performance, GM_getValue: () => null,
    setInterval: () => 1, setTimeout: () => 1, clearInterval() {}, clearTimeout() {},
  });
  const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8').replace(
    /\s+init\(\);\s*\n\}\)\(\);\s*$/,
    `
    ui = mocks.ui;
    updateButtons = log = importantNotice = () => {};
    enterFreeCoursePage = async () => mocks.doc;
    checkPageHealth = () => mocks.health();
    waitUntil = sleep = async () => {};
    parseCourseRows = () => mocks.rows;
    isAlreadySelected = () => false;
    selectCourse = mocks.submit;
    globalThis.api = { tick, state, pauseMonitoring, displayAvailability, ensureCourseRuntime };
    })();`,
  );
  vm.runInContext(source, context, { filename: file });
  const { tick, state, pauseMonitoring, displayAvailability, ensureCourseRuntime } = context.api;
  const course = state.config.courses[0];
  course.courseName = '羽毛球';
  course.minRemaining = 2;
  const row = { courseName: '羽毛球', remaining: 1, remainingText: '1', selectLink: {} };
  const status = () => ensureCourseRuntime(course);
  displayAvailability([row], course);
  assert.match(status().text, /最高余量 1，低于要求 2/);
  displayAvailability([{ ...row, remaining: 2, selectLink: null }], course);
  assert.match(status().text, /未找到选课入口/);

  state.running = true;
  mocks.health = async () => { pauseMonitoring('停止'); return { healthy: true }; };
  await tick();
  assert.equal(clicks, 0);
  assert.equal(state.attempts, 0);

  state.running = true;
  state.stopRequested = false;
  state.config.maxAttempts = 1;
  mocks.health = async () => ({ healthy: true });
  await tick();
  assert.equal(clicks, 1);
  assert.equal(status().attempts, 1);
  assert.match(status().text, /无匹配/);
  assert.equal(state.running, false);
  assert.equal(state.timer, null);

  state.running = true;
  state.stopRequested = false;
  state.config.maxAttempts = 0;
  mocks.rows = [{ ...row, remaining: 2 }];
  for (let i = 1; i <= 5; i++) {
    await tick();
    assert.equal(state.submissionErrors, i);
    assert.equal(state.consecutiveErrors, 0);
    assert.equal(state.running, i < 5);
  }
  assert.equal(state.attempts, clicks);
  console.log(file, 'monitor controls, availability and limits: ok');
}

(async () => {
  for (const file of ['chrome-extension/content.js', 'userscript/cau-course-watcher.user.js']) await check(file);
})().catch(error => { console.error(error); process.exitCode = 1; });
