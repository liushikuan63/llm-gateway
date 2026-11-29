'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function verifySearchPauseKeyboard(browser, baseUrl, output, errors, fixture) {
  const proof = { contexts: [], failures: [], passed: false };
  const origin = new URL(baseUrl).origin;
  const denied = new Set();
  const errorStart = errors.length;
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const label = `${width}-${theme}`;
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    const result = { label, checks: [], screenshots: [], blocked: [], external: [], closed: false };
    proof.contexts.push(result);
    const check = (name, pass) => {
      result.checks.push({ name, pass });
      if (!pass) proof.failures.push(`${label}: ${name}`);
    };
    try {
      await context.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).origin === origin && request.method() === 'GET') return route.fallback();
        result.external.push('request');
        await route.abort();
      });
      await context.routeWebSocket('**/*', async socket => {
        if (!process.env.LLMGW_UI_ASSETS && new URL(socket.url()).host === new URL(origin).host) {
          socket.connectToServer();
          return;
        }
        result.external.push('websocket');
        await socket.close();
      });
      await context.addInitScript({ content: `(${fixture.toString()})();(${install.toString()})('${theme}');` });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      page.on('popup', popup => { result.external.push('popup'); void popup.close(); });
      page.on('download', download => { result.external.push('download'); void download.cancel(); });
      await page.goto(baseUrl);
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '本地模型与智能', exact: true }).click();
      await page.locator('.local-tab').filter({ hasText: '联网搜索' }).click();
      const section = page.getByRole('region', { name: '搜索源人工暂停' });
      const read = section.getByRole('button', { name: '读取当前选中源的暂停状态' });
      const resume = section.getByRole('button', { name: '显式恢复 Tavily', exact: true });
      const query = page.getByRole('textbox', { name: '检索输入', exact: true });
      const pending = section.getByRole('status').filter({ hasText: '正在处理本机源暂停状态' });
      const active = locator => locator.evaluate(node => node === document.activeElement);
      const shot = async stage => {
        const file = path.join(output, `search-pause-keyboard-${label}-${stage}.png`);
        await section.screenshot({ path: file });
        result.screenshots.push(file);
      };
      const release = (ok) => page.evaluate(ok => window.__ownedPauseKeyboard.release(ok), ok);
      await read.waitFor();
      await page.waitForFunction(() => !document.querySelector('section[aria-label="搜索源人工暂停"] button').disabled);
      await read.focus();
      await read.evaluate(button => { button.click(); button.click(); });
      await pending.waitFor();
      check('read keeps focus while busy', await active(read));
      await page.keyboard.press('Enter');
      await release(true);
      await resume.waitFor();
      check('read keeps focus after successful read', await active(read));
      if (!(await active(read))) await read.focus();
      await page.keyboard.press('Tab');
      check('Tab reaches the named resume action', await active(resume));
      await page.keyboard.press('Shift+Tab');
      check('Shift+Tab returns to reread', await active(read));
      await page.keyboard.press('Tab');
      await resume.evaluate(button => { button.click(); button.click(); });
      await pending.waitFor();
      check('resume keeps focus while busy', await active(resume));
      await page.keyboard.press('Space');
      await release(false);
      await section.getByRole('alert').filter({ hasText: '请先重新读取' }).waitFor();
      check('a failed resume moves focus to reread', await active(read));
      check('stale resume stays unavailable', await resume.isDisabled());
      await shot('failure');
      if (!(await active(read))) await read.focus();
      await page.keyboard.press('Enter');
      await pending.waitFor();
      await release(true);
      await pending.waitFor({ state: 'hidden' });
      await page.keyboard.press('Tab');
      check('explicit reread makes the resume action reachable again', await active(resume));
      if (!(await active(resume))) await resume.focus();
      await page.keyboard.press('Enter');
      await pending.waitFor();
      const leave = theme === 'dark';
      if (leave) await query.focus();
      await release(true);
      await section.getByText('无人工暂停（不代表可立即请求）', { exact: false }).waitFor();
      check(leave ? 'completion respects a user focus move' : 'completion of the unavailable action moves focus to reread',
        await active(leave ? query : read));
      check('applied theme and page width are correct', await page.evaluate(
        ({ width, theme }) => innerWidth === width && document.documentElement.dataset.theme === theme
          && document.documentElement.scrollWidth <= innerWidth, { width, theme }));
      await shot('resolved');
      // Only this pending read's exact 30s callback is advanced. No wall-clock sleep,
      // application rerender replacement, or native-write deadline is involved.
      await page.evaluate(() => { window.__ownedPauseKeyboard.armDeadline = true; });
      await read.focus();
      await page.keyboard.press('Enter');
      await pending.waitFor();
      check('the owned read registered the real 30000ms deadline', await page.evaluate(() =>
        window.__ownedPauseKeyboard.deadline?.ms === 30000));
      await page.evaluate(() => window.__ownedPauseKeyboard.expireRead());
      await section.getByRole('alert').filter({ hasText: '读取等待超时' }).waitFor();
      await pending.waitFor({ state: 'hidden' });
      check('read timeout releases waiting but leaves old rows stale', await resume.isDisabled() &&
        await section.getByRole('status').filter({ hasText: '上次读取的暂停快照' }).count() === 1 &&
        await page.evaluate(() => window.__ownedPauseKeyboard.reads === 3 && window.__ownedPauseKeyboard.pending.size === 1));
      await shot('timeout');
      await page.evaluate(() => { window.__ownedPauseKeyboard.nextReadPaused = false; });
      await page.keyboard.press('Enter');
      await pending.waitFor();
      await release(true);
      await pending.waitFor({ state: 'hidden' });
      await section.getByText('无人工暂停（不代表可立即请求）', { exact: false }).waitFor();
      await page.evaluate(() => window.__ownedPauseKeyboard.releaseLate());
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      check('an explicit newer read wins over the old late successful snapshot', await resume.isDisabled() &&
        await section.getByText('无人工暂停（不代表可立即请求）', { exact: false }).count() === 1 &&
        await section.getByRole('alert').count() === 0);
      await shot('late-success');
      const value = await page.evaluate(() => {
        const { reads, resumes, blocked, scope, events, pending, firedDeadlines } = window.__ownedPauseKeyboard;
        return { reads, resumes, blocked, scope, events, pending: pending.size, firedDeadlines };
      });
      result.calls = value;
      for (const command of value.blocked) denied.add(command);
      check('no retry, wrong target, or other operation', value.reads === 4 && value.resumes.length === 2 && value.pending === 0 && value.firedDeadlines === 1
        && JSON.stringify(value.events.filter(event => event.kind === 'read' && event.phase === 'resolved').map(event => event.id)) === '[1,3,6,5]'
        && /^[0-9a-f]{32}$/.test(value.scope)
        && value.resumes.every(args => args.pauseScope === value.scope && args.source === 'tavily' && args.revision === 'a'.repeat(32))
        && !value.blocked.length && !result.external.length);
    } catch (error) {
      proof.failures.push(`${label}: ${error.message}`);
    } finally {
      await context.close();
      result.closed = true;
    }
  }
  proof.denied = [...denied];
  proof.pageErrors = errors.slice(errorStart);
  proof.passed = !proof.failures.length && !proof.pageErrors.length;
  fs.writeFileSync(path.join(output, 'search-pause-keyboard-proof.json'), JSON.stringify(proof, null, 2), { flag: 'wx' });
  assert(proof.passed, `search pause keyboard: ${proof.failures.join('; ')} ${proof.pageErrors.join('; ')}`);
}

