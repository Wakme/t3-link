# T3 Link

T3 Link 将浏览器中已登录的 **Gemini Web** 作为本地 ACP 提供方接入 **T3 Code**，并内置完整的 **Antigravity (`agy`) 本地工具引擎**、**Code Mode**、**本地 Skills / 规则注入**、**实时任务清单 (`update_steps`)** 与 **懒加载 MCP 桥接**，同时支持直接在 T3 Code 界面切换 Gemini 模型、思考等级与对话/任务模式。

## 内置本地工具与 `agy` 能力

- **5 个原生 `agy` 确定性本地工具**（`runtime/agy-*`）：
  - `read_file`：800 行 / 46,080 字节分页读取（UTF-8 安全 `ByteOffset` 续读 + 图片/PDF/音视频嗅探）
  - `write_file`：自动建父目录、支持 `Overwrite` 与保留权限位
  - `edit_file`：支持单处 `Target`/`Replacement` 与**多处原子 `Edits` 批量编辑**（自动兼容 LF/CRLF）
  - `run_command`：真实 `80×24` PTY `zsh` 执行、ANSI 清洗、默认 30s 智能等待与超长输出截断落盘
  - `manage_task`：后台任务 `list` / `status` / `send_input` / `kill`
- **Code Mode（`execute` / `poll_execution` / `cancel_execution`）**：单次网页回合内执行异步 JS，批量串联多个本地文件与命令操作。
- **实时计划清单（`update_steps`）**：直接发出原生 ACP `plan` 更新，在 T3 Code 界面展示步骤进度。
- **自动工作区、Skills 与用户规则上下文**：首轮自动附带当前项目 `cwd` 与顶层目录概览，自动扫描 `agy` / `~/.agents` / `~/.claude` / `~/.codex` / `~/.devspace` 本地 `SKILL.md` 及 `~/.gemini/GEMINI.md` 规则。
- **按需懒加载 MCP 桥接（`mcp_list_tools` / `mcp_call`）**：自动接入 T3 Code 传入的 `mcpServers` 及本机 `agy` 配置的 MCP 服务（如 `lcu` / `bark` 等），仅在实际调用时建立连接。
- **权限与安全**：所有本地工具调用均走 ACP `session/request_permission`（支持 `Allow once` / `Allow for session` / `Reject`），兼容 T3 Code 全权限与审批模式；如需关闭本地工具回退纯对话，可设环境变量 `GEMINI_BRIDGE_TOOLS=0`。

## 支持的模型与选项

在 T3 Code 中选择 **T3 Link** 后，可直接通过原生模型菜单与配置项切换：

- **模型（Model）**
  - `gemini-4-neon`（默认）— **Gemini 4 Neon**（更深入的分析）
  - `gemini-4-carbon` — **Gemini 4 Carbon**（代码和复杂工作）
  - `gemini-4-hydrogen` — **Gemini 4 Hydrogen**（日常帮助）
  - `gemini-auto` — **Gemini Auto**（自动根据需求调整回答）
  - `browser-default` — **Browser Default**（沿用网页当前已选模型，不自动切换）
- **思考等级（Thinking）**
  - `default`（默认，沿用网页当前设置） / `low`（低） / `medium`（中） / `high`（高）
- **模式（Mode）**
  - `chat`（默认，对话模式） / `task`（任务模式）

## 数据流与架构

```
T3 Code ─(ACP stdio)─▶ provider.mjs / bridge.mjs ─(127.0.0.1:7677)─▶ 浏览器扩展 ─▶ Gemini Web 标签页
```

- **单进程直连**：`provider.mjs` 直接加载 `bridge.mjs`，不再启动额外的子进程或多渠道分发层。
- **按需懒启动中继**：仅在首条 `session/prompt` 时绑定 `127.0.0.1:7677`，T3 Code 的后台模型探测不会与进行中的会话产生端口冲突。
- **不提取 Cookie / 不需要 API Key**：复用你浏览器里已登录的 Google 账号，发送前校验账号邮箱，超时不自动重发。

## 安装与配置

需要 Node.js >=22.19 且 <27、支持 Manifest V3 的 Chromium 浏览器（如 ego lite / Chrome / Edge），以及一个已登录的 Gemini 账号。

```sh
npm ci
npm run setup
```

### 1. 在浏览器中加载扩展

1. 打开 `chrome://extensions`（Edge 用 `edge://extensions`）。
2. 开启右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选择本项目的 `extension` 目录。
3. 点击扩展图标打开配置页：
   - **Google 账号序号**：Gemini 地址中 `/u/` 后的数字（默认 `0`）
   - **预期 Google 账号**：你登录的 Gmail 邮箱（发送前校验）
   - **本地端口**：`7677`
   - **配对密钥**：从 `.local/pairing-token` 读取（可执行 `pbcopy < .local/pairing-token` 复制到剪贴板）
   - 勾选 **启用桥接** 并点击 **保存**。

### 2. 在 T3 Code 中注册提供方

Settings → Providers → Add provider → Show more → Local ACP command：

- 名称：`T3 Link`
- 可执行文件：`/opt/homebrew/bin/node`（以 `npm run setup` 输出为准）
- 参数：`/absolute/path/to/t3-link/provider.mjs`

配置变更后，在 T3 Code 的 Providers 页面点击刷新/重新探测（或重启 T3 Code），即可在模型列表里看到新的 Gemini Web 模型、思考等级与模式选项。

## 测试

```sh
npm test
```

自动测试覆盖 JSON-RPC 协议、HTTP 中继鉴权与模型参数透传、懒启动行为、模型/思考等级/模式切换、离线报错及取消恢复。
