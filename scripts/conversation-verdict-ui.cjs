'use strict';

// Isolated browser acceptance for the R164 conversation verdict.
// The caller supplies ui-smoke.cjs's existing deterministic Tauri fixture.
// Modes: LLMGW_CONVERSATION_VERDICT_PHASE=first-red | review-red | green.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ORIGIN = 'https://llmgw-fixture.invalid';
const TASK_A = { session_id: 'owned-verdict-alpha', group_id: 'a'.repeat(64) };
const TASK_B = { session_id: 'owned-verdict-beta', group_id: 'b'.repeat(64) };
const MEMBERSHIP_A = 'c'.repeat(64);
const MEMBERSHIP_B = 'd'.repeat(64);
const DEADLINE_MS = 30_000;

function installConversationVerdictFixture() {
  // This function is serialized into the browser init script, so keep every
  // fixture constant it needs inside its own body.
  const TASK_A = { session_id: 'owned-verdict-alpha', group_id: 'a'.repeat(64) };
  const TASK_B = { session_id: 'owned-verdict-beta', group_id: 'b'.repeat(64) };
  const MEMBERSHIP_A = 'c'.repeat(64);
  const MEMBERSHIP_B = 'd'.repeat(64);
  const originalInvoke = window.__TAURI_INTERNALS__.invoke;
  const tasks = [TASK_A, TASK_B];
  const membership = task => task.group_id === TASK_A.group_id ? MEMBERSHIP_A : MEMBERSHIP_B;
  const requestId = task => task.group_id === TASK_A.group_id ? 241 : 242;
  const count = {
    requests: 1, annotated: 0, class_confirmed: 0, met_need: 0,
    did_not_meet_need: 0, unsure: 0, missing_outcome: 1,
    feedback_unavailable: 0, http_2xx: 1, cancelled: 0, errors: 0,
    status_other_unknown: 0,
  };
  const state = window.__ownedConversationVerdict = {
    ipc: [], summaries: [], details: [], reads: [], writes: [], forbidden: [],
    delayedReads: [], contradictorySaves: [], contradictNextSave: false,
    verdicts: Object.create(null), failSummary: false, forceConflict: false,
    changedMembership: false, nextHold: null, holds: Object.create(null), released: [],
    writeInFlight: false,
  };
  for (const task of tasks) state.verdicts[task.group_id] = {
    task, revision: 0, outcome: null, source: null, recorded_at_ms: null,
    membership: membership(task), evaluated_membership: null, through_request_id: requestId(task),
    state: 'unreviewed',
  };
  const clone = value => JSON.parse(JSON.stringify(value));
  const exactShape = (value, keys) => Boolean(value && typeof value === 'object'
    && Object.keys(value).sort().join(',') === keys);
  const knownTask = task => exactShape(task, 'group_id,session_id')
    && tasks.some(known => task.group_id === known.group_id && task.session_id === known.session_id);
  const resultFor = task => {
    const row = state.verdicts[task.group_id];
    const currentMembership = state.changedMembership ? 'e'.repeat(64) : row.membership;
    const verdictState = row.revision === 0 ? 'unreviewed'
      : currentMembership !== row.evaluated_membership ? 'continued'
        : row.outcome === null ? 'unreviewed' : 'reviewed';
    return { ...row, task: clone(task), membership: currentMembership, state: verdictState };
  };
  const hold = (kind, command, args) => {
    if (state.nextHold !== kind) return null;
    state.nextHold = null;
    return new Promise((resolve, reject) => {
      state.holds[kind] = { command, args: clone(args), resolve, reject };
    }).finally(() => { state.released.push(kind); });
  };
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    state.ipc.push(command);
    if (command === 'get_conversation_feedback') {
      state.summaries.push(clone(args));
      if (state.failSummary) throw 'task_storage_failed';
      const provider = args.filter?.provider ?? null;
      const selected = provider ? [TASK_A] : tasks;
      const rows = selected.map(task => ({
        task: clone(task), profile_id: 'cn-web-raw-v1', region: 'cn',
        caller_scope: 'local_key', matching_requests: 1,
        first_ts: 1792900241, last_ts: 1792900241, last_request_id: requestId(task),
        counts: clone(count),
      }));
      return {
        observed_at_unix_ms: 1792900241000, matched_requests: rows.length,
        grouped_matching_requests: rows.length, ungrouped_matching_requests: 0,
        ungrouped_reasons: {}, total_tasks: rows.length, total_stored_requests_in_tasks: rows.length,
        offset: args.page?.offset ?? 0, limit: args.page?.limit ?? 50,
        has_more: false, tasks: rows,
      };
    }
    if (command === 'get_conversation_requests') {
      state.details.push(clone(args));
      const { task } = args;
      return {
        task: clone(task), total_requests: 1, has_more: false, next_cursor: null,
        rows: [{
          id: requestId(task), ts: 1792900241, status: 200, trace_id: 'f'.repeat(32),
          routed_provider: 'owned-fixture-provider', routed_model: task.session_id,
          confirmed_class: null, outcome: null, feedback_revision: null,
          feedback_unavailable: false, matches_filter: true,
        }],
      };
    }
    if (command === 'get_conversation_verdict') {
      if (!exactShape(args, 'task') || !knownTask(args.task)) {
        state.forbidden.push({ command, reason: 'invalid-or-extra-read-arguments' });
        throw new Error('Unexpected verdict read wire shape');
      }
      const call = state.reads.push(clone(args));
      // Freeze at read time to distinguish an expired result from a fresh read.
      const snapshot = resultFor(args.task);
      const waiting = hold('read', command, args);
      if (waiting) {
        await waiting;
        state.delayedReads.push({ call, ...snapshot });
      }
      return snapshot;
    }
    if (command === 'set_conversation_verdict') {
      const input = args?.input;
      if (!exactShape(args, 'input') || !exactShape(input, 'expected_revision,membership,outcome,task')
          || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0
          || ![null, 'met_need', 'did_not_meet_need', 'unsure'].includes(input.outcome)
          || !knownTask(input.task) || !/^[0-9a-f]{64}$/.test(input.membership)) {
        state.forbidden.push({ command, reason: 'invalid-or-extra-write-arguments' });
        throw new Error('Unexpected verdict write wire shape');
      }
      state.writes.push(clone(input));
      state.writeInFlight = true;
      try {
        const waiting = hold('write', command, args);
        if (waiting) await waiting;
        if (state.forceConflict) {
          state.forceConflict = false;
          throw 'task_conflict';
        }
        const row = state.verdicts[input.task.group_id];
        const currentMembership = state.changedMembership ? 'e'.repeat(64) : row.membership;
        if (input.expected_revision !== row.revision || input.membership !== currentMembership) throw 'task_conflict';
        if (state.contradictNextSave) {
          state.contradictNextSave = false;
          const reply = {
            ...resultFor(input.task), revision: row.revision + 1, source: 'local_user',
            recorded_at_ms: row.recorded_at_ms + 1, evaluated_membership: currentMembership,
            state: row.outcome === null ? 'unreviewed' : 'reviewed',
          };
          state.contradictorySaves.push({ input: clone(input), reply: clone(reply) });
          return reply; // Valid DTO shape, wrong outcome, no change to stored state.
        }
        row.revision += 1;
        row.membership = currentMembership;
        row.outcome = input.outcome;
        row.source = 'local_user';
        row.recorded_at_ms = 1792900241000 + row.revision;
        row.evaluated_membership = input.membership;
        row.through_request_id = requestId(input.task);
        row.state = input.outcome === null ? 'unreviewed' : 'reviewed';
        return resultFor(input.task);
      } finally { state.writeInFlight = false; }
    }

    const allowed = new Set([
      'get_boot_state', 'get_config', 'get_current_client_usage_job', 'list_desktop_chat_receipts',
      'list_agent_runtimes', 'list_agent_adapters', 'catalog_maintenance_status', 'catalog_inventory',
      'list_providers', 'pricing_status', 'stats_overview_v2', 'query_requests_v2',
      'get_unified_key', 'list_snapshots', 'list_remote_access_keys',
      'get_proxy_control_status', 'get_pet_status',
      'usage_stats_v2', 'list_token_calibrations', 'plugin:event|listen', 'plugin:event|unlisten',
      'plugin:window|is_maximized', 'plugin:window|is_fullscreen', 'plugin:window|theme',
      'plugin:window|inner_size', 'plugin:window|scale_factor',
    ]);
    if (command === 'get_feedback_coverage') return {
      requests: 0, annotated: 0, class_confirmed: 0, met_need: 0, did_not_meet_need: 0,
      unsure: 0, missing_outcome: 0, groups_truncated: false, groups: [],
    };
    if (allowed.has(command)) return originalInvoke(command, args);
    state.forbidden.push({ command, reason: 'unowned-ipc' });
    throw new Error('Unexpected conversation-verdict fixture IPC: ' + command);
  };
}

