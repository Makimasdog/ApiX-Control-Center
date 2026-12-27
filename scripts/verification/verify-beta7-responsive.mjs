// 窄屏与桌面布局验收：侧栏设置入口、输入区点击热区、composer 选择器与状态胶囊。
// 全部断言基于真实 elementFromPoint 命中与真实点击，不使用合成事件。
import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const app = await startDeliveryFixture({
  startupMs: 45000,
  usage: {prompt_tokens: 64, completion_tokens: 42},
  decide: () => ({action: 'finish', outcome: 'completed', message: '本地布局校验完成'}),
});
const errors = [];
let browser;

// 页面侧测量工具：命中、可读宽度、几何关系。
const probeSource = () => {
  const rect = el => {
    const box = el.getBoundingClientRect();
    return {x: box.x, y: box.y, w: box.width, h: box.height, right: box.right, bottom: box.bottom};
  };
  const hit = el => {
    const box = el.getBoundingClientRect();
    const found = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return {
      box: rect(el),
      text: (el.innerText || el.value || '').trim().slice(0, 40),
      hit: found ? `${found.tagName}#${found.id}.${found.className}` : null,
      self: found ? el.contains(found) || found === el : false,
      inViewport: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
      coveredByBottomBar: (() => {
        const bar = document.querySelector('#ws-right');
        if (!bar) return false;
        const b = bar.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) return false;
        return box.bottom > b.top && box.top < b.bottom;
      })(),
    };
  };
  const readable = el => {
    const style = getComputedStyle(el);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const text = el.selectedOptions?.[0]?.textContent ?? el.textContent ?? '';
    const inset = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
      .reduce((sum, key) => sum + parseFloat(style[key]), 0);
    return {
      text: text.trim(),
      textWidth: Math.round(ctx.measureText(text.trim()).width * 10) / 10,
      clientWidth: el.clientWidth,
      usable: Math.round((el.clientWidth - inset) * 10) / 10,
      overflow: style.overflow,
      box: rect(el),
    };
  };
  window.__probe = {rect, hit, readable};
};

