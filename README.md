# Codex Bridge（Antigravity 插件）

一个**零运行时依赖、跨平台、开箱即用**的 Antigravity 插件：把 **Orchestrator（Planner / Executor）** 和日常对话中的重型任务卸载给本机的 **OpenAI Codex CLI**，完整过程日志落盘到本地，仅将精简的结构化摘要回传给 Antigravity，并内置**轻量配置页面**（模型 / 推理强度 / 超时 / 提示词模板），大幅节省 Antigravity Token。

## 前置要求

- **Node.js >= 18**
- **OpenAI Codex CLI**（已安装且完成登录，或在 `~/.codex/config.toml` / `OPENAI_API_KEY` 中配好可用服务商）
  ```bash
  npm i -g @openai/codex
  ```

插件运行时无任何第三方 npm 依赖，**无需**执行 `npm install`。

## 安装方式

### 方式一：通过 `agy` CLI 从 GitHub 仓库安装（推荐）

```bash
agy plugin install https://github.com/niccolecantdoit-rgb/antigravity-codex-bridge
```

### 方式二：通过 `.zip` 发布包手动安装

从 [GitHub Releases](https://github.com/niccolecantdoit-rgb/antigravity-codex-bridge/releases) 下载发行包并解压，使 `codex-bridge/` 目录位于以下任一路径：

- **全局安装**（所有项目生效）：
  - Windows：`%USERPROFILE%\.gemini\config\plugins\codex-bridge\`
  - macOS / Linux：`~/.gemini/config/plugins/codex-bridge/`
- **项目级安装**（随仓库共享）：
  - `<项目根目录>/.agents/plugins/codex-bridge/`

## 配置页面（MCP App）

插件内置一个自适应浅色/深色主题的原生配置面板（`ui://codex-bridge/settings.html`）：
- 可从右侧辅助面板 **`+` 菜单 → Codex Bridge**、左侧边栏 **Codex Bridge**，或在对话中说“打开 Codex Bridge 配置页面”打开。
- 支持配置：**默认模型**、**按场景覆盖模型**（`analyze` / `run` / `review`）、**推理强度**（`low` / `medium` / `high` / `xhigh`）、**Config Profile / 默认沙箱 / 超时 / 摘要长度上限**，以及**全局前置提示词与各场景提示词模板**。
- 配置保存在 `${PLUGIN_DATA}/settings.json`，保存后**立即对后续 Codex 调用生效**，无需重启服务。
- 顶部提供**测试连通**按钮，可一键执行只读探测验证当前模型与 CLI 可用性。

> 开发者如需修改配置页 UI：在 `ui-src/` 下执行 `npm install && npm run build` 即可重新生成单文件 `ui/settings-app.html`。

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
├── ui/
│   └── settings-app.html        # 自包含单文件 MCP App 配置页面
└── server/
    ├── config-store.mjs         # 配置读写、校验、安全元数据探测与提示词合成
    ├── codex-runner.mjs         # 跨平台探测、执行、JSONL 解析、日志落盘
    ├── mcp-server.mjs           # 零依赖 MCP Stdio Server（工具 + UI 资源）
    └── smoke-test.mjs           # 端到端冒烟测试
```

## 暴露的 MCP 工具

| 工具 | 沙箱 / 范围 | 用途 |
| :--- | :--- | :--- |
| `codex_open_settings` | UI 面板（`aux_pane` / `global`） | 打开 Codex Bridge 配置页面 |
| `codex_doctor` | 只读检测 | 检查本机 `codex` 路径、版本、配置与登录状态，可选 `probe: true` 做真实连通探测 |
| `codex_analyze` | `read-only` | 深度多文件代码分析、架构梳理与根因定位（适合 Orchestrator Planner） |
| `codex_run` | `workspace-write`（默认）或 `read-only` | 卸载多文件实现、重构、写测试和“改-测-修”循环（适合 Orchestrator Executor） |
| `codex_resume` | 已有会话 | 传入 `session_id`（或 `"last"`）延续上次 Codex 会话，避免重复塞背景上下文 |
| `codex_review` | Git 审查 | 调用 `codex exec review` 对未提交改动、基准分支或指定提交做独立代码审查 |
| `codex_read_log` | 仅限插件日志目录 | 失败排障时按过滤器（`all` / `errors` / `commands` / `messages`）读取落盘日志尾部 |

## 可选环境变量

- `CODEX_BIN`：当 `codex` 不在默认 `PATH` 时，显式指定可执行文件或 `codex.js` 路径。
- `CODEX_BRIDGE_DATA_DIR`：自定义日志与 `settings.json` 存储目录（默认由 Antigravity 注入 `${PLUGIN_DATA}`）。
- `CODEX_BRIDGE_SETTINGS_HTML`：开发调试时覆盖配置页面 HTML 路径。

## 验证测试

```bash
node server/smoke-test.mjs
```

（需要本机已安装并配置好可用的 `codex` CLI。）

## 许可

[MIT License](./LICENSE)
