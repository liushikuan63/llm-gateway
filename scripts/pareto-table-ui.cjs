'use strict';
// Focused production-dist browser probe. All IPC data are synthetic and read-only.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TITLE = '质量 × 速度 × 价格';
const ORIGIN = 'https://llmgw-fixture.invalid';
const NOTE = '合成参考单价：保留 USD，不换算币种。';
const LABELS = {
  first: 'owned-provider-A/' + 'a'.repeat(142) + ':model-A',
  second: 'owned-provider-B/' + 'b'.repeat(146) + ':model-B',
  dominated: 'owned-provider-D/' + 'd'.repeat(150) + ':model-D',
  zero: 'owned-explicit-zero', missing: 'owned-unknown-values',
};
const SCENES = [390, 1440].flatMap(width => ['light', 'dark'].flatMap(theme =>
  [false, true].map(empty => ({ width, height: 950, theme, empty }))));

async function verifyParetoTable(browser, baseUrl, output, errors, fixture) {
  assert(!process.env.LLMGW_UI_NATIVE, 'Pareto probe must not enter a native path');
  assert.equal(process.env.LLMGW_UI_ASSETS, 'dist', 'Pareto probe requires production dist');
  assert.equal(new URL(baseUrl).href, ORIGIN + '/', 'Pareto probe requires the isolated virtual origin');
  assert.equal(typeof fixture, 'function', 'the existing synthetic IPC fixture is required');
  fs.mkdirSync(output, { recursive: true });
  assert(!fs.existsSync(path.join(output, 'pareto-table-proof.json')), 'preserve prior Pareto proof');
  const errorStart = errors.length;
  const proof = { scope: 'production dist + synthetic readonly IPC only', assetMode: 'dist', origin: ORIGIN,
    browserExecuted: true, nativeAcceptance: false, realServiceAcceptance: false,
    contexts: [], failures: [] };

  for (const spec of SCENES) {
    const label = `${spec.width}-${spec.theme}-${spec.empty ? 'empty' : 'populated'}`;
    const scene = { ...spec, label, checks: [], screenshots: [], foreign: [], errors: [],
      bootstrapErrors: [], stages: {}, pageCount: 0, closed: false };
    proof.contexts.push(scene);
    const check = (name, pass, detail = undefined) => {
      scene.checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) });
      if (!pass) proof.failures.push(`${label}: ${name}`);
    };
    let context, page, section, owner;
    const recordError = (kind, message, url = null) => {
      scene.errors.push({ kind, message, url });
      errors.push(`${label}: ${kind}: ${message}`);
    };
    async function shot(name, locator = page) {
      const file = path.join(output, `pareto-table-${label}-${name}.png`);
      assert(!fs.existsSync(file), 'preserve prior screenshot: ' + file);
      const png = await locator.screenshot({ path: file, animations: 'disabled' });
      scene.screenshots.push({ path: file, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex') });
    }
    try {
      context = await browser.newContext({ viewport: { width: spec.width, height: spec.height },
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      // Observe the whole context before newPage, including early script failures.
      context.on('weberror', event => recordError('weberror', event.error().message, event.page()?.url() ?? null));
      context.on('console', message => {
        if (message.type() === 'error') recordError('console', message.text(), message.page()?.url() ?? null);
      });
      context.on('page', current => {
        scene.pageCount++;
        current.on('download', download => { scene.foreign.push({ kind: 'download' }); void download.cancel(); });
        current.on('dialog', dialog => { scene.foreign.push({ kind: 'dialog' }); void dialog.dismiss(); });
        if (scene.pageCount > 1) { scene.foreign.push({ kind: 'extra-page' }); void current.close(); }
      });
      await context.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).origin !== ORIGIN || request.method() !== 'GET') {
          scene.foreign.push({ kind: 'request', method: request.method(), url: request.url() });
          await route.abort();
          return;
        }
        if (request.resourceType() === 'script') {
          // addInitScript does not await async fixture completion. Do not expose
          // executable production assets until the readonly wrapper is installed.
          try {
            const frame = request.frame();
            await frame.waitForFunction(() => ['ready', 'failed'].includes(window.__paretoBootstrap?.phase),
              null, { timeout: 7000 });
            const state = await frame.evaluate(() => window.__paretoBootstrap);
            assert.equal(state.phase, 'ready', state.error || 'synthetic bootstrap failed');
          } catch (error) {
            scene.bootstrapErrors.push(String(error.message));
            await route.abort();
            return;
          }
        }
        await route.fallback(); // existing ui-smoke handler serves the frozen dist bytes
      });
      await context.routeWebSocket('**/*', async socket => {
        scene.foreign.push({ kind: 'websocket' });
        await socket.close();
      });
      await context.addInitScript({ content: makeInitScript(fixture, { ...spec, title: TITLE,
        note: NOTE, labels: LABELS }) });
      page = await context.newPage();
      page.setDefaultTimeout(7000);
      await page.goto(baseUrl);
      await page.waitForFunction(() => window.__paretoBootstrap?.phase === 'ready');
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '能力与取舍', exact: true }).click();
      const heading = page.getByRole('heading', { name: TITLE, exact: true });
      section = heading.locator('xpath=ancestor::section[1]');
      await heading.waitFor();
      assert.equal(await section.count(), 1, 'one existing Pareto section must be rendered');
      const note = section.getByRole('note');
      const previous = page.getByRole('button', { name: '重新解释', exact: true });
      const next = page.locator('summary').filter({ hasText: /^1 个模型各维度仅有单条来源记录$/ });
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some(node =>
        node.textContent.trim() === '重新解释' && !node.disabled));
      await next.waitFor();
      check('requested theme is actually applied', await page.locator('html').getAttribute('data-theme') === spec.theme);
      check('currency note is preserved', await note.innerText() === NOTE);
      const table = section.getByRole('table');
      const region = section.getByRole('region', { name: TITLE, exact: true });

      if (spec.empty) {
        await section.getByText('还没有启用中的模型可供比较。', { exact: true }).waitFor();
        check('successful empty read has no table or named scroll region', await table.count() === 0 && await region.count() === 0);
        check('empty Pareto adds no sequential focus target', await section.evaluate(node =>
          [node, ...node.querySelectorAll('*')].every(item => item.tabIndex < 0 || item.matches(':disabled') || item.getClientRects().length === 0)));
        await previous.focus(); // establish a real neighboring control, never focus the tested owner directly
        await page.keyboard.press('Tab');
        check('empty forward Tab goes directly to the following real summary', await next.evaluate(node => node === document.activeElement));
        await page.keyboard.press('Shift+Tab');
        check('empty reverse Tab returns directly to the previous real button', await previous.evaluate(node => node === document.activeElement));
        await alignVertically(heading);
        await shot('empty');
      } else {
        await table.getByRole('cell', { name: LABELS.first, exact: true }).waitFor();
        scene.rows = await table.locator('tbody tr').evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.textContent.trim())));
        semanticChecks(scene.rows, check);
        check('old TPS boundary explanation is preserved', /不等于供应商纯生成速率/.test(await section.innerText()) &&
          /不是滚动24小时/.test(await section.innerText()));
        const count = await region.count();
        check('one region named by the comparison title owns the table', count === 1 && await region.evaluate(node =>
          node.tabIndex === 0 && Boolean(node.querySelector('table'))));
        check('title and currency note remain outside the table region', count === 1 && await region.evaluate((node, title) =>
          ![...node.querySelectorAll('h1,h2,h3,h4,h5,h6')].some(item => item.textContent.trim() === title) &&
          !node.querySelector('[role="note"]'), TITLE));
        // Inspect the old real scroll owner as well, so a missing region does not
        // turn the first red into a mere locator timeout.
        owner = (await table.evaluateHandle(findScrollOwner)).asElement();
        assert(owner, 'the rendered table needs an inspectable parent');
        scene.unfocusedIndicator = await owner.evaluate(focusAppearance);
        await previous.focus();
        await page.keyboard.press('Tab');
        check('forward Tab reaches the actual table scroll owner', await owner.evaluate(node => node === document.activeElement));
        await alignVertically(heading);
        scene.stages.before = await measureScene(section, heading, note, owner);
        check('keyboard focus is visible', scene.stages.before.owner.focused && scene.stages.before.owner.focusVisible &&
          visibleFocusChange(scene.unfocusedIndicator, scene.stages.before.owner.indicator));
        check('title, note and page are initially visible without outer horizontal overflow',
          scene.stages.before.heading.visible && scene.stages.before.note.visible && outerFits(scene.stages.before, spec.width));
        scene.stages.before.longCells = await longCellMetrics(table, owner);
        check('long identifiers and multiple dominators wrap within readable cells', scene.stages.before.longCells.every(cell =>
          cell.complete && cell.insideCell && cell.insideLocalClip && cell.visibleStyles && cell.lines > 1 &&
          !cell.truncated && cell.cellWidth <= cell.ownerWidth + 1));
        await shot('keyboard-focus');

        const narrow = spec.width === 390;
        check(narrow ? 'narrow table has a local horizontal range' : 'desktop fits all table columns',
          narrow ? scene.stages.before.owner.range > 1 : scene.stages.before.owner.range <= 1);
        const canKey = scene.stages.before.owner.focused;
        if (canKey) {
          if (narrow && scene.stages.before.owner.range > 1) await armScroll(owner, 'key');
          await page.keyboard.press('ArrowRight');
          if (narrow && scene.stages.before.owner.range > 1) {
            await page.waitForFunction(() => window.__ownedPareto.motion.key?.ended, null, { timeout: 3000 }).catch(() => {});
          } else await frames(page);
        }
        scene.stages.afterKey = await measureScene(section, heading, note, owner);
        const keySettled = !narrow || await page.evaluate(() => window.__ownedPareto.motion.key?.ended === true);
        check('ArrowRight changes only the local horizontal position when needed', canKey &&
          (narrow ? keySettled && scene.stages.afterKey.owner.x > scene.stages.before.owner.x :
            Math.abs(scene.stages.afterKey.owner.x - scene.stages.before.owner.x) <= 1) &&
          stableOuter(scene.stages.before, scene.stages.afterKey, spec.width));

        const wheelPoint = await table.locator('thead').evaluate(visiblePoint);
        assert(wheelPoint, 'an unobscured table header must be visible for real wheel input');
        await page.mouse.move(wheelPoint.x, wheelPoint.y);
        scene.stages.beforeWheel = await measureScene(section, heading, note, owner);
        check('wheel baseline is measured after the key movement settles', !canKey || keySettled);
        if (narrow && scene.stages.beforeWheel.owner.range > scene.stages.beforeWheel.owner.x + 1) await armScroll(owner, 'wheel');
        const wheelSequence = await page.evaluate(() => window.__ownedPareto.wheel.length);
        await page.mouse.wheel(Math.max(400, scene.stages.beforeWheel.owner.range + 100), 0);
        await page.waitForFunction(previousSequence => window.__ownedPareto.wheel.slice(previousSequence).some(event =>
          event.trusted && event.x > 0 && event.y === 0 && event.owner), wheelSequence, { timeout: 3000 });
        if (narrow && scene.stages.beforeWheel.owner.range > scene.stages.beforeWheel.owner.x + 1) {
          await page.waitForFunction(() => window.__ownedPareto.motion.wheel?.ended, null, { timeout: 3000 }).catch(() => {});
        }
        // A trusted receipt precedes the default action. Sample only after its
        // scroll events have gone quiet, including all outer scrollers.
        await owner.evaluate(waitForScrollQuiet);
        scene.stages.afterWheel = await measureScene(section, heading, note, owner);
        const wheelSettled = !narrow || await page.evaluate(() => window.__ownedPareto.motion.wheel?.ended === true);
        check('wheel moves only the table and reaches its far columns',
          (narrow ? wheelSettled && scene.stages.afterWheel.owner.x > scene.stages.beforeWheel.owner.x &&
            scene.stages.afterWheel.owner.range - scene.stages.afterWheel.owner.x <= 1 :
            Math.abs(scene.stages.afterWheel.owner.x - scene.stages.beforeWheel.owner.x) <= 1) &&
          stableOuter(scene.stages.before, scene.stages.afterWheel, spec.width));
        scene.stages.afterWheel.longCells = await longCellMetrics(table, owner);
        check('complete multiple-dominator text is horizontally reachable',
          scene.stages.afterWheel.longCells.find(cell => cell.kind === 'dominators')?.insideOwnerX === true);

        // Tab may legitimately scroll vertically to its next control. These
        // measurements are separate from the completed keyboard/wheel isolation.
        if (await owner.evaluate(node => node === document.activeElement)) {
          await page.keyboard.press('Tab');
          check('forward Tab leaves the owner for the following real summary', await next.evaluate(node => node === document.activeElement));
        } else check('forward Tab leaves the owner for the following real summary', false, 'owner was not reached by the previous Tab');
        await next.focus();
        await page.keyboard.press('Shift+Tab');
        check('reverse Tab reaches the owner from the following real summary', await owner.evaluate(node => node === document.activeElement));
        await page.keyboard.press('Shift+Tab');
        check('reverse Tab leaves the owner for the previous real button', await previous.evaluate(node => node === document.activeElement));
        // Separate reading views may scroll to one cell at a time; do not demand
        // that every row in this long table fits simultaneously in a 950px view.
        const firstCell = table.getByRole('cell', { name: LABELS.first, exact: true });
        const dominatorCell = table.getByRole('cell', { name: `被 ${LABELS.first}、${LABELS.second} 支配`, exact: true });
        await firstCell.scrollIntoViewIfNeeded();
        scene.readingCandidate = await firstCell.evaluate(textGeometry);
        check('long candidate text is actually visible in its reading view', scene.readingCandidate.visible);
        await shot('long-candidate', firstCell);
        await dominatorCell.scrollIntoViewIfNeeded();
        scene.readingDominators = await dominatorCell.evaluate(textGeometry);
        check('multiple-dominator text is actually visible in its reading view', scene.readingDominators.visible);
        await shot('multiple-dominators', dominatorCell);
      }
    } catch (error) {
      scene.error = String(error.stack ?? error);
      proof.failures.push(`${label}: ${error.message}`);
      if (page && !page.isClosed()) await shot('failure').catch(error => { scene.screenshotError = String(error); });
    } finally {
      if (page && !page.isClosed()) {
        scene.ipc = await page.evaluate(() => window.__ownedPareto ? {
          calls: window.__ownedPareto.calls, denied: window.__ownedPareto.denied,
          keys: window.__ownedPareto.keys, wheel: window.__ownedPareto.wheel, motion: window.__ownedPareto.motion,
          bootstrap: window.__paretoBootstrap,
        } : null).catch(error => { recordError('readback', String(error)); return null; });
      }
      check('five capability reads completed through the synthetic wrapper', ['export_capabilities_with_coverage', 'capability_pareto',
        'explain_routing', 'list_providers', 'price_observations'].every(command => scene.ipc?.calls.some(call => call.command === command && call.completed)));
      check('real forward and reverse Tab inputs were observed', Boolean(scene.ipc?.keys.some(event => event.trusted && event.key === 'Tab' && !event.shift)) &&
        Boolean(scene.ipc?.keys.some(event => event.trusted && event.key === 'Tab' && event.shift)));
      if (!spec.empty) {
        check('trusted ArrowRight was delivered to the real owner', Boolean(scene.ipc?.keys.some(event => event.trusted && event.key === 'ArrowRight' && event.owner)));
        check('trusted horizontal wheel was delivered inside the table', Boolean(scene.ipc?.wheel.some(event => event.trusted && event.x > 0 && event.y === 0 && event.owner)));
      }
      check('no write or unknown IPC was delegated', scene.ipc?.denied.length === 0);
      if (context) {
        try { await context.close(); scene.closed = true; }
        catch (error) { recordError('context-close', String(error)); }
      }
      check('no foreign request, extra page, dialog, download or bootstrap error', scene.foreign.length === 0 &&
        scene.pageCount === 1 && scene.bootstrapErrors.length === 0 && scene.ipc?.bootstrap.phase === 'ready');
      check('no early or later context errors and context closed', scene.errors.length === 0 && scene.closed);
    }
  }
  proof.pageErrors = errors.slice(errorStart);
  proof.passed = proof.failures.length === 0 && proof.pageErrors.length === 0 && proof.contexts.length === SCENES.length &&
    proof.contexts.every(scene => scene.closed);
  fs.writeFileSync(path.join(output, 'pareto-table-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  assert(proof.passed, 'Pareto table: ' + [...proof.failures, ...proof.pageErrors].join('; '));
  return proof;
}

function semanticChecks(rows, check) {
  const byLabel = new Map(rows.map(cells => [cells[0], cells]));
  const a = byLabel.get(LABELS.first), b = byLabel.get(LABELS.second), d = byLabel.get(LABELS.dominated);
  const zero = byLabel.get(LABELS.zero), missing = byLabel.get(LABELS.missing);
  check('all five rows preserve their exact candidate identifiers', rows.length === 5 && Object.values(LABELS).every(label => byLabel.has(label)));
  check('known quality speed and price values remain unchanged', a?.[1] === '0.95' && a?.[2].startsWith('120.0 tok/s') &&
    a?.[3] === '1.5 usd' && b?.[1] === '0.90' && b?.[3] === '12 usd' && d?.[1] === '0.30' && d?.[3] === '20 usd');
  check('both long dominators remain complete and ordered', d?.[4] === `被 ${LABELS.first}、${LABELS.second} 支配`);
  check('frontier labels stay attached to their original rows', [a, b, zero, missing].every(row => row?.[4] === '前沿'));
  check('explicit measured zero is not converted to unknown', zero?.[1] === '0.00' && zero?.[2].startsWith('0.0 tok/s') && zero?.[3] === '0 usd');
  check('missing metrics and prices remain unknown', missing?.[1] === '数据不足' && missing?.[2].startsWith('数据不足') &&
    missing?.[3] === '无价格' && !missing?.[2].includes('0.0 tok/s'));
  check('reported TPS metadata and legacy unknown metadata remain separate', a?.[2].includes('参考当前') &&
    a?.[2].includes('代次累计5') && b?.[2].includes('时效信息未知'));
}

function findScrollOwner(table) {
  const section = table.closest('section');
  const named = table.closest('[role="region"]');
  if (named && section?.contains(named)) return named;
  for (let node = table.parentElement; node && section?.contains(node); node = node.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1) return node;
  }
  return table.parentElement;
}

