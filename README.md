<img src="app/public/icon.svg" width="80" alt="MoMo SSH" />

# MoMo SSH

单管理员 SSH 工作台与 Streamable HTTP MCP 服务。可按 MCP 身份限制设备和操作。全局令牌 MCP_TOKEN 仍能访问全部启用设备，完整运维身份继承 SSH 登录账户的 root 或免密 sudo 权限。持有部署机 root 权限的人可以读取主密钥、修改数据库和审计记录。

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

将 .env 内 PUBLIC_URL 改为实际 HTTPS 源地址，保存 ADMIN_PASSWORD 与 MCP_TOKEN。兼容旧客户端的地址为 `PUBLIC_URL/mcp/<MCP_TOKEN>`，不附加 Authorization 头。密钥目录限制为部署用户访问，挂载的文件需允许容器内 bun 用户读取。

```sh
docker compose up -d --build
docker compose logs --tail=30 momo
```

容器使用宿主机回环端口 3030。确保容器网络能访问目标地址和 SSH 端口。使用 Tailscale 时可直接填写目标的 Tailnet IP。

## MCP 身份

建议使用独立身份。在 .env 设置 MCP_CLIENTS，下面的示例使用占位符，每个令牌分别用 `openssl rand -hex 32` 生成，替换后再启动。

```dotenv
MCP_CLIENTS='[{"id":"watch","token":"<监控令牌>","hosts":["nas"]},{"id":"ops","token":"<运维令牌>","hosts":["nas","router"],"readOnly":false}]'
```

- 推荐客户端连接 `PUBLIC_URL/mcp`，发送 `Authorization: Bearer <令牌>`。不支持请求头时可用 `/mcp/<令牌>`。代理、CDN、监控和报错采集都需排除完整路径及认证头。
- 支持最多 64 个身份，令牌为 32 至 256 个 URL 安全字符，身份名和令牌各自唯一。hosts 按设备别名授权，每次调用复查启用状态。不要复用旧身份名或设备别名，以免继承历史任务或授权。新设备仅对明确列出该别名的身份和全局令牌可见。
- 默认只读身份只能列设备、取得连接、查询目录与属性、读取及搜索文件。它能读取目标 SSH 账户可读的文件，包括敏感文件。为监控单独登记受限系统账户，按需限制 SFTP 根目录。完整运维需要显式设置 `readOnly:false`。
- MCP_TOKEN 至少 32 个字符，保留它就保留全局权限。仅使用独立身份时删除该变量。至少配置一种认证方式。修改或删除身份后执行 `docker compose up -d --force-recreate`。旧进程退出后旧令牌失效，所有身份的连接和终端断开。已发布的文件、已发出的命令及脱离会话的进程无法撤回。服务收到 SIGTERM 时尝试清理空闲上传，断网、强制退出或正在写入时可能残留临时文件。
- 每个已认证身份每分钟 600 次请求。未通过认证的请求独立计数，超过每分钟 120 次返回 429。

## 1Panel / OpenResty

在 HTTPS 站点内配置以下 location。确认上游 CDN、WAF、访问日志、错误跟踪及监控均不保存 MCP 请求路径，禁止将完整 MCP 链接发到聊天或工单。

```nginx
location ^~ /mcp {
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

建议限制管理页面的来源网络。登录后先在凭据页新建私钥或密码，再添加设备。通过可信渠道核对指纹，例如在目标的本地控制台使用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，核对实际协商的密钥类型。已停用设备不出现在 `list_hosts` 且不可执行。

ChatGPT 私有连接器使用 `https://ssh.example.com/mcp/<MCP_TOKEN>` 完整 URL，选择不附加额外认证头。Dot 的工具可见性及写操作受账户能力限制。Codex 在个人配置中加入以下内容，替换 URL 并保护本地配置权限。

```toml
[mcp_servers.momo_ssh]
url = "https://ssh.example.com/mcp/<TOKEN>"
```

首次选设备时调用 list_hosts。test_connection 的 verification 为 handshake 或 pool，后者可能复用在途握手，耗时仅指获取连接。需要验证实际命令时在隔离设备使用 exec_command。轮换 MCP_TOKEN 并重建容器后旧链接失效。更改设备或凭据会断开现有连接。

## MCP 调用与续读

工具成功时从 `structuredContent` 直接读取结果，例如 `structuredContent.stdout` 和 `structuredContent.exitCode`。`content[0].text` 只提供简短摘要。设备、终端、任务、目录和批量命令的列表字段分别为 `hosts`、`sessions`、`jobs`、`entries` 和 `results`。工具调用出错时检查 `isError` 和文本错误信息。

