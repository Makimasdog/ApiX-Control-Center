<h1 align="center">ApiX Control Center</h1>

<p align="center"><a href="README.md">简体中文</a> · <strong>English</strong> · <a href="README.ja.md">日本語</a></p>

<p align="center">Assign work to coding agents in a local project, track each run, and review Git changes line by line.</p>

<p align="center"><a href="https://github.com/Makimasdog/ApiX-Control-Center/releases/tag/v0.5.0">v0.5.0 source release</a> · <a href="#quick-start">Quick start</a> · <a href="#screenshots">Workspace views</a> · <a href="#security">Permissions and data</a> · <a href="LICENSE">MIT</a></p>

![Graphite workspace with a project sidebar, a task prompt, and a file browser](docs/images/v0.5/workspace.png)

## What is ApiX?

ApiX is a local workspace for coordinating coding agents. The built-in assistant calls the model API you configure and can delegate tasks to tools you already have installed, including Codex CLI, Claude Code, and Pi. Use the browser to inspect runs, approve actions, and review diffs, or work from your terminal.

For example, before adding input validation to `add`, ask the assistant to find its callers in read-only mode. Split implementation and testing into separate tasks, check the board for pending approvals, then review the changes and decide which files to commit.

<a id="quick-start"></a>

## Quick start

Install **Git, npm, and Node.js**. Supported Node.js versions are 22.19.0 through the end of 22.x, or 24.22.0 through the end of 24.x. The v0.5.0 release ships as source code without a Windows installer.

```sh
git clone https://github.com/Makimasdog/ApiX-Control-Center.git
cd ApiX-Control-Center
npm ci
npm start
```

