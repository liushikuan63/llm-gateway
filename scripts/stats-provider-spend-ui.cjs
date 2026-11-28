'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const title = '近 30 天花费 · 按供应商';
const longProvider = 'owned-provider-' + 'p'.repeat(148);
const zeroProvider = 'Owned Zero';
const unpricedProvider = 'owned-unpriced-provider';
const largeFee = '$123456789.12 USD';
const zeroFee = '¥0.00 CNY';
const scenes = [
  { width: 390, theme: 'light', empty: false },
  { width: 390, theme: 'dark', empty: false },
  { width: 1440, theme: 'light', empty: false },
  { width: 1440, theme: 'dark', empty: false },
  { width: 390, theme: 'light', empty: true },
  { width: 390, theme: 'dark', empty: true },
];

async function verifyStatsProviderSpend(browser, baseUrl, output, errors, fixture) {
  assert.equal(process.env.LLMGW_UI_ASSETS, 'dist', 'stats provider spend requires built assets');
  const origin = 'https://llmgw-fixture.invalid';
  assert.equal(new URL(baseUrl).href, origin + '/', 'stats provider spend requires the isolated asset origin');
  fs.mkdirSync(output, { recursive: true });
  const errorStart = errors.length;
  const proof = { asset_mode: 'dist', origin, contexts: [], failures: [] };
  for (const { width, theme, empty } of scenes) {
    const label = width + '-' + theme + (empty ? '-unpriced' : '-priced');
    const scene = { label, viewport: { width, height: 950 }, theme, empty,
      checks: [], screenshots: [], foreign: [], bootstrapErrors: [], closed: false };
    proof.contexts.push(scene);
    const check = (name, pass) => {
      scene.checks.push({ name, pass: Boolean(pass) });
      if (!pass) proof.failures.push(label + ': ' + name);
    };
    const context = await browser.newContext({
      viewport: scene.viewport, reducedMotion: 'reduce', serviceWorkers: 'block',
    });
    let page;
    async function shot(name) {
      const file = path.join(output, 'stats-provider-spend-' + label + '-' + name + '.png');
      const png = await page.screenshot({ path: file, animations: 'disabled' });
      scene.screenshots.push({ path: file, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex') });
    }
    try {
      await context.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).origin === origin && request.method() === 'GET') {
          // addInitScript does not await an async fixture. Hold executable assets
          // until the fixture and its read-only wrapper are both installed.
          if (request.resourceType() === 'script') {
            try {
              await page.waitForFunction(() => ['ready', 'failed'].includes(window.__providerSpendBootstrap?.phase),
                null, { timeout: 7000 });
              const ready = await page.evaluate(() => window.__providerSpendBootstrap);
              assert.equal(ready.phase, 'ready', ready.error || 'provider fixture initialization failed');
            } catch (error) {
              scene.bootstrapErrors.push(error.message);
              await route.abort();
              return;
            }
          }
          return route.fallback();
        }
        scene.foreign.push({ kind: 'request', method: request.method(), url: request.url() });
        await route.abort();
      });
      await context.routeWebSocket('**/*', async socket => {
        scene.foreign.push({ kind: 'websocket' });
        await socket.close();
      });
      await context.addInitScript({ content: makeInitScript(fixture, { theme, empty, longProvider, zeroProvider, unpricedProvider }) });
      page = await context.newPage();
      page.setDefaultTimeout(7000);
      page.on('pageerror', error => errors.push(label + ': ' + error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(label + ': ' + message.text()); });
      page.on('popup', popup => { scene.foreign.push({ kind: 'popup' }); void popup.close(); });
      page.on('download', download => { scene.foreign.push({ kind: 'download' }); void download.cancel(); });
      page.on('dialog', dialog => { scene.foreign.push({ kind: 'dialog' }); void dialog.dismiss(); });
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__providerSpendBootstrap?.phase === 'ready');
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '用量与审计', exact: true }).click();
      const heading = page.getByText(title, { exact: true });
      const card = page.locator('.card').filter({ has: heading });
      const region = card.getByRole('region', { name: title, exact: true });
      const table = card.getByRole('table');
      await heading.waitFor();
      await page.waitForFunction(() => document.querySelector('.unpriced-hint')?.textContent.includes('未计'));
      check('actual theme matches the scenario', await page.locator('html').getAttribute('data-theme') === theme);
      check('unknown or unpriced cost is explained', /未计入本地花费|未知费用/.test(await page.locator('.unpriced-hint').innerText()));
      const next = page.getByRole('button', { name: '重置校准', exact: true });
      await next.waitFor();
      assert(await next.isEnabled(), 'the synthetic calibration data must provide the next enabled control');
      if (empty) {
        await card.getByText('暂无计价请求。为模型填写价格后才会显示金额。', { exact: true }).waitFor();
        check('unpriced-only has no invented zero row, empty region or focus stop',
          await table.count() === 0 && await card.locator('[role="region"]').count() === 0 &&
          await card.locator('[tabindex]').count() === 0 &&
          (await page.locator('.spend-cards').innerText()).includes('暂无计价请求') &&
          !(await card.innerText()).includes(zeroFee));
        await next.focus();
        await page.keyboard.press('Shift+Tab');
        scene.emptyFocus = await card.evaluate(node => ({
          inside: node.contains(document.activeElement), tag: document.activeElement?.tagName,
        }));
        check('reverse Tab does not enter the empty provider card', !scene.emptyFocus.inside);
        await page.keyboard.press('Tab');
        check('forward Tab returns to the next real control', await next.evaluate(node => node === document.activeElement));
        await alignHeading(heading);
        scene.emptyHeading = await heading.evaluate(inspectHeading);
        check('the empty-card title is visible and unobscured', scene.emptyHeading.visible);
        await shot('empty');
      } else {
        await table.getByRole('cell', { name: longProvider, exact: true }).waitFor();
        scene.headers = await table.locator('thead th').allTextContents();
        scene.rows = await table.locator('tbody tr').evaluateAll(items => items.map(row =>
          Array.from(row.cells, cell => cell.textContent)));
        check('provider spend keeps its five-column contract', JSON.stringify(scene.headers) === JSON.stringify([
          '供应商', '币种', '请求', 'Token（输入 / 输出）', '花费',
        ]));
        check('complete provider labels and exact USD/CNY fee values', scene.rows.length === 2 &&
          scene.rows.every(row => row.length === 5) &&
          scene.rows[0][0] === longProvider && scene.rows[0][1] === 'USD' && scene.rows[0][2] === '1' &&
          scene.rows[0][3] === '12,345,678 / 1,234,567' && scene.rows[0][4] === largeFee &&
          scene.rows[1][0] === zeroProvider && scene.rows[1][1] === 'CNY' && scene.rows[1][2] === '1' &&
          scene.rows[1][3] === '1,000 / 200' && scene.rows[1][4] === zeroFee);
        check('the unpriced provider is absent from priced rows', !scene.rows.flat().includes(unpricedProvider));
        const regionCount = await region.count();
        check('a named inner region owns only the provider table', regionCount === 1 &&
          await region.evaluate(node => node.tabIndex === 0 && node.classList.contains('provider-spend-scroll') &&
            node.getAttribute('aria-labelledby') === 'provider-spend-title' &&
            node.children.length === 1 && node.firstElementChild.tagName === 'TABLE' &&
            node.firstElementChild.classList.contains('provider-spend-table') &&
            !node.contains(document.getElementById('provider-spend-title'))));
        check('the visible title has the region label ID', await heading.getAttribute('id') === 'provider-spend-title');
        // The actual parent is measured on both trees: the old overflowing card
        // is already keyboard reachable, so lack of reachability is not the defect.
        const owner = table.locator('..');
        await next.focus();
        assert(await next.evaluate(node => node === document.activeElement), 'calibration is the keyboard starting point');
        await page.keyboard.press('Shift+Tab');
        await alignHeading(heading);
        scene.first = await measureScene(card, heading);
        check('reverse Tab reaches the actual table scroll owner', scene.first.ownerFocused);
        check('keyboard focus has a visible outline', scene.first.ownerFocused && scene.first.outline);
        check('the card, title and outer page fit horizontally', stays(scene.first, scene.first, width));
        check('the title is inside the visible content area and unobscured', scene.first.heading.visible);
        check('the long provider is fully rendered inside its visible cell',
          scene.first.providers[0].text === longProvider && scene.first.providers[0].insideCell &&
          scene.first.providers[0].contained && scene.first.providers[0].textOverflow !== 'ellipsis');
        await shot('provider-focus');

        if (width === 390) {
          check('the narrow provider table has a local horizontal range', scene.first.range > 0);
          if (scene.first.ownerFocused && scene.first.range > 0) {
            await owner.evaluate(node => {
              window.__ownedProviderSpend.keyScrollEnded = false;
              node.addEventListener('scrollend', () => { window.__ownedProviderSpend.keyScrollEnded = true; }, { once: true });
            });
            await page.keyboard.press('ArrowRight');
            await page.waitForFunction(() => window.__ownedProviderSpend.keyScrollEnded,
              null, { timeout: 2500 }).catch(() => {});
          }
          scene.afterKey = await measureScene(card, heading);
          check('ArrowRight settles movement inside the focused table only',
            await page.evaluate(() => window.__ownedProviderSpend.keyScrollEnded === true) &&
            scene.afterKey.ownerFocused && scene.afterKey.ownerX > scene.first.ownerX &&
            stays(scene.first, scene.afterKey, width));

          const wheelTarget = await owner.evaluate(node => {
            const viewport = node.getBoundingClientRect();
            for (const cell of node.querySelectorAll('thead th')) {
              const rect = cell.getBoundingClientRect();
              const left = Math.max(viewport.left, rect.left, 0);
              const right = Math.min(viewport.left + node.clientWidth, rect.right, innerWidth);
              const top = Math.max(viewport.top, rect.top, 0);
              const bottom = Math.min(viewport.top + node.clientHeight, rect.bottom, innerHeight);
              if (right - left > 6 && bottom - top > 6) return { x: (left + right) / 2, y: (top + bottom) / 2 };
            }
            return null;
          });
          assert(wheelTarget, 'a visible table header is required for real wheel input');
          await page.mouse.move(wheelTarget.x, wheelTarget.y);
          scene.beforeWheel = await measureScene(card, heading);
          check('wheel begins after the keyboard movement settles',
            scene.beforeWheel.ownerX === scene.afterKey.ownerX && scene.beforeWheel.ownerX < scene.beforeWheel.range);
          for (let tick = 0; tick < 16; tick++) {
            await page.mouse.wheel(3500, 0);
            if (await owner.evaluate(node => node.scrollLeft >= node.scrollWidth - node.clientWidth - 1)) break;
          }
          await page.waitForFunction(() => window.__ownedProviderSpend.wheel.length > 0, null, { timeout: 2500 });
          await page.waitForFunction(label => {
            const heading = [...document.querySelectorAll('.card strong')].find(node => node.textContent === label);
            const owner = heading?.closest('.card').querySelector('table')?.parentElement;
            return owner && owner.scrollLeft >= owner.scrollWidth - owner.clientWidth - 1;
          }, title, { timeout: 2500 }).catch(() => {});
          scene.afterWheel = await measureScene(card, heading);
          check('real horizontal wheel reaches the rightmost fee column',
            scene.afterWheel.ownerX > scene.beforeWheel.ownerX && scene.afterWheel.range - scene.afterWheel.ownerX <= 1);
          check('wheel leaves the title, outer card and page fixed', stays(scene.first, scene.afterWheel, width));
          check('both fees are fully visible on one line at the right edge', scene.afterWheel.fees.length === 2 &&
            scene.afterWheel.fees.every(fee => fee.contained && fee.insideCell && fee.lines === 1));
          await shot('fee');
        } else {
          check('desktop shows all provider columns without horizontal scrolling', scene.first.range <= 1 &&
            scene.first.fees.length === 2 && scene.first.fees.every(fee => fee.contained && fee.insideCell && fee.lines === 1));
        }
        await page.keyboard.press('Tab');
        check('forward Tab leaves the table for the next control', await next.evaluate(node => node === document.activeElement));
        await page.keyboard.press('Shift+Tab');
        check('a second reverse Tab returns to the same table owner', await owner.evaluate(node => node === document.activeElement));
      }
    } catch (error) {
      scene.error = String(error.stack ?? error);
      proof.failures.push(label + ': ' + error.message);
      if (page) await shot('failure').catch(() => {});
    } finally {
      if (page) {
        scene.ipc = await page.evaluate(() => window.__ownedProviderSpend ?? null).catch(() => null);
        scene.bootstrap = await page.evaluate(() => window.__providerSpendBootstrap ?? null).catch(() => null);
      }
      check('async fixture initialization completed before the wrapper', scene.bootstrap?.phase === 'ready' &&
        JSON.stringify(scene.bootstrap.steps) === JSON.stringify(['fixture:start', 'fixture:complete', 'install:complete']) &&
        scene.bootstrapErrors.length === 0);
      check('all three V2 data reads ran', ['stats_overview_v2', 'query_requests_v2', 'usage_stats_v2'].every(
        command => scene.ipc?.calls.includes(command)));
      check('no denied IPC or foreign activity', scene.ipc?.denied.length === 0 && scene.foreign.length === 0);
      check('real forward and reverse Tab events were observed', Boolean(scene.ipc?.keys.some(
        event => event.trusted && event.key === 'Tab' && !event.shift)) && Boolean(scene.ipc?.keys.some(
        event => event.trusted && event.key === 'Tab' && event.shift)));
      if (!empty && width === 390) {
        check('real ArrowRight input targeted the table owner', Boolean(scene.ipc?.keys.some(
          event => event.trusted && event.key === 'ArrowRight' && event.owner)));
        check('real horizontal wheel targeted the table owner', Boolean(scene.ipc?.wheel.some(
          event => event.trusted && event.x > 0 && event.y === 0 && event.owner)));
      }
      await context.close();
      scene.closed = true;
    }
  }
  proof.pageErrors = errors.slice(errorStart);
  proof.passed = proof.failures.length === 0 && proof.pageErrors.length === 0 && proof.contexts.every(scene => scene.closed);
  fs.writeFileSync(path.join(output, 'stats-provider-spend-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  assert(proof.passed, 'stats provider spend: ' + [...proof.failures, ...proof.pageErrors].join('; '));
  return proof;
}

async function alignHeading(heading) {
  const view = await heading.evaluate(inspectHeading);
  await heading.evaluate((node, { targetTop, scrollWorkspace }) => {
    const top = node.getBoundingClientRect().top - targetTop;
    const workspace = node.closest('.workspace-content');
    if (workspace && scrollWorkspace) {
      workspace.scrollBy({ top, behavior: 'instant' });
    } else {
      window.scrollBy({ top, behavior: 'instant' });
    }
  }, { targetTop: view.content.top + 12, scrollWorkspace: view.scrollWorkspace });
}

async function measureScene(card, heading) {
  return { ...await card.evaluate(measure), heading: await heading.evaluate(inspectHeading) };
}

function inspectHeading(node) {
  const box = node.getBoundingClientRect();
  const workspace = node.closest('.workspace-content');
  const workspaceStyle = workspace && getComputedStyle(workspace);
  const clips = value => /^(auto|scroll|hidden|clip)$/.test(value);
  const clientBox = element => {
    const rect = element.getBoundingClientRect();
    const left = rect.left + element.clientLeft, top = rect.top + element.clientTop;
    return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
  };
  // Desktop content scrolls beneath an independent header. On the narrow page
  // the workspace and its normal-flow header move together with window scroll.
  const content = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const scrollWorkspace = Boolean(workspaceStyle && /^(auto|scroll)$/.test(workspaceStyle.overflowY));
  if (workspace) {
    const rect = clientBox(workspace);
    if (clips(workspaceStyle.overflowX)) {
      content.left = Math.max(content.left, rect.left);
      content.right = Math.min(content.right, rect.right);
    }
    if (clips(workspaceStyle.overflowY)) {
      content.top = Math.max(content.top, rect.top);
      content.bottom = Math.min(content.bottom, rect.bottom);
    }
  }
  const header = document.querySelector('.workspace-header');
  const headerBox = header?.getBoundingClientRect();
  const anchoredHeader = Boolean(header && (scrollWorkspace || /^(fixed|sticky)$/.test(getComputedStyle(header).position)));
  if (anchoredHeader && headerBox.bottom > 0 && headerBox.top < innerHeight &&
    headerBox.right > content.left && headerBox.left < content.right) {
    content.top = Math.max(content.top, headerBox.bottom);
  }
  const clip = { ...content };
  const root = document.documentElement, body = document.body;
  const rootStyle = getComputedStyle(root), bodyStyle = body && getComputedStyle(body);
  // In this standards-mode, uncontained HTML layout, body overflow propagates
  // to the viewport when root overflow is visible. Its scrolled layout box is
  // then not a second clip. Other body and ordinary ancestor clips still apply.
  const bodyOverflowToViewport = document.compatMode === 'CSS1Compat' &&
    root.tagName === 'HTML' && body?.parentElement === root &&
    rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' &&
    bodyStyle.display !== 'none' && rootStyle.contain === 'none' && bodyStyle.contain === 'none';
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    // The root overflow is already represented by the initial viewport clip.
    if (ancestor === root || (ancestor === body && bodyOverflowToViewport)) continue;
    const css = getComputedStyle(ancestor), rect = clientBox(ancestor);
    if (clips(css.overflowX)) {
      clip.left = Math.max(clip.left, rect.left);
      clip.right = Math.min(clip.right, rect.right);
    }
    if (clips(css.overflowY)) {
      clip.top = Math.max(clip.top, rect.top);
      clip.bottom = Math.min(clip.bottom, rect.bottom);
    }
  }
  const range = document.createRange();
  range.selectNodeContents(node);
  const textRects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0).map(rect => ({
    left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
  }));
  const css = getComputedStyle(node);
  const inBounds = textRects.length > 0 && textRects.every(rect => rect.left >= clip.left && rect.right <= clip.right &&
    rect.top >= clip.top && rect.bottom <= clip.bottom);
  const hits = textRects.flatMap(rect => [0.1, 0.5, 0.9].flatMap(xFraction => [0.15, 0.5, 0.85].map(yFraction => {
    const x = rect.left + rect.width * xFraction, y = rect.top + rect.height * yFraction;
    const hit = document.elementFromPoint(x, y);
    return { x, y, owned: Boolean(hit && (hit === node || node.contains(hit))),
      tag: hit?.tagName ?? null, className: typeof hit?.className === 'string' ? hit.className : null };
  })));
  const unobscured = hits.length > 0 && hits.every(hit => hit.owned);
  return {
    box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
    content, clip, scrollWorkspace, headerBottom: headerBox?.bottom ?? null, anchoredHeader,
    textRects, hits, inBounds, unobscured,
    visible: css.display !== 'none' && css.visibility === 'visible' && Number(css.opacity) > 0 && inBounds && unobscured,
  };
}