function install(theme) {
  localStorage.setItem('llm-gateway-onboarding-v1', 'skipped');
  localStorage.setItem('llm-gateway-theme', theme);
  window.__fixtureConfig.search.backend = 'tavily';
  const p = window.__ownedPauseKeyboard = { reads: 0, resumes: [], blocked: [], release: null, scope: null,
    pending: new Map(), events: [], nextId: 0, nextReadPaused: true, armDeadline: false, deadline: null, late: null, firedDeadlines: 0 };
  const setTimer = window.setTimeout.bind(window), clearTimer = window.clearTimeout.bind(window);
  window.setTimeout = (callback, ms, ...args) => {
    if (p.armDeadline && ms === 30000) {
      p.armDeadline = false;
      p.deadline = { id: -163, ms, callback: () => callback(...args) };
      return -163;
    }
    return setTimer(callback, ms, ...args);
  };
  window.clearTimeout = id => { if (id === -163) { p.deadline = null; return; } clearTimer(id); };
  p.expireRead = () => {
    if (!p.deadline || !p.release) throw Error('owned read deadline was not armed');
    const timer = p.deadline; p.deadline = null; p.late = p.release; p.release = null;
    p.firedDeadlines++; p.events.push({ phase: 'deadline', ms: timer.ms }); timer.callback();
  };
  p.releaseLate = () => { if (!p.late) throw Error('missing late read'); const finish = p.late; p.late = null; finish(true); };
  const before = window.__TAURI_INTERNALS__.invoke;
  const snapshot = paused => ({
    source: 'tavily', state: paused ? 'paused' : 'not_paused', revision: (paused ? 'a' : 'b').repeat(32),
    reason: 'http_429', can_resume: paused,
  });
  const hold = (kind, value) => new Promise((resolve, reject) => {
    const id = ++p.nextId; p.pending.set(id, kind); p.events.push({ id, kind, phase: 'started' });
    const finish = ok => {
      if (!p.pending.delete(id)) throw Error('duplicate receipt');
      if (p.release === finish) p.release = null;
      p.events.push({ id, kind, phase: ok ? 'resolved' : 'rejected' });
      if (ok) resolve(value); else reject('owned fixture failure');
    };
    p.release = finish;
  });
  const allowed = new Set([
    'get_boot_state', 'get_config', 'list_providers', 'pricing_status', 'list_agent_runtimes', 'list_agent_adapters',
    'catalog_maintenance_status', 'catalog_inventory', 'list_local_runtimes', 'list_local_models',
    'get_search_settings', 'list_desktop_chat_receipts', 'plugin:event|listen', 'plugin:event|unlisten',
    'plugin:window|is_maximized', 'plugin:window|is_fullscreen', 'plugin:window|theme',
    'plugin:window|inner_size', 'plugin:window|scale_factor',
  ]);
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_current_client_usage_job') return null;
    if (command === 'get_search_settings') {
      const value = await before(command, args);
      p.scope = value.pause_scope;
      return value;
    }
    if (command === 'get_search_source_pauses' && p.scope && args?.pauseScope === p.scope && !p.release) {
      p.reads++;
      return hold('read', [snapshot(p.nextReadPaused)]);
    }
    if (command === 'resume_search_source_pause' && p.scope && args?.pauseScope === p.scope && !p.release && args.source === 'tavily' && args.revision === 'a'.repeat(32)) {
      p.resumes.push(args);
      return hold('resume', snapshot(false));
    }
    if (allowed.has(command)) return before(command, args);
    p.blocked.push(command);
    throw 'unexpected synthetic IPC';
  };
}

module.exports = { verifySearchPauseKeyboard };
