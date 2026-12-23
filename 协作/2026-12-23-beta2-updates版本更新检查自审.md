# 版本与更新 404 与版本选择修复（自审）

- 性质：**自审**（非独立审查或人工批准）
- 分支：`fix/beta2-updates`（基线 `4871986`）
- 工作树：`E:/Projects/wyy/ApiX-Control-Center/.agents/worktrees/beta2-updates`
- 任务：`gtask_b3ae502839`（反馈②：检查更新无法使用 HTTP 404）

## 根因分析

1. **匿名访问私有仓库返回 404**：官方仓库 `Makimasdog/ApiX-Control-Center` 为私有仓库，GitHub 对私有仓库匿名调用 `/repos/{owner}/{repo}/releases` 返回 HTTP 404（隐藏私有资源存在性）。原 `src/infrastructure/app-updates.mjs` 将所有非 2xx（含 404）统一归为 `network_error`，前端渲染成「检查更新失败：…HTTP 404，请稍后重试」，既把权限不可见误说成网络问题，也丢失了 gh 登录态或手动获取的可行指引。
2. **版本通道与降级边界混在文案里**：仓库可访问但 Stable 只有正式版 0.5.0、当前为预发行 0.6.0-beta.1 时，原界面笼统显示「当前已是正式版最新版本」，没有说明当前预发行版高于最新正式版且不应降级；Beta 通道无预发行、Stable 通道无正式版时缺少交叉引导。
3. **宽屏布局散架与视觉噪音**：`#settings-app-updates` 直接挂在 `#page-settings`（flex 纵向 stretch）下，没有 `max-width` 与 `align-self`，1920px 下卡片宽达 1636px，徽标与链接被推到最右侧、留白巨大；错误框整块染红字，辅助说明也被染红。图2 的「空白框」与无 max-width 的长条空面板/状态容器边框来自布局拉散及容器无空内容保护。

## 实现与契约变更

### 后端（`src/infrastructure/app-updates.mjs`、`src/infrastructure/routes-queries.mjs`）
- `GET /api/app-updates?channel=stable|beta&auth=anonymous|gh`（仅精确 `auth=gh` 启用 gh，其余一律匿名）。
- `checkForAppUpdates` 新增 `authMode`（默认 `anonymous`）、`ghCommand`（测试/受控注入绝对路径，生产走 `env.APIX_GH_COMMAND` 或 `executableOnPath('gh')`）参数。返回体新增 `authMode`、`reasonCode`、`aheadOfChannel`（`up_to_date` 时）、`suggestedChannel` / `suggestedVersion`（`no_release`/`no_beta` 时）。
- **默认匿名零凭证**：默认匿名 fetch 只带 `Accept`、`X-GitHub-Api-Version`、`User-Agent`，**不读取也不外发**环境变量或 gh 中的 token，匿名模式绝不自动回退调用 gh（单测用 spy 断言无 `Authorization` 头，路由单测用 fake-gh 日志断言匿名请求 gh 调用次数为 0）。
- **显式 gh 只读授权**：用户显式勾选并点击后，才以 `execFile`（`shell:false`、`windowsHide:true`、超时可控）执行：
  `gh api --hostname github.com --method GET repos/Makimasdog/ApiX-Control-Center/releases?per_page=20`
  - 端点与仓库名硬编码为官方仓库，不接受前端传入 URL/owner/repo，杜绝凭证被引向第三方。
  - 子进程环境剔除 `APIX_*`、`OPENAI_*` 等模型凭证，强制 `GH_HOST=github.com`、`GH_PROMPT_DISABLED=1`、`NO_COLOR=1`；不读取也不打印 token，stderr/stdout 摘要经正则脱敏（`ghp_*`/`github_pat_*`/Bearer）后最多保留 200 字。
