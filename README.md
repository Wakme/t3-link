# T3 Link

T3 Link 将外部应用接入 T3 Code。首个连接器 **T3 Link for Gemini** 提供 Gemini Mac App 和网页两种入口。

## Gemini Mac App 的 Task 提供方

T3 可通过本地 ACP 命令启动 `native-acp.mjs`。适配器用 macOS 辅助功能操作已登录的 Gemini 完整窗口，创建 Task、提交文本并读取已完成的回复。首次构建运行 `sh native/build.sh`。在 T3 新增 Local ACP command，选择 Node 可执行文件，参数填本项目 `native-acp.mjs` 的绝对路径。系统提示时为 `.local/Gemini T3 Task.app` 开启辅助功能。

同一时间可运行一个任务。续聊前切回对应的 Gemini 对话。T3 的取消会结束等待；已提交的任务可在 Gemini 中停止。首次发言时桥接程序按 ACP 工作目录选择 Gemini 的最近文件夹或系统目录选择器，并等待当前 Task 显示项目文件夹。新目录若触发 macOS 的访问提示，请在 Mac 上确认。消息正文只传用户请求；T3 默认指令包装、会话编号和项目路径不会附加到正文。

## Gemini Web 扩展原型

一个独立的实验项目：在 T3 Code 聊天窗口发指令，由你浏览器中已登录的 Gemini Web 处理，并通过本地工具读写代码和执行命令。

目前是 **可测试的 ACP 原型**，真实 Gemini 网页链路尚待安装扩展后验证。没有使用 Google API Key，也没有提取浏览器 Cookie。Gemini Web 的页面结构变化可能导致发送或回复读取失败；出现超时不会自动重发。

## 数据流

T3 Code → 本地 ACP 进程 → 127.0.0.1 HTTP 中继 → 浏览器扩展 → Gemini Web。

Gemini 返回结构化工具请求 → ACP 申请 T3 授权 → T3 Link 工具引擎执行 → 结果送回 Gemini → 最终回复显示在 T3。

每个 ACP 会话对应一个独立 Gemini 标签页。模型沿用 Gemini 页面当前选择，T3 中的 `gemini-web` 是桥接标识，不保证具体 Google 模型版本。

## 当前支持范围

- 文本对话、本地读写文件、编辑文件、运行命令、后台任务管理。
- 工具执行前请求 T3 授权，拒绝后不执行该调用。
- 取消网页等待、取消授权等待，停止本会话的本地任务后可继续提问。
- 仅绑定本机回环地址，扩展通过随机配对密钥连接。
- 单个 ACP 进程占用 7677 端口；首版请只运行一个 T3 Gemini Web 会话。T3 的并发提供方探测或多个线程可能发生端口冲突。

**Gemini 手机 App：**本项目当前控制的是 Web 页面。手机 App 是否展示、同步或能继续同一段 Web 对话尚未验证；没有实现手机 App 自动化，也不能声称已经直接接入 App。手机上的 T3 客户端原则上可连接运行此桥接器的电脑，但也尚未端到端验证。

## 安装

需要 Node.js >=22.19 且 <27、Chrome/Edge 类支持 Manifest V3 的浏览器，以及一个已登录的 Gemini 账号。

在 T3 Link 仓库根目录执行：
```sh
npm ci
npm run setup
```

工具和 MCP 服务源码位于 `runtime/`，由本项目维护。兼容实现源自 Gemini Space（MIT），许可见 [runtime/LICENSE](runtime/LICENSE)。安装、构建与启动均可在本仓库完成。

文件 MCP 服务用 `DEVSPACE_CONFIG_DIR` 指向含 `config.jsonc` 和 `auth.json` 的私有目录，启动命令为 `node runtime/server.js`。文件与命令工具按进程权限运行，建议使用仓库中的 Containerfile 构建镜像，只挂载已授权的项目目录。只读 T3 MCP 服务用 `T3_LINK_CONFIG_DIR` 指向独立配置目录，其中另需一个名为 `bearer` 的 T3 只读令牌文件，然后运行 `node t3-mcp.mjs`。沿用既有域名、OAuth 配置和持久化数据库可保留客户端授权。

### 1. 在已登录 Gemini 的浏览器安装扩展

1. 打开 `chrome://extensions`（Edge 用 `edge://extensions`）。
2. 开启开发者模式，选择「加载已解压的扩展程序」。
3. 选择本项目的 `extension` 文件夹。
4. 点击扩展图标，打开配置页。
5. 从 `npm run setup` 输出的密钥文件读取配对密钥，粘贴到配置页。端口填 7677，勾选启用并保存。
6. 配置 Google 账号序号及预期邮箱。序号取 Gemini 地址中 `/u/` 后面的数字；例如地址含 `/u/1/` 就填 `1`。扩展发送前会校验账号，避免误用默认账号。

配对密钥属于本机凭据，不要提交到 Git 或粘贴到聊天里。可用以下命令把它复制到 macOS 剪贴板：

```sh
pbcopy < .local/pairing-token
```

### 2. 在 T3 注册本地 ACP 提供方

Settings → Providers → Add provider → Show more → Local ACP command。

按本机安装位置填写：

- 名称：`T3 Link for Gemini (Web)`
- 可执行文件：`/opt/homebrew/bin/node`
- 参数（单独一行）：`/absolute/path/to/t3-link/bridge.mjs`
- 工作目录由 T3 的当前项目传入，无需额外参数。

换机器后请使用 `npm run setup` 输出的实际 Node 路径和脚本路径。不要同时手动执行 `npm start`，因为 T3 应当负责启动 ACP 进程。

### 3. 实际验证

1. 在 T3 选择 T3 Link for Gemini (Web)，先发送：`只回复“连接成功”，不要调用工具。`
2. 扩展应创建 Gemini 标签页，自动发送协议和指令，并把回复显示回 T3。
3. 发送：`在当前项目创建 bridge-smoke.txt，内容为 hello from Gemini，然后读回来确认。`
4. 按 T3 的权限模式批准操作，检查文件内容。
5. 再测试一次拒绝写入、停止生成、停止后继续提问。

扩展若显示 OFF，确认 T3 已启动此提供方、端口和密钥一致。若无法确认回复完成，检查 Gemini 页面是否要求登录、验证码、升级或已达额度；手动处理后从新会话重试。不要在桥接标签页同时手动发消息。

## 验证与限制

```sh
npm test
```

自动测试涵盖 JSON 协议校验、授权取消、HTTP 身份认证和来源限制，以及真实 ACP 子进程中的离线报错、批准写入、拒绝写入、取消与恢复。Gemini 回复由测试中继模拟，**这些测试不证明真实 Gemini 网页已经接通**。

首版不支持图片/附件、T3 MCP 服务器转交、Web 历史会话导入、重启后恢复、模型切换、并行 ACP 进程。取消时会终止该 ACP 会话的本地后台任务。页面操作依赖 `model-response` 等 DOM 选择器，需在真实账号页面上完成兼容性验证。

Web ACP 的 workspace 是默认工作目录，并非文件系统沙箱；工具按登录用户权限运行，T3 的工具授权仍然适用。发送给 Gemini 的代码、命令输出和请求会进入该 Google 账号的 Web 对话中。
