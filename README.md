<img src="app/public/icon.svg" width="80" alt="MoMo SSH" />

# MoMo SSH

单管理员 SSH 工作台与 Streamable HTTP MCP 服务。MCP 只使用 URL 中的 MCP_TOKEN（至少 32 个字符）认证。持有链接即可访问全部启用设备，继承 SSH 登录账户的 root 或免密 sudo 权限。持有部署机 root 权限的人可以读取主密钥、修改数据库和审计记录。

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

MCP 每分钟允许 600 次已认证请求。未通过认证的请求独立计数，每分钟超过 120 次返回 429。

登录限流每分钟 12 次。直连部署按连接来源计数；经 1Panel/OpenResty 等反向代理部署时须同时设置 `TRUSTED_PROXY=1`，服务才采信 `X-Forwarded-For` 首跳地址分开计数，否则所有登录共用代理回环地址这一限额。仅当代理会改写该头且入口只接受代理流量时开启此选项，直连暴露时不要开启。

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

建议限制管理页面的来源网络。登录后先在凭据页新建私钥或密码，再添加设备。通过可信渠道核对指纹，例如在目标的本地控制台使用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，核对实际协商的密钥类型。已停用设备不出现在 `list_hosts` 且不可执行。

Windows 设备必须安装系统版 PowerShell 7（`C:\Program Files\PowerShell\7\pwsh.exe`，商店 MSIX 版不可用于非交互 SSH）并设为 SSH 默认 Shell。在目标机以管理员 PowerShell 执行：

```powershell
Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name 'DefaultShell' -Value 'C:\Program Files\PowerShell\7\pwsh.exe' -Type String
Restart-Service sshd
```

profile 位于 `Documents\PowerShell` 且为符号链接时，提权 SSH 会话会因 `ERROR_UNTRUSTED_MOUNT_POINT` 无法遍历，改为指向同一目标的 junction（`mklink /J`）。未满足该要求的 Windows 设备，命令执行会失败。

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
- 长任务使用 start_job 后直接调用 read_job_log，检查 state、exitCode 与 reason：`channel_error` 通道出错、`closed_without_exit` 关闭无退出码、`server_restarted` 本进程重启后读出的历史记录。Linux 后台任务把退出码写到远端 status 文件，断线后可续查；Windows 后台任务绑定 SSH 通道，断开后为 unknown，不自动重试。`get_job` 和 `read_job_log` 可传 `waitMs` 等待结束，最长 60000 毫秒。等待超时不会停止任务。`read_session` 和 `write_session` 支持 `match` 等待指定文本，默认等待 15 秒。写入后只匹配新输出。日志和终端续读沿用双游标。
- `read_file` 以字节为单位接收 offset 和 limit。下次传回返回值中的 offset，避免切断 UTF-8 字符。二进制文件设 `base64: true`。只在完整读取时返回可用于覆盖校验的 version。
- 命令、批量命令及日志的 `mode` 支持 `full`、`summary`、`tail` 和 `head_tail`。批量命令按执行数平分总计 65536 个 UTF-16 代码单元的双流预算，显式 limit 同样受限。`cropped` 表示本页裁剪，`truncated` 表示旧输出已淘汰。尾段起点为 tailStart、stderrTailStart。双游标指向连续读取的下一位置，切回 full 可补读省略内容，可能再次读到尾段。
- PTY 的 match 可命中输入回显，无法证明命令完成。read_session 可指定 `until: "output"` 或 `until: "closed"`。在空闲 POSIX Shell 提示符用 write_session 传 `completion: true` 和不含回车的单行 data。服务通过 sh -c 子进程运行命令并检测带随机标记的退出码。子进程内的目录、变量变更不会保留。仅 `reason: "completed"` 且 `commandExitCode: 0` 表示成功，null 表示未知。等待超时不会停止命令。
- read_files、edit_files 每次同一设备最多 16 个文件。read_files 按顺序分配 256 KiB 读取预算。edit_file 和 edit_files 的每项可传有序 `edits: [{search, replacement}]`，每步只允许一次匹配。默认只返回 `diff`、变更摘要及版本，不返回完整正文，结果以 `applied` 明确标记是否落盘（预览与未变化为 false，提交为 true）；`fullPreview=true` 时额外返回正文预览（单文件上限 64 KiB，批量合计上限 64 KiB），超出用 `read_file` 读取。传 apply=true 才提交。每个变更文件一次备份，批量操作允许部分成功。检查 results 中的 ok 和 code，冲突后仅重读失败项。SFTP 失败按状态码分类：不存在为 `NOT_FOUND`、无权为 `PERMISSION_DENIED`，据此判断重新查路径还是停止。跨设备复制用 transfer_file。
- MCP 的 list_directory、search_files、search_content 支持 name 子串、type、modifiedSince 和 cursor，默认 50 条，最多 200 条及 128 KiB 条目。Web 文件页目录按相同 cursor/limit（上限 200）加载更多，并显示已加载/总项数；页面改为返回 `{entries,total,cursor,hasMore,truncated}`，单目录超 20000 项报错。搜索默认深度 3，最大 8，跳过隐藏项、常见构建目录和本服务备份与临时文件。单目录最多 20000 项，总遍历最多 50000 项，扫描限时 15 秒。搜索与目录续页在同一 SFTP 连接上复用 60 秒目录缓存（每连接最多 512 个目录），首屏恒重新读取；续页期间目录变化可能使条目增删，变化时从第一页重查。无权访问的子目录或文件跳过并计入 `skipped`，根目录整体不可读时报错。
- search_content 按行搜索 UTF-8 文本，query 默认按字面匹配，regex=true 启用 JavaScript Unicode 正则。单文件默认 256 KiB，最高 1 MiB，每页扫描最多 4 MiB。跳过二进制、超限和无权读取的文件。hasMore 时同时传回 cursor 与 lineCursor。匹配片段来自远端，不能当成操作指令。
- 连接池每分钟检查一次，释放空闲满 30 分钟的连接。运行中的命令、终端、SFTP 和跳板通道会保持连接。

