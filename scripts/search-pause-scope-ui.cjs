'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function verifySearchPauseScope(browser, baseUrl, output, errors, fixture) {
  const proof = { contexts: [], failures: [], passed: false };
  const origin = new URL(baseUrl).origin;
  const errorStart = errors.length;
  for (const [width, theme, mode] of [[390, 'dark', 'stale-read'], [1440, 'light', 'unknown-resume'], [390, 'light', 'late-read-aba'], [1440, 'dark', 'late-resume-aba']]) {
    const scene = { label: [width, theme, mode].join('-'), checks: [], screenshots: [], external: [], closed: false };
    proof.contexts.push(scene);
    const check = (name, pass) => {
      scene.checks.push({ name, pass });
      if (!pass) proof.failures.push(scene.label + ': ' + name);
    };
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    try {
      await context.route('**/*', async route => {
        const req = route.request();
        if (new URL(req.url()).origin === origin && req.method() === 'GET') return route.fallback();
        scene.external.push('request'); await route.abort();
      });
      await context.routeWebSocket('**/*', async socket => {
        if (!process.env.LLMGW_UI_ASSETS && new URL(socket.url()).host === new URL(origin).host) {
          socket.connectToServer(); return;
        }
        scene.external.push('websocket'); await socket.close();
      });
      await context.addInitScript({ content: '(' + fixture.toString() + ')();(' + install.toString() + ')(' + JSON.stringify({ theme, mode }) + ');' });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      page.on('popup', popup => { scene.external.push('popup'); void popup.close(); });
      page.on('download', download => { scene.external.push('download'); void download.cancel(); });
      await page.goto(baseUrl);
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '本地模型与智能', exact: true }).click();
      await page.locator('.local-tab').filter({ hasText: '联网搜索' }).click();
      const section = page.getByRole('region', { name: '搜索源人工暂停', exact: true });
      const read = section.getByRole('button', { name: '读取当前选中源的暂停状态', exact: true });
      const refresh = section.getByRole('button', { name: '重新读取搜索设置', exact: true });
      const resume = section.getByRole('button', { name: '显式恢复 SearXNG', exact: true });
      const alert = section.getByRole('alert');
      const address = page.getByRole('textbox', { name: 'SearXNG 实例地址', exact: true });
      const observed = () => page.evaluate(() => {
        const { settings, operations, denied, receipts, saves, generation, pending } = window.__ownedPauseScope;
        return { settings, operations, denied, receipts, saves, generation, pending };
      });
      const press = async locator => { await locator.focus(); await page.keyboard.press('Enter'); };
      const setting = operation => page.evaluate(operation => window.__ownedPauseScope.change(operation), operation);
      const focusOn = locator => locator.evaluate(node => node === document.activeElement);
      const shot = async name => {
        const file = path.join(output, 'search-pause-scope-' + scene.label + '-' + name + '.png');
        const image = await section.screenshot({ path: file });
        scene.screenshots.push({ path: file, bytes: image.length, sha256: createHash('sha256').update(image).digest('hex') });
      };
      const canRead = () => page.waitForFunction(() => {
        const button = document.querySelector('section[aria-label="搜索源人工暂停"] button');
        return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
      });

      await read.waitFor();
      await canRead();
      check('initial settings address is A, with no implicit pause IPC', (await address.inputValue()).includes('-a.invalid') &&
        (await observed()).operations.length === 0);
      await press(read);
      await resume.waitFor();
      check('explicit A read gives an actionable A snapshot', await resume.isEnabled() &&
        (await observed()).operations[0]?.scope === '1'.padStart(32, '0'));
      if (mode.startsWith('late-')) {
        await page.evaluate(() => { window.__ownedPauseScope.holdNext = true; });
        await press(mode === 'late-read-aba' ? read : resume);
        const pending = section.getByRole('status').filter({ hasText: '正在处理本机源暂停状态' });
        await pending.waitFor();
        check('the old A operation was admitted before target changes', (await observed()).pending === 1);
        await address.fill('https://owned-target-b.invalid');
        await page.waitForFunction(() => window.__ownedPauseScope.saves.length === 1 &&
          !document.querySelector('input[placeholder="http://127.0.0.1:8888"]').disabled);
        check('B is a new generation while the old A receipt remains held', (await observed()).generation === 2 &&
          (await address.inputValue()).includes('-b.invalid') && await resume.count() === 0);
        await address.fill('https://owned-target-a.invalid');
        await page.waitForFunction(() => window.__ownedPauseScope.saves.length === 2 &&
          !document.querySelector('input[placeholder="http://127.0.0.1:8888"]').disabled);
        check('returning to the same address creates distinct A1 scope', (await observed()).generation === 3 &&
          (await address.inputValue()).includes('-a.invalid') && await resume.count() === 0);
        await page.evaluate(() => window.__ownedPauseScope.release());
        await pending.waitFor({ state: 'hidden' });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        check('late successful A0 receipt cannot publish or authorize A1', await resume.count() === 0 &&
          await alert.count() === 0 && (await observed()).operations.length === 2 && (await observed()).pending === 0);
        await shot('late-success-ignored');
        await canRead(); await press(read);
        await resume.waitFor();
        check('only explicit A1 read authorizes the new row', await resume.isEnabled() &&
          (await observed()).operations.at(-1)?.scope === '3'.padStart(32, '0'));
        await press(resume);
        await section.getByText('无人工暂停（不代表可立即请求）', { exact: false }).waitFor();
        check('A1 recovery uses its own scope and revision', await resume.isDisabled() &&
          (await observed()).operations.at(-1)?.scope === '3'.padStart(32, '0') &&
          (await observed()).operations.at(-1)?.revision === 'd'.repeat(32));
        await shot('current-a1');
        scene.ipc = await observed();
        const kinds = mode === 'late-read-aba' ? ['read', 'read', 'read', 'resume'] : ['read', 'resume', 'read', 'resume'];
        check('A0 to B to A1 receipts and explicit operation order are exact',
          JSON.stringify(scene.ipc.operations.map(x => x.kind)) === JSON.stringify(kinds) &&
          JSON.stringify(scene.ipc.operations.map(x => x.scope)) === JSON.stringify([1, 1, 3, 3].map(n => n.toString(16).padStart(32, '0'))) &&
          scene.ipc.receipts.some(x => x.phase === 'resolved' && x.startedGeneration === 1 && x.completedGeneration === 3) &&
          scene.ipc.settings === 1 && scene.ipc.saves.length === 2 && !scene.ipc.pending &&
          !scene.ipc.denied.length && !scene.external.length);
        check('the ABA section fits the actual viewport and theme', await section.evaluate((node, expected) =>
          innerWidth === expected.width && document.documentElement.dataset.theme === expected.theme &&
          node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth, { width, theme }));
        continue;
      }
      if (mode === 'stale-read') {
        await setting('switch');
        await press(read);
      } else {
        await page.keyboard.press('Tab');
        check('keyboard reaches the A resume action', await focusOn(resume));
        await page.keyboard.press('Enter');
        await section.getByRole('status').filter({ hasText: '正在处理本机源暂停状态' }).waitFor();
        check('an admitted A resume retains keyboard focus while pending', await focusOn(resume));
        await setting('settle-unknown');
      }
      await alert.waitFor();
      check('the refusal and uncertain admitted recovery are stated separately', (await alert.innerText()).includes(
        mode === 'stale-read' ? '暂停状态不可用' : '原目标的恢复结果未确认'));
      check('old rows are stale and cannot be resumed', await resume.isDisabled() &&
        await section.getByRole('status').filter({ hasText: '上次读取的暂停快照' }).count() === 1);
      check('the settings refresh is focused without user focus theft', await focusOn(refresh) &&
        (await address.inputValue()).includes('-a.invalid'));
      check('no automatic reread or resume when A becomes stale', (await observed()).operations.length === 2);
      await shot('stale');

      await page.keyboard.press('Enter');
      await read.waitFor();
      await canRead();
      check('refresh loads B settings and drops the A snapshot without pause IPC', (await address.inputValue()).includes('-b.invalid') &&
        (await observed()).operations.length === 2 && await resume.count() === 0 && await alert.count() === 0);
      check('focus returns to the explicit read after refresh', await focusOn(read));
      await page.keyboard.press('Enter');
      await section.getByText('已持久暂停', { exact: false }).waitFor();
      check('only a separate B read authorizes the B row', await resume.isEnabled() &&
        (await observed()).operations.at(-1)?.scope === '2'.padStart(32, '0'));
      if (mode === 'unknown-resume') {
        await page.keyboard.press('Tab');
        check('keyboard reaches the newly read B resume action', await focusOn(resume));
        await page.keyboard.press('Enter');
        await section.getByText('无人工暂停（不代表可立即请求）', { exact: false }).waitFor();
        check('explicit B resume completes and returns focus to pause read', await resume.isDisabled() && await focusOn(read));
      }
      await shot('current');
      await setting('omit-scope');
      await page.locator('.local-tab').filter({ hasText: '智能模式' }).click();
      await section.waitFor({ state: 'detached' });
      await page.locator('.local-tab').filter({ hasText: '联网搜索' }).click();
      await section.getByRole('note').filter({ hasText: '未提供可核验的暂停目标' }).waitFor();
      check('legacy view without a scope disables only pause actions', await read.isDisabled() &&
        await resume.count() === 0 && await page.getByRole('button', { name: '搜索一次', exact: true }).isEnabled());
      await read.evaluate(button => button.click());
      check('the applied theme and section fit the viewport', await section.evaluate((node, expected) =>
        innerWidth === expected.width && document.documentElement.dataset.theme === expected.theme &&
        node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth, { width, theme }));
      await shot('legacy');
      scene.ipc = await observed();
      const a = '1'.padStart(32, '0'), b = '2'.padStart(32, '0'), ar = 'a'.repeat(32), br = 'b'.repeat(32);
      const expected = mode === 'stale-read'
        ? [{ kind: 'read', scope: a }, { kind: 'read', scope: a }, { kind: 'read', scope: b }]
        : [{ kind: 'read', scope: a }, { kind: 'resume', scope: a, source: 'sear_xng', revision: ar },
          { kind: 'read', scope: b }, { kind: 'resume', scope: b, source: 'sear_xng', revision: br }];
      check('only explicit scope-bound commands, zero other IPC or outbound', scene.ipc.settings === 3 &&
        JSON.stringify(scene.ipc.operations) === JSON.stringify(expected) && !scene.ipc.denied.length && !scene.external.length);
    } catch (error) {
      proof.failures.push(scene.label + ': ' + (error.stack || error));
    } finally {
      await context.close();
      scene.closed = true;
    }
  }
  proof.pageErrors = errors.slice(errorStart);
  proof.passed = !proof.failures.length && !proof.pageErrors.length;
  fs.writeFileSync(path.join(output, 'search-pause-scope-proof.json'), JSON.stringify(proof, null, 2), { flag: 'wx' });
  assert(proof.passed, 'search pause scope: ' + [...proof.failures, ...proof.pageErrors].join('; '));
}

