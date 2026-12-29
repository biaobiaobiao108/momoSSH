<img src="app/public/icon.svg" width="80" alt="MoMo SSH" />

# MoMo SSH

单用户 SSH 工作台与 Streamable HTTP MCP 服务。MCP 令牌（环境变量 `MCP_TOKEN`，至少 32 位）可访问全部已启用设备并执行任意 Shell 命令，继承登录账户的 root 或免密 sudo 权限；没有按客户端分设备的授权。持有部署机 root 权限的人可以读取主密钥、修改数据库和审计记录。

## 发布镜像

推送 `v*` 形式的语义化版本 tag（如 `v0.1.0`）触发 `.github/workflows/release.yml`：先跑类型检查、Lint、格式检查与测试（含 SFTP），再在镜像内冒烟（首页、CSP、401、非 root 用户），最后推送多架构镜像（linux/amd64、linux/arm64）到 GHCR。标签规则：完整版本（如 `0.1.0`，tag 的 `v` 前缀去掉）、`MAJOR.MINOR`（如 `0.1`）；`latest` 只跟随正式版本 tag，预发布 tag（如 `v0.2.0-beta.1`）不覆盖它。

```sh
git tag v0.1.0
git push origin v0.1.0
docker pull ghcr.io/biaobiaobiao108/momo-ssh:0.1.0
```

## Docker Compose

在有 Docker Compose 的 VPS 上进入项目目录。首次部署运行以下命令，已有密钥时不要重新生成。

```sh
mkdir -m 700 -p .vault
test -e .vault/secret.key || openssl rand -hex 32 > .vault/secret.key
chmod 444 .vault/secret.key
test -e .env || (umask 077; printf 'PUBLIC_URL=https://ssh.example.com\nADMIN_PASSWORD=%s\nMCP_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env)
```

将 .env 内 PUBLIC_URL 改为实际 HTTPS 源地址，保存 ADMIN_PASSWORD 与 MCP_TOKEN。MCP 客户端地址为 `PUBLIC_URL/mcp/<MCP_TOKEN>`，不附加 Authorization 头。密钥目录限制为部署用户访问，挂载的文件需允许容器内 bun 用户读取。

```sh
docker compose up -d --build
docker compose logs --tail=30 momo
```

容器使用宿主机回环端口 3030。确保容器网络能访问目标地址和 SSH 端口。使用 Tailscale 时可直接填写目标的 Tailnet IP。

## 1Panel / OpenResty

在 HTTPS 站点内配置以下 location。确认上游 CDN、WAF、访问日志、错误跟踪及监控均不保存 MCP 请求路径，禁止将完整 MCP 链接发到聊天或工单。

```nginx
location ^~ /mcp/ {
    access_log off;
    error_log /dev/null crit;
    proxy_pass http://127.0.0.1:3030;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 16m;
}
location / {
    proxy_pass http://127.0.0.1:3030;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    client_max_body_size 16m;
}
```

建议限制管理页面的来源网络。登录后先在凭据页新建私钥或密码，再添加设备。通过可信渠道核对指纹，例如在目标的本地控制台使用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，核对实际协商的密钥类型。新增设备自动对 MCP 可见，无需重新授权；已停用设备不出现在 `list_hosts` 且不可执行。

ChatGPT 私有连接器使用 `https://ssh.example.com/mcp/<MCP_TOKEN>` 完整 URL，选择不附加额外认证头。Dot 的工具可见性及写操作受账户能力限制。Codex 在个人配置中加入以下内容，替换 URL 并保护本地配置权限。

```toml
[mcp_servers.momo_ssh]
url = "https://ssh.example.com/mcp/<TOKEN>"
```

先调用 list_hosts，再用隔离设备验证 test_connection 和 exec_command。轮换 MCP_TOKEN 并重建容器后旧链接失效。更改设备或凭据会断开现有连接。旧版按客户端授权生成的链接已失效，数据库中的授权记录在启动时清除。

