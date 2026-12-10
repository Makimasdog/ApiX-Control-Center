import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName = process.env.APIX_PLAYWRIGHT_MODULE ?? 'playwright';
const {chromium} = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const fixture = await startDeliveryFixture({startupMs:30000});
let browser;
try {
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1440, height:1000}});
  await fixture.authorize(page);
  await page.route('**/tree-harness', route => route.fulfill({contentType:'text/html', body:'<!doctype html><body></body>'}));
  await page.goto(fixture.origin + '/tree-harness');
  const pendingTree = Promise.withResolvers();
  await page.route('**/api/projects/next-project/files/tree?*', async route => {
    await route.fulfill({json:await pendingTree.promise});
  });
  const files = await page.evaluateHandle(async projectId => {
    const host = document.createElement('section');
    document.body.append(host);
    const {mountProjectFiles} = await import('/dist/web/project-files.js');
    const controller = mountProjectFiles(host);
    controller.setProject(projectId);
    return controller;
  }, fixture.projectId);
  const tree = page.getByRole('tree', {name:'项目文件列表'});
  await tree.getByRole('treeitem').first().waitFor();
  const rowsAtSwitch = await files.evaluate(controller => {
    controller.setProject('next-project');
    return document.querySelector('[data-tree-list]').querySelectorAll('[role="treeitem"]').length;
  });
  assert.equal(rowsAtSwitch, 0, '切换项目应同步移除旧文件树节点');
  await tree.getByText('正在读取目录…').waitFor();
  pendingTree.resolve({entries:[{name:'next.txt', path:'next.txt', kind:'file', ext:'.txt'}]});
  await tree.getByRole('treeitem', {name:'next.txt'}).waitFor();
  console.log('项目切换延迟目录回归通过');
} finally {
  await browser?.close();
  await fixture.close();
}