function stays(before, after, width) {
  return Math.abs(before.headingLeft - after.headingLeft) < 1 &&
    Math.abs(before.headingRight - after.headingRight) < 1 &&
    before.heading.visible && after.heading.visible &&
    Math.abs(before.heading.box.top - after.heading.box.top) < 1 &&
    Math.abs(before.heading.box.bottom - after.heading.box.bottom) < 1 &&
    Math.abs(before.cardLeft - after.cardLeft) < 1 && Math.abs(before.ownerLeft - after.ownerLeft) < 1 &&
    after.headingLeft >= 0 && after.headingRight <= width && after.pageX === 0 &&
    after.workspaceX === 0 && after.cardX === 0 && after.pageWidth <= width + 1;
}

function measure(card) {
  const table = card.querySelector('table');
  const owner = table.parentElement;
  const heading = card.querySelector('strong').getBoundingClientRect();
  const bounds = owner.getBoundingClientRect();
  const style = getComputedStyle(owner);
  const cellMetrics = cell => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    const box = cell.getBoundingClientRect();
    const css = getComputedStyle(cell);
    return {
      text: cell.textContent, lines: new Set(rects.map(rect => Math.round(rect.top))).size,
      textOverflow: css.textOverflow, whiteSpace: css.whiteSpace, overflowWrap: css.overflowWrap,
      insideCell: rects.length > 0 && rects.every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1 &&
        rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1),
      contained: rects.length > 0 && rects.every(rect => rect.left >= bounds.left + owner.clientLeft - 1 &&
        rect.right <= bounds.left + owner.clientLeft + owner.clientWidth + 1 &&
        rect.left >= -1 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight),
    };
  };
  return {
    tableWidth: table.getBoundingClientRect().width, ownerWidth: owner.clientWidth, ownerLeft: bounds.left,
    ownerX: owner.scrollLeft, range: owner.scrollWidth - owner.clientWidth,
    ownerFocused: owner === document.activeElement,
    outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0,
    headingLeft: heading.left, headingRight: heading.right, cardLeft: card.getBoundingClientRect().left,
    pageWidth: document.documentElement.scrollWidth, pageX: document.scrollingElement.scrollLeft,
    workspaceX: document.querySelector('.workspace-content').scrollLeft, cardX: card.scrollLeft,
    providers: [...table.querySelectorAll('tbody td:first-child')].map(cellMetrics),
    fees: [...table.querySelectorAll('tbody td:last-child')].map(cellMetrics),
  };
}

