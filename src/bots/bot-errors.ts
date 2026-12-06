/**
 * bot-errors.ts - Bot 消息与自动化的统一错误形状
 *
 * HTTP 层只认 code + status：这里把「参数错误 400 / 不存在 404 / 冲突 409」
 * 和稳定错误码一起带到 control-plane，由后者映射成 ToolError。
 */
export class BotError extends Error {
  constructor(public code: string, message: string, public status = 409, public details: unknown = {}) {
    super(message);
    this.name = 'BotError';
  }
}
