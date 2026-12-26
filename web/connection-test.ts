/**
 * connection-test.ts - 连接测试护栏判定
 *
 * 所属层级：Web 界面
 * 核心功能：按连接地址与密钥配置决定连接测试是否需要额外的收费确认。
 * 约束：本模块只做纯判定，不读写 DOM、不发请求，便于在 Node 里直接单测。
 */

/** 本机回环地址判定：只有这三种主机名不产生云端网络费用。 */
export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface ConnectionTestGate {
  /** 地址是否为本机回环 */
  local: boolean;
  /** 是否没有配置密钥环境变量 */
  keyless: boolean;
  /** 本地回环且无密钥：一次明确点击即可测试 */
  free: boolean;
  /** 是否必须先勾选「批准一次连接测试，可能产生模型费用」 */
  requiresApproval: boolean;
  /** 面向用户的说明文案 */
  hint: string;
}

/**
 * connectionTestGate - 连接测试护栏
 *
 * 本地回环且没有配置密钥的服务通常不产生云端费用，因此只要求用户明确点击一次测试按钮；
 * 远程服务或带密钥的连接保留收费确认护栏，必须先勾选批准项。
 */
export function connectionTestGate(baseUrl: string, apiKeyEnv?: string | null): ConnectionTestGate {
  const local = isLoopbackBaseUrl(String(baseUrl ?? ''));
  const keyless = !String(apiKeyEnv ?? '').trim();
  const free = local && keyless;
  return {
    local,
    keyless,
    free,
    requiresApproval: !free,
    hint: free
      ? '本地连接测试，通常不产生云端费用（如本地转发至付费服务请自行确认）。'
      : '这次连接测试可能产生模型费用，请先勾选下方的批准项。',
  };
}
