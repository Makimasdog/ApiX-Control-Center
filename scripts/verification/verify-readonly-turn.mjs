import assert from 'node:assert/strict';
import {open, writeFile} from 'node:fs/promises';
import {join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

// 将工具结果和最终回复分开，验证用户在等待模型时实际能看到的内容。
const moduleName = process.env.APIX_PLAYWRIGHT_MODULE || 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const question = '请你阅读这个项目的agent.md文件，并向我讲清楚约束';
const rule = '入库之前必须运行风铃检查';
const answer = `已读取 Agent.md。${rule}。`;
const gate = Promise.withResolvers();
let hasRead = false;
let browser;
const fixture = await startDeliveryFixture({
  startupMs: 60000, requestMs: 30000, idleMs: 45000,
  async setup(root) {
    await writeFile(join(root, 'Agent.md'), rule);
    // 使本项目超出完整审查快照的文件大小上限，模拟截图中的扫描失败。
    const file = await open(join(root, 'large.bin'), 'w');
    try { await file.truncate(256 * 1024 * 1024 + 1); } finally { await file.close(); }
  },
  async decide(ctx, state) {
    const step = state.step ?? 0;
    state.step = step + 1;
    if (step === 0) return {action:'tool', tool:'list_files', args:{path:'.'}, message:'查看项目根目录'};
    if (step === 1) return {action:'tool', tool:'read_file', args:{path:'Agent.md'}, message:'读取文档中的约束'};
    hasRead = ctx.history.some(e => e.kind === 'tool_result' && e.body.tool === 'read_file' && JSON.stringify(e.body.result).includes(rule));
    await gate.promise;
    return {action:'finish', outcome:'completed', message:hasRead ? answer : '未读到约束'};
  },
});
try {
  const session = await fixture.request('/api/assistant/sessions', {projectId:fixture.projectId});
  browser = await chromium.launch({headless:true, executablePath:process.env.APIX_BROWSER_EXECUTABLE});
  const page = await browser.newPage({viewport:{width:1366,height:820}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await fixture.authorize(page);
  await page.addInitScript(({project, id}) => {
    localStorage.setItem('apix.selectedProject', project);
    localStorage.setItem('apix.assistant.' + project, id);
  }, {project:fixture.projectId,id:session.id});
  const sessionLoaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/assistant/sessions/' + session.id && response.ok());
  await page.goto(fixture.origin);
  await (await sessionLoaded).finished();
  await page.locator(`[data-tab="chat:${session.id}"]`).waitFor();
  const input = page.locator('#assistant-input');
  const transcript = page.locator('#assistant-transcript');
  await input.waitFor({state:'visible'});
  await input.fill(question);
  await input.press('Enter');
  const end = Date.now() + 45000;
  while (!hasRead && Date.now() < end) await page.waitForTimeout(100);
  const snapshot = await fixture.request('/api/assistant/sessions/' + session.id);
  if (!hasRead) console.error({calls:fixture.calls.length, status:snapshot.status, events:snapshot.events.map(e => e.kind), errors, draft:await input.inputValue(), message:await page.locator('#assistant-error').innerText()});
  assert(hasRead, '真实 read_file 结果须进入模型上下文');
  const badEvents = new Set(['task_baseline_required','task_baseline_limited','task_baseline','review_snapshot','completion_rejected','completion_unobserved']);
  const blocked = snapshot.events.filter(e => badEvents.has(e.kind)).map(e => e.kind);
  await page.waitForFunction(text => document.querySelector('#assistant-transcript')?.innerText.includes(text), question);
  const live = await page.waitForFunction(() => {
    const text = [...document.querySelectorAll('#assistant-transcript .assistant-turn')].map(e => e.innerText).join('\n');
    return text.includes('Agent.md') && /read_file|读取|读文件|已读/.test(text);
  }, null, {timeout:7000}).then(() => true, () => false);
  const visible = await transcript.innerText();
  const position = await transcript.evaluate(el => [...el.querySelectorAll('.assistant-turn,.assistant-message.from-user')].map(e => e.classList.contains('from-user') ? 'user' : 'agent'));
  gate.resolve();
  const final = await fixture.idle(session.id);
  console.log({blocked, live, position, status:final.status, answerDelivered:final.events.some(e => e.body?.content === answer)});
  assert.equal(position[0], 'user', '执行记录不可出现在用户消息之前');
  assert(live && !visible.includes(answer), '无需展开即可看到读取目标，回复仍在等待中');
  assert.deepEqual(blocked, []);
  assert.equal(final.status, 'completed');
  assert.equal(final.completionReview, null);
  assert.equal(final.events.filter(e => badEvents.has(e.kind)).length, 0);
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await page.reload();
    await transcript.getByText(answer, {exact:true}).waitFor({state:'visible'});
    const text = await transcript.innerText();
    assert.doesNotMatch(text, /task_baseline|已记录本次上下文占用|可信检查证据|验收契约|无法建立任务基线/);
    assert.equal(text.split(question).length, 2);
    assert(text.indexOf(question) < text.indexOf(answer));
    assert.equal(await transcript.getByText(answer, {exact:true}).count(), 1);
  }
  assert.deepEqual(errors, []);
  console.log('只读跨模块回归通过，Agent.md 的真实读取结果与回复一致，刷新后顺序正确。');
} finally {
  gate.resolve();
  await browser?.close();
  await fixture.close();
}
