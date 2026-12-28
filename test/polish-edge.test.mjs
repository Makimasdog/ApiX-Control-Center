import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const driver = process.env.APIX_PLAYWRIGHT_MODULE;
const options = { skip: !driver && '需指定本地 APIX_PLAYWRIGHT_MODULE 并安装 Edge' };

async function offlinePage(t, routes) {
  const { chromium } = await import(pathToFileURL(driver).href);
  const browser = await chromium.launch({ channel: 'msedge', args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const dialog = (await readFile('web/index.html', 'utf8')).match(/<dialog id="confirm-dialog"[\s\S]*?<\/dialog>/)[0];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === 'https://fixture.invalid') {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<meta charset="utf-8">${dialog}<main id="main-content"></main>` });
      if (/^\/(checkpoints|arena|flow-builder|launch-controls|launch-path|ui|html|display-terms|permission-labels)\.js$/.test(url.pathname)) {
        return route.fulfill({ path: `dist/web${url.pathname}`, contentType: 'text/javascript' });
      }
      const key = `${request.method()} ${url.pathname}`;
      if (Object.hasOwn(routes, key)) return route.fulfill({ json: routes[key] });
    }
    errors.push(`${request.method()} ${url.pathname}`);
    return route.abort();
  });
  await page.goto('https://fixture.invalid');
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

test('旧时间线强制覆盖前提示冻结交付风险，勾选后仍提示', options, async t => {
  const page = await offlinePage(t, {
    'GET /api/assistant/sessions/s/checkpoints': { checkpoints: [{ id: 'old', phase: 'manual', label: '旧版本', warnings: [], skipped: [], totalBytes: 1 }] },
    'POST /api/assistant/sessions/s/checkpoints/old/preview': {
      sessionId: 's', projectId: 'p', scope: 'full_checkpoint', conflictCount: 1, restorableCount: 0, skippedCount: 0,
      files: [{ path: 'app.js', status: 'conflict', reason: '工作区已修改' }],
    },
  });
  await page.evaluate(async () => {
    const { mountCheckpointsPanel } = await import('/checkpoints.js');
    const panel = mountCheckpointsPanel(document.querySelector('main'), { onOpenChange() {}, onError(error) { throw error; } });
    panel.setProject('p');
    panel.setSession('s', 'session', '1', false);
    panel.setOpen(true);
  });
  await page.click('[data-cp-action="preview"]');
  const confirm = page.locator('[data-cp-action="confirm-restore"]');
  assert.ok(await confirm.isDisabled());
  const before = await page.innerText('.cp-preview-card');
  await page.click('[data-cp-force-conflicts]');
  assert.ok(await confirm.isEnabled());
  assert.match(before, /已冻结交付/);
  assert.match(await page.innerText('.cp-preview-card'), /已验收任务/);
});

test('Arena 授权、盲评、右侧 Diff 与统一测试确认', options, async t => {
  const slots = ['c', 'a', 'b'].map((id, index) => ({
    id, employeeName: `作者${id}`, label: `方案${id}`, runtime: 'fixture', status: 'completed',
    filesAdded: 0, filesModified: 1, filesDeleted: 0, linesAdded: 1, linesDeleted: 0,
    worktreePath: id, diffFingerprint: id, results: [], testStatus: index ? 'failed' : 'passed',
    testExitCode: index ? 1 : 0, costSource: 'unknown', costReported: false, inputTokens: null, outputTokens: null,
  }));
  const done = {
    arena: { id: 'done', status: 'completed', prompt: '比较', baseSha: '12345678', checks: ['node check.js'], snapshotHash: 'fixed' },
    slots, costSummary: { knownTotalMinor: 0, currency: 'USD', unknownCount: 3, totalSlots: 3 },
    permissions: { canWrite: true }, recommendation: { slotIds: ['c'], reason: '通过' },
  };
  const draft = { ...done, arena: { ...done.arena, id: 'draft', status: 'draft' }, slots: slots.map(s => ({ ...s, worktreePath: null, status: 'draft' })) };
  const page = await offlinePage(t, {
    'GET /api/projects/p/arenas': { arenas: [draft, done], leaderboard: [] },
    'POST /api/projects/p/arenas/draft/refresh': draft,
    'POST /api/projects/p/arenas/done/refresh': done,
    'POST /api/projects/p/arenas/done/test': done,
    ...Object.fromEntries(slots.map(({ id }) => [`GET /api/projects/p/arenas/done/slots/${id}/diff`, { slotId: id, fingerprint: id, files: [], patch: `+patch-${id}` }])),
  });
  const submissions = [];
  page.on('request', req => { if (req.url().endsWith('/test')) submissions.push(req.postDataJSON()); });
  await page.evaluate(async () => {
    await import('/arena.js');
    document.dispatchEvent(new CustomEvent('apix:snapshot', { detail: { projectId: 'p', data: {} } }));
    const trigger = document.createElement('button');
    trigger.dataset.arenaOpen = '';
    document.body.append(trigger);
    trigger.click();
  });
  const auth = page.locator('#arena-auth-confirm');
  const start = page.locator('[data-arena-action="authorize-start"]');
  assert.equal(await auth.inputValue(), 'on');
  assert.equal(await auth.isChecked(), false);
  assert.ok(await start.isDisabled());
  await auth.check();
  assert.ok(await start.isEnabled());
  await auth.uncheck();
  assert.ok(await start.isDisabled());
  const estimate = await page.innerText('.arena-main');
  await page.click('[data-arena-select="done"]');
  const action = name => page.click(`[data-arena-action="${name}"]`);
  await action('blind');
  assert.doesNotMatch(await page.innerText('#arena-root'), /作者[abc]|fixture/);
  assert.match(await page.innerText('[data-arena-recommendation]'), /匿名 C/);
  const right = page.locator('#arena-diff-select-b');
  assert.equal(await right.inputValue(), 'b');
  await right.selectOption('c');
  await action('load-diffs');
  await page.locator('.arena-diff-box').nth(1).getByText('+patch-c').waitFor();
  assert.equal(await right.inputValue(), 'c');
  await action('blind');
  const results = await page.innerText('.arena-table');
  await action('run-tests');
  await page.locator('#confirm-dialog[open]').waitFor();
  assert.match(await page.innerText('#confirm-message'), /本机资源[\s\S]*node check.js/);
  await page.click('#confirm-cancel');
  assert.equal(submissions.length, 0);
  await action('run-tests');
  await page.click('#confirm-accept');
  await page.getByText('统一测试执行完成。').waitFor();
  assert.deepEqual(submissions, [{ confirmed: true, snapshotHash: 'fixed' }]);
  assert.match(estimate, /暂无已知预估/);
  assert.match(estimate, /未知费用.*不代表免费/);
  assert.match(results, /未报告/);
  assert.match(results, /通过\s*退出码 0/);
  assert.match(results, /未通过\s*退出码 1/);
});

test('模板分别提示缺项，保存可保留草稿，预览和取消运行不提交计划', options, async t => {
  const page = await offlinePage(t, {
    'GET /api/snapshot': { projects: [{ id: 'p', name: '离线项目' }], employees: [] },
    'GET /api/flow-builder/capabilities': { retryMaxLimit: 1 },
    'GET /api/projects/p/workflow': { employees: [] },
    'GET /api/projects/p/flow-runs': { runs: [] },
    'GET /api/projects/p/flow-templates': { templates: [], successfulPlans: [{ id: 'plan', steps: 1, completedAt: '2026-12-27' }] },
    'POST /api/projects/p/flow-templates': {
      id: 'saved', version: 1, source: 'project', name: '新模板',
      description: '',
      definition: { nodes: [{
        id: 'step', type: 'gate', label: '人工审批', prompt: '{goal}', x: 50, y: 50,
        employeeId: '', model: '', permissionMode: 'inherit', inputs: [], outputs: [], allowedTools: [],
        costLimitMinor: null, currency: '', acceptance: '', humanGate: true, retryMaxAttempts: 0,
      }], edges: [] },
    },
  });
  await page.evaluate(async () => {
    document.querySelector('main').id = 'page-flow-builder';
    await import('/flow-builder.js');
    document.dispatchEvent(new CustomEvent('apix:page', { detail: 'flow-builder' }));
  });
  await page.waitForSelector('[data-fb-source] option[value="plan"]', { state: 'attached' });
  const convert = () => page.click('[data-fb-convert]');
  await page.fill('[data-fb-new-name]', '新模板');
  await convert();
  assert.equal(await page.innerText('[data-fb-notice]'), '请选择成功计划');
  await page.selectOption('[data-fb-source]', 'plan');
  await page.fill('[data-fb-new-name]', '  ');
  await convert();
  assert.equal(await page.innerText('[data-fb-notice]'), '请填写新模板名称');
  await page.fill('[data-fb-new-name]', '新模板');
  await page.fill('[data-fb-goal]', '草稿');
  await convert();
  await page.click('#confirm-cancel');
  assert.equal(await page.inputValue('[data-fb-goal]'), '草稿');
  await page.selectOption('[data-fb-template-select]', 'saved');
  await page.click('[data-fb-load-template]');
  await page.fill('[data-fb-goal]', '新目标');
  await page.click('[data-fb-preview]');
  assert.match(await page.innerText('#confirm-message'), /新目标[\s\S]*人工审批/);
  await page.click('#confirm-accept');
  await page.click('[data-fb-generate-run]');
  assert.match(await page.innerText('#confirm-message'), /新目标[\s\S]*人工审批/);
  await page.click('#confirm-cancel');
});