async function armScroll(owner, name) {
  await owner.evaluate((node, key) => {
    const record = window.__ownedPareto.motion[key] = { ended: false, before: node.scrollLeft };
    node.addEventListener('scrollend', () => { record.ended = true; record.after = node.scrollLeft; }, { once: true });
  }, name);
}

async function frames(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function waitForScrollQuiet(owner) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let changed = started, previous, stableFrames = 0;
    const onScroll = () => { changed = performance.now(); stableFrames = 0; };
    document.addEventListener('scroll', onScroll, true);
    const finish = error => { document.removeEventListener('scroll', onScroll, true); error ? reject(error) : resolve(); };
    const tick = () => {
      const positions = [window.scrollX, window.scrollY];
      for (let node = owner; node; node = node.parentElement) positions.push(node.scrollLeft, node.scrollTop);
      const current = JSON.stringify(positions), now = performance.now();
      if (current === previous) stableFrames++; else { previous = current; changed = now; stableFrames = 0; }
      if (stableFrames >= 4 && now - changed >= 160) return finish();
      if (now - started > 3000) return finish(new Error('wheel positions did not become stable after the trusted event'));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function focusAppearance(node) {
  const css = getComputedStyle(node);
  return { outlineStyle: css.outlineStyle, outlineWidth: css.outlineWidth, outlineColor: css.outlineColor,
    shadow: css.boxShadow, borders: ['Top', 'Right', 'Bottom', 'Left'].map(side => ({
      style: css['border' + side + 'Style'], width: css['border' + side + 'Width'], color: css['border' + side + 'Color'],
    })) };
}

function visibleFocusChange(before, after) {
  const transparent = value => value === 'transparent' || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)/.test(value) ||
    /\/\s*0(?:\.0+)?%?\s*\)/.test(value);
  const opaque = value => value && !transparent(value);
  const outlineChanged = ['outlineStyle', 'outlineWidth', 'outlineColor'].some(key => before[key] !== after[key]);
  const outline = outlineChanged && after.outlineStyle !== 'none' && Number.parseFloat(after.outlineWidth) > 0 && opaque(after.outlineColor);
  const shadowColors = after.shadow.match(/rgba?\([^)]*\)|#[0-9a-f]+|color\([^)]*\)/gi) ?? [];
  const changedShadow = after.shadow !== before.shadow && after.shadow !== 'none' &&
    shadowColors.some(opaque);
  const changedBorder = after.borders.some((border, index) => JSON.stringify(border) !== JSON.stringify(before.borders[index]) &&
    border.style !== 'none' && Number.parseFloat(border.width) > 0 && opaque(border.color));
  return outline || changedShadow || changedBorder;
}

