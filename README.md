<h1 align="center">ApiX Control Center</h1>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a></p>

<p align="center">在本机项目里给编程 Agent 分配任务，跟踪执行，再逐行审查 Git 改动。</p>

<p align="center"><a href="https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.5.0">v0.5.0 源码版</a> · <a href="#quick-start">快速开始</a> · <a href="#screenshots">三视图</a> · <a href="#security">权限与数据</a> · <a href="LICENSE">MIT</a></p>

![石墨黑工作台，左侧选择项目，中间输入需求，右侧查看文件](docs/images/v0.5/workspace.png)

## ApiX 是什么？

ApiX 是运行在本机的多 Agent 开发工作台。内置助手直接调用你配置的模型 API，也可以把任务交给已安装的 Codex CLI、Claude Code、Pi 等工具。你可以在浏览器里查看执行记录、批准操作、检查差异，或从终端继续工作。

例如，想给 `add` 函数补上参数校验，可以先让助手只读检查调用点，再把实现和测试拆成两个任务。打开看板查看哪一步在等你批准，最后到审查页确认哪些文件应该提交。

<a id="quick-start"></a>

## 快速开始

准备 **Git、npm 和 Node.js**。支持 Node.js 22.19.0 至 22.x，或 24.22.0 至 24.x。v0.5.0 提供源码包，不含 Windows 安装程序。

```sh
git clone https://github.com/Makimasdog/ApiX-Control-Center.git
cd ApiX-Control-Center
npm ci
npm start
```

