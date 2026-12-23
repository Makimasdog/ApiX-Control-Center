// 测试专用 gh CLI 仿真器：只记录参数与必要环境标记，按 spec 文件返回预设结果，绝不访问真实 GitHub。
import { appendFileSync, readFileSync } from 'node:fs';

const specPath = process.env.FAKE_GH_SPEC_FILE;
const spec = specPath ? JSON.parse(readFileSync(specPath, 'utf8')) : { status: 200, body: [] };

if (process.env.FAKE_GH_LOG) {
  appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({
    argv: process.argv.slice(2),
    ghHost: process.env.GH_HOST ?? null,
    promptDisabled: process.env.GH_PROMPT_DISABLED ?? null,
    hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
    hasGhToken: Boolean(process.env.GH_TOKEN),
  }) + '\n');
}

const finish = () => {
  if (spec.status && !spec.stdout && !spec.stderr) {
    if (spec.status === 200) {
      process.stdout.write(JSON.stringify(spec.body ?? []));
      process.exitCode = 0;
    } else {
      process.stderr.write(`gh: ${spec.message ?? 'Not Found'} (HTTP ${spec.status})\n`);
      process.exitCode = spec.exitCode ?? 1;
    }
  } else {
    if (spec.stdout) process.stdout.write(spec.stdout);
    if (spec.stderr) process.stderr.write(spec.stderr);
    process.exitCode = spec.exitCode ?? 0;
  }
};

if (spec.sleepMs && spec.sleepMs > 0) {
  setTimeout(finish, spec.sleepMs);
} else {
  finish();
}
