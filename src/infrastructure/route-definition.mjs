import { ToolError } from '../../dist/src/assistant/tool-governance.js';

/**
 * requiredProject - 从查询参数中提取必需的 projectId
 * @param {URLSearchParams} query - 请求的查询参数
 * @returns {string} 非空的 projectId 值
 * @throws {ToolError} 缺少 projectId 时抛出 INVALID_ARGUMENTS 错误
 */
export const requiredProject = query => { const id=query.get('projectId'); if(!id?.trim()) throw new ToolError('INVALID_ARGUMENTS','缺少必需参数 projectId','correct_input'); return id; };

/**
 * 请求体限额常量（三档）
 * - messageLimit: 256KB，用于对话消息类（覆盖粘贴长日志的场景）
 * - configLimit: 64KB，用于配置类（供应商设置、MCP 配置等）
 * - defaultLimit: 30000 字符，用于其余默认场景
 *
 * 每项为 [数值, 是否按字节] 元组：true 表示按字节计算限额，false 表示按字符数
 */
export const messageLimit=[262144,true], configLimit=[65536,true], defaultLimit=[30000,false];

/**
 * get - 创建一条 GET 路由声明
 * @param {RegExp} pattern - URL 匹配正则（支持捕获组，捕获结果传入处理器的 m 参数）
 * @param {Function} handler - 处理函数，接收 ctx 对象
 * @param {Object} extra - 额外选项（如 raw:true 表示处理器自行写响应）
 * @returns {Object} 路由声明对象 { method, pattern, handler, limit:null, ...extra }
 */
export const get=(pattern,handler,extra={})=>({method:'GET',pattern,handler,limit:null,...extra});

/**
 * post - 创建一条 POST 路由声明
 * @param {RegExp} pattern - URL 匹配正则
 * @param {Function} handler - 处理函数
 * @param {Array} limit - 请求体限额 [数值, 是否按字节]，默认 defaultLimit
 * @param {Object} extra - 额外选项（如 legacy:true 标记旧接口）
 * @returns {Object} 路由声明对象
 */
export const post=(pattern,handler,limit=defaultLimit,extra={})=>({method:'POST',pattern,handler,limit,...extra});
