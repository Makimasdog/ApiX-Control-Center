import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join, resolve, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE || 'playwright';
const resolvedModule = isAbsolute(moduleName) ? moduleName : (
  existsSync(moduleName) ? resolve(moduleName) : moduleName
);
const {chromium} = await import(isAbsolute(resolvedModule) ? pathToFileURL(resolvedModule).href : resolvedModule);
const output = resolve('.tmp/verification/task-recovery');
await mkdir(output, {recursive: true});

const fixture = await startDeliveryFixture({name: '异常恢复浏览器验收', startupMs: 30000, requestMs: 30000});
const {projectId, origin, request} = fixture;
let browser;
let decoy = null;
let shotCount = 0;

try {
  decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {stdio: 'ignore', windowsHide: true});
  const decoyPid = decoy.pid;
  const nowIso = new Date().toISOString();

  // 1. 真实重启造出一个真实 running->unknown 的直聊任务，再追加老数据冲突/失败/取消/拒绝/已完成任务
  const pol = await request('/api/permissions?projectId=' + projectId + '&subject=runtime:pi');
  await request('/api/permissions', {projectId, subject: 'runtime:pi', mode: 'full_access', version: pol.version});
  const unknownTurn = await request('/api/agent-sessions/turns', {projectId, conversationId: null, agentId: 'runtime:pi', prompt: '浏览器未知状态复现-hold'});
  for (let i = 0; i < 80; i++) {
    const d = await request('/api/tasks/' + unknownTurn.taskId + '/details');
    if (d.task.status === 'running' && d.runs.some(r => r.pid)) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await fixture.restart(() => {
    const db = new DatabaseSync(join(fixture.dir, 'data', 'apix.sqlite'));
    try {
      const insT = db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,plan_id,conversation_id) VALUES (?,?,?,?,?,?,?,?,?,?)');
      const insR = db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,pid,started_at,ended_at) VALUES (?,?,?,?,?,?,?,?)');
      insT.run('ui-queued', projectId, 'pi', '整理发布说明草稿（待办示例）', 'queued', '', nowIso, nowIso, null, null);
      insT.run('ui-decoy-unknown', projectId, 'pi', '老数据-进程PID仍在响应待确认', 'unknown', '原进程断连但状态未知', nowIso, nowIso, null, null);
      insR.run('ui-decoy-run', 'ui-decoy-unknown', 'pi', 'unknown', 'legacy', decoyPid, nowIso, nowIso);
      insT.run('ui-failed', projectId, 'pi', '数据迁移脚本执行失败待恢复', 'failed', 'Error: SQLITE_BUSY at migrate step 3（合成测试错误）', nowIso, nowIso, null, null);
      insT.run('ui-blocked', projectId, 'pi', '合并主分支存在冲突文件', 'blocked', '工作区仍有未解决的合并冲突，需定位后处理', nowIso, nowIso, null, null);
      insT.run('ui-done-acc', projectId, 'pi', '更新帮助文档并验收', 'accepted', '文档已更新完成', nowIso, nowIso, null, null);
      insT.run('ui-rejected', projectId, 'pi', '高风险批量删除操作', 'rejected', '', nowIso, nowIso, null, null);
      insT.run('ui-cancelled', projectId, 'pi', '已取消的旧探索任务', 'cancelled', '', nowIso, nowIso, null, null);
      db.exec("INSERT INTO task_dependencies(task_id,depends_on_id) VALUES ('ui-blocked','ui-failed')");
      db.prepare("INSERT INTO code_handoffs(task_id,status,base_sha,input_commit,report,updated_at) VALUES (?,?,?,?,?,?)").run("ui-blocked","conflict","base","in",JSON.stringify({conflicts:["src/config.ts","README.md"]}),nowIso);
    } catch (err) {
      // coordination_plan_briefs 表列结构若不同，忽略非关键播种，保留任务状态与交接冲突即可
      if (!String(err.message).includes('coordination_plan_briefs') && !String(err.message).includes('no column')) throw err;
    } finally { db.close(); }
  });

  // 关联一张 stalled 决策门，验证与任务同步消退
  await request('/api/projects/' + projectId + '/decision-gates', {key: 'ui-stall-gate', kind: 'stalled', source: 'agent-health', title: '运行无响应待核实（浏览器测试）', taskId: unknownTurn.taskId, options: ['retry', 'abandon']});
  await request('/api/projects/' + projectId + '/decision-gates', {key: 'ui-fail-gate', kind: 'failure', source: 'scheduler', title: '连续失败需要你处理（浏览器测试）', taskId: 'ui-failed', options: ['retry', 'change-approach', 'abandon'], recommend: 'change-approach'});

  const channel = process.env.APIX_BROWSER_CHANNEL || 'msedge';
  browser = await chromium.launch({headless: true, channel, ...(process.env.APIX_BROWSER_EXECUTABLE ? {executablePath: process.env.APIX_BROWSER_EXECUTABLE} : {})}).catch(() => chromium.launch({headless: true}));
  const context = await browser.newContext({viewport: {width: 1440, height: 920}, reducedMotion: 'reduce'});
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  const api404 = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('response', res => { if (res.status() === 404 && res.url().includes('/api/')) api404.push(res.url()); });

  await fixture.authorize(page);
  await page.addInitScript(id => { localStorage.setItem('apix.selectedProject', id); }, projectId);
  await page.goto(origin);
  await page.locator('#task-feedback-open').waitFor();

  // 用通用入口导航到外部直聊
  const openedDirect = await page.evaluate(async ({pid, cid}) => {
    const btn = document.querySelector('[data-page-target="workspace"]');
    if (btn) btn.click();
    await new Promise(r => setTimeout(r, 300));
    document.dispatchEvent(new CustomEvent('apix:open-external-conversation', {detail: {projectId: pid, conversationId: cid}}));
    await new Promise(r => setTimeout(r, 800));
    return {pageActive: document.querySelector('#page-workspace')?.classList.contains('active-page'), banner: !document.getElementById('chat-recovery-banner')?.hidden};
  }, {pid: projectId, cid: unknownTurn.conversationId});
  assert.equal(openedDirect.pageActive, true, '外部直聊页处于激活状态');
  assert.equal(openedDirect.banner, true, '输入框上方出现内嵌异常恢复卡，而不是只能反复重发');
  assert.match(await page.locator('#chat-recovery-banner').innerText(), /核实状态/);
  assert.match(await page.locator('#chat-recovery-banner').innerText(), /确认已停止并解锁对话/);

  await page.locator('[data-view-task="' + unknownTurn.taskId + '"]').click();
  const runSummary = page.locator('#task-details-dialog [data-run-summary]');
  await runSummary.waitFor();
  assert.match(await runSummary.innerText(), /运行摘要.*核实进程/);
  await page.locator('#task-details-close').click();
  // 点击恢复卡上的「去任务看板处理」
  await page.locator('[data-chat-rec="board"]').click();
  await page.waitForFunction(() => document.body.dataset.workspaceView === 'B' && !document.getElementById('workspace-views')?.hidden);
  const columns = await page.locator('.wv-board-grid-six [data-board-column]').evaluateAll(nodes => nodes.map(n => n.dataset.boardColumn));
  assert.deepEqual(columns, ['todo', 'doing', 'waiting', 'confirm', 'review', 'done'], '看板六列顺序与分类精确匹配');

  await page.locator('[data-wv-action="filter"][data-filter="all"]').click();
  await page.locator('[data-board-column="waiting"] [data-task-id="ui-queued"]').waitFor();
  await page.getByRole('button', {name:'本人需处理', exact:true}).click();
  assert.equal(await page.locator('[data-board-column] [data-task-id="ui-queued"]').count(),0);
  await page.locator('[data-board-column="confirm"] [data-task-id="ui-blocked"]').waitFor();
  await page.locator('[data-wv-action="filter"][data-filter="all"]').click();
  // 未知任务详情显示自然语言原因 + 技术详情 + 就地动作
  await page.locator(`[data-wv-action="select-task"][data-task-id="${unknownTurn.taskId}"]`).click().catch(async () => {
    await page.locator('[data-wv-action="filter"][data-filter="all"]').click();
    await page.locator(`[data-wv-action="select-task"][data-task-id="${unknownTurn.taskId}"]`).click();
  });
  await page.locator('[data-wv-recovery-card]').waitFor();
  await page.locator('[data-wv-reason]').waitFor();
  await page.locator('summary:has-text("技术详情")').first().click();

  // 13 主题 × 1440px/390px 截图与无横向溢出断言
  const themes = ['graphite', 'monochrome', 'swiss', 'native', 'monodeck', 'obsidian', 'midnight', 'daylight', 'forest', 'ocean', 'sunset', 'rose', 'aurora'];
  // 通过真实外观面板按钮遍历全部 13 套主题（不手改 dataset，保证主题状态一致）
  await page.locator('#workspace-appearance-open').click();
  await page.locator('.wa-theme-card').first().waitFor();
  const themeList = await page.locator('.wa-theme-card').evaluateAll(cards => cards.map(c => c.dataset.theme).filter(Boolean));
  assert.equal(themeList.length, 13, '真实外观面板提供 13 套主题');
  await page.keyboard.press('Escape');
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 900});
    for (const theme of themeList) {
      await page.locator('#workspace-appearance-open').click();
      await page.locator('#theme-card-' + theme).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(40);
      await page.screenshot({path: join(output, 'board-' + width + '-' + theme + '.png'), animations: 'disabled'});
      shotCount++;
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), width + 'px ' + theme + ' 页面出现横向溢出');
      assert.equal(await page.locator('html').getAttribute('data-appearance-theme'), theme);
    }
  }
  await page.setViewportSize({width: 1440, height: 920});

  // 3. 看板确认已停止并解锁 -> 原 unknown 退入归档，决策门消退，直聊可发下一句
  await page.locator('[data-wv-action="filter"][data-filter="all"]').click();
  await page.locator(`[data-wv-action="select-task"][data-task-id="${unknownTurn.taskId}"]`).click();
  await page.locator('[data-wv-action="recovery-confirm-stopped"]').click();
  await page.locator('#confirm-dialog').waitFor();
  await page.locator('#confirm-accept').click();
  // 原任务退出待确认列并进入已结束归档
  await page.waitForFunction(id => {
    const active = document.querySelector('[data-board-column="confirm"]')?.querySelector(`[data-task-id="${id}"]`);
    return !active;
  }, unknownTurn.taskId);

  let gates = await request(`/api/projects/${projectId}/decision-gates?includeClosed=1`);
  assert.ok(!gates.visible.some(g => g.body && g.taskId === unknownTurn.taskId && g.state === 'open'), '未知任务确认停止后关联决策门消退');

  // 切回外部直聊验证可以直接发下一句（后端不再 409）
  await page.locator(`[data-wv-action="select-task"][data-task-id="${unknownTurn.taskId}"]`).click().catch(() => {});
  await page.evaluate(cid => localStorage.setItem('apix.selectedConversation', cid), unknownTurn.conversationId);
  await page.evaluate(cid => localStorage.setItem('apix.selectedConversation', cid), unknownTurn.conversationId);
  const unlockCheck = await request('/api/agent-sessions/turns', {projectId, conversationId: unknownTurn.conversationId, agentId: 'runtime:pi', prompt: 'inspect'});
  assert.equal(unlockCheck.conversationId, unknownTurn.conversationId, '解锁后同一旧直聊可以发送新消息');

  // 4. 冲突定位：选中 blocked 任务点击冲突定位进入代码审查
  await page.evaluate(() => { document.querySelector('.workspace-view-switch [data-workspace-view-target="B"]').click(); });
  await page.waitForFunction(() => document.body.dataset.workspaceView === 'B');
  await page.locator(`[data-wv-action="select-task"][data-task-id="ui-blocked"]`).click();
  await page.locator('.wv-conflict-list').waitFor();
  assert.match(await page.locator('.wv-conflict-card').innerText(), /src\/config\.ts/);
  await page.locator('.wv-conflict-card [data-wv-action="locate-conflict"]').first().click();
  await page.waitForFunction(() => document.body.dataset.workspaceView === 'C');
  await page.waitForTimeout(500);
  await page.screenshot({path: join(output, 'conflict-review.png'), animations: 'disabled'});
  shotCount++;

  // 5. 已结束归档与本人需处理筛选
  await page.evaluate(() => document.querySelector('.workspace-view-switch [data-workspace-view-target="B"]').click());
  await page.locator('[data-wv-action="filter"][data-filter="done-archive"]').click();
  await page.locator('[data-wv-archive]').waitFor();
  assert.ok(await page.locator('[data-wv-archive] .wv-card[data-task-id="ui-rejected"]').count() === 1, '已拒绝任务退入历史归档');
  assert.ok(await page.locator('[data-wv-archive] .wv-card[data-task-id="ui-cancelled"]').count() === 1, '已取消任务退入历史归档');
  assert.ok(await page.locator('[data-wv-archive] .wv-card[data-task-id="ui-done-acc"]').count() === 1, '已验收任务在已结束归档');
  await page.locator('.wv-seg [data-wv-action="filter"][data-filter="mine"]').click();
  assert.equal(await page.locator('[data-board-column="todo"] .wv-card').count(), 0, '本人需处理筛选不包含普通排队待办');

  // 6. 决策门队列（协作进度页）：自然语言原因 + 技术详情 + 批量标已读 + 归档
  await page.evaluate(() => document.querySelector('[data-page-target="coordinator"]').dispatchEvent(new MouseEvent('click', {bubbles: true})));
  await page.locator('#decision-gate-panel:not([hidden])').waitFor();
  await page.locator('#decision-gate-panel .decision-gate').first().waitFor();
  assert.match(await page.locator('#decision-gate-panel .decision-gate-reason').first().innerText(), /.{10,}/);
  await page.locator('#decision-gate-panel [data-gate-read-all]').click();
  await page.waitForFunction(async pid => {
    const r = await fetch(`/api/projects/${pid}/decision-gates`);
    const d = await r.json();
    return d.unreadCount === 0;
  }, projectId);

  await page.locator('#decision-gate-panel [data-gate-scope]').selectOption('archive');
  await page.waitForTimeout(200);
  await page.screenshot({path: join(output, 'decision-gates-archive.png'), animations: 'disabled'});
  shotCount++;
  await page.locator('#decision-gate-panel [data-gate-scope]').selectOption('mine');
  await page.setViewportSize({width: 390, height: 844});
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '390px 决策门面板无横向溢出');
  await page.screenshot({path: join(output, 'decision-gates-390.png'), animations: 'disabled'});
  shotCount++;

  // 7. 顶栏提醒收件箱：本人需处理与已结束归档筛选
  await page.locator('#task-feedback-open').click();
  await page.locator('#task-feedback-dialog[open]').waitFor();
  await page.locator('[data-feedback-filter="mine"]').click();
  await page.locator('[data-feedback-filter="archive"]').click();
  await page.screenshot({path: join(output, 'feedback-archive.png'), animations: 'disabled'});
  shotCount++;
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, [], '浏览器运行期间零 pageerror');
  assert.deepEqual(api404, [], '无 API 404');
  console.log(JSON.stringify({passed: true, screenshots: shotCount, output, themes: themeList.length}, null, 2));
} finally {
  await browser?.close();
  if (decoy && decoy.exitCode === null) { try { decoy.kill('SIGKILL'); } catch {} }
  await fixture.close();
}
