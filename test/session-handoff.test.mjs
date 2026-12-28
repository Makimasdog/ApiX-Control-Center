import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactHandoffText } from '../dist/src/agents/session-handoff.js';
import { handoffPermissionText } from '../dist/web/session-handoff.js';
import { startDeliveryFixture } from './delivery-fixture.mjs';

test('handoff permission hint renders the authorization label once', () => {
  // 后端 modeReason 已带上权限标签，前端不得再拼一次「需审批 · 需审批」。
  const ask = handoffPermissionText({name: 'Codex 审查员', runtime: 'codex', mode: 'ask_approval', reason: '需审批 · 确认后进入目标 Agent 启动审批'});
  assert.equal(ask, 'Codex 审查员（codex） · 需审批 · 确认后进入目标 Agent 启动审批');
  assert.equal(ask.split('需审批').length - 1, 1);

  const full = handoffPermissionText({name: 'Claude 实现者', runtime: 'claude', mode: 'full_access', reason: '自动执行 · 确认后直接启动目标 Agent'});
  assert.equal(full, 'Claude 实现者（claude） · 自动执行 · 确认后直接启动目标 Agent');
  assert.equal(full.split('自动执行').length - 1, 1);

  const readOnly = handoffPermissionText({name: 'A', runtime: 'codex', mode: 'read_only', reason: '只读 · 当前项目或 Agent 禁止执行写操作，无法交接'});
  assert.equal(readOnly, 'A（codex） · 只读 · 当前项目或 Agent 禁止执行写操作，无法交接');

  // reason 不带标签时仍补上权限档位。
  const bare = handoffPermissionText({name: 'B', runtime: 'codex', mode: 'ask_approval', reason: '等待人工确认'});
  assert.equal(bare, 'B（codex） · 需审批 · 等待人工确认');
});

