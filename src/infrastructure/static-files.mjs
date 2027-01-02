/**
 * 静态文件白名单映射 (Static Files) - 控制可公开访问的前端资源路径
 *
 * 所属层级：基础设施层
 * 核心功能：
 *   - 维护 URL 路径到实际文件路径的白名单映射
 *   - 只有显式列出的前端资源才能被外部 HTTP 请求访问
 *   - 构建产物（dist/）和 web/ 源文件使用不同的路径解析规则
 * 依赖关系：
 *   - 被 [→ 见 static-http.mjs] 的静态文件服务路由调用
 *   - 映射目标指向 web/ 目录下的前端源文件和 dist/ 目录下的构建产物
 *
 * 安全设计：
 *   采用白名单模式而非目录遍历，防止未授权文件被意外暴露。
 *   公开 URL 保持稳定（如 /styles/index.css），而源文件可以随前端重构自由移动。
 */
import {join} from 'node:path';

/**
 * 静态资源白名单映射表
 * key: 对外暴露的 URL 路径（如 'index.html'、'styles.css'）
 * value: 相对于项目根目录的实际文件路径
 *
 * 样式文件通过数组批量生成，保持 URL 路径稳定而源文件可自由重组。
 */
const assets = new Map([
  ['xterm.css','node_modules/@xterm/xterm/css/xterm.css'],
  ['xterm.mjs','node_modules/@xterm/xterm/lib/xterm.mjs'],
  ['addon-fit.mjs','node_modules/@xterm/addon-fit/lib/addon-fit.mjs'],
  ['monaco-worker.js','web/monaco-worker.js'],
  ['vendor/marked/marked.esm.js', 'node_modules/marked/lib/marked.esm.js'],
  ['index.html', 'web/index.html'],
  ['sandbox.html', 'web/sandbox.html'],
  ['team-sandbox.html','web/team-sandbox.html'],
  ['team-autonomy.css','web/styles/team-autonomy.css'],
  ['dist/src/coordination/team/state-machine.js','dist/src/coordination/team/state-machine.js'],
  ...['team-sandbox','team-sandbox-executor','team-autonomy','team-autonomy-console','team-autonomy-model','team-autonomy-wizard'].map(name=>[name+'.js','dist/web/'+name+'.js']),
  ['agent-os.js', 'web/agent-os.js'],
  ['owner-login.js','web/owner-login.js'],
  ...['tokens', 'styles', 'phase4', 'director', 'coordinator', 'overview', 'desktop', 'assistant', 'design-system', 'components', 'agent-workbench', 'workflow-graph', 'flow-builder', 'knowledge', 'workspace-appearance', 'workspace-views', 'workspace-shell', 'navigation-focus', 'task-feedback', 'project-editor', 'checkpoints', 'session-handoff', 'arena', 'context-control', 'ssh-workspace', 'direct-chat', 'activity-insights', 'file-reader', 'shadcn-ui']
    .map(name => [`${name}.css`, `web/styles/${name}.css`]),
]);

/**
 * staticFilePath - 根据请求的相对路径解析出实际文件绝对路径
 * @param {string} root - 项目根目录的绝对路径
 * @param {string} relativePath - 请求的资源相对路径
 * @returns {string|null} 命中白名单则返回绝对路径，否则返回 null（由调用方返回 404）
 *
 * 解析优先级：
 *   1. 精确匹配白名单映射表（前端源文件）
 *   2. 特殊处理 dist/src/assistant-result.js 的旧路径兼容
 *   3. 匹配 dist/ 目录下的构建产物（JS 文件，文件名限字母数字和 -_）
 *   4. 都不匹配则返回 null，拒绝访问
 */
export function staticFilePath(root, relativePath) {
  const asset = assets.get(relativePath);
  if (asset) return join(root, asset);
  // 旧路径兼容：dist/src/assistant-result.js 实际位于 dist/src/assistant/ 子目录
  if (relativePath === 'dist/src/assistant-result.js') return join(root, 'dist/src/assistant/assistant-result.js');
  // 允许访问 dist/ 下的构建产物 JS 文件（文件名只允许字母数字、-、_）
  if (relativePath === 'dist/src/assistant/assistant-result.js' || /^dist\/web\/[a-zA-Z0-9_-]+\.js$/.test(relativePath)) {
    return join(root, relativePath);
  }
  // 本地 Monaco Editor 静态资源白名单（离线可用，禁止目录穿越与非资源扩展名）
  if (
    !relativePath.includes('..') &&
    !relativePath.includes('\\') &&
    /^vendor\/monaco\/vs\/[a-zA-Z0-9_.\-/]+\.(?:js|css|ttf|woff2?|svg|json|wasm)$/.test(relativePath)
  ) {
    return join(root, 'node_modules/monaco-editor/min/vs', relativePath.slice('vendor/monaco/vs/'.length));
  }
  // 本地 pdf.js 阅读器运行时白名单（同源 ESM、Worker、CJK CMap 与标准字体，禁止目录穿越）
  if (!relativePath.includes('..') && !relativePath.includes('\\') && !relativePath.includes('\0')) {
    if (/^vendor\/pdfjs\/build\/(?:pdf\.mjs|pdf\.worker\.min\.mjs|pdf\.worker\.mjs)$/.test(relativePath)) {
      return join(root, 'node_modules/pdfjs-dist/build', relativePath.slice('vendor/pdfjs/build/'.length));
    }
    if (/^vendor\/pdfjs\/image_decoders\/[a-zA-Z0-9_.-]+\.mjs$/.test(relativePath)) {
      return join(root, 'node_modules/pdfjs-dist/image_decoders', relativePath.slice('vendor/pdfjs/image_decoders/'.length));
    }
    if (/^vendor\/pdfjs\/cmaps\/[a-zA-Z0-9_-]+\.bcmap$/.test(relativePath)) {
      return join(root, 'node_modules/pdfjs-dist/cmaps', relativePath.slice('vendor/pdfjs/cmaps/'.length));
    }
    if (/^vendor\/pdfjs\/standard_fonts\/[a-zA-Z0-9_.-]+\.(?:ttf|pfb)$/.test(relativePath)) {
      return join(root, 'node_modules/pdfjs-dist/standard_fonts', relativePath.slice('vendor/pdfjs/standard_fonts/'.length));
    }
  }
  return null;
}