## MCP 调用与续读

工具成功时从 `structuredContent` 直接读取结果，例如 `structuredContent.stdout` 和 `structuredContent.exitCode`。`content[0].text` 只提供简短摘要。设备、终端、任务、目录和批量命令的列表字段分别为 `hosts`、`sessions`、`jobs`、`entries` 和 `results`。工具调用出错时检查 `isError` 和文本错误信息。

- `exec_command` 默认每个输出流返回 4096 个 UTF-16 代码单元，`limit` 可设为 2 至 32768。遇到 `hasMore`，将上页的 `id`、`cursor` 和 `stderrCursor` 传给 `read_output`。两个游标分别对应 stdout 和 stderr，`total` 和 `stderrTotal` 为累计长度。`truncated` 表示请求的旧内容已超出保留范围。最多缓存 64 条需要续读的命令结果，空闲 10 分钟后回收，重启或重置连接会清除缓存。
- `exec_batch` 接受 `hosts` 和单个 `command` 或数组 `commands`。每台设备按顺序独立执行，各命令不共享 Shell 状态。最多 16 台并发、合计 64 次执行。数组模式按主机顺序和从 0 开始的 `index` 返回结果。`stopOnError: true` 只停止失败设备后续命令。
- `get_job` 和 `read_job_log` 可传 `waitMs` 等待结束，最长 60000 毫秒。等待超时不会停止任务。`read_session` 和 `write_session` 支持 `match` 等待指定文本，默认等待 15 秒。写入后只匹配新输出。日志和终端续读沿用双游标。
- `read_file` 以字节为单位接收 offset 和 limit。下次传回返回值中的 offset，避免切断 UTF-8 字符。二进制文件设 `base64: true`。只在完整读取时返回可用于覆盖校验的 version。
- 连接池每分钟检查一次，释放空闲满 30 分钟的连接。运行中的命令、终端、SFTP 和跳板通道会保持连接。

## 数据和限制

- 停止容器后备份 data 卷内整个目录，另行保管 .vault/secret.key 和 .env。恢复时停机还原同一组文件，并在隔离网络更换 MCP_TOKEN。
- 审计记录保留 90 天，任务记录保留 30 天。任务输出可能含敏感内容，需保护数据卷。POSIX 作业使用 sh 并将退出码写入远端 ~/.momo-ssh/jobs 下的独立目录，远端状态和文件备份由用户管理。
- 编辑上限 8 MiB。浏览器按 1 MiB 分块上传下载，每个文件最多并发下载 6 块，浏览器仍需组装完整文件。中断上传可能遗留 .momo- 临时文件。跨设备复制先写入目标目录的临时文件，传输完成后再发布到目标路径。覆盖需要 OpenSSH 原子重命名扩展。文件备份位于原目录，无法保证扩展属性及 ACL 保留。无 SFTP 时使用 Shell。
- PTY 空闲一小时后回收。输出只保留最近 524288 个 stdout 字符及 65536 个 stderr 字符。需要更完整的日志时在目标设备重定向到文件。

## 开发

Bun 1.5.0。设置 ADMIN_PASSWORD、MCP_TOKEN、KEY_FILE 和 PUBLIC_URL 后运行 bun install --frozen-lockfile 与 bun run dev。开发默认地址 http://localhost:3000 。前端改动后运行 bun run build。质量门禁为 Bun 原生能力：`bun run typecheck`（类型检查）、`bun run lint`（含类型感知规则）、`bun run fmt`（格式化）与 `bun run check`（三项全跑，含格式检查）。配置见 `bunfig.toml` 与 `tsconfig.json`。运行 bun test，设置 SFTP_SERVER 为本机 OpenSSH sftp-server 的绝对路径可启用 SFTP 集成用例。Base64 与分组已用手写实现，不依赖 `Uint8Array.toBase64/fromBase64` 与 `Object.groupBy` 新 API。
