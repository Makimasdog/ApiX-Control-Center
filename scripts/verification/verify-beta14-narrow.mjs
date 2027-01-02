// Beta 14 窄屏双模式回归：顶栏/输入区裁切、发送按钮、回底边界、更多弹层与费用提示一致性。
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const screenshotDir = process.env.APIX_NARROW_SHOTS;
const fixture = await startDeliveryFixture({name: '示例工作台项目', startupMs: 45000, requestMs: 30000});
let browser;
const results = [];
const check = (name, cond, detail = '') => {
  results.push({name, ok: Boolean(cond), detail});
  console.log((cond ? 'PASS' : 'FAIL'), name, detail);
  assert.ok(cond, `${name}: ${detail}`);
};
const geometry = () => {
  const overlaps = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
  const visible = el => Boolean(el && el.checkVisibility());
  const rect = el => el?.getBoundingClientRect().toJSON();
  const toolbar = [...document.querySelectorAll('.workspace-toolbar button')].filter(b => visible(b) && !b.closest('#topbar-overflow'))
    .map(b => ({t: b.textContent.trim().slice(0, 20), r: rect(b)}));
  const toolbarOverlaps = [];
  for (let i = 0; i < toolbar.length; i++) {
    for (let j = i + 1; j < toolbar.length; j++) {
      if (overlaps(toolbar[i].r, toolbar[j].r)) toolbarOverlaps.push([toolbar[i].t, toolbar[j].t]);
    }
  }
  const form = document.querySelector('#assistant-form');
  const formRect = rect(form);
  const controls = [...document.querySelectorAll('#assistant-form button, #assistant-form input, #assistant-form select, #assistant-form label, #assistant-form textarea')]
    .filter(visible).map(el => ({t: (el.getAttribute('aria-label') || el.title || el.textContent || el.id || el.tagName).trim().slice(0, 28), r: rect(el)}))
    .filter(x => x.r.width > 0 && x.r.height > 0);
  const clipped = controls.filter(x => x.r.right > formRect.right + 1 || x.r.right > innerWidth + 1)
    .map(x => `${x.t}@${Math.round(x.r.right)}`);
  const sendButton = document.querySelector('#assistant-form [aria-label="发送给 ApiX"]');
  const sendRect = visible(sendButton) ? rect(sendButton) : null;
  const sendOk = Boolean(sendRect && sendRect.width > 0 && sendRect.height > 0
    && sendRect.right <= formRect.right + 1 && sendRect.bottom <= formRect.bottom + 1 && sendRect.right <= innerWidth + 1);
  const box = document.querySelector('#assistant-transcript');
  const boxRect = rect(box);
  const bubbles = [...document.querySelectorAll('#assistant-transcript .chat-bubble')].filter(visible)
    .map(b => ({t: b.textContent.trim().slice(0, 20), r: rect(b)}))
    .filter(b => b.r.bottom > boxRect.top && b.r.top < boxRect.bottom);
  const scrollBtn = document.querySelector('#assistant-scroll-bottom');
  const btnRect = visible(scrollBtn) ? rect(scrollBtn) : null;
  const scrollConflicts = [];
  if (btnRect) {
    if (btnRect.bottom > formRect.top + 1) scrollConflicts.push('composer');
    for (const b of bubbles) if (overlaps(btnRect, b.r)) scrollConflicts.push('bubble:' + b.t);
    for (const sel of ['#assistant-pending', '#assistant-worker-interactions', '#ws-terminal-dock', '.ws-right-tabs']) {
      const el = document.querySelector(sel);
      if (el && visible(el) && overlaps(btnRect, rect(el))) scrollConflicts.push(sel);
    }
  }
  const overflowPopover = document.querySelector('#topbar-overflow');
  const overflowToggle = document.querySelector('#workspace-overflow-toggle');
  const moreRect = visible(overflowToggle) ? rect(overflowToggle) : null;
  const moreOpen = overflowPopover?.matches(':popover-open') ?? false;
  const moreBlock = moreOpen && visible(overflowPopover) ? rect(overflowPopover) : null;
  const moreConflicts = [];
  for (const target of [moreRect, moreBlock]) {
    if (!target) continue;
    for (const b of toolbar) {
      if (b.t === '更多 ▾') continue;
      if (overlaps(target, b.r)) moreConflicts.push(`${moreOpen ? 'popover' : 'toggle'}:${b.t}`);
    }
    for (const sel of ['#assistant-form', '#ws-terminal-dock', '.ws-right-tabs']) {
      const el = document.querySelector(sel);
      if (el && visible(el) && overlaps(target, rect(el))) moreConflicts.push(`${moreOpen ? 'popover' : 'toggle'}:${sel}`);
    }
    if (target.right > innerWidth + 1) moreConflicts.push(`${moreOpen ? 'popover' : 'toggle'}:overflow`);
  }
  return {
    mode: document.body.dataset.workspaceMode, w: innerWidth,
    toolbarOverlaps, toolbarOverflow: toolbar.filter(x => x.r.right > innerWidth + 1).map(x => x.t),
    clipped, sendOk, sendRect, collapsed: document.querySelector('#assistant-advanced-fields')?.hasAttribute('data-collapsed') ?? false,
    secondaryVis: [...document.querySelectorAll('#assistant-advanced-fields .assistant-media-controls, #assistant-advanced-fields .assistant-compose-mode, #assistant-model, #assistant-handoff-btn')].filter(visible).length,
    formScrollWidth: form.scrollWidth, formClientWidth: form.clientWidth,
    away: box.scrollHeight - box.scrollTop - box.clientHeight,
    boxH: boxRect.height,
    scrollVis: visible(scrollBtn), scrollHidden: scrollBtn.hidden, scrollConflicts, btnRect, formTop: formRect.top,
    moreVisible: Boolean(moreRect), moreOpen, moreConflicts,
    popoverTasks: moreOpen ? [...overflowPopover.querySelectorAll('[data-task-path]')].map(b => b.textContent.trim()) : [],
    projectChipVis: visible(document.querySelector('#assistant-compose-project')),
    hint: document.querySelector('#assistant-mode-hint')?.textContent ?? '',
    emergencyVis: visible(document.querySelector('#global-emergency-stop')),
    scrollWidth: document.documentElement.scrollWidth,
    ackBottom: document.querySelector('#assistant-mode-hint').getBoundingClientRect().bottom <= innerHeight,
  };
};
try {
  await writeFile(join(fixture.project, 'README.md'), '# 示例工作台项目\n\n这是一个用于体验 ApiX 的本地示例项目。\n');
  await writeFile(join(fixture.project, 'src', 'app.ts'), 'function greet(name: string) {\n  return "Hello, " + name;\n}\nconsole.log(greet("ApiX"));\n');
  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  const errors = [];
  for (const mode of ['simple', 'pro']) {
    const page = await browser.newPage({viewport: {width: 390, height: 844}, reducedMotion: 'reduce'});
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(`${mode}: ${e.message}`));
    await fixture.authorize(page);
    await page.goto(fixture.origin);
    await page.waitForTimeout(900);
    if (await page.evaluate(() => document.body.dataset.workspaceMode) !== mode) {
      await page.locator('#workspace-mode').click();
    }
    await page.locator('#assistant-new').click();
    await page.waitForFunction(() => Boolean(document.querySelector('.assistant-welcome')));
    await page.waitForTimeout(300);
    if (screenshotDir) await page.screenshot({path: join(screenshotDir, `after-${mode}-idle.png`)});
    const idle = await page.evaluate(geometry);
    check(`${mode} 390 欢迎页顶栏零互压与零越界`, idle.toolbarOverlaps.length === 0 && idle.toolbarOverflow.length === 0, JSON.stringify({o: idle.toolbarOverlaps, f: idle.toolbarOverflow}));
    check(`${mode} 390 欢迎页输入区无裁切`, idle.clipped.length === 0 && idle.formScrollWidth <= idle.formClientWidth + 1, JSON.stringify(idle.clipped));
    check(`${mode} 390 欢迎页高级选项保持折叠且仅保留发送按钮`, idle.collapsed && idle.secondaryVis === 0 && idle.sendOk,
      JSON.stringify({collapsed: idle.collapsed, secondaryVis: idle.secondaryVis, send: idle.sendRect}));
    check(`${mode} 390 折叠高级选项时发送按钮可见且不越界`, idle.sendOk, JSON.stringify(idle.sendRect));
    check(`${mode} 390 欢迎页隐藏重复项目名`, !idle.projectChipVis);
    check(`${mode} 390 欢迎页消息区可读高度`, idle.boxH >= 180, 'h=' + idle.boxH);
    check(`${mode} 390 欢迎页离线费用提示与权限提示`, /不产生外部模型费用/.test(idle.hint) && /可修改文件、运行命令/.test(idle.hint), idle.hint);
    check(`${mode} 390 急停可用且底部提示不截断`, idle.emergencyVis && idle.ackBottom && idle.scrollWidth <= 390);
    if (mode === 'pro') {
      check('pro 390 更多入口位于顶栏且不覆盖底栏与输入区', idle.moreVisible && idle.moreConflicts.length === 0, JSON.stringify({vis: idle.moreVisible, c: idle.moreConflicts}));
      await page.locator('#workspace-overflow-toggle').click();
      await page.waitForTimeout(150);
      const opened = await page.evaluate(geometry);
      check('pro 390 更多弹层含任务入口且不覆盖顶栏/底栏/输入区', opened.moreOpen && ['开任务', '看进度', '验收'].every(t => opened.popoverTasks.includes(t)) && opened.moreConflicts.length === 0,
        JSON.stringify({open: opened.moreOpen, tasks: opened.popoverTasks, c: opened.moreConflicts}));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    } else {
      check('simple 390 不显示更多入口', !idle.moreVisible);
    }

    await page.locator('#assistant-input').click();
    await page.locator('#assistant-input').fill('你好，介绍一下这个项目');
    await page.locator('#assistant-form [aria-label="发送给 ApiX"]').click();
    await page.waitForTimeout(2300);
    if (screenshotDir) await page.screenshot({path: join(screenshotDir, `after-${mode}-sent.png`)});
    const sent = await page.evaluate(geometry);
    check(`${mode} 390 发送后顶栏零互压`, sent.toolbarOverlaps.length === 0 && sent.toolbarOverflow.length === 0, JSON.stringify(sent.toolbarOverlaps));
    check(`${mode} 390 发送后输入区无右裁切`, sent.clipped.length === 0 && sent.formScrollWidth <= sent.formClientWidth + 1, JSON.stringify(sent.clipped));
    check(`${mode} 390 发送后离线费用提示一致`, /不产生外部模型费用/.test(sent.hint) && /可修改文件、运行命令/.test(sent.hint), sent.hint);

    // 展开高级选项增加消息滚动量，再折叠并滚到顶部，稳定制造明显离底状态。
    await page.locator('#assistant-advanced-toggle').click();
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const box = document.querySelector('#assistant-transcript');
      box.scrollTop = 0;
      box.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(120);
    await page.locator('#assistant-advanced-toggle').click();
    await page.waitForTimeout(300);
    if (screenshotDir) await page.screenshot({path: join(screenshotDir, `after-${mode}-scrolled.png`)});
    const scrolled = await page.evaluate(geometry);
    check(`${mode} 390 上滚后回底按钮可见且在输入区上方安全条带`, scrolled.away >= 100 && scrolled.scrollVis && !scrolled.scrollHidden
      && scrolled.btnRect.bottom <= scrolled.formTop + 1 && scrolled.scrollConflicts.length === 0,
      JSON.stringify({away: scrolled.away, btnBottom: scrolled.btnRect?.bottom, formTop: scrolled.formTop, c: scrolled.scrollConflicts}));
    await page.locator('#assistant-scroll-bottom').click();
    await page.waitForTimeout(200);
    const bottom = await page.evaluate(geometry);
    check(`${mode} 390 真实点击回底归底并收起`, bottom.away <= 4 && bottom.scrollHidden, JSON.stringify({away: bottom.away, hidden: bottom.scrollHidden}));
    await page.close();
  }
  // 桌面复核：1366 欢迎页保留项目 chip、输入区无裁切、离线提示一致且无互压。
  const desktop = await browser.newPage({viewport: {width: 1366, height: 900}, reducedMotion: 'reduce'});
  desktop.on('pageerror', e => errors.push('desktop: ' + e.message));
  await fixture.authorize(desktop);
  await desktop.goto(fixture.origin);
  await desktop.waitForTimeout(900);
  const wide = await desktop.evaluate(geometry);
  check('1366 欢迎页保留项目名', wide.projectChipVis);
  check('1366 顶栏零互压与零越界', wide.toolbarOverlaps.length === 0 && wide.toolbarOverflow.length === 0, JSON.stringify(wide.toolbarOverlaps));
  check('1366 输入区无右裁切', wide.clipped.length === 0 && wide.formScrollWidth <= wide.formClientWidth + 1, JSON.stringify(wide.clipped));
  check('1366 离线费用提示一致', /不产生外部模型费用/.test(wide.hint) && /可修改文件、运行命令/.test(wide.hint), wide.hint);
  check('无页面报错', errors.length === 0, errors.join('|'));
  console.log('SUMMARY', JSON.stringify({passed: results.filter(r => r.ok).length, total: results.length}));
} finally {
  await browser?.close();
  await fixture.close();
}