try {
  browser = await chromium.launch({headless: true, channel: process.env.APIX_BROWSER_CHANNEL});
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));
  // 本脚本只点「降级为逐次确认」，因此只接受文案确为降级的 confirm，其余弹窗一律拒绝并记录。
  const dialogs = {accepted: [], unexpected: []};
  page.on('dialog', async dialog => {
    const message = dialog.message();
    if (dialog.type() === 'confirm' && /^把本项目的执行方式降为「/.test(message)) {
      dialogs.accepted.push(message);
      await dialog.accept();
      return;
    }
    dialogs.unexpected.push({type: dialog.type(), message});
    await dialog.dismiss();
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
  await page.addInitScript(probeSource);
  await app.authorize(page);
  await page.goto(app.origin);
  await page.locator('#assistant-input').waitFor();

  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const resize = async (width, height) => {
    await page.setViewportSize({width, height});
    await frames();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} 页面横向溢出`);
  };
  const hit = (selector, label) => page.evaluate(([sel, name]) => {
    const el = document.querySelector(sel);
    if (!el) return {missing: true, label: name};
    return {...window.__probe.hit(el), label: name};
  }, [selector, label]);
  const readable = (selector, label) => page.evaluate(([sel, name]) => {
    const el = document.querySelector(sel);
    if (!el) return {missing: true, label: name};
    return {...window.__probe.readable(el), label: name};
  }, [selector, label]);

  // ---------- ISS-004：窄屏侧栏设置入口必须真实可见、命中自身、点击可用 ----------
  for (const [width, height] of [[390, 844], [320, 720]]) {
    await resize(width, height);
    if (await page.locator('#main-navigation').evaluate(el => el.inert)) await page.locator('#assistant-menu').click();
    await page.locator('#main-navigation').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    await page.locator('#main-navigation').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await frames();
    // 关闭的「更多」气泡里那份不可见副本不算入口：必须有一个真正可见的设置按钮。
    const visible = page.locator('#sidebar-settings-entry');
    assert.equal(await visible.count(), 1, `${width} 侧栏应有且仅有一个可见的设置入口`);
    // 常显入口不复用 [data-page-target]，文档里仍只有「更多」气泡内那一个，程序跳转路径不变。
    assert.equal(await page.locator('[data-page-target="settings"]').count(), 1, `${width} [data-page-target=settings] 出现多命中`);
    const entry = await page.evaluate(() => {
      const el = document.querySelector('#sidebar-settings-entry');
      return el ? {...window.__probe.hit(el), label: 'sidebarSettings'} : {missing: true};
    });
    console.log({width, height, sidebarSettings: entry});
    assert.equal(entry.self, true, `设置入口中心被 ${entry.hit} 覆盖`);
    assert.equal(entry.inViewport, true, '设置入口未完整位于视口内');
    await visible.click();
    await page.locator('#page-settings.active-page').waitFor();
    // 回到主对话，供后续输入区断言使用
    if (await page.locator('#main-navigation').evaluate(el => el.inert)) {
      await page.locator('#navigation-toggle:visible, #assistant-menu:visible').first().click();
      await page.locator('#main-navigation').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    }
    await page.locator('#main-navigation').evaluate(el => { el.scrollTop = 0; });
    await page.locator('#main-navigation [data-page-target="assistant"]').first().click();
    await page.locator('#assistant-input').waitFor();
  }

  // ---------- 回复完成后的输入区（390×844） ----------
  await resize(390, 844);
  await page.locator('#assistant-input').fill('你好，帮我看下项目说明');
  await page.locator('#assistant-form .send-button').click();
  await page.locator('#assistant-transcript').getByText('本地布局校验完成', {exact: false}).first().waitFor();
  await page.locator('#assistant-transcript[data-busy=false]').waitFor();
  await page.locator('[data-telemetry-tokens]').filter({hasText: '64'}).waitFor();
  await frames();

  await page.locator('#assistant-menu').click();
  await page.locator('#main-navigation').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const search = page.locator('#assistant-history-search');
  await search.fill('你好');
  await page.locator('#sidebar-thread-count').filter({hasText:'匹配 1'}).waitFor();
  await frames();
  const match = await hit('[data-history-open]', 'historyMatch');
  assert.ok(match.self && match.inViewport, '窄屏搜索结果应直接可点击');
  await search.fill('');
  await page.keyboard.press('Escape');
  await frames();
  // ISS-005：透明文件输入不能越出附件 label 吃掉相邻按钮的点击。
  const attach = await page.evaluate(() => {
    const label = document.querySelector('.attach-control');
    const input = document.querySelector('#assistant-attachments');
    const box = label.getBoundingClientRect();
    const outside = document.elementFromPoint(box.x + box.width / 2, box.bottom + 2);
    const inside = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return {
      label: window.__probe.rect(label),
      input: window.__probe.rect(input),
      spill: document.elementFromPoint(box.x + box.width / 2, box.bottom + 2) === input,
      insideHitsInput: inside === input,
      outside: outside ? `${outside.tagName}#${outside.id}.${outside.className}` : null,
    };
  });
  console.log({attach});
  assert.equal(attach.spill, false, '文件输入覆盖层越出附件 label 边界并拦截了相邻点击');
  assert.equal(attach.insideHitsInput, true, '附件 label 中心不再命中文件输入');

  const detailsButton = await hit('[data-telemetry-open-details]', 'usageDetails');
  console.log({usageDetails: detailsButton});
  assert.equal(detailsButton.self, true, `「详细用量」中心被 ${detailsButton.hit} 覆盖`);
  assert.equal(detailsButton.inViewport, true, '「详细用量」未完整位于视口内');
  await page.locator('[data-telemetry-open-details]').click();
  // 只打开用量明细面板，不连带展开/收起用量条本身。
  await page.locator('#page-assistant.show-inspector').waitFor();
  assert.equal(await page.locator('#assistant-telemetry').evaluate(el => el.open), false, '点「详细用量」不应切换用量条折叠状态');
  console.log({usagePanel: 'opened'});
  // 窄屏下详情抽屉是覆盖层，用抽屉自己的关闭按钮真实关掉再继续操作输入区。
  await page.locator('#inspector-close').click();
  await page.waitForFunction(() => !document.querySelector('#page-assistant')?.classList.contains('show-inspector'));
  await frames();

  // ISS-005：权限来源说明展开后，降级按钮必须完整可见可点。
  await page.locator('#assistant-mode-source summary').click();
  await frames();
  const downgrade = await hit('[data-downgrade-mode]', 'downgradeMode');
  const originBox = await page.locator('.policy-source-fold > span').boundingBox();
  assert.ok(originBox && downgrade.box.y >= originBox.y + originBox.height, '权限变更按钮应独立于授权记录');
  console.log({downgradeMode: downgrade});
  assert.equal(downgrade.self, true, `「降级为逐次确认」中心被 ${downgrade.hit} 覆盖`);
  assert.equal(downgrade.inViewport, true, '「降级为逐次确认」未完整位于可视区');
  await page.locator('[data-downgrade-mode]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-execution-mode')?.value === 'ask_approval', null, {timeout: 15000})
    .catch(async error => {
      const state = await page.evaluate(() => ({
        value: document.querySelector('#assistant-execution-mode')?.value,
        error: document.querySelector('#assistant-error')?.textContent ?? '',
        source: document.querySelector('#assistant-mode-source')?.textContent ?? '',
        dialogs,
      }));
      throw new Error(`点击「降级为逐次确认」未把执行方式改成逐次确认：${JSON.stringify(state)} / ${error.message}`);
    });
  console.log({downgradeMode: 'clicked'});

  // ---------- ISS-012：窄屏 composer 选择器可读宽度 ----------
  for (const [width, height] of [[390, 844], [320, 720]]) {
    await resize(width, height);
    for (const [selector, label] of [['#assistant-work-mode', 'workMode'], ['#assistant-execution-mode', 'executionMode']]) {
      const value = await readable(selector, label);
      console.log({width, height, ...value});
      assert(value.clientWidth >= 40, `${label} 被压缩到 ${value.clientWidth}px`);
      assert(value.usable >= value.textWidth + 14, `${label} 文案 ${value.textWidth}px 在 ${value.usable}px 内被裁切`);
    }
    const agent = await readable('#assistant-agent-select', 'agentSelect');
    console.log({width, height, ...agent});
    assert(agent.clientWidth >= 140, `消息接收方选择器被压缩到 ${agent.clientWidth}px`);
    assert(agent.usable >= agent.textWidth + 14, `消息接收方文案 ${agent.textWidth}px 在 ${agent.usable}px 内被裁切`);
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(pageOverflow, false, `${width}×${height} 页面出现横向溢出`);
  }

  // ---------- ISS-012：桌面端长提示胶囊不得挤压/遮挡执行方式 ----------
  await resize(1440, 900);
  // 「恢复 ApiX 默认模型」成功后写下的状态文案是这条布局里最长的胶囊来源。
  await page.locator('#assistant-model .conversation-model-options > summary').click();
  await page.locator('#assistant-model .conversation-model-options [data-use-global-model]').click();
  await page.locator('#assistant-model .conversation-model-feedback').filter({hasText: '已使用当前应用的服务地址'}).waitFor();
  await frames();
  const desktop = await page.evaluate(() => {
    const pill = document.querySelector('#assistant-model .conversation-model-feedback');
    const select = document.querySelector('#assistant-execution-mode');
    const p = window.__probe.rect(pill), s = window.__probe.rect(select);
    return {
      pill: {...p, text: pill.textContent},
      select: {...window.__probe.readable(select), hit: window.__probe.hit(select)},
      overlap: !(p.right <= s.x || p.x >= s.right || p.bottom <= s.y || p.y >= s.bottom),
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  console.log({desktop});
  assert.equal(desktop.overlap, false, '状态胶囊压住了执行方式选择器');
  assert.equal(desktop.select.hit.self, true, `执行方式中心被 ${desktop.select.hit.hit} 覆盖`);
  assert(desktop.select.usable >= desktop.select.textWidth + 14, `桌面端执行方式文案 ${desktop.select.textWidth}px 被裁切`);
  assert.equal(desktop.pageOverflow, false, '桌面端横向溢出');
  await page.locator('#assistant-execution-mode').selectOption('read_only');
  await page.waitForFunction(() => document.querySelector('#assistant-execution-mode')?.value === 'read_only');
  assert.deepEqual(errors, []);
  assert.equal(dialogs.accepted.length, 1, '降级确认弹窗应恰好出现一次');
  assert.deepEqual(dialogs.unexpected, [], '出现未预期的弹窗');
  console.log(JSON.stringify({passed: true, widths: [390, 320, 1440], errors: errors.length}));
} finally {
  await browser?.close();
  await app.close();
}
