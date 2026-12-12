# OrigRead Desktop 产品主页

在桌面端仓库运行 `python -m http.server 8000 --bind 127.0.0.1 --directory site`，打开 [简体中文](http://127.0.0.1:8000/) 或 [English](http://127.0.0.1:8000/en/)。页面不需要构建或安装依赖。工作台报道、探测结果、MCP 审批和 TTS 波形都是本地示例。

## 更新内容

中英文文案在 `site/index.html`；修改后运行 `python scripts/update-site-locale.py`，一并提交生成的 `site/en/index.html`。两种语言都有独立的静态内容、搜索元数据和 canonical 链接。

产品能力以桌面端源码为准：`src/shared/locale.ts` 定义界面语言，`src/shared/settings.ts` 和 `src/renderer/src/SettingsPanel.tsx` 定义阅读设置，`src/renderer/src/App.tsx` 实现快捷键，`src/main/sources/` 实现来源探测及候选排序。操作手册提供完整的快捷键与安装说明。截图来自 `assets/readme/screenshots/`，图标来自 `resources/icon.png`。

下载入口读取 GitHub 的最新正式 Release；只使用与 `electron-builder.yml` 和 `.github/workflows/build-desktop.yml` 中的命名约定相符的官方资产。API 不可用时回到 Releases，无须维护写死的版本号。

## 发布

在 **OrigRead-Desktop** 仓库的 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。主分支的站点改动会触发 `.github/workflows/pages.yml`，直接部署 `site/`；也可以在 Actions 中手动触发。部署后访问 [OrigRead Desktop](https://zgmfx01a.github.io/OrigRead-Desktop/)。
