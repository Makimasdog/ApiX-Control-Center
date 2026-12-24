# Windows 应用内更新

在「设置 → 版本与更新」点击「检查更新」。Beta 默认检查 Beta，正式版默认检查正式版。可以查看另一通道的发布信息，应用内安装只接受当前通道的更高版本。源码和开发模式请通过 Git 更新。

私有仓库需要本机 gh 已登录且账号有读取权限。默认匿名，勾选后才在检查和下载时使用 gh。更改通道或授权后请重新检查。匿名 404 表示仓库可能不可见。

选择「下载更新并安装」后可查看进度。先保存编辑器文件与设置，结束对话和任务并关闭工作区终端。通过校验后还需确认「安装并重启」。取消、下载失败或校验失败均保留当前应用，可重试。全机安装可能出现 Windows 授权提示。退出后若升级失败，可重新打开应用重试或从官方 Release 手动安装。

## 发布约束

- 固定使用 `Makimasdog/ApiX-Control-Center` 最近 20 条 Release。标签为 `vX.Y.Z` 或 `vX.Y.Z-beta.N`，预发布标志须与通道一致。安装包须为 `ApiX-Setup-${version}-x64.exe`，大小不超过 1 GiB，GitHub 资产须提供 SHA-256 digest。
- 下载只接受官方资产 API 直返或一次 HTTPS 302 至 `release-assets.githubusercontent.com` 或 `objects.githubusercontent.com`。跳转不带凭据。下载和安装交接分别校验摘要，文件在交接期间保持只读锁。
- 仅适用 Windows x64 已安装的 Electron 版。对应通道须有唯一的当前用户或全机 NSIS 注册记录，目录必须与运行中的程序相符。保留原安装范围和自定义目录。重复注册、目录不符或缺少摘要时停止更新。
- 发布验收使用 `npm run test:desktop` 和 `node scripts/verification/verify-app-updates.mjs`。真实安装与重启须另在专用 Windows 环境验证。