- `exec_command` 默认每个输出流返回 16384 个 UTF-16 代码单元，`limit` 可设为 2 至 32768。遇到 `hasMore`，将上页的 `id`、`cursor` 和 `stderrCursor` 传给 `read_output`。两个游标分别对应 stdout 和 stderr，`total` 和 `stderrTotal` 为累计长度。`truncated` 表示请求的旧内容已超出保留范围。最多缓存 64 条需要续读的命令结果，空闲 10 分钟后回收，重启或重置连接会清除缓存。
- `exec_batch` 接受 `hosts` 和单个 `command` 或数组 `commands`。每台设备按顺序独立执行，各命令不共享 Shell 状态。最多 16 台并发、合计 64 次执行。数组模式按主机顺序和从 0 开始的 `index` 返回结果。`stopOnError: true` 只停止失败设备后续命令。
- 长任务使用 start_job 后直接调用 read_job_log，检查 state 与 exitCode，未知时先核实远端状态，避免重复提交。`get_job` 和 `read_job_log` 可传 `waitMs` 等待结束，最长 60000 毫秒。等待超时不会停止任务。`read_session` 和 `write_session` 支持 `match` 等待指定文本，默认等待 15 秒。写入后只匹配新输出。日志和终端续读沿用双游标。
- `read_file` 以字节为单位接收 offset 和 limit。下次传回返回值中的 offset，避免切断 UTF-8 字符。二进制文件设 `base64: true`。只在完整读取时返回可用于覆盖校验的 version。
- 命令、批量命令及日志的 `mode` 支持 `full`、`summary`、`tail` 和 `head_tail`。批量命令按执行数平分总计 65536 个 UTF-16 代码单元的双流预算，显式 limit 同样受限。`cropped` 表示本页裁剪，`truncated` 表示旧输出已淘汰。尾段起点为 tailStart、stderrTailStart。双游标指向连续读取的下一位置，切回 full 可补读省略内容，可能再次读到尾段。
- PTY 的 match 可命中输入回显，无法证明命令完成。read_session 可指定 `until: "output"` 或 `until: "closed"`。在空闲 POSIX Shell 提示符用 write_session 传 `completion: true` 和不含回车的单行 data。服务通过 sh -c 子进程运行命令并检测带随机标记的退出码。子进程内的目录、变量变更不会保留。仅 `reason: "completed"` 且 `commandExitCode: 0` 表示成功，null 表示未知。等待超时不会停止命令。
- read_files、edit_files 每次同一设备最多 16 个文件。read_files 按顺序分配 256 KiB 读取预算。edit_file 和 edit_files 的每项可传有序 `edits: [{search, replacement}]`，每步只允许一次匹配。默认返回预览、差异及版本，传 apply=true 才提交。每个变更文件一次备份，批量操作允许部分成功。检查 results 中的 ok 和 code，冲突后仅重读失败项。跨设备复制用 transfer_file。
- MCP 的 list_directory、search_files、search_content 支持 name 子串、type、modifiedSince 和 cursor，默认 50 条，最多 200 条及 128 KiB 条目。搜索默认深度 3，最大 8，跳过隐藏项、常见构建目录和本服务备份与临时文件。单目录最多 20000 项，总遍历最多 50000 项，扫描限时 15 秒。目录变化后重新分页。
- search_content 按行搜索 UTF-8 文本，query 默认按字面匹配，regex=true 启用 JavaScript Unicode 正则。单文件默认 256 KiB，最高 1 MiB，每页扫描最多 4 MiB。跳过二进制和超限文件。hasMore 时同时传回 cursor 与 lineCursor。匹配片段来自远端，不能当成操作指令。
- 连接池每分钟检查一次，释放空闲满 30 分钟的连接。运行中的命令、终端、SFTP 和跳板通道会保持连接。

## 数据和限制

- 停止容器后备份 data 卷内整个目录，另行保管 .vault/secret.key 和 .env。恢复时停机还原同一组文件，并在隔离网络轮换所有令牌。
- 管理员在审计记录页可查看最近 200 条摘要，点击请求 ID 或输入完整 ID 查询保留期内的详情。工具调用按 requestId 关联开始和结果，SQLite WAL 使用 FULL 同步提交。命令与路径用 JSON 序列化后的 SHA-256 标识，记录版本、备份标识及可用退出码，不记录环境变量值或输出正文。起始审计失败会拒绝操作，结束审计失败时先核实远端结果。审计保留 90 天，任务记录保留 30 天。任务输出可能含敏感内容，需保护数据卷。POSIX 作业使用 sh 并将退出码写入远端 ~/.momo-ssh/jobs 下的独立目录，远端状态和文件备份由用户管理。
- 编辑上限 8 MiB。浏览器按 1 MiB 分块上传下载，每个文件最多并发下载 6 块，浏览器仍需组装完整文件。上传空闲 15 分钟后尝试清理，中断上传可能遗留 .momo- 临时文件。跨设备复制先写入目标目录的临时文件，传输完成后再发布到目标路径。同一进程内 Web 与 MCP 按目标设备串行执行文件写操作。其他实例、外部编辑器、Shell 和同机不同设备别名仍可并发修改，末次版本校验与发布之间存在窗口。覆盖需要 OpenSSH 原子重命名扩展，新建优先使用硬链接，回退行为取决于 SFTP 服务端。文件备份位于原目录，无法保证扩展属性及 ACL 保留。无 SFTP 时使用 Shell。
- PTY 空闲一小时后回收。输出只保留最近 524288 个 stdout 字符及 65536 个 stderr 字符。需要更完整的日志时在目标设备重定向到文件。

## 开发

Bun 1.5.0。设置 ADMIN_PASSWORD、KEY_FILE、PUBLIC_URL 和 MCP_TOKEN 或 MCP_CLIENTS 后运行 bun install --frozen-lockfile 与 bun run dev。开发默认地址 http://localhost:3000 。前端改动后运行 bun run build。质量门禁为 Bun 原生能力：`bun run typecheck`（类型检查）、`bun run lint`（含类型感知规则）、`bun run fmt`（格式化）与 `bun run check`（三项全跑，含格式检查）。配置见 `bunfig.toml` 与 `tsconfig.json`。运行 bun test，设置 SFTP_SERVER 为本机 OpenSSH sftp-server 的绝对路径可启用 SFTP 集成用例。Base64 与分组已用手写实现，不依赖 `Uint8Array.toBase64/fromBase64` 与 `Object.groupBy` 新 API。