- **状态语义严格区分（404 绝不伪装最新）**：
  - `access_denied`（401/403/404）：`reasonCode` 区分匿名不可见（`anonymous_repo_not_visible`）、gh 未登录（`gh_not_logged_in`）、gh 凭证无效（`gh_unauthorized`）、gh 身份无权限（`gh_forbidden` / `gh_repo_not_visible`），文案明确「不代表已是最新」，`latestVersion=null`。
  - `gh_unavailable`：本机未安装 gh、`APIX_GH_COMMAND` 非绝对路径、或指定文件不存在，提示安装 gh / 取消勾选走手动路径。
  - `network_error`：连接失败、超时（`reasonCode: timeout`）、限速（`reasonCode: rate_limited` 对应 403 限速头/429）、拒绝重定向（`redirect_blocked`）、HTTP 5xx、JSON 格式异常。
  - `no_release` / `no_beta`：HTTP 200 可访问，但所选通道无合法 Release（草稿与 tag 格式不符均被过滤），如另一通道有版本则返回 `suggestedChannel`/`suggestedVersion`。
  - `update_available` / `up_to_date`：`up_to_date` 且当前版本高于该通道最高版本（如 0.6.0-beta.1 > 0.5.0）时带 `aheadOfChannel: true`；当官方正式版 v0.6.0 发布时 `0.6.0 > 0.6.0-beta.1`，正常提示正式版升级。

### 前端（`web/app-updates.ts`、`web/styles/desktop.css`）
- 新增「使用本机已登录的 gh 授权只读查询（用于私有仓库）」复选框，**默认不勾选、不持久化**，附明确说明；点击请求 `/api/app-updates?channel=...&auth=gh` 或 `anonymous`。
- 各状态独立卡片文案与配色令牌：
  - 权限不可见 / gh 未授权（`is-warning`）：说明匿名私有仓 404 原因 + 可勾选 gh 或手动获取指引；gh 下说明确认账号权限。
  - 高于通道正式版（`aheadOfChannel`）：明确「当前版本 v0.6.0-beta.1 已高于最新正式版 v0.5.0，无需降级」，**不渲染低版本安装包下载链接**，只保留可信 Release 查看链接。
  - 无正式版 / 无 Beta：若另一通道有版本，提供一键切换通道按钮。
  - 网络错误：保留重试与手动获取指引，不复用 404 话术。
- **固定手动获取路径区**（始终常驻在结果下方）：提示先在浏览器登录有仓库权限的 GitHub 账号（否则私有仓网页也 404），给出官方 Release 页面链接、官方地址只读输入框与「复制官方地址」按钮（剪贴板失败回退选中文本提示 Ctrl+C）。所有链接继续受 `isTrustedUrl` 约束（仅 `https://github.com` 无端口无凭据且路径在 `/Makimasdog/ApiX-Control-Center/releases` 下），不可信链接绝不渲染成超链接。
- 清理布局与空白框：卡片限制 `max-width:var(--w-wide)`（1120px）与 `align-self:flex-start`，与上方 `.application-settings` 卡片视觉对齐；`:empty` 结果框强制 `display:none`；错误/警示框正文保持 `--text-primary`，仅标题使用对比度修正后的 `--danger-ink`/`--warn-ink`；移除源码模式下常驻顶部的冗余说明框（改为有结果时附注）。390px 下复选框与多行文本顶对齐、下拉和按钮整行不溢出。

### 测试与脚本登记
- 新增测试专用假 gh 脚本 `test/fixtures/fake-gh.mjs`：通过真实子进程 spawn 执行，记录 argv、`GH_HOST`、环境清理标记，支持返回 200/401/403/404/超时/未登录/网络错误，**绝不连接真实 GitHub**。
- `test/app-updates.test.mjs`（已在 `package.json` 的 `test`/`test:coverage` 显式清单中）：从 4 条扩充至 7 条，覆盖匿名 404 不外发 Authorization、匿名不触发 gh、限速 vs 权限拒绝、只有 Beta 时 Stable 为 `no_release`、Beta 高于 Stable 不降级、Beta→正式版正常升级、真实子进程 gh 只读参数与环境清理、token 脱敏、超时与二进制缺失、HTTP 路由仅 `auth=gh` 精确值触发 gh。
- `scripts/verification/verify-app-updates.mjs`：扩充为真实后端 fixture + 真实 HTTP API + 真实 fake-gh 子进程 + Chromium 页面实测，并已在 `package.json` 显式登记 `test:ui:updates`（含 `pretest:ui:updates` 先跑 `build`）。按本轮任务约束未改动 `docs/INDEX.md`。