如果已下载源码包，解压后在项目根目录执行最后两条命令。`npm start` 会先编译 TypeScript。打开 [本机工作台](http://127.0.0.1:4173/)，停止服务时在启动它的终端按 `Ctrl+C`。

> **首次使用建议先切到「只读」。** 默认的「自动执行」允许在项目权限范围内修改文件和运行命令。切换工作模式不会改变执行权限。

1. 在左栏「项目」旁点 **＋**，选择本机目录。体验代码审查时请选择 Git 仓库根目录。
2. 打开右上角 **供应商中心**，填写协议、Base URL、模型 ID 和所需凭据，将配置应用到 ApiX。连接验证和远程推理可能产生费用。
3. 在 **工作台** 选择内置助手和「只读」，试着问「这个项目从哪里启动？请列出入口文件和对应的测试。」

### 其他启动方式

安装依赖后，在仓库根目录任选一种方式。

| 入口 | 命令 | 适用场景 |
| --- | --- | --- |
| 浏览器 | `npm start` | 对话、任务看板和代码审查 |
| 终端 | `npm run tui` | 在交互提示符输入 `/git status`、`/git log` 或 `/git help` |
| Windows 桌面开发版 | `npm run desktop:dev` | 使用 Electron 窗口，详见 [Windows 桌面版](docs/专题/Windows桌面版.md) |

<a id="screenshots"></a>
<a id="features"></a>

## 三个视图，一套项目数据

用顶部切换器或桌面快捷键切换视图。编辑文字时快捷键不会抢走输入焦点。下图来自 v0.5.0 的隔离示例项目，已隐去本机路径。

| 视图 | 常用操作 |
| --- | --- |
| **工作台** · `Alt+1` | 选择 Agent、工作模式和权限。右栏可在文件、Git 和执行过程之间切换，底部终端可折叠。 |
| **看板** · `Alt+2` | 按待办、进行中、待验收、需处理、已完成查看任务。打开卡片核对运行记录、处理审批或回到原对话。 |
| **审查** · `Alt+3` | 比较工作区和暂存区，按文件或批量暂存，编辑本地生成的中文提交建议，确认后仅提交已暂存内容。 |

| 任务看板 · 极简白 | 代码审查 · 午夜蓝 |
| --- | --- |
| [![任务卡片及审批](docs/images/v0.5/board.png)](docs/images/v0.5/board.png) | [![逐行查看 Git 差异](docs/images/v0.5/review.png)](docs/images/v0.5/review.png) |

在 **工作台 → Git** 查看提交图、创建或切换分支、储藏改动、合并和解决冲突。可为并行任务创建独立工作树。远程同步支持 Fetch、仅快进 Pull 和普通 Push，执行前请核对远端与分支。**逐次确认和只读模式下不能从面板写入 Git。**

打开 **外观** 可在八套主题间切换，跟随系统深浅色，调整强调色、字体、代码配色、圆角与密度。外观偏好保存在当前浏览器，支持 JSON 导入导出。页面内切换视图会保留草稿，刷新前请另存重要内容。详见[工作台三视图](docs/工作台三视图.md)。

<a id="agents"></a>
<a id="configuration"></a>

## Agent 接入与模型配置

- **内置助手** 支持 `openai-completions`、`openai-responses` 和 `anthropic-messages`。可接入 Ollama 或 LM Studio 的兼容接口。已有会话会保留模型配置快照，修改默认值后请核对当前会话。
- **外部 Agent** 需单独安装并登录相应 CLI。服务从 `PATH` 查找入口，也可在仓库根目录的 `.env` 指定 `APIX_PI_ENTRY`、`APIX_CODEX_ENTRY` 或 `APIX_CLAUDE_ENTRY` 的绝对路径，修改后重启。参考 [.env.example](.env.example)。从输入框选择外部 Agent 会新建直聊，续聊请从「外部直聊」历史进入。
- **工作模式** 决定如何分工。「独立」由 ApiX 自己处理，「管理」由 ApiX 拆分并分派，「混合」按需委派。项目工具、MCP、记忆与预算设置见[使用指南](docs/使用指南.md)和[工具与上下文](docs/参考/工具上下文与记忆.md)。

<a id="security"></a>

## 权限与数据

| 执行权限 | 行为 |
| --- | --- |
| 只读 `read_only` | 内置助手只能使用宿主标记为只读的工具。 |
| 逐次确认 `ask_approval` | 需要审批的操作会等待你确认。 |
| 自动执行 `full_access` | 在授权范围内直接执行，可能修改文件、启动进程并产生费用。 |

- Web 服务仅监听 `127.0.0.1`，默认端口为 `4173`，可用 `PORT` 修改。终端客户端可用 `APIX_PORT` 指向对应端口。不要将服务直接暴露到公网。
- 默认信任本机访问，Git 等敏感接口仍要求所有者身份。共享电脑可设置 `APIX_OWNER_TOKEN_REQUIRED=1`。需要登录时，使用数据目录 `owner-access.json` 中的令牌，切勿公开该文件或 `.env`。
- Web 和终端默认使用 `~/.apix-agent-os`，可用 `APIX_DATA_DIR` 指定其他目录。项目与会话记录保存在本地 SQLite。使用远程模型会向所选供应商发送推理所需的上下文。

<a id="session-undo"></a>

**撤销范围** 仅限主对话文件工具记录的改动。命令、外部 Agent 或手工编辑的副作用无法一并撤销。Git 工作树可以分开文件改动，但不提供操作系统级沙箱。

<a id="development"></a>

## 开发与文档

```sh
npm run build
npm run check
npm test
npm run test:ui:workspace
```

以上命令依次执行编译、静态检查、全量单测和工作台浏览器验收。最后一项需要 Playwright 可用的 Chromium 或 Edge，使用隔离项目验证三视图、主题、审批与 Git 操作。

[文档导航](docs/README.md) · [架构设计](docs/架构设计.md) · [开发约定](docs/开发约定.md) · [功能索引](docs/INDEX.md) · [v0.5.0 发布自审](协作/审查/2026-12/v0.5.0-发布自审.md)

## 许可与致谢

ApiX 使用 [MIT 许可证](LICENSE)。外部 CLI 与模型服务适用各自的许可和服务条款，详见 [第三方说明](THIRD_PARTY.md)。早期 README 的组织方式参考了 [Claw Empire](https://github.com/GreenSheep01201/claw-empire)。
