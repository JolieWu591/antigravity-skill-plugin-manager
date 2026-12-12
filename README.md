# Antigravity Skill & Plugin Manager

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Antigravity Native Plugin](https://img.shields.io/badge/Antigravity-Native%20Plugin-256847.svg)](#核心能力)
[![Platform](https://img.shields.io/badge/Platform-Windows%20v1.0-3F6E7A.svg)](#适用范围与平台路线)
[![Theme Aware](https://img.shields.io/badge/Theme-Auto%20Inherit-4a7a8c.svg)](#与船板主题补丁联动)

Antigravity 原生侧边栏与辅助面板 UI 插件（本地插件目录名 `extension-hub`），用于集中盘点本机已安装的外部 **Plugin** 与独立 **Skill**、零 GitHub API 限流检查最新版本、回收站安全备份原地更新，以及粘贴 GitHub 链接一键识别并安装新扩展。

---

## 核心能力

- **全局盘点与软链去重**：自动扫描 `~/.gemini/config/plugins/`、`~/.gemini/config/skills/` 与 `~/.agents/skills/`，对 Junction 软链自动去重，并清晰区分外部插件、独立 Skill、社区专属插件与官方商店插件。
- **零 API 限流查更新**：GitHub 源与魔搭（ModelScope）源均基于 `git ls-remote` 零限流检查最新 Commit 与版本；RedSkill 商店源基于官方 manifest 检查版本与 SHA-256 变更。
- **单插件多源追踪与局部更新（v1.3.0）**：支持同一 Plugin 内不同 Skill 分别绑定独立上游（例如同时追踪 GitHub 源与魔搭源），支持单 Skill 或整包局部更新，完整保留 `plugin.json` 及未更新的兄弟 Skill。
- **插件启停开关、上下文预算条与场景预设（v1.4.0）**：基于官方 `agy plugin enable/disable` 命令实时切换插件启用状态（内置 `extension-hub` 自身防误关保护，永不手改 `config.json`），实时统计注入系统上下文的 Skill 数量并给出健康/偏高/截断预警，支持「日常轻量 / 产品规划 / 营销增长 / 自定义预设」一键切换。
- **暂存校验 + 回收站安全原地更新**：更新前先在暂存区组装并通过 `agy plugin validate` 校验，再将旧版本安全移入 **Windows 回收站**（可随时恢复），绝不执行永久删除命令，也不会手改 `config.json`。
- **三源一键安装与自动洁净过滤**：支持 GitHub 仓库、**魔搭 ModelScope**（自动剔除 `.git` 与 macOS `._*` 垃圾文件）与 **RedSkill 商店**（强制 SHA-256 校验、纯文档安全审计与缺失 Frontmatter 自动兼容），一键安装为独立全局 Skill 或原生 Plugin。

---

## 与船板主题补丁联动

- **不强制依赖主题补丁**：在官方原版 Antigravity 中开箱即用。
- **自动继承船板主题配色**：如果本机已安装 [chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)，界面 CSS 会自动读取 `--background`、`--foreground`、`--card`、`--primary` 等主题变量，无缝适配莫兰迪、`Absolutely！`、暖纸深色与深海冷碳等配色。

---

## 适用范围与平台路线

- **环境要求**：Antigravity 客户端（支持原生 Sidecar Web UI 插件）+ **Node.js `>= 22.0.0`** + **Git**。
- **平台支持**：
  - **Windows（v1.0 原生支持）**：已完整适配 `agy.exe` 路径探测、Junction 软链去重与 Windows 回收站安全备份。
  - **macOS / Linux（待适配）**：核心扫描与 Web UI 逻辑跨平台，安装器中的 `recycle.mjs` 回收站移入与 `paths.mjs` 中的 `agy` / `git` 路径探测当前面向 Windows，后续版本将补齐 macOS Trash / Linux trash-cli 适配。

---

## 快速安装与管理

### 方式一：直接交给 AI Agent 安装（推荐）

复制下面这段话发给 Antigravity / Claude Code / Codex：

> 请帮我把 `https://github.com/JolieWu591/antigravity-skill-plugin-manager` 安装为 Antigravity 原生插件：先阅读仓库内的 `SKILL.md`，克隆仓库到临时目录后执行 `node install.mjs install --json`（内部会部署纯净载荷至 `~/.gemini/config/plugins/extension-hub` 并运行 `agy plugin validate` 校验），安装完成后给我输出 `[扩展与技能管理器](customization://extension-hub)` 方便直接打开或开关。

### 方式二：命令行手动安装

```powershell
git clone https://github.com/JolieWu591/antigravity-skill-plugin-manager.git
cd antigravity-skill-plugin-manager

# 部署纯净运行时到 ~/.gemini/config/plugins/extension-hub（更新时旧版自动进回收站）
node install.mjs install --json

# 查看安装状态与官方校验结果
node install.mjs status --json

# 运行可移植单元测试（零外部依赖）
npm test
```

> 安装完成后，可在客户端侧边栏或自定义页面直接打开/启停 **`extension-hub`**（无需重启，亦可通过 `node install.mjs uninstall --json` 将插件目录安全移入 Windows 回收站）。

---

## 安全与合规边界

- **原生插件槽隔离**：所有代码运行在 Antigravity 官方 `plugins/extension-hub` 沙箱与 Sidecar 进程中，零修改 `app.asar` 或客户端内核。
- **严守安全删除规范**：更新与卸载均通过 `Microsoft.VisualBasic.FileIO.FileSystem` 移入 Windows 回收站，不使用永久删除命令。
- **不手改主配置文件**：永不写入 `~/.gemini/config/config.json`，避免破坏原子权限状态。

---

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源。
