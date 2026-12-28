import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDeliveryFixture } from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);

const fixture = await startDeliveryFixture({ startupMs: 20000 });
const output = resolve('.tmp-flow-builder-review');
let browser;

try {
  await mkdir(output, { recursive: true });
  // APIX_BROWSER_EXECUTABLE 与其它校验脚本同口径：没有下载 Playwright 浏览器时用本机 Edge/Chrome。
  browser = await chromium.launch({ headless: true, ...(process.env.APIX_BROWSER_EXECUTABLE ? { executablePath: process.env.APIX_BROWSER_EXECUTABLE } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 页面在请求进行中会忽略新的点击（防重复提交），点击前先等它空闲，否则点击会被静默丢掉。
  const idle = () => page.waitForFunction(() => !document.querySelector('#page-flow-builder')?.dataset.fbBusy, null, { timeout: 20000 });
  const click = async (selector) => {
    await idle();
    await page.locator(selector).click();
  };

  await fixture.authorize(page);
  await page.goto(fixture.origin);

  const baselineCalls = fixture.calls.length;
  // Navigate to flow-builder page via menu popover
  await page.locator('#sidebar-more-popover summary').click();
  await page.locator('.nav-item[data-page-target="flow-builder"]').click();
  await page.locator('#page-flow-builder.active-page').waitFor();
  await page.locator('[data-fb-node="plan-1"]').waitFor();

  // ── ISS-019.1：还没有任何角色时，「校验 DAG」必须把未绑定员工说清楚并给出真实团队入口 ──
  await click('[data-fb-validate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('尚未绑定员工'));
  const diagText = await page.locator('[data-fb-diagnostics]').innerText();
  assert(diagText.includes('尚未绑定员工'), '节点未绑定员工时校验必须给出明确警告，而不是只显示校验通过');
  assert(diagText.includes('团队'), '未绑定员工的警告要指向真实的团队/角色入口');
  const teamEntry = page.locator('[data-fb-notice-actions] [data-fb-goto-team]');
  assert.equal(await teamEntry.isVisible(), true, '未绑定员工时必须出现「前往团队创建角色」按钮');
  await teamEntry.click();
  // 真实入口：页头「团队」按钮打开的 #team-roles 弹窗。
  await page.locator('#team-roles').waitFor({ state: 'visible' });
  await page.locator('#team-roles [data-close]').click();
  await page.locator('#team-roles').waitFor({ state: 'hidden' });

  // 建好角色后回来点「刷新数据」：旧的红色报错横幅必须消失（ISS-019.1）。
  // 生成计划前必须先有目标，否则报的是「请先输入工作流目标」而不是缺角色。
  await page.locator('[data-fb-goal]').fill('验证可视化工作流计划生成');
  await click('[data-fb-generate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('未绑定可用员工'));
  assert.equal(await page.locator('[data-fb-notice-actions] [data-fb-goto-team]').isVisible(), true, '生成计划报未绑定员工时也要给出团队入口');
  await fixture.request('/api/employees', { name: '流程开发员', runtime: 'codex', role: 'developer' });
  await click('[data-fb-refresh]');
  await page.waitForFunction(() => !document.querySelector('[data-fb-notice]')?.textContent?.trim(), null, { timeout: 15000 });
  assert.equal((await page.locator('[data-fb-notice]').innerText()).trim(), '', '刷新成功后不得残留上一次的红色报错横幅');
  assert.equal(await page.locator('[data-fb-notice-actions] [data-fb-goto-team]').isVisible(), false, '报错消失后团队入口也应一并收起');

  // Verify capability badges reflect real per-runtime enforcement
  await page.waitForFunction(() => document.querySelector('[data-fb-capabilities]')?.textContent?.includes('模型覆盖 (pi/codex/claude)'));
  const capText = await page.locator('[data-fb-capabilities]').innerText();
  assert(capText.includes('模型覆盖 (pi/codex/claude)'), '必须显示模型覆盖支持范围');
  assert(capText.includes('权限只能收紧'), '必须显示权限只能收紧承诺');
  assert(capText.includes('工具白名单 (claude)'), '必须显示工具白名单支持范围');
  assert(capText.includes('硬费用门拦截'), '必须显示费用门支持状态');
  assert(capText.includes('人工审批门'), '必须显示人工审批门支持状态');

  // Add a node via palette button & validate DAG
  await click('[data-fb-add="agent"]');
  assert.equal(await page.locator('.fb-node').count(), 4);

  // Delete the added node
  await click('[data-fb-delete-selected]');
  assert.equal(await page.locator('.fb-node').count(), 3);

  // Save a template and verify it appears in template select
  await page.locator('[data-fb-template-id]').fill('ui-test-flow');
  await page.locator('[data-fb-template-name]').fill('界面测试模板');
  await click('[data-fb-save-template]');
  await page.waitForFunction(() => document.querySelector('[data-fb-template-select]')?.textContent?.includes('界面测试模板'));
  assert(await page.locator('[data-fb-template-select]').innerText().then((t) => t.includes('界面测试模板')));

  // Validate DAG via server endpoint
  await click('[data-fb-validate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('校验通过'));

  // ── ISS-019.1：已有员工时明确解绑单个节点，不得静默回填；校验告警、生成计划可见报错 ──
  await page.locator('[data-fb-node="plan-1"]').click();
  await page.locator('[data-fb-prop="employeeId"]').selectOption('');
  assert.equal(await page.locator('[data-fb-prop="employeeId"]').inputValue(), '', '解绑后节点员工应保持为空');
  const inspectorText = await page.locator('[data-fb-inspector]').innerText();
  assert.equal(inspectorText.includes('<small'), false, `节点属性区不得把 <small 源码渲染成纯文本：${inspectorText}`);
  assert.equal(inspectorText.includes('<button'), false, `节点属性区不得把 <button 源码渲染成纯文本：${inspectorText}`);
  assert.equal(await page.locator('[data-fb-inspector] [data-fb-goto-team]').isVisible(), true, '节点属性区内联的「前往团队创建角色」应为真实可点按钮');
  assert((await page.locator('[data-fb-diagnostics]').innerText()).includes('尚未绑定员工'), '解绑单个节点后校验摘要应立即告警，不得残留旧的绿字通过');
  await click('[data-fb-validate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('尚未绑定员工'));
  assert.equal(await page.locator('[data-fb-notice-actions] [data-fb-goto-team]').isVisible(), true, '解绑节点校验告警时必须显示前往团队入口');
  await click('[data-fb-refresh]');
  await idle();
  await page.locator('[data-fb-node="plan-1"]').click();
  assert.equal(await page.locator('[data-fb-prop="employeeId"]').inputValue(), '', '刷新数据不得静默回填已明确解绑的节点');
  await page.locator('[data-fb-goal]').fill('测试解绑报错可见反馈');
  await click('[data-fb-generate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('未绑定可用员工'));
  assert.equal(await page.locator('[data-fb-notice]').isVisible(), true, '解绑节点生成计划必须弹出可见报错横幅');
  assert.equal(await page.locator('[data-fb-notice-actions] [data-fb-goto-team]').isVisible(), true, '解绑节点生成计划报错应显示前往团队入口');
  // 重新绑定回可用员工，继续后续正常计划生成断言
  const firstEmpValue = await page.locator('[data-fb-prop="employeeId"] option').nth(1).getAttribute('value');
  await page.locator('[data-fb-prop="employeeId"]').selectOption(firstEmpValue);
  await click('[data-fb-validate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('校验通过'));

  // Generate a real plan without launching any real model/CLI
  await page.locator('[data-fb-goal]').fill('验证可视化工作流计划生成');
  await click('[data-fb-generate]');
  await page.waitForFunction(() => document.querySelector('[data-fb-runs]')?.textContent?.includes('人工方案确认'));

  // Approve human gate node directly in UI
  await idle();
  await page.locator('[data-fb-gate-approve]').first().click();
  await page.waitForFunction(() => document.querySelector('[data-fb-notice]')?.textContent?.includes('已批准人工门'));

  // ── ISS-019.3：两份工作流的审批门卡片必须能区分所属计划/目标，按钮文案不粘连 ──
  for (const goal of ['台账0193-计划甲', '台账0193-计划乙']) {
    await page.locator('[data-fb-goal]').fill(goal);
    await click('[data-fb-generate]');
    await page.waitForFunction((g) => document.querySelector('[data-fb-runs]')?.textContent?.includes(g), goal);
  }
  await page.evaluate(() => document.querySelector('.nav-item[data-page-target="coordinator"]').click());
  await page.locator('#page-coordinator.active-page').waitFor();
  await page.locator('#decision-gate-panel [data-gate-plan]').first().waitFor({ timeout: 20000 });
  const gatePlans = await page.locator('#decision-gate-panel [data-gate-plan]').evaluateAll((els) => els.map((el) => el.textContent.trim()));
  assert(gatePlans.length >= 2, `应至少有两张审批门卡片：${JSON.stringify(gatePlans)}`);
  assert(new Set(gatePlans).size >= 2, `审批门卡片必须能区分属于哪份计划/目标：${JSON.stringify(gatePlans)}`);
  assert(gatePlans.some((text) => text.includes('台账0193-计划甲')) && gatePlans.some((text) => text.includes('台账0193-计划乙')), '卡片摘要要带上计划名与目标');
  // 按钮与说明分开：不再出现「打开看板换 Agent / 更多操作」这种粘连文案。
  const boardTexts = await page.locator('#decision-gate-panel [data-gate-task-board]').evaluateAll((els) => els.map((el) => el.textContent.trim()));
  assert(boardTexts.length > 0, '审批门卡片应提供打开看板的按钮');
  assert(boardTexts.every((text) => !/看板换\s*Agent|更多操作/.test(text)), `看板按钮文案仍粘连：${JSON.stringify(boardTexts)}`);
  assert.equal(await page.locator('#decision-gate-panel [data-gate-board-hint]').count() > 0, true, '换 Agent/更多操作的说明应与按钮分开显示');
  // 同页空态不再与卡片矛盾：明确区分「协作流程会话」与「独立审批决策」。
  const emptyNote = await page.locator('[data-coord-empty-note]').innerText();
  assert(emptyNote.includes('独立审批决策'), `空态文案要说明另有独立审批决策待拍板：${emptyNote}`);
  assert(emptyNote.includes('不会互相计入'), `空态文案要说明两套口径不互相计入：${emptyNote}`);

  // 回到工作流编排页再截图（上面的审批门断言在协作进度页）
  await page.locator('#page-coordinator').getByRole('button', { name: '工作流编排与审批' }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('#page-flow-builder.active-page').waitFor();
  // Responsive & light/dark theme checks (1440px and 390px)
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1050 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `${theme} ${width}px 不应出现页面横向溢出`);
      await page.screenshot({ animations: 'disabled', path: join(output, `flow-builder-${theme}-${width}.png`) });
    }
  }

  await page.setViewportSize({ width: 1440, height: 1050 });
  const runs = `/api/projects/${fixture.projectId}/flow-runs`;
  const { run } = await fixture.request(runs, { goal: '旧目标', definition: {
    nodes: [{ id: 'approval', type: 'gate', label: '审批' }], edges: [],
  } });
  await fixture.request(`${runs}/${run.id}/nodes/approval/gate`, { approved: true });
  await click('[data-fb-refresh]');
  await page.locator('[data-fb-source]').selectOption(run.planId);
  await click('[data-fb-add="agent"]');
  await page.locator('[data-fb-prop="label"]').fill('草稿节点');
  await page.locator('[data-fb-connect-source]').selectOption('plan-1');
  await click('[data-fb-connect-add]');
  await page.locator('[data-fb-goal]').fill('草稿目标');
  await page.locator('[data-fb-run-name]').fill('草稿流程');
  await page.locator('[data-fb-template-name]').fill('草稿模板');
  const draft = () => page.evaluate(() => ({
    fields: ['goal', 'run-name', 'template-name', 'template-id', 'template-select'].map(key => document.querySelector(`[data-fb-${key}]`).value),
    nodes: [...document.querySelectorAll('[data-fb-node]')].map(el => [el.dataset.fbNode, el.getAttribute('aria-label')]),
    edges: [...document.querySelectorAll('[data-fb-edge]')].map(el => el.dataset.fbEdge),
  }));
  const original = await draft();
  const added = original.nodes.find(([, label]) => label.includes('草稿节点'));
  assert.ok(added && original.edges.includes(`plan-1->${added[0]}`));
  const prompts = [];
  for (const accept of [false, true]) {
    await page.locator('[data-fb-new-name]').fill(accept ? '复用审批' : '仅保存审批');
    await click('[data-fb-convert]');
    await page.locator('#confirm-dialog[open]').waitFor();
    prompts.push(await page.locator('#confirm-message').innerText());
    await page.locator(accept ? '#confirm-accept' : '#confirm-cancel').click();
    await idle();
    if (!accept) {
      assert.deepEqual(await draft(), original);
      assert.match(await page.locator('[data-fb-template-select]').innerText(), /仅保存审批/);
    }
  }
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(text => text.includes('替换当前画布') && text.includes('保留当前草稿')));
  assert.deepEqual((await draft()).nodes.map(([id]) => id), ['step-1']);
  assert.deepEqual((await draft()).edges, []);
  assert.equal(await page.locator('[data-fb-run-name]').inputValue(), '');
  assert.equal(await page.locator('[data-fb-template-name]').inputValue(), '复用审批');
  assert.equal(await page.locator('[data-fb-goal]').inputValue(), '');
  await page.locator('[data-fb-run-name]').fill('本次审批');
  await page.locator('[data-fb-goal]').fill('本次目标');
  const dialogs = [];
  const readAndAccept = async () => {
    await page.locator('#confirm-dialog[open]').waitFor();
    dialogs.push(await page.locator('#confirm-message').innerText());
    await page.locator('#confirm-accept').click();
  };
  const before = (await fixture.request(runs)).runs.length;
  await click('[data-fb-preview]');
  await readAndAccept();
  assert.equal((await fixture.request(runs)).runs.length, before);
  await click('[data-fb-generate-run]');
  await readAndAccept();
  await idle();
  assert.equal(dialogs.length, 2);
  assert.ok(dialogs.every(text => text.includes('本次审批') && text.includes('本次目标') && !text.includes('旧目标')));
  const created = (await fixture.request(runs)).runs.find(item => item.name === '本次审批');
  assert.equal(created.status, 'awaiting_approval');
  assert.notEqual(created.planId, run.planId);
  assert.deepEqual(errors, [], '页面不应有运行时 JS 错误');
  console.log(JSON.stringify({ passed: true, mockModelCalls: fixture.calls.length - baselineCalls, output }));
} finally {
  await browser?.close();
  await fixture.close();
}
