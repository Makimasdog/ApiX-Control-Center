# 2026-12-22 三语 README 自审

文档分支 `docs/readme-i18n`，基线 `d6f146f`，正文提交 `0674094`。更新 README.md，新增 README.en.md 和 README.ja.md。docs/images/v0.5/ 下的 workspace、board、review 三张 PNG 来自隔离项目 Atlas 的真实页面，显示路径已匿名化。三种语言均引用同一套中文界面截图。

核对 package.json、启动入口、工作台快捷键、Git 及所有者权限。三版各 26 处链接，校验本地目标和显式锚点，核对 GitHub 仓库和发行页。语言链接互通。三版的 npm 脚本、配置和行内代码一致。

- `npm run build`、`npm run check`、终端 `--version` 和 `--help` 通过。
- `node --test --test-concurrency=2 test/project-git.test.mjs test/tui-git.test.mjs test/html.test.mjs test/owner-access-default.test.mjs` 通过 18 项，无失败或跳过。
- `npm run test:ui:workspace` 在 1366 与 390 宽度验证 48 组主题和视图组合，通过。
- 复用本地依赖，未全新安装、未跑全量 npm test、覆盖率、Electron 启动或打包、真实付费模型或业务远端同步。文档翻译不改变产品语言。