async function alignVertically(heading) {
  await heading.evaluate(node => {
    let scroller = node.parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 && /^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY))) {
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.body || scroller === document.documentElement) {
      window.scrollBy({ top: node.getBoundingClientRect().top - 18, behavior: 'instant' });
    } else {
      const bounds = scroller.getBoundingClientRect();
      scroller.scrollBy({ top: node.getBoundingClientRect().top - Math.max(0, bounds.top + scroller.clientTop) - 18, behavior: 'instant' });
    }
  });
}

async function measureScene(section, heading, note, owner) {
  return { ...await section.evaluate(node => {
    const rect = item => { const box = item.getBoundingClientRect(); return { left: box.left, top: box.top, right: box.right, bottom: box.bottom }; };
    const ancestors = [];
    for (let parent = node; parent; parent = parent.parentElement) ancestors.push({ tag: parent.tagName, id: parent.id,
      x: parent.scrollLeft, y: parent.scrollTop, box: rect(parent) });
    return { section: rect(node), ancestors, pageWidth: document.documentElement.scrollWidth,
      pageX: window.scrollX, pageY: window.scrollY, rootX: document.scrollingElement.scrollLeft };
  }), heading: await heading.evaluate(textGeometry), note: await note.evaluate(textGeometry),
  owner: await owner.evaluate(node => {
    const box = node.getBoundingClientRect();
    return { x: node.scrollLeft, y: node.scrollTop, range: node.scrollWidth - node.clientWidth,
      left: box.left, top: box.top, width: node.clientWidth, focused: node === document.activeElement,
      focusVisible: node.matches(':focus-visible') };
  }).then(async value => ({ ...value, indicator: await owner.evaluate(focusAppearance) })) };
}

