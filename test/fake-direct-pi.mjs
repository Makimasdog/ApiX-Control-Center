import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const argValue = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const sessionId = argValue('--session-id');
const sessionDir = argValue('--session-dir');
const cwd = process.cwd();
const logPath = join(cwd, 'direct-pi-spawns.jsonl');

try {
  appendFileSync(logPath, JSON.stringify({ argv: args, pid: process.pid, at: Date.now() }) + '\n');
} catch { /* 只读目录测试不依赖日志 */ }

const sessionFile = sessionId ? join(sessionDir || cwd, `fake-pi-${sessionId}.json`) : join(cwd, 'fake-pi-ephemeral.json');
let sessionState = { turns: [] };
try {
  if (sessionId && existsSync(sessionFile)) sessionState = JSON.parse(readFileSync(sessionFile, 'utf8'));
} catch { sessionState = { turns: [] }; }
if (!Array.isArray(sessionState.turns)) sessionState = { turns: [] };

const write = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let buffer = '';
let holdingTimer = null;
let running = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    handle(command);
  }
});
process.stdin.on('end', () => {
  if (holdingTimer) { clearInterval(holdingTimer); holdingTimer = null; }
  setTimeout(() => process.exit(0), 80).unref();
});

function saveTurn(user, assistant) {
  sessionState.turns.push({ user, assistant });
  try {
    mkdirSync(sessionDir || cwd, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify(sessionState));
  } catch { /* 内存态仍可用于本轮 */ }
}

async function handle(command) {
  if (command.type === 'abort') {
    if (holdingTimer) { clearInterval(holdingTimer); holdingTimer = null; }
    write({ type: 'agent_settled', aborted: true });
    process.exit(0);
    return;
  }
  if (command.type !== 'prompt' || running) return;
  running = true;
  const message = String(command.message ?? '');
  write({ id: command.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
  write({ type: 'agent_start' });

  if (message.includes('chat-hold')) {
    write({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '正在处理但暂时未完成…' } });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已输出第一段，等待后续…' } });
    holdingTimer = setInterval(() => {
      try { process.stdout.write(JSON.stringify({ type: 'keepalive' }) + '\n'); } catch { process.exit(0); }
    }, 700);
    return;
  }

  if (message.includes('chat-fail-once')) {
    const key = (message.match(/chat-fail-once:([a-zA-Z0-9_-]+)/) || [])[1] || 'default';
    const marker = join(cwd, `fail-once-${key}.marker`);
    if (!existsSync(marker)) {
      writeFileSync(marker, '1');
      process.stderr.write('模拟模型服务繁忙，请稍后重试');
      process.exit(3);
      return;
    }
  }

  if (message.includes('chat-empty')) {
    write({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
    write({ type: 'agent_settled', aborted: false });
    saveTurn(message, '');
    process.exit(0);
    return;
  }

  if (message.includes('chat-string-content')) {
    write({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: '字符串正文同样正常收口' } });
    write({ type: 'agent_settled', aborted: false });
    saveTurn(message, '字符串正文同样正常收口');
    process.exit(0);
    return;
  }

  if (message.includes('chat-weird')) {
    process.stdout.write('null\n');
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '异常事件后的正常增量' } });
    write({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: 42 } });
    write({ type: 'agent_settled', aborted: false });
    saveTurn(message, '异常事件后的正常增量');
    process.exit(0);
    return;
  }

  if (message.includes('chat-noise')) {
    const mixedFrame = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: '只发整段事件时的思考', text: '隐藏文本' }, null,
      { type: 'tool_use', text: '隐藏工具', input: { secret: '隐藏参数' } }, { reasoning_content: '隐藏推理' }, { type: 'text', text: '<think>隐藏片段</think>整段消息正文没有增量也能显示' },
    ] } };
    write(mixedFrame);
    write(mixedFrame);
    write({ type: 'agent_settled', aborted: false });
    saveTurn(message, '整段消息正文没有增量也能显示');
    process.exit(0);
    return;
  }

  const isSlow = message.includes('chat-slow');
  const withTool = message.includes('chat-tool');
  const turnNumber = sessionState.turns.length + 1;
  const answer = message.includes('chat-fail-once') ? `重试后成功回复（第 ${turnNumber} 轮）` : `收到第${turnNumber}轮：${message.split('\n')[0].slice(0, 120)}`;
  const thinkingText = `先理解用户意思，再组织第 ${turnNumber} 轮回答。`;

  if (isSlow) {
    for (const part of ['先想', '一下，', '再慢慢说。']) {
      write({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: part } });
      await sleep(120);
    }
    const parts = ['第一段已经实时可见；', '第二段继续生成；', '第三段马上完成。'];
    let full = '';
    for (let i = 0; i < parts.length; i++) {
      if (i === 1) {
        for (const delta of ['<thi','nk>内部片段','</think>']) {
          write({ type:'message_update', assistantMessageEvent:{ type:'text_delta', delta } });
          await sleep(45);
        }
      }
      if (i > 0) await sleep(520);
      full += parts[i];
      write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: parts[i] } });
    }
    write({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: full }] } });
    write({ type: 'agent_settled', aborted: false });
    saveTurn(message, full);
    process.exit(0);
    return;
  }

  write({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: thinkingText } });
  if (withTool) {
    await sleep(120);
    write({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'README.md' } });
    await sleep(120);
    write({ type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'read', partialResult: '正在读取…' });
    await sleep(120);
    write({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read', isError: false, result: { publicSummary: 'README 内容摘要', reasoning_content: '隐藏推理', content: [{ type: 'text', text: '隐藏输出' }] } });
  }

  const chunks = [answer.slice(0, Math.ceil(answer.length / 2)), answer.slice(Math.ceil(answer.length / 2))];
  for (const chunk of chunks) {
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: chunk } });
    if (isSlow) await sleep(60);
  }
  write({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answer }] } });
  write({ type: 'agent_settled', aborted: false });
  saveTurn(message, answer);
  process.exit(0);
}