If you downloaded the source archive, extract it and run the last two commands from the project root. `npm start` compiles TypeScript before starting the server. Open the [local workspace](http://127.0.0.1:4173/). Press `Ctrl+C` in the server terminal to stop it.

> **Start with Read only (只读).** The default Auto mode (自动执行) allows file edits and commands within the project's permissions. Changing how agents divide up work leaves those permissions unchanged.

The screenshots show the Chinese interface. Labels in parentheses match the controls on screen.

1. Click **＋** beside Projects (项目) in the sidebar and select a local directory. Choose the root of a Git repository to try code review.
2. Open **Providers (供应商中心)** in the upper right. Set the protocol, base URL, model ID, and any required credentials, then apply the configuration to ApiX. Connection checks and remote inference may incur charges.
3. In **Workspace (工作台)**, select the built-in assistant and Read only. Try asking “Where does this project start? List the entry points and their tests.”

### Ways to run ApiX

After installing dependencies, run one of these commands from the repository root.

| Interface | Command | Use it for |
| --- | --- | --- |
| Browser | `npm start` | Chat, task tracking, and code review |
| Terminal | `npm run tui` | Enter `/git status`, `/git log`, or `/git help` at the interactive prompt |
| Windows desktop development | `npm run desktop:dev` | Run in Electron. See the [Windows guide](docs/专题/Windows桌面版.md) |

<a id="screenshots"></a>
<a id="features"></a>

## Three views of the same project

Use the top switcher or the desktop shortcuts below. The shortcuts stay out of the way while you type. These screenshots use an isolated sample project on v0.5.0 with local paths masked.

| View | What you can do |
| --- | --- |
| **Workspace (工作台)** · `Alt+1` | Choose an agent, work mode, and permissions. Switch the right pane between files, Git, and execution details. Collapse the terminal when you need more space. |
| **Board (看板)** · `Alt+2` | Track tasks across To do, In progress, Awaiting review, Needs attention, and Done. Select a card to inspect runs, handle approvals, or return to the conversation. |
| **Review (审查)** · `Alt+3` | Compare working tree and staged changes. Stage individual files or a batch, edit a locally generated Chinese commit message, and confirm a commit of staged changes only. |

| Task board · Light | Code review · Midnight |
| --- | --- |
| [![Task cards and approval controls](docs/images/v0.5/board.png)](docs/images/v0.5/board.png) | [![Line-by-line Git diff](docs/images/v0.5/review.png)](docs/images/v0.5/review.png) |

Open **Workspace → Git** for the commit graph, branch creation and switching, stashes, merges, and conflict resolution. Create separate worktrees for parallel tasks. Remote operations include fetch, fast-forward-only pull, and regular push. Check the remote and branch before confirming. **Read only and Ask first both disable Git writes in the panel.**

Under **Appearance (外观)**, choose from eight themes, follow the system color scheme, or adjust accents, fonts, code colors, corner radius, and density. Preferences are stored in the current browser and can be imported or exported as JSON. Drafts survive view changes within the page. Save important text before reloading. See the [workspace guide](docs/工作台三视图.md).

<a id="agents"></a>
<a id="configuration"></a>

## Agents and models

- **Built-in assistant.** Supported protocols include `openai-completions`, `openai-responses`, and `anthropic-messages`. Compatible local endpoints include Ollama and LM Studio. Existing conversations keep a configuration snapshot, so check the active model after changing defaults.
- **External agents.** Install and sign in to each CLI separately. ApiX looks on `PATH`. You can also set `APIX_PI_ENTRY`, `APIX_CODEX_ENTRY`, or `APIX_CLAUDE_ENTRY` to an absolute path in the repository's `.env` file, then restart the service. See [.env.example](.env.example). Selecting an external agent in the composer starts a new chat. Resume an existing one from External chats (外部直聊).
- **Work modes.** In Solo (独立), ApiX handles the request itself. In Manager (管理), it plans and delegates. Hybrid (混合) delegates as needed. See the [user guide](docs/使用指南.md) and [tools and context](docs/参考/工具上下文与记忆.md) for project tools, MCP, memory, and budgets.

<a id="security"></a>

## Permissions and data

| Permission | Behavior |
| --- | --- |
| Read only (只读) `read_only` | The built-in assistant can use only tools the host classifies as read-only. |
| Ask first (逐次确认) `ask_approval` | Actions requiring approval wait for your confirmation. |
| Auto (自动执行) `full_access` | Authorized actions run immediately and may change files, start processes, or incur charges. |

- The web server listens on `127.0.0.1` and defaults to port `4173`. Set `PORT` for the server and `APIX_PORT` for the terminal client. Keep the service off the public internet.
- Local access is trusted by default. Sensitive endpoints such as Git still require owner authentication. On a shared computer, set `APIX_OWNER_TOKEN_REQUIRED=1`. If prompted, use the token in `owner-access.json` in the data directory. Keep that file and `.env` private.
- The web server and terminal use `~/.apix-agent-os` by default. Override it with `APIX_DATA_DIR`. Project and conversation records live in local SQLite. Remote models receive the context needed for inference.

<a id="session-undo"></a>

**Undo limits.** Session undo covers changes recorded by the main assistant's file tools. It cannot undo commands, external agents' actions, or manual edits. Git worktrees separate file changes but provide no OS-level sandbox.

<a id="development"></a>

## Development and documentation

```sh
npm run build
npm run check
npm test
npm run test:ui:workspace
```

These commands compile the project, run static checks, run the full unit test suite, and exercise the workspace in a browser. The last command requires Chromium or Edge available to Playwright. It uses isolated projects to check all three views, themes, approvals, and Git actions.

Further reading in Chinese — [Documentation](docs/README.md) · [Architecture](docs/架构设计.md) · [Development guidelines](docs/开发约定.md) · [Feature index](docs/INDEX.md) · [v0.5.0 release checks](协作/审查/2026-12/v0.5.0-发布自审.md)

## License and credits

ApiX is licensed under the [MIT License](LICENSE). External CLIs and model services have their own terms. See [third-party notices](THIRD_PARTY.md). The original README layout drew inspiration from [Claw Empire](https://github.com/GreenSheep01201/claw-empire).