function textGeometry(node) {
  const bounds = node.getBoundingClientRect();
  const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const root = document.documentElement, body = document.body;
  const rs = getComputedStyle(root), bs = getComputedStyle(body);
  const bodyPropagates = document.compatMode === 'CSS1Compat' && root.tagName === 'HTML' && body.parentElement === root &&
    rs.overflowX === 'visible' && rs.overflowY === 'visible' && bs.display !== 'none' && rs.contain === 'none' && bs.contain === 'none';
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (parent === root || (parent === body && bodyPropagates)) continue;
    const css = getComputedStyle(parent), box = parent.getBoundingClientRect();
    if (/^(auto|scroll|hidden|clip)$/.test(css.overflowX)) {
      clip.left = Math.max(clip.left, box.left + parent.clientLeft);
      clip.right = Math.min(clip.right, box.left + parent.clientLeft + parent.clientWidth);
    }
    if (/^(auto|scroll|hidden|clip)$/.test(css.overflowY)) {
      clip.top = Math.max(clip.top, box.top + parent.clientTop);
      clip.bottom = Math.min(clip.bottom, box.top + parent.clientTop + parent.clientHeight);
    }
  }
  const range = document.createRange(); range.selectNodeContents(node);
  const rects = [...range.getClientRects()].filter(box => box.width > 0 && box.height > 0).map(box =>
    ({ left: box.left, right: box.right, top: box.top, bottom: box.bottom }));
  const contained = rects.length > 0 && rects.every(box => box.left >= clip.left - 1 && box.right <= clip.right + 1 &&
    box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1);
  const unobscured = contained && rects.every(box => [0.15, 0.5, 0.85].every(x => {
    const hit = document.elementFromPoint(box.left + (box.right - box.left) * x, (box.top + box.bottom) / 2);
    return hit === node || node.contains(hit);
  }));
  const css = getComputedStyle(node);
  return { box: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }, rects, clip,
    contained, unobscured, visible: contained && unobscured && css.visibility === 'visible' && Number(css.opacity) > 0 };
}

