# Orca 联合预览

在主仓库根目录打开 Git Bash。命令在子 shell 中自动构建并启动预览工作树，服务仅监听本机，数据单独保存在当前用户的本地应用数据目录。

```bash
(cd .agents/worktrees/orca-preview && APIX_DATA_DIR="$LOCALAPPDATA/ApiX-Orca-Preview" PORT=47139 APIX_OWNER_TOKEN_REQUIRED=0 APIX_MESSAGE_CHANNELS='' npm start)
```

打开 <http://127.0.0.1:47139/>，按 Ctrl+C 停止。首次使用为空库。若重新检出分支，请先在对应工作树执行 `npm ci --ignore-scripts --no-audit --no-fund` 和 `npm run build`。使用仓库支持的 Node.js 版本和 Git。

1. 只添加独立的本地测试仓库，确保已有一次提交。导航里的「整理」支持分组、收藏、置顶和 Git 工作树。窄屏先展开导航，简洁模式请先切回完整项目列表。
2. 在「Agent 会话」打开「Agent 模板」或「双栏会话」。双栏使用已有会话。模板和项目整理偏好保存在浏览器本地。只浏览时无需批准运行或配置外部渠道。
3. 从「活动与用量」切换项目，再点击记录回到来源。另可打开「快速导航」和「Agent 中心」。

本机免登录适用于可信单用户环境。数据目录隔离不限制真实 Git 操作或已批准的 Agent。创建工作树会在测试仓库创建分支，工作树保存在预览数据目录，不能随意删除。不要添加生产项目或填写真实密钥。

自动化联合验收从预览工作树运行 `node scripts/verification/verify-orca-preview.mjs`。它使用临时项目、模拟 CLI 和同一个 Chromium 页面。浏览器测试需可用的 Playwright 和 Chromium，可按仓库约定设置 `APIX_PLAYWRIGHT_MODULE`。