function makeInitScript(fixture, data) {
  return 'window.__providerSpendBootstrap={phase:"starting",steps:["fixture:start"]};' +
    'window.__providerSpendReady=(async()=>{await (' + fixture.toString() + ')();' +
    'window.__providerSpendBootstrap.steps.push("fixture:complete");(' + install.toString() + ')(' +
    JSON.stringify(data) + ');window.__providerSpendBootstrap.steps.push("install:complete");' +
    'window.__providerSpendBootstrap.phase="ready";})().catch(error=>{' +
    'window.__providerSpendBootstrap.phase="failed";window.__providerSpendBootstrap.error=String(error.stack??error);});';
}

function install({ theme, empty, longProvider, zeroProvider, unpricedProvider }) {
  localStorage.setItem('llm-gateway-onboarding-v1', 'skipped');
  localStorage.setItem('llm-gateway-theme', theme);
  const priced = [
    { provider_id: 'owned-long', provider: longProvider, model: null, currency: 'usd',
      cost: 123456789.12, requests: 1, prompt_tokens: 12345678, completion_tokens: 1234567 },
    { provider_id: 'owned-zero', provider: zeroProvider, model: null, currency: 'cny',
      cost: 0, requests: 1, prompt_tokens: 1000, completion_tokens: 200 },
  ];
  const rows = empty ? [] : priced;
  const buckets = rows.map(({ currency, cost, requests }) => ({ currency, cost, requests }));
  Object.assign(window.__fixtureStats.spend, {
    today: buckets, days7: buckets, days30: buckets, unpriced_requests_30d: 1,
    daily: [], by_provider: rows,
    // Keep the adjacent model card empty so keyboard order measures this table.
    // Model-spend coverage remains in its existing independent regression.
    by_model: [],
  });
  // The shared V2 fixture derives usage independently from its spend DTO.
  const unpriced = { ...window.__fixtureRequests.at(-1), routed_provider: unpricedProvider,
    routed_model: 'owned-unpriced-model', cost: null, currency: null };
  window.__fixtureRequests = [unpriced];
  window.__fixtureOverviewRequests = [unpriced];
  window.__fixtureJournalEntries = [];
  const state = window.__ownedProviderSpend = { calls: [], denied: [], wheel: [], keys: [] };
  const owner = () => {
    const heading = [...document.querySelectorAll('.card strong')].find(node => node.textContent === '近 30 天花费 · 按供应商');
    return heading?.closest('.card').querySelector('table')?.parentElement;
  };
  document.addEventListener('wheel', event => {
    const target = owner();
    state.wheel.push({ trusted: event.isTrusted, x: event.deltaX, y: event.deltaY,
      owner: Boolean(target && event.composedPath().includes(target)), left: target?.scrollLeft ?? null });
  }, { capture: true, passive: true });
  document.addEventListener('keydown', event => {
    const target = owner();
    state.keys.push({ trusted: event.isTrusted, key: event.key, shift: event.shiftKey,
      owner: Boolean(target && event.composedPath().includes(target)) });
  }, { capture: true, passive: true });
  const original = window.__TAURI_INTERNALS__.invoke;
  const reads = new Set([
    'get_boot_state', 'get_config', 'get_current_client_usage_job', 'list_desktop_chat_receipts',
    'list_agent_runtimes', 'list_agent_adapters', 'catalog_maintenance_status', 'catalog_inventory', 'list_providers', 'pricing_status',
    'stats_overview_v2', 'query_requests_v2', 'usage_stats_v2', 'list_token_calibrations',
    'plugin:event|listen', 'plugin:event|unlisten', 'plugin:window|is_maximized',
    'plugin:window|is_fullscreen', 'plugin:window|theme', 'plugin:window|inner_size', 'plugin:window|scale_factor',
  ]);
  // Delegation is exclusively to the synthetic fixture, never real Tauri IPC.
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    state.calls.push(command);
    if (reads.has(command)) return original(command, args);
    if (command === 'get_feedback_coverage') return { requests: 1, annotated: 0, class_confirmed: 0, met_need: 0,
      did_not_meet: 0, unsure: 0, missing_outcome: 1, groups_truncated: false, groups: [] };
    state.denied.push(command);
    throw new Error('Unexpected synthetic stats provider spend IPC');
  };
}

module.exports = { verifyStatsProviderSpend };