function outerFits(value, width) {
  return value.pageWidth <= width + 1 && Math.abs(value.pageX) <= 1 && Math.abs(value.rootX) <= 1 &&
    value.ancestors.every(row => Math.abs(row.x) <= 1);
}

function stableOuter(before, after, width) {
  const near = (a, b) => Math.abs(a - b) <= 1;
  return outerFits(after, width) && before.heading.visible && after.heading.visible && before.note.visible && after.note.visible &&
    ['left', 'right', 'top', 'bottom'].every(key => near(before.heading.box[key], after.heading.box[key]) &&
      near(before.note.box[key], after.note.box[key])) && near(before.owner.left, after.owner.left) &&
    near(before.owner.top, after.owner.top) && near(before.owner.y, after.owner.y) && near(before.pageY, after.pageY) &&
    before.ancestors.length === after.ancestors.length && before.ancestors.every((row, i) =>
      row.tag === after.ancestors[i].tag && row.id === after.ancestors[i].id &&
      near(row.x, after.ancestors[i].x) && near(row.y, after.ancestors[i].y));
}

function visiblePoint(thead) {
  for (const cell of thead.querySelectorAll('th')) {
    const box = cell.getBoundingClientRect();
    const left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
    const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
    if (right - left < 8 || bottom - top < 8) continue;
    for (const fraction of [0.5, 0.2, 0.8]) {
      const x = left + (right - left) * fraction, y = (top + bottom) / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit === cell || cell.contains(hit)) return { x, y };
    }
  }
  return null;
}