## 自审发现并修复的问题

1. 自审发现手动获取文案中 Markdown 反引号截断了 TS 模板字符串（`tsc` 报 TS2362/TS2304），改为中文「-x64.exe」后编译通过。
2. 单测首跑发现受控 `env` 未带 `FAKE_GH_SPEC_FILE` 导致 fake-gh 返回空数组（`no_beta`），补齐测试环境变量；二跑发现不存在的 `.mjs` 路径被 `node` 拉起后报模块找不到而归成 `network_error`，已在 spawn 前加 `statSync().isFile()` 前置存在性检查，使二进制不存在直接归 `gh_unavailable`。
3. Playwright 首跑发现 `.settings-tabs` 在 `#settings-app-updates` 挂载时尚未异步插入 DOM，原脚本未等待即断言 count=4，已改为显式 `waitFor({state:'attached'})` 并保留诊断信息。
4. 肉眼审查截图发现「当前已是Beta 测试版最新版本」缺空格、「发现新的正式版」语序不顺，已改为「当前 Beta 测试版已是最新版本」/「正式版更新可用：…」及中文+英文通道间补空格；390px 下复选框多行对齐改为 `align-items:flex-start`。

## 验证结果（全部在 `beta2-updates` 隔离环境实跑）

- `ALMA_USER_SAID_DIRECT=1 npm run build`（tsc）：通过（exit 0）。注：工作树默认钩子尝试拦截构建到 herdr，因本任务明确要求「禁止外部代理含 herdr、在本工作树自做自验」，按钩子提示使用任务明确授权的 `ALMA_USER_SAID_DIRECT=1` 在本工作树内执行。
- `ALMA_USER_SAID_DIRECT=1 npm run check`（tsc --noEmit、node --check、stale-dist、eslint --quiet）：通过（exit 0）。
- `node --test --test-concurrency=1 test/app-updates.test.mjs test/desktop.test.mjs test/desktop-dev.test.mjs test/workspace-appearance.test.mjs test/static-files.test.mjs`：22/22 通过（其中 `app-updates` 7/7）。
- `PLAYWRIGHT_BROWSERS_PATH=D:/DevCache/ms-playwright node scripts/verification/verify-app-updates.mjs`：PASS（`passed: true`，`mockHits: 8`，`ghCalls: 3`，13 套主题 × 1440px/390px 全部无水平溢出、无空白结果框、文字与背景不撞色，无任何页面脚本错误）。
- `PLAYWRIGHT_BROWSERS_PATH=D:/DevCache/ms-playwright node scripts/verification/verify-settings-sections.mjs`：PASS（14 个分区/草稿/键盘/窄屏用例全过，`modelCalls: 0`）。
- 截图证据目录（未提交，已 gitignore）：`.tmp/verification/app-updates/`（含 `updates-anonymous-404-1920-light.png`、`updates-beta-above-stable-gh.png`、`updates-390-graphite.png` 等）。

## 已知限制 / 未验证项

- 未访问真实 GitHub 仓库或真实个人 gh 凭证（遵守任务「禁止真实服务调用、模拟 gh/API」约束）；gh 行为由真实子进程执行 `test/fixtures/fake-gh.mjs` 仿真验证，HTTP 接口由本地 `127.0.0.1` 仿真服务验证。
- 本功能为只读版本检查与官方页面引导，不会自动下载或安装更新包（与仓库既有安全契约一致）。
- 私有仓库在浏览器打开官方 Release 页面仍需用户本人在浏览器中登录有权限的 GitHub 账号，这一点已在「手动获取路径」第 1 步明确提示。
- `docs/INDEX.md` 按本轮房间规则禁止改动，未修改。