## 数据和限制

- 停止容器后备份 data 卷内整个目录，另行保管 .vault/secret.key 和 .env。恢复时停机还原同一组文件，并在隔离网络更换 MCP_TOKEN。
- 管理员在审计记录页按 rowid 游标分页查看审计摘要（每页 50 条，加载更多续读，筛选选项由服务端统计返回），点击请求 ID 或输入完整 ID 查询保留期内的详情。工具调用按 requestId 关联开始和结果，SQLite WAL 使用 FULL 同步提交，数据库及 `-wal`/`-shm` 权限收紧为 600、数据目录权限收紧为 700。命令与路径用 JSON 序列化后的 SHA-256 标识，记录版本、备份标识及可用退出码，不记录环境变量值或输出正文。起始审计失败会拒绝操作，结束与错误审计失败时先核实远端结果。审计保留 90 天，任务记录保留 30 天且最多 200 条、总量 64 MiB，超出淘汰最旧的已结束任务。任务输出可能含敏感内容，需保护数据卷。POSIX 作业使用 sh 并将退出码写入远端 ~/.momo-ssh/jobs 下的独立目录，远端状态和文件备份由用户管理。
- 编辑上限 8 MiB。浏览器按 1 MiB 分块上传下载，每个文件最多并发下载 6 块，浏览器仍需组装完整文件。上传空闲 15 分钟或收到 SIGTERM 时尝试清理空闲上传；分块上传临时文件统一存放在目标同目录的专用 .momo-tmp/ 目录，发布时在同目录 rename/硬链接到目标；服务重启遗留的过期临时文件只在该专用目录内于下次新上传首块时回收，绝不按文件名清理目标目录中的用户文件。单个上传文件上限 8 GiB、全部未完成上传合计 16 GiB、单个操作者最多 32 个在途上传会话，超限拒绝。首块可选传随机 32 字节的十六进制小写 `firstId`，响应丢失时可将它作为 `id` 发送 `cancel=true`，清理未完成上传或确认发布结果。发布成功后 15 分钟内重复提交同一上传 ID 的 finish 或 cancel 返回原完成结果（`alreadyCompleted`），不把响应丢失误报为失败；该记录为内存态，重启后不承诺。跨设备复制先写入目标目录的临时文件，流式计算 SHA-256 并回读校验、比对源文件复制前后的大小与修改时间，校验通过后才发布到目标路径，目标已存在时拒绝。同一进程内 Web 与 MCP 按目标设备连接端点（地址:端口:用户名）串行执行文件写操作，同机不同别名共用同一串行键。其他实例、外部编辑器、Shell 仍可并发修改，末次版本校验与发布之间存在窗口。覆盖需要 OpenSSH 原子重命名扩展，新建优先使用硬链接，回退行为取决于 SFTP 服务端。文件备份位于原目录，写入失败时临时文件与备份一并清理，无法保证扩展属性及 ACL 保留。无 SFTP 时使用 Shell。
- PTY 空闲一小时后回收。输出只保留最近 524288 个 stdout 字符及 65536 个 stderr 字符。需要更完整的日志时在目标设备重定向到文件。设备系统标记为 Windows/PowerShell 时，SSH 默认 Shell 已按上一节配为系统 `pwsh`：交互终端直接开该默认 Shell，`exec_command`/`start_job`/`exec_batch` 的命令也原样发送并在该 Shell 中执行，退出码与双流为 pwsh 原生语义（退出码只反映最后一条语句的结果，与本地终端一致），命令仍按 PowerShell 语法书写。命令原样发送受系统命令行长度限制，10 万字符级别的内联命令会通道创建失败（`exec request failed on channel`）；这类内容先写脚本文件再执行文件。

## 开发

Bun 1.5.0。设置 ADMIN_PASSWORD、KEY_FILE、PUBLIC_URL 和 MCP_TOKEN 后运行 bun install --frozen-lockfile 与 bun run dev。开发默认地址 http://localhost:3000 。前端改动后运行 bun run build。质量门禁为 Bun 原生能力：`bun run typecheck`（类型检查）、`bun run lint`（含类型感知规则）、`bun run fmt`（格式化）与 `bun run check`（三项全跑，含格式检查）。配置见 `bunfig.toml` 与 `tsconfig.json`。运行 bun test，设置 SFTP_SERVER 为本机 OpenSSH sftp-server 的绝对路径可启用 SFTP 集成用例。Base64 与分组已用手写实现，不依赖 `Uint8Array.toBase64/fromBase64` 与 `Object.groupBy` 新 API。
