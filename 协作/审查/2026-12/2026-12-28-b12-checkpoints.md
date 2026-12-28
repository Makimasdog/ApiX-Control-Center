# ISS-003 旧时间线强制覆盖自审

Edge 修前复现了 1 个受保护冲突、0 个可还原文件时勾选即能确认，只有备份说明。修后在整轮和单文件共用的冲突复选框前提示已验收任务工作区可能与已冻结交付不一致，勾选后仍可读。无冲突及任务恢复不经过该分支。没有判断文件归属、修改权限、备份或恢复请求。

自审通过。Node 24.24.0，净化 PATH、空 HOME/APPDATA，Edge 使用系统 USERPROFILE 和 LOCALAPPDATA 定位程序及独立临时浏览器配置。`tsc --noEmit`、`npm run build`、改动 TS/MJS 的 `eslint --quiet`、`git diff --check` 通过。`node --test test/assistant-checkpoints.test.mjs` 7/7。构建后设置 `APIX_PLAYWRIGHT_MODULE` 为本机 playwright-core/index.mjs 绝对路径，`node --test test/polish-edge.test.mjs` 1/1，未设置时跳过。双清单各新增一次。浏览器使用固定请求白名单，只点到允许确认，未实际覆盖交付或连真实服务。