async function verifyConversationVerdict(browser, baseUrl, output, errors, fixture) {
  assert.equal(process.env.LLMGW_UI_ASSETS, 'dist', 'R164 verdict UI needs compiled assets');
  assert.equal(baseUrl, ORIGIN, 'R164 verdict UI needs the isolated secure virtual origin');
  const phase = process.env.LLMGW_CONVERSATION_VERDICT_PHASE || 'green';
  assert(['first-red', 'review-red', 'green'].includes(phase), 'unsupported conversation verdict phase');
  fs.mkdirSync(output, { recursive: true });
  const receipt = path.join(output, 'conversation-verdict-' + phase + '-proof.json');
  assert(!fs.existsSync(receipt), 'verdict proof already exists: ' + receipt);
  const proof = {
    phase, layer: 'compiled frontend with synthetic in-process IPC; no installed app or real database',
    origin: ORIGIN, checks: [], screenshots: [], external: [], popupOrDownload: [],
    browserErrors: [], ipc: { summary: [], detail: [], reads: [], writes: [], forbidden: [] },
    verdict: 'invalid', passed: false,
  };
  const check = (name, condition) => {
    proof.checks.push({ name, passed: Boolean(condition) });
    if (!condition) throw new Error(name);
  };
  const checkEventually = async (name, predicate) => {
    const condition = await predicate();
    check(name, condition);
  };
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 }, timezoneId: 'UTC', reducedMotion: 'reduce',
    serviceWorkers: 'block', acceptDownloads: false,
  });
  let page;
  const firstError = errors.length;
  try {
    await context.route('**/*', async route => {
      const request = route.request();
      if (new URL(request.url()).origin === ORIGIN && request.method() === 'GET') return route.fallback();
      proof.external.push(request.method() + ' ' + request.url());
      return route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      proof.external.push('WS ' + socket.url());
      socket.close({ code: 1008, reason: 'owned verdict fixture' });
    });
    context.on('page', opened => {
      opened.on('pageerror', error => proof.browserErrors.push(String(error?.message ?? error)));
      opened.on('console', message => {
        if (message.type() === 'error') proof.browserErrors.push(message.text());
      });
      opened.on('download', () => proof.popupOrDownload.push('download'));
      if (page && opened !== page) {
        proof.popupOrDownload.push('popup');
        void opened.close().catch(() => {});
      }
    });
    await context.addInitScript(
      'if (location.origin === ' + JSON.stringify(ORIGIN) + ') { (' +
      fixture.toString() + ')(); (' + installConversationVerdictFixture.toString() + ')(); }',
    );
    page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => proof.browserErrors.push(String(error?.message ?? error)));
    page.on('console', message => {
      if (message.type() === 'error') proof.browserErrors.push(message.text());
    });
    await page.clock.install({ time: new Date('2026-11-30T00:00:00Z') });
    await page.goto(baseUrl);
    const nav = page.getByRole('navigation', { name: '主导航', exact: true });
    const navButton = name => nav.getByRole('button', { name, exact: true });
    await navButton('用量与审计').click();
    const panel = page.getByRole('region', { name: '完整会话任务', exact: true });
    const detail = panel.getByRole('region', { name: '会话请求明细', exact: true });
    const summaryButton = panel.getByRole('button', { name: '读取会话归组', exact: true });
    const taskRow = session => panel.locator('table').first().getByRole('row').filter({ hasText: session });
    const taskButton = (prefix, session) => panel.getByRole('button', {
      name: '会话请求 ' + prefix.repeat(8), exact: true,
    });
    const readDetail = panel.getByRole('button', { name: /读取.*明细/, exact: false });
    const readState = () => page.evaluate(() => {
      const state = window.__ownedConversationVerdict;
      return structuredClone({ipc:state.ipc,summaries:state.summaries,details:state.details,
        reads:state.reads,writes:state.writes,forbidden:state.forbidden,
        delayedReads:state.delayedReads,contradictorySaves:state.contradictorySaves});
    });
    const stateCounts = async () => {
      const state = await readState();
      return { stats: state.ipc.filter(command => command === 'stats_overview_v2'
        || command === 'query_requests_v2' || command === 'usage_stats_v2'
        || command === 'list_token_calibrations' || command === 'get_feedback_coverage').length,
      summaries: state.summaries.length, details: state.details.length,
      reads: state.reads.length, writes: state.writes.length };
    };
    const screenshot = async name => {
      const file = path.join(output, 'conversation-verdict-' + name + '.png');
      await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
      proof.screenshots.push(path.basename(file));
    };
    const detailsFor = async (task, id) => {
      await taskButton(task.group_id[0], task.session_id).click();
      await detail.getByRole('heading', { name: '会话请求明细：' + task.session_id, exact: true }).waitFor();
      await detail.getByText(new RegExp('^#' + id + ' ·')).waitFor();
    };

    // This precondition runs identically on R163 and R164. The red is meaningful
    // only after the prior boot, explicit grouping and explicit detail path work.
    const beforeSummary = await stateCounts();
    check('boot completed without eager conversation reads', beforeSummary.summaries === 0
      && beforeSummary.details === 0 && beforeSummary.reads === 0);
    await summaryButton.click();
    await taskRow(TASK_A.session_id).waitFor();
    await detailsFor(TASK_A, 241);
    check('old summary and detail path work before verdict check',
      (await stateCounts()).summaries === 1 && (await stateCounts()).details === 1);
    const verdictPanel = panel.getByRole('region', { name: '人工会话终评', exact: true });
    if (phase === 'first-red') {
      await screenshot('first-red-before-verdict');
      const facts = {
        panelCount: await verdictPanel.count(),
        bootComplete: true,
        summaryVisible: await taskRow(TASK_A.session_id).isVisible(),
        detailVisible: await detail.isVisible(),
        summaryCalls: (await stateCounts()).summaries,
        detailCalls: (await stateCounts()).details,
      };
      proof.firstRed = facts;
      check('R163 has no human conversation verdict panel after summary and detail succeeded',
        facts.panelCount === 0 && facts.summaryVisible && facts.detailVisible
        && facts.summaryCalls === 1 && facts.detailCalls === 1);
      proof.verdict = 'expected-red';
    } else {
      // A missing or eagerly-mounted panel is a candidate failure. A verdict
      // read is permitted only after the user selects a task and clicks Read.
      assert.equal(await verdictPanel.count(), 1, 'conversation verdict panel must render for the selected task');
      const choice = verdictPanel.getByRole('combobox', { name: '任务结果', exact: true });
      const readVerdict = verdictPanel.getByRole('button', { name: '读取终评与当前会话范围', exact: true });
      const saveVerdict = verdictPanel.getByRole('button', { name: '保存人工终评', exact: true });
      const dirty = verdictPanel.getByText(/本地选择尚未确认/);
      const readsNow = async () => (await readState()).reads.length;
      const writesNow = async () => (await readState()).writes.length;
      const explicitRead = async () => {
        const old = await readsNow();
        await readVerdict.click();
        await page.waitForFunction(oldCount => window.__ownedConversationVerdict.reads.length > oldCount, old);
        await page.getByText('正在处理本机会话终评。', { exact: true }).waitFor({ state: 'hidden' });
      };
      await checkEventually('selected task does not auto-read its verdict', async () => await readsNow() === 0);
      await screenshot('selected-task');

      // Drafts are keyed by exact task and scope; switching tasks never borrows
      // a sibling draft. Each task requires an explicit verdict read before save.
      await explicitRead();
      await choice.selectOption('met_need');
      await dirty.waitFor();
      check('first local draft is explicit and not persisted', await writesNow() === 0);
      await saveVerdict.click();
      await page.waitForFunction(() => window.__ownedConversationVerdict.writes.length === 1
        && !window.__ownedConversationVerdict.writeInFlight);
      await page.getByText(/修订 1/).waitFor();
      let calls = await readState();
      const saved = calls.writes[0];
      check('write carries the explicit task, expected revision, membership and outcome',
        saved.task.session_id === TASK_A.session_id && saved.task.group_id === TASK_A.group_id
        && saved.expected_revision === 0 && saved.membership === MEMBERSHIP_A && saved.outcome === 'met_need');
      await screenshot('saved-alpha');

      await choice.selectOption('did_not_meet_need');
      await dirty.waitFor();
      await navButton('设置').click();
      await page.evaluate(groupId => {
        const row = window.__ownedConversationVerdict.verdicts[groupId];
        row.revision += 1;
        row.outcome = 'unsure';
        row.recorded_at_ms += 1;
      }, TASK_A.group_id);
      await navButton('用量与审计').click();
      await summaryButton.click();
      await detailsFor(TASK_A, 241);
      await explicitRead();
      check('same membership at a newer revision discards a prior local choice',
        await choice.inputValue() === 'unsure' && await dirty.count() === 0
        && await saveVerdict.isDisabled() && await writesNow() === 1);
      await screenshot('advanced-revision');

      await detailsFor(TASK_B, 242);
      check('sibling task requires its own read and inherits no visible alpha choice',
        await choice.count() === 0 && await dirty.count() === 0);
      await explicitRead();
      check('unreviewed sibling read starts with an empty choice', await choice.inputValue() === '');
      await choice.selectOption('did_not_meet_need');
      await dirty.waitFor();
      check('sibling task local choice remains separate', await writesNow() === 1);
      await detailsFor(TASK_A, 241);
      await explicitRead();
      check('returning to alpha restores its own persisted state', await choice.inputValue() === 'unsure');

      const provider = page.locator('#audit-provider');
      const beforeFilter = await readState();
      await provider.fill('owned-narrow');
      await panel.getByText('尚未读取会话资料。', { exact: true }).waitFor();
      const filteredCold = await readState();
      check('filter change neither reads a summary, detail or verdict nor auto-selects a task',
        filteredCold.summaries.length === beforeFilter.summaries.length
        && filteredCold.details.length === beforeFilter.details.length
        && filteredCold.reads.length === beforeFilter.reads.length);
      await summaryButton.click();
      await taskRow(TASK_A.session_id).waitFor();
      await detailsFor(TASK_A, 241);
      await explicitRead();
      check('filtered task uses the current explicit membership read',
        await choice.inputValue() === 'unsure' && (await readState()).reads.at(-1).task.group_id === TASK_A.group_id);
      const beforeReset = await readState();
      await provider.fill('');
      await panel.getByText('尚未读取会话资料。', { exact: true }).waitFor();
      const resetCold = await readState();
      check('clearing the filter also waits for explicit summary selection',
        resetCold.summaries.length === beforeReset.summaries.length
        && resetCold.details.length === beforeReset.details.length
        && resetCold.reads.length === beforeReset.reads.length);
      await summaryButton.click();
      await taskRow(TASK_B.session_id).waitFor();
      await detailsFor(TASK_B, 242);
      await explicitRead();
      check('alpha state does not leak into beta after filter and task changes',
        await choice.inputValue() === 'did_not_meet_need' && await dirty.isVisible());
      await detailsFor(TASK_A, 241);

      // Leave Stats for a bounded interval. StatsContent must unmount and stop
      // its five-second poll while the outer StatsPage/ClientUsageReview owner remains.
      const beforeLeave = await stateCounts();
      await navButton('设置').click();
      await page.clock.fastForward(6000);
      const away = await stateCounts();
      check('Stats overview, audit and usage polling stops while away',
        away.stats === beforeLeave.stats);
      const settingsPanel = page.getByRole('navigation', { name: '主导航', exact: true });
      check('outer app shell remains mounted away from Stats', await settingsPanel.isVisible());
      await navButton('用量与审计').click();
      await page.getByRole('region', { name: '完整会话任务', exact: true }).waitFor();
      await page.clock.fastForward(6000);
      const returned = await stateCounts();
      check('returning to Stats resumes polling', returned.stats > away.stats);
      await summaryButton.click();
      await taskRow(TASK_B.session_id).waitFor();
      await detailsFor(TASK_B, 242);
      await explicitRead();
      check('outer StatsPage owner retains beta draft across route change after revalidation',
        await choice.inputValue() === 'did_not_meet_need' && await dirty.isVisible());
      await taskRow(TASK_A.session_id).waitFor();
      await detailsFor(TASK_A, 241);
      await explicitRead();
      check('return revalidates the selected task through an explicit verdict read',
        await readsNow() >= 3);

      // Same-scope parent failure hides stale detail rows, while the StatsPage
      // owner keeps task-scoped draft state. No stale row is accepted as current.
      await choice.selectOption('met_need');
      await dirty.waitFor();
      await page.evaluate(() => { window.__ownedConversationVerdict.failSummary = true; });
      await summaryButton.click();
      await panel.getByRole('alert').waitFor();
      check('failed parent summary hides old detail and verdict panel until revalidation',
        await detail.count() === 0 && await verdictPanel.count() === 0);
      await screenshot('stale-parent');
      await page.evaluate(() => { window.__ownedConversationVerdict.failSummary = false; });
      await summaryButton.press('Enter');
      await panel.getByRole('alert').waitFor({ state: 'hidden' });
      await taskRow(TASK_A.session_id).waitFor();
      await detailsFor(TASK_A, 241);
      await explicitRead();
      check('explicit parent and verdict rereads restore the unchanged alpha draft without auto-write',
        await choice.inputValue() === 'met_need' && await dirty.isVisible() && await writesNow() === 1);

      // Conflict is surfaced, does not overwrite, and does not issue a hidden
      // reread or retry. A fresh explicit read is the only way to clear it.
      await choice.selectOption('did_not_meet_need');
      await dirty.waitFor();
      const priorWrites = await writesNow();
      const conflictReadBase = await readsNow();
      await page.evaluate(() => { window.__ownedConversationVerdict.forceConflict = true; });
      await saveVerdict.click();
      await verdictPanel.getByRole('alert').filter({ hasText: /冲突|变化|重新读取|task_conflict/i }).waitFor();
      check('revision conflict causes exactly one user-requested write and no automatic read or retry',
        await writesNow() === priorWrites + 1 && await readsNow() === conflictReadBase);
      await screenshot('revision-conflict');
      await explicitRead();
      check('fresh read follows explicit conflict recovery action', await readsNow() === conflictReadBase + 1);
      await choice.selectOption('did_not_meet_need');
      await dirty.waitFor();
      await saveVerdict.click();
      await page.waitForFunction(() => !window.__ownedConversationVerdict.writeInFlight);
      check('conflict recovery saves only after a fresh read and explicit save',
        (await readState()).writes.length === priorWrites + 2);

      // Held reads and writes prove deadline, fencing, and no implicit retry.
      // Page.clock advances the UI deadline without waiting 30 wall-clock seconds.
      const oldReads = await readsNow();
      await page.evaluate(() => { window.__ownedConversationVerdict.nextHold = 'read'; });
      await readVerdict.click();
      await page.waitForFunction(n => window.__ownedConversationVerdict.reads.length === n + 1, oldReads);
      await page.clock.fastForward(DEADLINE_MS + 1);
      await page.getByRole('alert').filter({ hasText: /超时|超过|结果未知|local_read_timeout|deadline/i }).waitFor();
      check('verdict read deadline releases its visible operation without retry',
        await readsNow() === oldReads + 1);
      await screenshot('read-timeout');
      await page.evaluate(() => window.__ownedConversationVerdict.holds.read.resolve());
      await page.waitForFunction(() => window.__ownedConversationVerdict.released.includes('read'));
      await explicitRead();
      check('late read is fenced and explicit reread is recorded', await readsNow() === oldReads + 2);

      const oldWrites = await writesNow();
      await choice.selectOption('unsure');
      await page.evaluate(() => { window.__ownedConversationVerdict.nextHold = 'write'; });
      await saveVerdict.click();
      await page.waitForFunction(n => window.__ownedConversationVerdict.writes.length === n + 1, oldWrites);
      await page.clock.fastForward(DEADLINE_MS + 1);
      await page.getByRole('alert').filter({ hasText: /超时|超过|未知|local_write_timeout|deadline/i }).waitFor();
      check('write timeout is outcome-unknown and blocks silent retry',
        await writesNow() === oldWrites + 1 && await saveVerdict.count() === 0);
      await screenshot('write-timeout');
      await page.evaluate(() => window.__ownedConversationVerdict.holds.write.resolve());
      await page.waitForFunction(() => !window.__ownedConversationVerdict.writeInFlight);
      await page.getByText('等待原保存操作结束；该操作未被取消，不会自动重试。', { exact: true }).waitFor({ state: 'hidden' });
      check('late write completion does not resubmit or replace visible state',
        await writesNow() === oldWrites + 1);
      await explicitRead();
      check('timeout recovery requires a current explicit verdict read', await readsNow() === oldReads + 3);

      // A fresh membership change is shown as continued. The prior outcome is
      // not silently rebound and save must wait for an explicit renewed choice.
      await page.evaluate(() => { window.__ownedConversationVerdict.changedMembership = true; });
      await explicitRead();
      await verdictPanel.getByText(/会话成员已变化/).waitFor();
      check('changed membership is displayed as continued and is not auto-saved',
        await writesNow() === oldWrites + 1 && (await readState()).reads.at(-1).task.group_id === TASK_A.group_id);
      if (phase === 'green') {
        const previousOutcome = verdictPanel.getByText(/上一[^。]*不确定/);
        await previousOutcome.waitFor();
        check('continued shows the previous human outcome without adopting it for the current membership',
          await previousOutcome.isVisible() && await choice.inputValue() === ''
          && await saveVerdict.isDisabled());
      }
      await screenshot('membership-change');
      const writesBeforeClear = await writesNow();
      await choice.selectOption('clear');
      await dirty.waitFor();
      await saveVerdict.click();
      await page.waitForFunction(n => window.__ownedConversationVerdict.writes.length === n + 1
        && !window.__ownedConversationVerdict.writeInFlight, writesBeforeClear);
      const clearInput = (await readState()).writes.at(-1);
      check('explicit clear sends outcome null against the current continued membership',
        clearInput.outcome === null && clearInput.membership === 'e'.repeat(64));
      await verdictPanel.getByText('当前修订已明确清除终评。', { exact: true }).waitFor();
      await screenshot('explicit-clear');

      if (phase === 'green') {
        const alphaRow = () => page.evaluate(groupId =>
          structuredClone(window.__ownedConversationVerdict.verdicts[groupId]), TASK_A.group_id);
        const paintTurn = () => page.evaluate(() => new Promise(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const blocked = async locator => await locator.count() === 0 || await locator.isDisabled();
        const projection = verdictPanel.getByText(/^修订 \d+；/);
        const revisionText = revision => verdictPanel.getByText(new RegExp('^修订 ' + revision + '；'));
        const sameTask = task => task?.session_id === TASK_A.session_id && task?.group_id === TASK_A.group_id;
        const enterAlphaScope = async value => {
          await provider.fill(value);
          await panel.getByText('尚未读取会话资料。', { exact: true }).waitFor();
          await summaryButton.click();
          await taskRow(TASK_A.session_id).waitFor();
          await detailsFor(TASK_A, 241);
        };
        const release = async kind => {
          const releases = await page.evaluate(kind =>
            window.__ownedConversationVerdict.released.filter(released => released === kind).length, kind);
          await page.evaluate(kind => window.__ownedConversationVerdict.holds[kind].resolve(), kind);
          await page.waitForFunction(({kind, releases}) =>
            window.__ownedConversationVerdict.released.filter(released => released === kind).length === releases + 1,
          {kind, releases});
          await paintTurn();
        };

        // One exact TaskRef is visible under two filters. First give the
        // destination filter an actionable draft, then leave a real setter
        // promise pending from the source filter for that same TaskRef.
        const destination = 'owned-verdict-write-lease';
        await enterAlphaScope(destination);
        await explicitRead();
        await choice.selectOption('met_need');
        await dirty.waitFor();
        check('destination filter had an actionable alpha draft before the cross-filter write',
          await saveVerdict.isEnabled());
        await enterAlphaScope('');
        await explicitRead();
        const leaseBase = await alphaRow();
        const leaseCalls = await stateCounts();
        await choice.selectOption('did_not_meet_need');
        await page.evaluate(() => { window.__ownedConversationVerdict.nextHold = 'write'; });
        await saveVerdict.click();
        await page.waitForFunction(n => {
          const state = window.__ownedConversationVerdict;
          return state.writes.length === n + 1 && state.writeInFlight && state.nextHold === null;
        }, leaseCalls.writes);
        await enterAlphaScope(destination);
        const duringLease = await readState();
        check('same full TaskRef in another filter cannot read or save while the original setter is pending',
          sameTask(duringLease.details.at(-1).task) && sameTask(duringLease.writes.at(-1).task)
          && duringLease.details.at(-1).filter.provider === destination
          && duringLease.writes.at(-1).expected_revision === leaseBase.revision
          && duringLease.writes.at(-1).membership === leaseBase.membership
          && duringLease.reads.length === leaseCalls.reads && duringLease.writes.length === leaseCalls.writes + 1
          && await readVerdict.isDisabled() && await blocked(saveVerdict) && await blocked(choice));
        await screenshot('cross-filter-write-pending');
        await release('write');
        await page.waitForFunction(() => !window.__ownedConversationVerdict.writeInFlight);
        const afterLease = await alphaRow();
        check('settled write leaves the destination cold and releases read without replay',
          afterLease.revision === leaseBase.revision + 1 && afterLease.outcome === 'did_not_meet_need'
          && await readVerdict.isEnabled() && await blocked(saveVerdict) && await projection.count() === 0
          && await readsNow() === leaseCalls.reads && await writesNow() === leaseCalls.writes + 1);
        await explicitRead();
        await revisionText(afterLease.revision).waitFor();
        check('explicit destination read shows only the committed alpha revision and discards the older draft',
          await choice.inputValue() === 'did_not_meet_need' && await dirty.count() === 0
          && await saveVerdict.isDisabled() && await readsNow() === leaseCalls.reads + 1
          && await writesNow() === leaseCalls.writes + 1);
        await enterAlphaScope('');
        await explicitRead();

        // Return to the original full TaskRef before releasing the earlier
        // read. A binding that ignores the UI selection/summary epoch can
        // otherwise make a stale snapshot actionable again.
        const scopes = [
          ['task selection', async () => {
            await detailsFor(TASK_B, 242);
            await detailsFor(TASK_A, 241);
          }],
          ['filter scope', async () => {
            await enterAlphaScope('owned-verdict-read-lease');
            await enterAlphaScope('');
          }],
          ['summary epoch', async () => {
            const beforeSummaryRead = (await stateCounts()).summaries;
            await summaryButton.click();
            await page.waitForFunction(n => window.__ownedConversationVerdict.summaries.length === n + 1, beforeSummaryRead);
            await detail.waitFor({state:'hidden'});
            await detailsFor(TASK_A, 241);
          }],
        ];
        for (const [boundary, transition] of scopes) {
          const stale = await alphaRow();
          const callsBefore = await stateCounts();
          await page.evaluate(() => { window.__ownedConversationVerdict.nextHold = 'read'; });
          await readVerdict.click();
          await page.waitForFunction(n => {
            const state = window.__ownedConversationVerdict;
            return state.reads.length === n + 1 && state.nextHold === null;
          }, callsBefore.reads);
          await transition();
          check(boundary + ' releases the old read UI without automatically reading for the new selection',
            await readVerdict.isEnabled() && await projection.count() === 0 && await blocked(saveVerdict)
            && await readsNow() === callsBefore.reads + 1 && await writesNow() === callsBefore.writes);
          const newer = await page.evaluate(groupId => {
            const row = window.__ownedConversationVerdict.verdicts[groupId];
            row.revision += 1;
            row.recorded_at_ms += 1;
            row.outcome = row.outcome === 'unsure' ? 'met_need' : 'unsure';
            return structuredClone(row);
          }, TASK_A.group_id);
          await release('read');
          const delivered = (await readState()).delayedReads.at(-1);
          check(boundary + ' discards the actual older snapshot even after restoring the exact task',
            delivered?.call === callsBefore.reads + 1 && sameTask(delivered.task)
            && delivered.revision === stale.revision && delivered.outcome === stale.outcome
            && await projection.count() === 0 && await blocked(saveVerdict)
            && await readsNow() === callsBefore.reads + 1 && await writesNow() === callsBefore.writes);
          await explicitRead();
          await revisionText(newer.revision).waitFor();
          check(boundary + ' accepts the changed revision only after the next explicit read',
            await choice.inputValue() === newer.outcome && await readsNow() === callsBefore.reads + 2
            && await writesNow() === callsBefore.writes);
        }
        await screenshot('read-epochs-revalidated');

        // A native-event ABA can hide Settings entirely from React's commits.
        // Draft on beta, and hold an older alpha read, so both the retained
        // state and the invalidated selection have independent witnesses.
        await detailsFor(TASK_B, 242);
        await explicitRead();
        await choice.selectOption('met_need');
        await dirty.waitFor();
        check('beta draft is actionable before same-batch navigation', await saveVerdict.isEnabled());
        await detailsFor(TASK_A, 241);
        await explicitRead();
        const navStale = await alphaRow();
        await revisionText(navStale.revision).waitFor();
        const navCalls = await stateCounts();
        await page.evaluate(() => { window.__ownedConversationVerdict.nextHold = 'read'; });
        await readVerdict.click();
        await page.waitForFunction(n => {
          const state = window.__ownedConversationVerdict;
          return state.reads.length === n + 1 && state.nextHold === null;
        }, navCalls.reads);
        await verdictPanel.getByText('正在处理本机会话终评。', { exact: true }).waitFor();
        await page.waitForFunction(() =>
          typeof window.__fixtureEventHandlers?.['llm-gateway-navigate'] === 'function');
        proof.sameBatchNavigation = await page.evaluate(async () => {
          const events = window.__fixtureEventHandlers;
          const event = 'llm-gateway-navigate';
          const main = document.querySelector('nav[aria-label="主导航"]');
          const find = label => Array.from(main.querySelectorAll('button'))
            .find(button => button.textContent.trim() === label);
          const stats = find('用量与审计');
          const settings = find('设置');
          const active = () => [stats.getAttribute('aria-current'), settings.getAttribute('aria-current')];
          const changes = [];
          const record = entries => {
            for (const {target, oldValue} of entries) {
              changes.push({ tab: target === stats ? 'stats' : 'settings', oldValue });
            }
          };
          const observer = new MutationObserver(record);
          const options = { attributes: true, attributeFilter: ['aria-current'], attributeOldValue: true };
          observer.observe(stats, options);
          observer.observe(settings, options);
          try {
            const before = active();
            // One synchronous task, using the app's actual Tauri event listener.
            events[event]({ event, id: 0, payload: 'settings' });
            const afterLeaveIntent = active();
            events[event]({ event, id: 0, payload: 'stats' });
            const afterReturnIntent = active();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            record(observer.takeRecords());
            return { before, afterLeaveIntent, afterReturnIntent, afterPaint: active(), changes };
          } finally { observer.disconnect(); }
        });
        const navWitness = proof.sameBatchNavigation;
        check('both native navigation intents ran in one task without committing an intermediate active tab',
          [navWitness.before, navWitness.afterLeaveIntent, navWitness.afterReturnIntent, navWitness.afterPaint]
            .every(([stats, settings]) => stats === 'page' && settings === null)
          && !navWitness.changes.some(({tab, oldValue}) =>
            tab === 'settings' ? oldValue === 'page' : oldValue === null));
        const navReturned = await stateCounts();
        check('same-batch Stats return withdraws the old task panel without implicit conversation IPC',
          await panel.isVisible() && await detail.count() === 0 && await verdictPanel.count() === 0
          && await taskRow(TASK_A.session_id).count() === 0
          && navReturned.summaries === navCalls.summaries && navReturned.details === navCalls.details
          && navReturned.reads === navCalls.reads + 1 && navReturned.writes === navCalls.writes);
        await screenshot('same-batch-stats-return');
        await summaryButton.click();
        await taskRow(TASK_A.session_id).waitFor();
        await detailsFor(TASK_A, 241);
        check('reselecting alpha after the batched Stats return is cold and releases the expired read UI',
          await readVerdict.isEnabled() && await projection.count() === 0 && await blocked(saveVerdict)
          && await readsNow() === navCalls.reads + 1);
        const navCurrent = await page.evaluate(groupId => {
          const row = window.__ownedConversationVerdict.verdicts[groupId];
          row.revision += 1;
          row.recorded_at_ms += 1;
          row.outcome = row.outcome === 'unsure' ? 'met_need' : 'unsure';
          return structuredClone(row);
        }, TASK_A.group_id);
        await release('read');
        const navDelivered = (await readState()).delayedReads.at(-1);
        check('the late pre-navigation alpha snapshot cannot repopulate the reselected task',
          navDelivered?.call === navCalls.reads + 1 && sameTask(navDelivered.task)
          && navDelivered.revision === navStale.revision && navDelivered.outcome === navStale.outcome
          && await projection.count() === 0 && await readsNow() === navCalls.reads + 1
          && await writesNow() === navCalls.writes);
        await explicitRead();
        await revisionText(navCurrent.revision).waitFor();
        check('the first explicit alpha read after the navigation shows only the current revision',
          await choice.inputValue() === navCurrent.outcome && await readsNow() === navCalls.reads + 2);
        await detailsFor(TASK_B, 242);
        check('beta draft is not shown before its explicit verdict read after the batched Stats return',
          await choice.count() === 0 && await dirty.count() === 0 && await readsNow() === navCalls.reads + 2);
        await explicitRead();
        check('an unchanged beta revision restores its original draft on explicit read with no replay',
          await choice.inputValue() === 'met_need' && await dirty.isVisible() && await saveVerdict.isEnabled()
          && await readsNow() === navCalls.reads + 3 && await writesNow() === navCalls.writes);
        await screenshot('same-batch-draft-restored');
        await detailsFor(TASK_A, 241);
        await explicitRead();

        // The success-shaped response matches task/membership/revision but
        // contradicts the selected outcome. The stored row never changed.
        const savedRow = await alphaRow();
        const requested = 'did_not_meet_need';
        assert.notEqual(savedRow.outcome, requested);
        await choice.selectOption(requested);
        await dirty.waitFor();
        const beforeContradiction = await stateCounts();
        await page.evaluate(() => { window.__ownedConversationVerdict.contradictNextSave = true; });
        await saveVerdict.click();
        await verdictPanel.getByRole('alert').filter({ hasText: /未知|不可确认/ }).waitFor();
        await paintTurn();
        const contradictory = (await readState()).contradictorySaves.at(-1);
        const unchangedRow = await alphaRow();
        check('structurally valid contradictory success does not replace the state, reread or replay',
          sameTask(contradictory?.reply.task) && contradictory.reply.revision === savedRow.revision + 1
          && contradictory.reply.membership === savedRow.membership && contradictory.reply.outcome === savedRow.outcome
          && contradictory.input.outcome === requested && unchangedRow.revision === savedRow.revision
          && unchangedRow.outcome === savedRow.outcome && await revisionText(contradictory.reply.revision).count() === 0
          && await blocked(saveVerdict) && await readsNow() === beforeContradiction.reads
          && await writesNow() === beforeContradiction.writes + 1);
        await explicitRead();
        await revisionText(savedRow.revision).waitFor();
        check('manual read of unchanged revision and membership restores the unsubmitted draft without another write',
          await choice.inputValue() === requested && await dirty.isVisible() && await saveVerdict.isEnabled()
          && await readsNow() === beforeContradiction.reads + 1 && await writesNow() === beforeContradiction.writes + 1);
        await screenshot('contradictory-save-recovered');

        const adopt = verdictPanel.getByRole('button', {name:'采用当前读取结果', exact:true});
        await adopt.click();
        check('adopting the read result discards the restored draft without an IPC call',
          await choice.inputValue() === savedRow.outcome && await dirty.count() === 0 && await blocked(saveVerdict)
          && await readsNow() === beforeContradiction.reads + 1 && await writesNow() === beforeContradiction.writes + 1);
        await choice.selectOption(requested);
        await dirty.waitFor();
        await choice.selectOption({ label: '请选择' });
        check('choosing the placeholder discards the local choice, restores the read value and enables reread',
          await choice.inputValue() === savedRow.outcome && await dirty.count() === 0
          && await readVerdict.isEnabled() && await blocked(saveVerdict)
          && await readsNow() === beforeContradiction.reads + 1 && await writesNow() === beforeContradiction.writes + 1);
        await explicitRead();
        check('explicit reread remains usable after placeholder discard',
          await choice.inputValue() === savedRow.outcome && await readsNow() === beforeContradiction.reads + 2
          && await writesNow() === beforeContradiction.writes + 1);
      }
    }

    const final = await readState();
    proof.ipc = {
      summary: final.summaries, detail: final.details, reads: final.reads,
      writes: final.writes, forbidden: final.forbidden,
    };
    proof.delayedReads = final.delayedReads;
    proof.contradictorySaves = final.contradictorySaves;
    proof.external.push(...proof.popupOrDownload.map(value => value));
    check('only exact known synthetic reads and approved UI actions reached IPC',
      final.forbidden.length === 0 && final.writes.every(input =>
        Object.keys(input).sort().join(',') === 'expected_revision,membership,outcome,task'));
    check('no foreign HTTP, WebSocket, popup, download, page error or console error',
      proof.external.length === 0 && proof.browserErrors.length === 0 && errors.length === firstError);
    proof.verdict = phase === 'first-red' ? 'expected-red' : 'passed';
    proof.passed = true;
    await screenshot(phase === 'first-red' ? 'first-red-receipt' : 'final');
  } catch (error) {
    proof.failure = String(error?.stack ?? error);
    proof.verdict = phase === 'first-red' ? 'red-precondition-failed' : 'failed';
    const bad = (proof.checks ?? []).filter(item => !item.passed).map(item => item.name);
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(output, 'conversation-verdict-failure.png'),
        fullPage: true, animations: 'disabled' }).catch(() => {});
    }
    throw error;
  } finally {
    const state = page && !page.isClosed()
      ? await page.evaluate(() => {
        const { summaries, details, reads, writes, forbidden, delayedReads, contradictorySaves } =
          window.__ownedConversationVerdict ?? {};
        return { summaries, details, reads, writes, forbidden, delayedReads, contradictorySaves };
      }).catch(() => null) : null;
    if (state) {
      proof.ipc = {
        summary: state.summaries ?? [], detail: state.details ?? [], reads: state.reads ?? [],
        writes: state.writes ?? [], forbidden: state.forbidden ?? [],
      };
      proof.delayedReads = state.delayedReads ?? [];
      proof.contradictorySaves = state.contradictorySaves ?? [];
    }
    await context.close().catch(() => {});
    proof.closed = true;
    proof.passed = proof.verdict === 'passed' || proof.verdict === 'expected-red';
    fs.writeFileSync(receipt, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  }
}

module.exports = { verifyConversationVerdict };
