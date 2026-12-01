'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const title = 'Token 计数校准';
const longProvider = 'provider-with-a-long-calibration-identifier';
const longModel = 'qwen-local-with-a-long-model-identifier';

async function verifyStatsCalibration(browser, baseUrl, output, errors, fixture) {
  assert.equal(process.env.LLMGW_UI_ASSETS, 'dist', 'stats calibration requires built assets');
  assert.equal(new URL(baseUrl).href, 'https://llmgw-fixture.invalid/', 'stats calibration requires the isolated asset origin');
  fs.mkdirSync(output, { recursive: true });
  const proof = { asset_mode: 'dist', contexts: [], failures: [] };

  for (const { width, theme } of [{ width: 390, theme: 'light' }, { width: 1440, theme: 'dark' }]) {
    const label = `${width}-${theme}`;
    const scene = { label, checks: [], screenshots: [], foreign: [], errors: [], closed: false };
    proof.contexts.push(scene);
    const check = (name, pass) => {
      scene.checks.push({ name, pass: Boolean(pass) });
      if (!pass) proof.failures.push(`${label}: ${name}`);
    };
    const context = await browser.newContext({
      viewport: { width, height: 950 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    let page;
    try {
      // Register before newPage so initialization errors cannot escape observation.
      context.on('weberror', event => {
        const error = { url: event.page()?.url() ?? null, message: event.error().message };
        scene.errors.push(error);
        errors.push(`${label}: ${error.url}: ${error.message}`);
      });
      context.on('console', message => {
        if (message.type() !== 'error') return;
        const error = { url: message.page()?.url() ?? null, message: message.text() };
        scene.errors.push(error);
        errors.push(`${label}: ${error.url}: ${error.message}`);
      });
      await context.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).origin === 'https://llmgw-fixture.invalid' && request.method() === 'GET') {
          await route.fallback();
          return;
        }
        scene.foreign.push({ method: request.method(), url: request.url() });
        await route.abort();
      });
      await context.routeWebSocket('**/*', async socket => {
        scene.foreign.push({ kind: 'websocket' });
        await socket.close();
      });
      await context.addInitScript(fixture);
      await context.addInitScript({ content: `if (location.origin === 'https://llmgw-fixture.invalid') window.localStorage.setItem('llm-gateway-theme', ${JSON.stringify(theme)});` });
      page = await context.newPage();
      page.setDefaultTimeout(7000);
      page.on('dialog', dialog => dialog.accept());
      await page.goto(baseUrl);
      await page.getByRole('heading', { name: 'OpenRouter', exact: true }).waitFor();
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '用量与审计', exact: true }).click();

      const heading = page.getByText(title, { exact: true });
      const card = page.locator('.card').filter({ has: heading });
      const region = card.locator('.calibration-table-scroll');
      await heading.waitFor();
      await page.waitForFunction(() => document.querySelector('.calibration-table tbody tr'));
      check('theme is applied', await page.locator('html').getAttribute('data-theme') === theme);
      check('long provider and model remain complete',
        (await card.innerText()).includes(longProvider) && (await card.innerText()).includes(longModel));
      check('rows are present', await region.locator('tbody tr').count() === 2);
      check('region is named and keyboard focusable',
        await region.getAttribute('role') === 'region' &&
        await region.getAttribute('aria-labelledby') === 'calibration-title' &&
        await region.getAttribute('tabindex') === '0');
      check('title labels the region', await heading.getAttribute('id') === 'calibration-title');
      check('page fits viewport before scrolling', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      const tableState = await region.evaluate(node => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        scrollLeft: node.scrollLeft,
        providerOverflowWrap: getComputedStyle(node.querySelector('tbody td')).overflowWrap,
      }));
      if (width === 390) {
        check('narrow table exposes local horizontal range', tableState.scrollWidth > tableState.clientWidth);
        await region.focus();
        check('region receives focus', await region.evaluate(node => document.activeElement === node));
        const beforeKey = await region.evaluate(node => node.scrollLeft);
        await region.press('ArrowRight');
        await page.waitForFunction(before => {
          const current = document.querySelector('.calibration-table-scroll');
          return current && document.activeElement === current && current.scrollLeft > before;
        }, beforeKey, { timeout: 7000 });
        const afterKey = await region.evaluate(node => node.scrollLeft);
        check('ArrowRight scrolls the focused region', afterKey > beforeKey);
      } else {
        check('desktop table fits without horizontal scrolling', tableState.scrollWidth <= tableState.clientWidth);
      }
      check('long identifiers can wrap', tableState.providerOverflowWrap === 'anywhere');
      const reset = card.getByRole('button', { name: '重置校准', exact: true });
      await card.scrollIntoViewIfNeeded();
      await reset.focus();
      await reset.press('Tab');
      const screenshotState = await region.evaluate(node => {
        const style = getComputedStyle(node);
        return {
          focused: document.activeElement === node,
          focusVisible: node.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          scrollLeft: node.scrollLeft,
        };
      });
      scene.screenshotState = screenshotState;
      check('Tab reaches the calibration scroll region', screenshotState.focused);
      check('keyboard focus has a visible outline', screenshotState.focusVisible &&
        screenshotState.outlineStyle !== 'none' && Number.parseFloat(screenshotState.outlineWidth) > 0);
      await card.screenshot({ path: path.join(output, `stats-calibration-${label}.png`) });
      scene.screenshots.push(`stats-calibration-${label}.png`);

      await reset.click();
      await page.getByText('还没有可用于校准的样本。', { exact: false }).waitFor();
      check('reset clears rows and disables reset', await region.count() === 0 && await reset.isDisabled());
      check('reset calls the fixture IPC', await page.evaluate(() => window.__fixtureCalibrationsCleared === true));
    } catch (error) {
      scene.error = String(error.stack ?? error);
      proof.failures.push(`${label}: ${error.message}`);
      if (page) await page.screenshot({ path: path.join(output, `stats-calibration-${label}-failure.png`), fullPage: true }).catch(() => {});
    } finally {
      scene.calls = page ? await page.evaluate(() => window.__fixtureCalls ?? []).catch(() => []) : [];
      check('calibration IPC read ran', scene.calls.includes('list_token_calibrations'));
      check('no foreign requests or console errors', scene.foreign.length === 0 && scene.errors.length === 0);
      await context.close();
      scene.closed = true;
    }
  }

  proof.passed = proof.failures.length === 0 && errors.length === 0 && proof.contexts.every(scene => scene.closed);
  fs.writeFileSync(path.join(output, 'stats-calibration-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  assert(proof.passed, 'stats calibration: ' + [...proof.failures, ...errors].join('; '));
  return proof;
}

module.exports = { verifyStatsCalibration };
