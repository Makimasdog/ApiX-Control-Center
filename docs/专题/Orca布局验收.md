# ApiX 三栏工作台验收

基点 `bc256a1`，分支 `ux/orca-layout`。本轮按用户要求独立记录，未改文档索引。

## 操作与结果

| 场景 | 检查方法与预期 |
| --- | --- |
| 桌面布局 | 1440 × 900 打开一个项目，展开文件树。左右各 216 px，中间 1008 px，桌面标签栏高 40 px。消息和输入区居中限宽，风险与授权来源随执行方式显示。 |
| 空项目 | 空列表下隐藏文件树和对话历史。可添加项目，或直接开始通用对话。 |
| 项目导航 | 选中项目下展开对话，可搜索、筛选、归档。简洁模式下历史独立显示。更多菜单可进设置。快速导航仍支持 Ctrl/⌘ K。 |
| 多标签 | 从历史打开主对话，或点加号新建。点文件树打开中央只读预览。返回键切回最近标签。焦点在标签上时左右键循环，Home/End 到首尾，Delete 关闭。关闭不删除会话，关闭最后一个后留在空白主对话。 |
| 防止误发 | 在两条会话分别写草稿，来回切换。加载旧会话期间按 Enter 应有提示，草稿仍在。文件模式隐藏输入框。切项目清空打开的标签、目录缓存、筛选词与预览。 |
| 右栏 | 文件、工作详情互切，可分别收起。保留文件筛选、隐藏文件、折叠目录、刷新、复制文本、二进制和截断提示。打开员工过程仍让出右栏。从总览跳往审批或提问时显示对应会话。 |
| 窄屏 | 1200 px 及以下手动打开文件抽屉，点文件后收起。390 px 标签可横滑，当前项完整可见。小于 360 px 页头分两行。极短窗口允许整体纵向滚动。 |

## 复验

使用 Node 24、Playwright Chromium、临时 SQLite、临时项目及仓库模拟模型与 CLI。空项目用例只在浏览器替换快照项目列表。`APIX_LAYOUT_OUTPUT` 可指定已有截图目录，默认不保存三张复核图。

```bash
npx --no-install tsc --noEmit
npm run build
npx --no-install eslint --quiet web/{assistant,project-files,workspace-tabs}.ts web/agent-os.js scripts/verification/verify-{workspace-tabs,assistant-workbench,html-views}.mjs
npm run test:ui:browser
node scripts/verification/verify-orca-preview.mjs
node scripts/verification/verify-project-organizer.mjs
node scripts/verification/verify-agent-workbench.mjs
node scripts/verification/verify-assistant-workbench.mjs
node scripts/verification/verify-html-views.mjs
node --test --test-concurrency=1 test/{activity-insights,conversation-ui,execution-ui,html,acp-settings-ui,project-worktrees,agent-run-model,project-files,conversation-model,static-files}.test.mjs
```

以上在本轮最终工作树通过。浏览器套件包含原 8 组和新增的标签专项。矩阵为 9 页 × 4 宽度 × 2 主题，共 72 例。Node 测试 45 项通过。联合验证覆盖快速导航、Agent 中心、收藏、置顶、分组、工作树、模板、双栏和活动用量，使用 1440 和 390 两档跨项目回跳。

标签列表和文本草稿限当前页面生命周期。主对话与文件共用标签，独立 Agent 会话和协作进度仍从原视图进入。未验证真实供应商、真实 CLI、Electron 壳、实体手机或全仓后端测试。
