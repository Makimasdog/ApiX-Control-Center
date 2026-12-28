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
      if (/^\/(checkpoints|arena|flow-builder|ui|html|display-terms|permission-labels)\.js$/.test(url.pathname)) {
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
