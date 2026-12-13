import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { createHttpHandler } from '../src/infrastructure/http-handler.mjs';

async function start(t, overrides = {}) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  server.on('request', createHttpHandler({
    root: resolve(import.meta.dirname, '..'), port,
    ownerAccess: { authorized: () => true, cookie: () => 'test=1' },
    apiRoutes: [], ...overrides,
  }));
  return (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options);
}

function post(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

test('入口先拒绝非法路径和跨站请求，再校验所有者身份', async t => {
  let checks = 0;
  const request = await start(t, { ownerAccess: { authorized() { checks++; return false; } } });
  assert.equal((await request('/api/%')).status, 400);
  assert.equal((await request('/api/projects/p/knowledge', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal(checks, 0);
  assert.equal((await request('/api/projects/p/knowledge')).status, 401);
  assert.equal(checks, 1);
  assert.match(await (await request('/')).text(), /<html/i);
  assert.equal((await request('/server.mjs')).status, 404);
  const head = await request('/owner-login.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('Agent 写入前重新验证身份，凭据失效时不执行工具', async t => {
  let checks = 0, calls = 0;
  const request = await start(t, {
    ownerAccess: { authorized: () => false },
    agent: {
      authenticateAgent() {
        if (++checks === 2) throw new Error('expired');
        return {};
      },
      invokeAgentTool() { calls++; },
    },
  });
  const response = await request('/api/agent/tools/search', post({}));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'AGENT_UNAUTHORIZED');
  assert.equal(checks, 2);
  assert.equal(calls, 0);
});

test('项目专用路由优先，审计只读，知识库按字节限制上传和搜索', async t => {
  const request = await start(t, {
    projectTools: { knowledgeBase: {
      read: (project, citation) => ({ project, citation }),
      upload: (_, input) => input.text.length,
    } },
    apiRoutes: [{ method: 'GET', pattern: /^\/api\/projects\//, handler: () => 'fallback' }],
  });
  const source = await request('/api/projects/p/knowledge/source?citation=a%2Bb');
  assert.deepEqual(await source.json(), { project: 'p', citation: 'a+b' });
  assert.equal((await request('/api/projects/p/tool-access/audit', post({}))).status, 405);
  const text = '测'.repeat(10000);
  assert.equal((await request('/api/projects/p/knowledge/search', post({ query: text }))).status, 413);
  assert.equal(await (await request('/api/projects/p/knowledge/documents/upload', post({ text }))).json(), 10000);
});

test('通用路由区分方法与路径，保留字符限额、参数和自定义响应', async t => {
  const request = await start(t, { apiRoutes: [
    { method: 'POST', pattern: /^\/api\/echo\/(.+)$/, limit: [3, false],
      handler: ({ m, body, query }) => [m[1], body, query.get('q')] },
    { method: 'POST', pattern: /^\/api\/raw$/, handler: () => 'wrong method' },
    { method: 'GET', pattern: /^\/api\/raw$/, raw: true, handler: ({ send }) => send(202, 'raw') },
    { method: 'GET', pattern: /^\/api\/raw$/, handler: () => 'wrong order' },
  ] });
  assert.equal((await request('/api/missing')).status, 404);
  assert.equal((await request('/api/echo/x')).status, 405);
  assert.equal((await request('/api/echo/x', post('中文'))).status, 413);
  assert.deepEqual(await (await request('/api/echo/x?q=y', post('中'))).json(), ['x', '中', 'y']);
  const raw = await request('/api/raw');
  assert.equal(raw.status, 202);
  assert.equal(await raw.json(), 'raw');
});