test('redactHandoffText redacts common secrets, tokens, URLs and private keys', () => {
  const sample = [
    'OPENAI_KEY=sk-proj-1234567890abcdef',
    'gh=ghp_1234567890abcdef123456',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123',
    'db=postgres://admin:supersecretpass@localhost:5432/app',
    'password: my_secret_password',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const result = redactHandoffText(sample);
  assert(result.count >= 6, `expected >= 6 redactions, got ${result.count}`);
  for (const leaked of ['sk-proj-1234567890abcdef', 'ghp_1234567890abcdef123456', 'AKIAIOSFODNN7EXAMPLE', 'supersecretpass', 'my_secret_password', 'MIIEowIBAAKCAQEA']) {
    assert(!result.text.includes(leaked), `secret leaked: ${leaked}`);
  }
  assert(result.text.includes('<redacted>'));
});

test('same-session cross-agent handoff enforces redaction, confirmation, isolation, permissions and dual fake CLI round-trip', async () => {
  const secretToken = 'sk-handoff-secret-9988776655';
  const pastedSecret = 'ghp_pastedsecret1234567890';
  const fixture = await startDeliveryFixture({
    legacy: false,
    startupMs: 30000,
    decide: () => ({ action: 'finish', outcome: 'completed', message: '源会话已记录问题与方案。' }),
    setup: async project => {
      await writeFile(join(project, 'src', 'index.js'), 'export const value = 1;\n');
    },
  });
  try {
    // 准备另一个项目用于验证项目隔离
    const projectB = (await fixture.request('/api/projects', { name: 'Other Project', path: join(fixture.project, 'src') })).id;

    // 1. 未授权请求必须返回 401（使用原生 fetch，不带所有者令牌）
    const unauth = await globalThis.fetch(`${fixture.origin}/api/projects/${fixture.projectId}/handoffs/targets`);
    assert.equal(unauth.status, 401);

    // 2. 创建源开发会话并写入含敏感凭据的消息
    const session = await fixture.request('/api/assistant/sessions', { projectId: fixture.projectId });
    await fixture.request(`/api/assistant/sessions/${session.id}/messages`, {
      content: `请帮我排查鉴权问题，测试密钥 ${secretToken}`,
      format: 'plain',
    });
    await fixture.idle(session.id);

    // 3. 列出可用目标 Agent（包含 fake Claude 与 fake Codex）
    const { targets } = await fixture.request(`/api/projects/${fixture.projectId}/handoffs/targets`);
    const claude = targets.find(t => t.runtime === 'claude');
    const codex = targets.find(t => t.runtime === 'codex');
    assert(claude, 'expected claude runtime target');
    assert(codex, 'expected codex runtime target');

    // 4. 项目隔离：用 projectB 访问 projectA 的会话必须 404
    await fixture.request(`/api/assistant/sessions/${session.id}/handoffs/preview`, {
      projectId: projectB,
      targetAgentId: claude.id,
    }, 404);

    // 5. 生成 Role 1 (Claude) 交接预览并确认已脱敏
    const preview1 = await fixture.request(`/api/assistant/sessions/${session.id}/handoffs/preview`, {
      projectId: fixture.projectId,
      targetAgentId: claude.id,
    });
    assert.equal(preview1.status, 'preview');
    const launch=await fixture.request('/api/execution-control/preview',{
      path:`/api/handoffs/${preview1.id}/confirm`,body:{projectId:fixture.projectId,expectedDigest:preview1.previewDigest},
    });
    assert.equal(launch.targets[0].agent,claude.id);
    assert.equal(launch.targets[0].runtime,'claude');
    assert(!JSON.stringify(launch).includes(secretToken));
    assert(preview1.redactionCount >= 1, 'expected secret in session to be redacted');
    assert(!JSON.stringify(preview1.packet).includes(secretToken), 'raw secret must not appear in preview');
    assert(preview1.packet.originalGoal.includes('<redacted>'));

    // 6. 编辑预览并粘贴新密钥，确认重新脱敏且摘要更新
    const edited1 = await fixture.request(`/api/handoffs/${preview1.id}/preview`, {
      projectId: fixture.projectId,
      expectedDigest: preview1.previewDigest,
      packet: {
        ...preview1.packet,
        plan: `方案 A：先由 Claude 排查，临时 token=${pastedSecret}`,
        files: ['src/index.js', 'src/index.js'],
        openIssues: '待确认边界条件',
        extraNote: '请输出检查结论',
      },
    });
    assert.notEqual(edited1.previewDigest, preview1.previewDigest);
    assert(!JSON.stringify(edited1.packet).includes(pastedSecret), 'edited secret must be redacted');
    assert.deepEqual(edited1.packet.files, ['src/index.js']);

    // 7. 未勾选确认与过期摘要都必须被拒绝
    await fixture.request(`/api/handoffs/${edited1.id}/confirm`, {
      projectId: fixture.projectId,
      confirmed: false,
      expectedDigest: edited1.previewDigest,
    }, 400);
    await fixture.request(`/api/handoffs/${edited1.id}/confirm`, {
      projectId: fixture.projectId,
      confirmed: true,
      expectedDigest: 'stale-digest',
    }, 409);

    // 8. 确认并交接给 Role 1 (Claude, full_access)
    const dispatched1 = await fixture.request(`/api/handoffs/${edited1.id}/confirm`, {
      projectId: fixture.projectId,
      confirmed: true,
      expectedDigest: edited1.previewDigest,
    });
    assert(dispatched1.targetConversationId, 'expected target conversation');
    assert(dispatched1.targetTaskId, 'expected target task');

    // 等待 fake Claude CLI 完成执行
    let settled1;
    for (let i = 0; i < 120; i++) {
      const { handoffs } = await fixture.request(`/api/assistant/sessions/${session.id}/handoffs?projectId=${fixture.projectId}`);
      settled1 = handoffs.find(h => h.id === edited1.id);
      if (settled1?.status === 'completed' || settled1?.status === 'failed') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(settled1.status, 'completed', JSON.stringify(settled1));
    assert(settled1.targetRunId, 'expected real run record for Claude');
    assert.match(settled1.targetResultPreview, /Claude result:/);
    assert(!settled1.targetResultPreview.includes(secretToken));
    assert(!settled1.targetResultPreview.includes(pastedSecret));

    // 9. 返回原会话，确认原会话记录了派发与返回事件
    const returned1 = await fixture.request(`/api/handoffs/${edited1.id}/return`, {
      projectId: fixture.projectId,
    });
    assert.equal(returned1.status, 'returned');
    const sourceAfter1 = await fixture.request(`/api/assistant/sessions/${session.id}`);
    assert(sourceAfter1.events.some(e => e.kind === 'handoff.dispatched'));
    assert(sourceAfter1.events.some(e => e.kind === 'handoff.returned'));

    // 10. 权限控制：read_only 必须拒绝确认派发
    await fixture.request('/api/permissions', {
      projectId: fixture.projectId,
      subject: codex.id,
      mode: 'read_only',
      version: 0,
    });
    const blockedPreview = await fixture.request(`/api/assistant/sessions/${session.id}/handoffs/preview`, {
      projectId: fixture.projectId,
      targetAgentId: codex.id,
    });
    assert.equal(blockedPreview.authorizationMode, 'read_only');
    await fixture.request(`/api/handoffs/${blockedPreview.id}/confirm`, {
      projectId: fixture.projectId,
      confirmed: true,
      expectedDigest: blockedPreview.previewDigest,
    }, 403);
    const cancelled = await fixture.request(`/api/handoffs/${blockedPreview.id}/cancel`, {
      projectId: fixture.projectId,
    });
    assert.equal(cancelled.status, 'cancelled');

    // 11. Role 2 (Codex, ask_approval)：同一原会话继续下一次交接，走真实审批后执行
    await fixture.request('/api/permissions', {
      projectId: fixture.projectId,
      subject: codex.id,
      mode: 'ask_approval',
      version: 1,
    });
    const preview2 = await fixture.request(`/api/assistant/sessions/${session.id}/handoffs/preview`, {
      projectId: fixture.projectId,
      targetAgentId: codex.id,
    });
    assert.equal(preview2.authorizationMode, 'ask_approval');
    assert.match(preview2.packet.plan, /上次交接返回/, 'second handoff should carry previous returned summary');

    const dispatched2 = await fixture.request(`/api/handoffs/${preview2.id}/confirm`, {
      projectId: fixture.projectId,
      confirmed: true,
      expectedDigest: preview2.previewDigest,
    });
    assert.equal(dispatched2.status, 'awaiting_approval');
    assert(dispatched2.approvalId, 'expected approval id for ask_approval target');

    // 批准启动
    await fixture.request(`/api/approvals/${dispatched2.approvalId}`, { approved: true });

    let settled2;
    for (let i = 0; i < 120; i++) {
      const { handoffs } = await fixture.request(`/api/assistant/sessions/${session.id}/handoffs?projectId=${fixture.projectId}`);
      settled2 = handoffs.find(h => h.id === preview2.id);
      if (settled2?.status === 'completed' || settled2?.status === 'failed') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(settled2.status, 'completed', JSON.stringify(settled2));
    assert(settled2.targetRunId, 'expected real run record for Codex');
    assert.match(settled2.targetResultPreview, /Codex result:/);

    // 验证两角色各自保留独立身份、独立会话、独立任务和独立运行记录
    assert.notEqual(settled1.targetAgentId, settled2.targetAgentId);
    assert.notEqual(settled1.targetConversationId, settled2.targetConversationId);
    assert.notEqual(settled1.targetTaskId, settled2.targetTaskId);
    assert.notEqual(settled1.targetRunId, settled2.targetRunId);

    // 返回第二轮结果
    const returned2 = await fixture.request(`/api/handoffs/${preview2.id}/return`, {
      projectId: fixture.projectId,
    });
    assert.equal(returned2.status, 'returned');

    // 项目隔离检查：projectB 不能读取 projectA 的交接记录
    await fixture.request(`/api/assistant/sessions/${session.id}/handoffs?projectId=${projectB}`, undefined, 404);
  } finally {
    await fixture.close();
  }
});