async function longCellMetrics(table, owner) {
  const bounds = await owner.evaluate(node => { const box = node.getBoundingClientRect();
    return { left: box.left + node.clientLeft, right: box.left + node.clientLeft + node.clientWidth, width: node.clientWidth }; });
  const specs = Object.values(LABELS).slice(0, 3).map(text => ({ kind: 'candidate', text }));
  specs.push({ kind: 'dominators', text: `被 ${LABELS.first}、${LABELS.second} 支配` });
  const result = [];
  for (const spec of specs) {
    result.push(await table.getByRole('cell', { name: spec.text, exact: true }).evaluate((cell, { spec, bounds }) => {
      const box = cell.getBoundingClientRect(), rects = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let truncated = false, visibleStyles = true, insideLocalClip = true, text;
      while ((text = walker.nextNode())) {
        if (!text.textContent.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(text);
        const fragments = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
        rects.push(...fragments);
        const clip = { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
        for (let node = text.parentElement; node && cell.contains(node); node = node.parentElement) {
          const css = getComputedStyle(node);
          truncated ||= css.textOverflow === 'ellipsis' || Number.parseInt(css.webkitLineClamp, 10) > 0;
          visibleStyles &&= css.display !== 'none' && css.visibility === 'visible' && Number(css.opacity) > 0;
          const parentBox = node.getBoundingClientRect();
          if (/^(auto|scroll|hidden|clip)$/.test(css.overflowX)) {
            clip.left = Math.max(clip.left, parentBox.left + node.clientLeft);
            clip.right = Math.min(clip.right, parentBox.left + node.clientLeft + node.clientWidth);
          }
          if (/^(auto|scroll|hidden|clip)$/.test(css.overflowY)) {
            clip.top = Math.max(clip.top, parentBox.top + node.clientTop);
            clip.bottom = Math.min(clip.bottom, parentBox.top + node.clientTop + node.clientHeight);
          }
        }
        insideLocalClip &&= fragments.length > 0 && fragments.every(rect => rect.left >= clip.left - 1 && rect.right <= clip.right + 1 &&
          rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1);
      }
      return { kind: spec.kind, text: cell.textContent.trim(), complete: cell.textContent.trim() === spec.text,
        lines: new Set(rects.map(rect => Math.round(rect.top))).size, cellWidth: box.width, ownerWidth: bounds.width,
        truncated, visibleStyles, insideLocalClip,
        insideCell: rects.length > 0 && rects.every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1 &&
          rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1),
        insideOwnerX: rects.length > 0 && rects.every(rect => rect.left >= Math.max(0, bounds.left) - 1 &&
          rect.right <= Math.min(innerWidth, bounds.right) + 1) };
    }, { spec, bounds }));
  }
  return result;
}

function makeInitScript(fixture, data) {
  return 'window.__paretoBootstrap={phase:"starting",steps:["fixture:start"]};' +
    'window.__paretoReady=(async()=>{await (' + fixture.toString() + ')();' +
    'window.__paretoBootstrap.steps.push("fixture:complete");(' + install.toString() + ')(' + JSON.stringify(data) + ');' +
    'window.__paretoBootstrap.steps.push("readonly:installed");window.__paretoBootstrap.phase="ready";})().catch(error=>{' +
    'window.__paretoBootstrap.phase="failed";window.__paretoBootstrap.error=String(error.stack??error);});';
}

function install({ theme, empty, title, note, labels }) {
  localStorage.setItem('llm-gateway-onboarding-v1', 'skipped');
  localStorage.setItem('llm-gateway-theme', theme);
  localStorage.setItem('llm-gateway-navigation', 'providers');
  // Remove unrelated explanation details so the existing explain button and
  // real single-source summary are deterministic sequential keyboard neighbors.
  window.__fixtureExplain = [];
  window.__fixtureCapabilities = { 'owned-short/fixture': { values: {
    coding: { manual: { value: 0.6, source: 'manual', observed_at: null, sample_count: null } },
  } } };
  const points = [
    { id: 'owned/a', label: labels.first, quality: 0.95, speed: 120, unit_price: 1.5, currency: 'usd',
      speed_reference: { schema_version: 1, state: 'current', max_idle_seconds: 86400, age_seconds: 30, cohort_sample_count: 5 } },
    { id: 'owned/b', label: labels.second, quality: 0.9, speed: 200, unit_price: 12, currency: 'usd' },
    { id: 'owned/d', label: labels.dominated, quality: 0.3, speed: 2, unit_price: 20, currency: 'usd' },
    { id: 'owned/zero', label: labels.zero, quality: 0, speed: 0, unit_price: 0, currency: 'usd' },
    { id: 'owned/missing', label: labels.missing, quality: null, speed: null, unit_price: null, currency: null },
  ];
  window.__fixturePareto = { points: empty ? [] : points, front: empty ? [] : ['owned/a', 'owned/b', 'owned/zero', 'owned/missing'],
    dominated_by: empty ? {} : { 'owned/d': ['owned/a', 'owned/b'] }, currency_note: note };
  const state = window.__ownedPareto = { calls: [], denied: [], keys: [], wheel: [], motion: {} };
  const owner = () => {
    const heading = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(node => node.textContent.trim() === title);
    const section = heading?.closest('section'), table = section?.querySelector('table');
    if (!table) return null;
    const named = table.closest('[role="region"]');
    if (named && section.contains(named)) return named;
    for (let node = table.parentElement; node && section.contains(node); node = node.parentElement) {
      if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1) return node;
    }
    return table.parentElement;
  };
  document.addEventListener('keydown', event => {
    const current = owner();
    state.keys.push({ key: event.key, shift: event.shiftKey, trusted: event.isTrusted,
      owner: Boolean(current && event.target === current) });
  }, { capture: true, passive: true });
  document.addEventListener('wheel', event => {
    const current = owner();
    state.wheel.push({ x: event.deltaX, y: event.deltaY, trusted: event.isTrusted,
      owner: Boolean(current && event.composedPath().includes(current)) });
  }, { capture: true, passive: true });
  const reads = new Set([
    'get_boot_state', 'get_config', 'get_proxy_control_status', 'get_current_client_usage_job', 'list_desktop_chat_receipts',
    'list_providers', 'list_agent_runtimes', 'list_agent_adapters', 'catalog_maintenance_status', 'catalog_inventory', 'pricing_status',
    'export_capabilities_with_coverage', 'capability_pareto', 'explain_routing', 'price_observations',
    'plugin:event|listen', 'plugin:event|unlisten', 'plugin:window|is_maximized', 'plugin:window|is_fullscreen',
    'plugin:window|theme', 'plugin:window|inner_size', 'plugin:window|scale_factor',
  ]);
  const original = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    const call = { command, completed: false };
    state.calls.push(call);
    if (!reads.has(command)) { state.denied.push(command); throw new Error('Unexpected readonly Pareto fixture IPC: ' + command); }
    const result = await original(command, args);
    call.completed = true;
    return result;
  };
}

module.exports = { verifyParetoTable };
