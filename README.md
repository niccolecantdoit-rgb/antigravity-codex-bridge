# Codex Bridge（Antigravity 插件）

一个**零第三方依赖、跨平台、开箱即用**的 Antigravity 插件：把 **Orchestrator（Planner / Executor）** 和日常对话中的重型任务卸载给本机的 **OpenAI Codex CLI**，完整过程日志落盘到本地，仅将精简的结构化摘要回传给 Antigravity，从而大幅节省 Antigravity Token。

## 前置要求

- **Node.js >= 18**
- **OpenAI Codex CLI**（已安装且完成登录，或在 `~/.codex/config.toml` / `OPENAI_API_KEY` 中配好可用服务商）
  ```bash
  npm i -g @openai/codex
  ```

本插件无任何第三方 npm 依赖，**无需**执行 `npm install`。

## 安装方式

### 方式一：通过 `agy` CLI 从 GitHub 仓库安装（推荐）

```bash
agy plugin install https://github.com/niccolecantdoit-rgb/antigravity-codex-bridge
```

### 方式二：通过 `.zip` 发布包手动安装

从 [GitHub Releases](https://github.com/niccolecantdoit-rgb/antigravity-codex-bridge/releases) 下载 `codex-bridge-v1.0.0.zip` 并解压，使 `codex-bridge/` 目录位于以下任一路径：

- **全局安装**（所有项目生效）：
  - Windows：`%USERPROFILE%\.gemini\config\plugins\codex-bridge\`
  - macOS / Linux：`~/.gemini/config/plugins/codex-bridge/`
- **项目级安装**（随仓库共享）：
  - `<项目根目录>/.agents/plugins/codex-bridge/`

装好后无需改任何路径：
- `mcp_config.json` 使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}` 自动解析。
- 首次对话时，规则会引导 Gemini 自动调用 `codex_doctor` 检测本机 Codex CLI。
- Windows 下遇到 `codex.cmd` 会优先通过 `node.exe` 直连 `@openai/codex/bin/codex.js`，避免 `cmd.exe` 转义与 stdin 问题。

### 方式三：本地开发 / 验证安装

```bash
agy plugin validate --strict ./codex-bridge
agy plugin install ./codex-bridge
agy plugin list
```

## 目录结构

```text
codex-bridge/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # Stdio MCP 配置（通过 ${PLUGIN_ROOT} 自动定位）
├── LICENSE                      # MIT License
├── .gitignore
├── README.md
├── assets/logo.svg              # 插件图标
├── rules/AGENTS.md              # Orchestrator Planner/Executor 自动分工规则
├── skills/codex-bridge/SKILL.md # 委派模板、参数与排障指南
└── server/
    ├── codex-runner.mjs         # 跨平台探测、执行、JSONL 解析、日志落盘
    ├── mcp-server.mjs           # 零依赖 MCP Stdio Server（暴露 6 个工具）
    └── smoke-test.mjs           # 端到端冒烟测试
```

## 暴露的 MCP 工具

| 工具 | 沙箱 / 范围 | 用途 |
| :--- | :--- | :--- |
| `codex_doctor` | 只读检测 | 检查本机 `codex` 路径、版本、配置与登录状态，可选 `probe: true` 做真实连通探测 |
| `codex_analyze` | `read-only` | 深度多文件代码分析、架构梳理与根因定位（适合 Orchestrator Planner） |
| `codex_run` | `workspace-write`（默认）或 `read-only` | 卸载多文件实现、重构、写测试和“改-测-修”循环（适合 Orchestrator Executor） |
| `codex_resume` | 已有会话 | 传入 `session_id`（或 `"last"`）延续上次 Codex 会话，避免重复塞背景上下文 |
| `codex_review` | Git 审查 | 调用 `codex exec review` 对未提交改动、基准分支或指定提交做独立代码审查 |
| `codex_read_log` | 仅限插件日志目录 | 失败排障时按过滤器（`all` / `errors` / `commands` / `messages`）读取落盘日志尾部 |

> 注：在 `codex-cli 0.172.0` 中，`codex exec review` 不允许 `--uncommitted` / `--base` / `--commit` 与自定义 prompt 同传；当传入 `instructions` 时，插件会自动将范围说明折叠进 prompt。

## Orchestrator 省 Token 工作流

1. **小改动（1～2 个文件）**：由 Antigravity 直接完成，避免起子进程开销。
2. **重活（多文件分析/重构/测试/反复报错修复）**：Planner 用 `codex_analyze` 调研并在计划中指定交给 `codex_run`；Executor 下发任务单，Codex 内部完成“读文件 → 改代码 → 跑测试 → 修错”闭环。
3. **精简回传**：全量 JSONL 事件与 stderr 落盘到 `${PLUGIN_DATA}/logs/`（未设置时回退到插件目录 `.data/logs/`），只返回 `ok`、`session_id`、`summary`（默认上限 6000 字符）、`changed_files`、`diff_stat`、`stats` 与简短 `error_tail`。
4. **续跑与审查**：后续微调用 `codex_resume` 传 `session_id`；重要改动收尾可用 `codex_review` 做独立审查。

## 可选环境变量

- `CODEX_BIN`：当 `codex` 不在默认 `PATH` 时，显式指定可执行文件或 `codex.js` 路径。
- `CODEX_BRIDGE_DATA_DIR`：自定义日志存储目录（默认由 Antigravity 注入 `${PLUGIN_DATA}`）。

## 验证测试

```bash
node server/smoke-test.mjs
```

（需要本机已安装并配置好可用的 `codex` CLI。）

## 许可

[MIT License](./LICENSE)
