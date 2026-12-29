# 仓库贡献指南

## 项目结构

MoMo SSH 使用 Bun 运行 React 工作台和远程 MCP 服务。两个入口共用 SSH 操作和设备授权检查。

- `app/` 存放 React 界面、API 客户端和样式。图标与 Web 应用清单放在 `app/public/`。修改界面前先读 `DESIGN.md`。
- `server/index.ts` 处理 HTTP 和 WebSocket 请求。同目录下的 `tools.ts` 注册工具，`response.ts` 格式化 MCP 响应。`ssh.ts` 管理 SSH 会话，`transfer.ts` 处理文件传输，`store.ts` 负责 SQLite 存储。
- `tests/` 存放 HTTP、MCP、SSH 和 SFTP 集成测试。Bun 将前端构建产物写入 `dist/`。

## 开发与构建

使用 Bun 1.5.0。`ADMIN_PASSWORD` 至少设置 16 个字符。`KEY_FILE` 指向密钥文件，内容为 32 个随机字节的十六进制编码。`PUBLIC_URL` 必须与浏览器访问时的协议、主机和端口一致，本地默认使用 `http://localhost:3000`。

- `bun install --frozen-lockfile` 按锁文件安装依赖。
- `bun run dev` 构建一次前端，随后监听服务端代码变更。
- `bun run build` 在修改界面后重新构建前端。
- `bun run check` 串行执行 Bun 原生类型检查（`bun run typecheck`）、Lint（`bun run lint`，含类型感知规则）和格式检查；`bun run fmt` 格式化。配置在 `bunfig.toml` 与 `tsconfig.json`。
- `bun test` 运行集成测试。

## 代码规范

使用两个空格缩进、双引号和分号。对修改过的源文件运行 `bun fmt`。React 组件使用 PascalCase，函数和变量使用 camelCase，MCP 工具使用 snake_case。用 Zod 校验外部输入。

MCP 完整结果放在 `structuredContent` 中。`content` 只提供简短摘要，不重复命令输出或文件正文。

## 测试与安全

使用 `bun:test`，测试文件按 `tests/<模块名>.test.ts` 命名。行为变更需补充回归测试。验证文件传输时，将 `SFTP_SERVER` 设为 OpenSSH 的 `sftp-server` 可执行文件绝对路径。

测试使用隔离设备和临时凭据。禁止提交私钥、授权链接或数据库文件。

## 提交与合并请求

**每次完成修改并执行相关检查后，必须主动执行 `git commit`，提交标题和正文均使用中文。** 提交前核对暂存内容，只提交本次任务涉及的改动。标题以动词开头，简明说明改动，例如 `修复终端断开后无法恢复会话的问题`。

合并请求应说明受影响的操作流程，关联相关议题，并列出已执行和跳过的检查。涉及界面变更时附上截图，遮盖设备地址和敏感信息。
