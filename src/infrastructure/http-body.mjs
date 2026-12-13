import { ToolError } from '../../dist/src/assistant/tool-governance.js';

// 超限后仍消费完请求体，避免复用连接时出现 ECONNRESET。
export async function readBody(request, limit, byteLimit = false) {
  request.setEncoding('utf8');
  let raw = '', size = 0;
  for await (const chunk of request) {
    size += byteLimit ? Buffer.byteLength(chunk) : chunk.length;
    raw = size <= limit ? raw + chunk : '';
  }
  if (size > limit) throw new ToolError('PAYLOAD_TOO_LARGE', '请求过大', 'correct_input', {}, 413);
  return raw;
}