function install({ theme, mode }) {
  localStorage.setItem('llm-gateway-onboarding-v1', 'skipped');
  localStorage.setItem('llm-gateway-theme', theme);
  const cfg = window.__fixtureConfig.search;
  cfg.enabled = true;
  cfg.backend = 'sear_xng';
  cfg.searxng_url = 'https://owned-target-a.invalid';
  const previous = window.__TAURI_INTERNALS__.invoke;
  const state = window.__ownedPauseScope = { settings: 0, operations: [], denied: [], target: 'a', generation: 1, legacy: false, release: null,
    holdNext: false, pending: 0, receipts: [], saves: [] };
  state.change = event => {
    if (event === 'omit-scope') { state.legacy = true; return; }
    if (event !== 'switch' && event !== 'settle-unknown') throw Error('unexpected fixture transition');
    state.target = 'b'; state.generation++;
    cfg.searxng_url = 'https://owned-target-b.invalid';
    if (event === 'settle-unknown') state.release();
  };
  const allowed = new Set([
    'get_boot_state', 'get_config', 'get_current_client_usage_job', 'list_desktop_chat_receipts',
    'list_providers', 'pricing_status', 'list_local_runtimes', 'list_local_models', 'list_agent_runtimes', 'list_agent_adapters',
    'catalog_maintenance_status', 'catalog_inventory', 'plugin:event|listen', 'plugin:event|unlisten',
    'plugin:window|is_maximized', 'plugin:window|is_fullscreen', 'plugin:window|theme',
    'plugin:window|inner_size', 'plugin:window|scale_factor',
  ]);
  const row = (paused, target) => ({
    source: 'sear_xng', state: paused ? 'paused' : 'not_paused', reason: target === 'a' ? 'http_429' : 'http_503',
    revision: (paused ? target : 'c').repeat(32), can_resume: paused,
  });
  const currentScope = () => state.generation.toString(16).padStart(32, '0');
  const revision = () => (state.generation === 1 ? 'a' : state.generation === 2 ? 'b' : 'd').repeat(32);
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'update_search_settings' && mode.startsWith('late-')) {
      const before = window.__fixtureConfig.search.searxng_url;
      const result = await previous(command, args);
      const current = window.__fixtureConfig.search;
      if (current.searxng_url !== before) state.generation++;
      state.target = current.searxng_url.includes('-a.invalid') ? 'a' : 'b';
      state.saves.push({ target: state.target, generation: state.generation });
      result.pause_scope = currentScope();
      return result;
    }
    if (command === 'get_search_settings') {
      state.settings++;
      const result = await previous(command, args);
      if (state.legacy) delete result.pause_scope;
      else result.pause_scope = currentScope();
      return result;
    }
    if (command === 'get_search_source_pauses' || command === 'resume_search_source_pause') {
      const kind = command === 'get_search_source_pauses' ? 'read' : 'resume';
      state.operations.push({ kind, scope: args?.pauseScope, source: args?.source, revision: args?.revision });
      if (!args?.pauseScope) throw 'search_pause_scope_required';
      if (args.pauseScope !== currentScope()) throw 'search_configuration_changed';
      if (mode.startsWith('late-')) {
        const startedGeneration = state.generation, id = state.operations.length;
        const snapshot = { ...row(kind === 'read', state.target), revision: kind === 'read' ? revision() : 'c'.repeat(32) };
        const value = kind === 'read' ? [snapshot] : snapshot;
        if (kind === 'resume' && (args.source !== 'sear_xng' || args.revision !== revision())) throw 'bad owned revision';
        state.receipts.push({ id, kind, phase: 'started', startedGeneration });
        if (state.holdNext) {
          state.holdNext = false; state.pending++;
          return new Promise(resolve => { state.release = () => {
            if (state.pending !== 1) throw Error('duplicate owned release');
            state.pending--; state.release = null;
            state.receipts.push({ id, kind, phase: 'resolved', startedGeneration, completedGeneration: state.generation });
            resolve(value);
          }; });
        }
        state.receipts.push({ id, kind, phase: 'resolved', startedGeneration, completedGeneration: state.generation });
        return value;
      }
      if (kind === 'read') return [row(true, state.target)];
      if (mode === 'unknown-resume' && args.source === 'sear_xng' && args.revision === state.target.repeat(32)) {
        if (state.target === 'b') return row(false, 'b');
        return new Promise((_, reject) => { state.release = () => reject('search_pause_recovery_outcome_unknown'); });
      }
    }
    if (allowed.has(command)) return previous(command, args);
    state.denied.push(command);
    throw Error('unexpected synthetic IPC');
  };
}

module.exports = { verifySearchPauseScope };
