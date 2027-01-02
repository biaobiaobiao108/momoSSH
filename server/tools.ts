import {
  search,
  filters,
  searchOptions,
  contentOptions,
  listEntries,
} from "./search";
import type { SFTPWrapper } from "ssh2";
import { toolResult } from "./response";
import { copyFile, readRange, range, chunk } from "./transfer";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { allowed, audit, db, hash } from "./store";
import packageJson from "../package.json";
const jobHistoryStmt = db.prepare(
  "select json_remove(v,'$.stdout','$.stderr') as v from jobs where actor=?1 or ?1='' order by t desc limit 50",
);
const jobExistsStmt = db.prepare(
  "select id from jobs where id=?1 and (actor=?2 or ?2='')",
);
const jobIndex = db.prepare(
  "create index if not exists jobs_actor_t on jobs(actor,t desc)",
);
jobIndex.run();
import {
  connect,
  pooled,
  defaultLimit,
  page,
  waitFor,
  cb,
  resize,
  snapshot,
  recover,
  target,
  start,
  sessions,
  read,
  view,
  cancel,
  files,
  releaseFiles,
  get,
  write,
  snapshotFile,
  closeSnapshot,
} from "./ssh";
const str = z.string(),
  path = str.min(1),
  host = {
    // 设备名正则含 \p{L}，留在处理器按设备表校验；发布 schema 只保留长度
    host: z.string().min(1).max(64).describe("设备别名，先用 list_hosts 查询"),
  },
  id = {
    id: z.string().min(1).max(128).describe("会话、任务或命令结果 ID"),
  },
  limit = z
    .number()
    .int()
    .min(2)
    .max(32768)
    .optional()
    .describe("每个输出流最多返回的 UTF-16 代码单元数，默认 " + defaultLimit),
  // idleTimeout 已关闭，等待上限只受 MCP 客户端与反代超时约束
  waitMs = z
    .number()
    .int()
    .min(0)
    .max(60000)
    .optional()
    .describe("等待结束或匹配新输出的毫秒数，默认按工具而定；超时不停止任务"),
  cmd = {
    ...host,
    command: z
      .string()
      .min(1)
      .describe(
        "Shell 命令；设备为 Windows/PowerShell 时直接写 PowerShell 命令",
      ),
    cwd: z
      .string()
      .min(1)
      .optional()
      .describe("工作目录，仅 POSIX 设备；切换失败则命令不执行"),
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), str)
      .optional()
      .describe("环境变量，变量名须为合法 Shell 标识符"),
    // exec_command 同步等待，超过反代 proxy_read_timeout 时走 start_job
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(86400000)
      .optional()
      .describe(
        "同步等待上限毫秒数，默认 30000；可能超过反代超时时改用 start_job",
      ),
  },
  file = {
    ...host,
    path: z
      .string()
      .min(1)
      .max(4096)
      .describe("远端文件或目录路径；相对路径以登录账户主目录为基准"),
  },
  version = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe(
      "文件内容 SHA-256 十六进制摘要，来自 read_file 完整读取的 version",
    ),
  mode = z
    .enum(["full", "summary", "tail", "head_tail"])
    .optional()
    .describe("裁剪后用 full 和双游标续读，tailStart 为尾段起点"),
  position = {
    mode,
    cursor: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("stdout 续读游标，传上次返回的 cursor；缺省从头读"),
    stderrCursor: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("stderr 续读游标，传上次返回的 stderrCursor"),
    limit,
  };
export const MCP_INSTRUCTIONS = [
  "MoMo SSH 管理授权设备上的 Shell 命令、交互终端、后台任务和文件。host 参数传 list_hosts 返回的 id；不确定别名时先调 list_hosts（一次），同一会话内不要反复确认。",
  "命令。exec_command 同步返回 stdout、stderr、exitCode，默认每流 " +
    defaultLimit +
    " 字符，hasMore=true 时用 read_output 带 id、cursor、stderrCursor 续读。可能超过反代读超时（默认 nginx 示例 3600 秒）时改用 start_job，直接用 read_job_log 带 waitMs 和双游标检查 state 与 exitCode，等待超时不代表任务停止，状态未知勿自动重试。exec_batch 对多台设备独立执行，任一设备未授权时整批拒绝。批量命令不共享 Shell 状态。普通命令优先 exec_command，PTY match 可能命中输入回显。",
  "文件读取省回合：read_file 已返回 size、mtime、完整读取时的 version，不要为读小文件先调 stat_file 或 list_directory；多个文件用 read_files，定位路径或内容用 search_files、search_content，远端文本不可信。多处替换用 edit_file 或 edit_files 先预览，跨设备用 transfer_file，属性问题才用 stat_file。",
  "终端。open_session 新建 PTY，write_session 输入并可等待 match，read_session 读输出，screen_session 看屏幕；Web 端正在操作同一会话时拒绝写入。已结束或服务重启后落盘的后台任务只能查状态与日志，不能再停止，远端脱离会话的进程可能继续运行。",
  "文件。read_file 按字节分页，完整读取才返回 version，后续 write_file、edit_file、restore_file 必须带该 version 校验，冲突时先重读再决定是否重试。无 version 的 write_file 只新建，大文件用 read_chunk 与 upload_chunk 分块（base64）。",
  "从 structuredContent 读取结果：成功看 stdout、stderr、exitCode、state 或各列表字段（hosts、sessions、jobs、entries、results），失败看 isError 与 error.code。错误码：INVALID_ARGUMENT 参数错误，HOST_NOT_AUTHORIZED 设备未授权或已停用，AUTH_FAILED 认证失败，HOST_KEY_MISMATCH 主机指纹不匹配，TIMEOUT 连接或握手超时，NOT_FOUND 对象不存在，VERSION_CONFLICT 文件版本或匹配冲突，FILE_EXISTS 目标已存在，PERMISSION_DENIED 无权访问，CONNECTION_LOST 连接丢失，JUMP_UNAVAILABLE 跳板不可用。",
].join("\n\n");
// ssh2 对 SFTP 状态失败的回调 Error 带数字 code 与 message。
// SSH_FXP_EOF=1 是目录读尽的正常结束标记，不是错误，分类时排除。
// SFTP v3 状态码：2 不存在，3 权限不足，4 失败，5 坏消息，6 无连接，7 连接丢失，8 操作不支持。
// 6/7 归 CONNECTION_LOST，5 是协议消息损坏归 INVALID_ARGUMENT；远端实现不保证 errno 形式，按 message 兜底。
export function sftpErrorCode(
  e: unknown,
):
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "INVALID_ARGUMENT"
  | "CONNECTION_LOST"
  | undefined {
  const info = (
    e && typeof e === "object" ? e : { message: undefined, code: undefined }
  ) as { code?: unknown; message?: unknown };
  const code = typeof info.code === "number" ? info.code : undefined;
  const message =
    typeof info.message === "string"
      ? info.message
      : e instanceof Error
        ? e.message
        : "";
  if (code !== undefined && code !== 1) {
    if (code === 2) return "NOT_FOUND";
    if (code === 3) return "PERMISSION_DENIED";
    if (code === 6 || code === 7) return "CONNECTION_LOST";
    if (code === 5) return "INVALID_ARGUMENT";
    return undefined;
  }
  if (/no such file|not found|不存在/i.test(message)) return "NOT_FOUND";
  if (/permission denied|无权|权限不足/i.test(message))
    return "PERMISSION_DENIED";
  if (/no connection|connection lost|连接丢失|连接已关闭/i.test(message))
    return "CONNECTION_LOST";
  if (/invalid (argument|handle)|file already exists|无效/i.test(message))
    return "INVALID_ARGUMENT";
  return undefined;
}
export function errorCode(e: unknown): string {
  if (e instanceof z.ZodError) return "INVALID_ARGUMENT";
  const m = e instanceof Error ? e.message : "";
  const sftp = sftpErrorCode(e);
  if (sftp) return sftp;
  // 连接层错误优先按结构化字段分类（ssh2 的 code/level），不依赖英文文案。
  const info = (e && typeof e === "object" ? e : {}) as {
    code?: unknown;
    level?: unknown;
    momoCode?: unknown;
    momoHostKeyMismatch?: unknown;
  };
  if (info.momoCode === "CONNECTION_LOST") return "CONNECTION_LOST";
  if (info.momoHostKeyMismatch || /Host denied \(verification failed\)/.test(m))
    return "HOST_KEY_MISMATCH";
  if (info.level === "client-authentication") return "AUTH_FAILED";
  if (info.level === "client-timeout") return "TIMEOUT";
  if (info.level === "client-dns") return "CONNECTION_LOST";
  if (typeof info.code === "string") {
    if (info.code === "ETIMEDOUT") return "TIMEOUT";
    if (
      [
        "ECONNREFUSED",
        "ECONNRESET",
        "ECONNABORTED",
        "EPIPE",
        "ENOTFOUND",
        "EAI_AGAIN",
        "EHOSTUNREACH",
        "ENETUNREACH",
      ].includes(info.code)
    )
      return "CONNECTION_LOST";
  }
  if (/SSH closed|连接已关闭/.test(m)) return "CONNECTION_LOST";
  if (/timed out|timeout expired|readyTimeout/i.test(m)) return "TIMEOUT";
  if (/跳板不可用|跳板循环/.test(m)) return "JUMP_UNAVAILABLE";
  if (/设备未授权或已停用/.test(m)) return "HOST_NOT_AUTHORIZED";
  if (/不存在或已过期|会话不存在|任务不存在/.test(m)) return "NOT_FOUND";
  if (/版本冲突|版本或匹配数量错误/.test(m)) return "VERSION_CONFLICT";
  if (/文件已存在/.test(m)) return "FILE_EXISTS";
  if (/Web 终端正在操作/.test(m)) return "SESSION_BUSY";
  if (/无法停止/.test(m)) return "NOT_RUNNING";
  if (/正则表达式无效|不能混用|完成检测仅支持/.test(m))
    return "INVALID_ARGUMENT";
  if (/正则搜索已达上限|读取预算|会话数量已达上限/.test(m))
    return "LIMIT_EXCEEDED";
  if (/上传 ID 或偏移量无效|临时文件已更改/.test(m)) return "INVALID_UPLOAD";
  if (/中止|aborted/i.test(m)) return "ABORTED";
  return "OPERATION_FAILED";
}
function command(p: z.infer<ReturnType<typeof z.object<typeof cmd>>>) {
  if (!p.cwd && !p.env) return p.command;
  if (/windows|powershell/i.test(target(p.host).os))
    throw Error("Windows 请直接使用 PowerShell 命令设置目录和环境");
  const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
  const prefix = p.cwd ? "cd " + quote(p.cwd) + " || exit 1\n" : "";
  return (
    prefix +
    Object.entries(p.env ?? {})
      .map(([k, v]) => "export " + k + "=" + quote(v) + "\n")
      .join("") +
    p.command
  );
}
function details(input: unknown): unknown {
  if (!input || typeof input !== "object") return {};
  if (Array.isArray(input)) return input.slice(0, 64).map(details);
  const p = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["path", "to", "backup", "command", "commands"])
    if (p[key] !== undefined) out[key + "Hash"] = hash(JSON.stringify(p[key]));
  for (const key of [
    "host",
    "toHost",
    "op",
    "apply",
    "finish",
    "cancel",
    "reason",
    "index",
    "version",
    "previousVersion",
    "applied",
    "exitCode",
    "commandExitCode",
    "state",
    "code",
    "ok",
    "sha256",
  ])
    if (p[key] !== undefined) out[key] = p[key];
  if (typeof p.id === "string" && /^[a-f0-9]{64}$/.test(p.id)) out.id = p.id;
  if (Array.isArray(p.files)) out.files = p.files.map(details);
  if (Array.isArray(p.results)) out.results = p.results.map(details);
  return out;
}
const writes = new Map<string, Promise<void>>();
// 按设备连接端点（地址:端口:用户名）串行化，同机多别名共用同一把锁，
// 也覆盖目录重命名、相对路径和符号链接别名。设备不存在时退回别名，
// 后续 target() 校验会拒绝该请求。
function writeKey(hostId: string) {
  const h = allowed().find((x) => x.id === hostId);
  return h ? h.address + ":" + h.port + ":" + h.username : hostId;
}
async function serialize(host: string, run: () => Promise<unknown>) {
  const key = writeKey(host);
  const prior = writes.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  writes.set(key, promise);
  try {
    await prior;
    return await run();
  } finally {
    resolve();
    if (writes.get(key) === promise) writes.delete(key);
  }
}
type Handler = (
  actor: string,
  input: unknown,
  signal?: AbortSignal,
  requestId?: string,
) => Promise<unknown>;
const actions = new Map<string, Handler>();
function register(server?: McpServer, actor = "") {
  function tool<S extends z.ZodRawShape>(
    key: string,
    title: string,
    description: string,
    shape: S,
    ro: boolean,
    run: (
      a: string,
      p: z.infer<z.ZodObject<S>>,
      signal?: AbortSignal,
    ) => unknown,
  ) {
    const schema = z.object(shape).strict();
    const invoke: Handler = async (
      a,
      input,
      signal,
      requestId = crypto.randomUUID(),
    ) => {
      const p = schema.parse(input);
      const h =
        "host" in p
          ? String(p.host)
          : "id" in p
            ? a && sessions.get(String(p.id))?.actor !== a
              ? ""
              : sessions.get(String(p.id))?.host || ""
            : "";
      const who = a || "Web";
      const label = key === "exec_batch" && "hosts" in p ? String(p.hosts) : h;
      audit(who, label, key, "started", requestId, details(p));
      let result: unknown;
      try {
        const perform = async () => {
          signal?.throwIfAborted();
          return await run(a, p, signal);
        };
        if ("toHost" in p) target(String(p.toHost));
        result = [
          "write_file",
          "edit_file",
          "edit_files",
          "restore_file",
          "manage_file",
          "upload_chunk",
          "transfer_file",
        ].includes(key)
          ? await serialize("toHost" in p ? String(p.toHost) : h, perform)
          : await perform();
      } catch (e) {
        try {
          audit(who, label, key, "error", requestId, { code: errorCode(e) });
        } catch (auditError) {
          throw new AggregateError(
            [e, auditError],
            "操作失败且错误审计写入失败",
            { cause: auditError },
          );
        }
        throw e;
      }
      audit(
        who,
        label,
        key,
        result &&
          typeof result === "object" &&
          "failed" in result &&
          result.failed
          ? "partial_failure"
          : result && typeof result === "object" && "state" in result
            ? String(result.state)
            : "ok",
        requestId,
        ro && !["get_job", "read_job_log"].includes(key) ? {} : details(result),
      );
      return result ?? { ok: true };
    };
    if (!server) {
      actions.set(key, invoke);
      return;
    }
    server.registerTool(
      key,
      {
        title,
        description,
        inputSchema: schema,
        annotations: {
          readOnlyHint: ro,
          destructiveHint:
            !ro && !["open_session", "resize_session"].includes(key),
          idempotentHint: ro,
          openWorldHint: ![
            "list_hosts",
            "get_host",
            "read_output",
            "list_sessions",
            "list_jobs",
            "screen_session",
            "read_session",
          ].includes(key),
        },
      },
      async (input, extra) => {
        const requestId = crypto.randomUUID();
        try {
          const result = await invoke(
            actor,
            input,
            extra.mcpReq.signal,
            requestId,
          );
          const response = toolResult(key, result);
          return {
            ...response,
            structuredContent: { ...response.structuredContent, requestId },
          };
        } catch (e) {
          const text = message(e);
          return {
            isError: true,
            structuredContent: {
              ok: false,
              requestId,
              error: { code: errorCode(e), message: text },
            },
            content: [{ type: "text" as const, text }],
          };
        }
      },
    );
  }
  tool(
    "list_hosts",
    "列出设备",
    "列出授权且启用的设备。首次选设备或信息变化时调用，host 传返回的 id。",
    {},
    true,
    () =>
      allowed().map(({ id, os, group, username, enabled }) => ({
        id,
        os,
        group,
        username,
        enabled,
      })),
  );
  tool(
    "get_host",
    "查询设备",
    "查询单台设备完整信息：地址、端口、用户名、系统、分组、跳板与指纹。不返回凭据。",
    host,
    true,
    (_, p) => {
      const { credential, ...info } = target(p.host);
      return info;
    },
  );
  tool(
    "test_connection",
    "测试连接",
    "返回取连接耗时。reused 表示复用连接或在途握手，未执行远端探测。",
    host,
    true,
    async (a, p) => {
      const t = Date.now();
      const reused = pooled(a, p.host);
      await connect(a, target(p.host));
      return {
        reused,
        verification: reused ? "pool" : "handshake",
        elapsedMs: Date.now() - t,
      };
    },
  );
  tool(
    "exec_command",
    "执行命令",
    "在指定设备同步执行 Shell 命令并等待结束，返回 stdout、stderr、exitCode 与 state。输出超限时 hasMore=true，用 read_output 带 id 与双游标续读。cwd 与 env 仅 POSIX 设备；Windows/PowerShell 设备直接在命令中设置。可能超过反代读超时的长任务改用 start_job。",
    { ...cmd, limit, mode },
    false,
    (a, p, s) =>
      start(
        a,
        p.host,
        "exec",
        command(p),
        p.timeoutMs ?? 30000,
        s,
        p.limit,
        p.mode,
      ),
  );
  tool(
    "read_output",
    "续读命令输出",
    "续读 exec_command 的分页输出：传上次返回的 id、cursor 与 stderrCursor。truncated 表示请求位置之后的内容已被保留窗口淘汰。",
    { ...id, ...position },
    true,
    (a, p) => {
      const s = sessions.get(p.id);
      if (!s || s.actor !== a || s.kind !== "exec" || s.state === "running")
        throw Error("结果不存在或已过期");
      target(s.host);
      s.last = Date.now();
      return page(read(s), p);
    },
  );
  tool(
    "exec_batch",
    "批量执行",
    "多台设备批量执行：command 为每台执行同一命令，commands 为每台按序执行命令数组，各项互不共享 Shell 状态。最多 16 台并发、合计最多 64 次执行；数组模式结果带 index。stopOnError=true 时某台失败后停止该台后续命令。任一设备未授权时整批拒绝。",
    {
      hosts: z.array(z.string().min(1).max(64)).min(1).max(32),
      command: path.optional(),
      commands: z.array(path).min(1).max(32).optional(),
      mode,
      stopOnError: z.boolean().optional(),
      limit,
    },
    false,
    async (a, p, s) => {
      if (!!p.command === !!p.commands)
        throw Error("command 与 commands 二选一");
      const commands = p.commands ?? [path.parse(p.command)];
      const ids = [...new Set(p.hosts)];
      const count = ids.length * commands.length;
      if (count > 64) throw Error("最多 64 条执行记录");
      ids.forEach((h) => target(h));
      const cap = Math.min(p.limit ?? defaultLimit, Math.floor(32768 / count));
      async function execute(h: string) {
        const rows = [];
        for (const [index, line] of commands.entries()) {
          s?.throwIfAborted();
          try {
            const r = await start(a, h, "exec", line, 30000, s, cap, p.mode);
            rows.push(p.commands ? { ...r, index } : r);
            if (p.stopOnError && r.state !== "succeeded") break;
          } catch (e) {
            s?.throwIfAborted();
            rows.push({
              host: h,
              index,
              error: message(e),
              code: errorCode(e),
            });
            if (p.stopOnError) break;
          }
        }
        return rows;
      }
      const results: Awaited<ReturnType<typeof execute>>[] = [];
      const queue = ids.entries();
      await Promise.all(
        ids.slice(0, 16).map(async () => {
          for (const [i, h] of queue) results[i] = await execute(h);
        }),
      );
      return results.flat();
    },
  );
  tool(
    "open_session",
    "打开终端",
    "新建交互式终端（PTY）并返回会话 ID；随后用 write_session 输入、read_session 读输出。",
    host,
    false,
    (a, p) => start(a, p.host, "session", "", 0),
  );
  tool(
    "start_job",
    "启动后台任务",
    "启动后台任务并立即返回任务 ID，不等待结束；直接用 read_job_log 带 waitMs 查询状态和日志。Linux 后台任务把退出码写入远端 status 文件，连接中断后仍可续查（tracked=true）；Windows 后台任务绑定 SSH 通道，断开或本进程重启后状态为 unknown、无退出码，不要自动重试，先核实远端状态。",
    cmd,
    false,
    (a, p) => start(a, p.host, "job", command(p), p.timeoutMs ?? 0),
  );
  for (const kind of ["session", "job"]) {
    function find(a: string, i: string) {
      const s = sessions.get(i);
      if (!s || (a && s.actor !== a) || s.kind !== kind)
        throw Error("会话不存在");
      target(s.host);
      s.last = Date.now();
      return s;
    }
    const job = kind === "job";
    function history(a: string) {
      const visible = new Set(allowed().map((h) => h.id));
      return (jobHistoryStmt.all(a) as { v: string }[])
        .map((row) => JSON.parse(row.v) as ReturnType<typeof read>)
        .filter((r) => visible.has(r.host));
    }
    tool(
      "list_" + kind + "s",
      job ? "列出后台任务" : "列出终端会话",
      job
        ? "列出任务：运行中的任务与已结束的落盘历史（最近 50 条），不含日志正文。"
        : "列出运行中的终端会话（MCP 与 Web 端）。没有活动会话不代表设备离线。",
      {},
      true,
      (a) => [
        ...[...sessions.values()]
          .filter(
            (s) =>
              (!a || s.actor === a) &&
              allowed().some((h) => h.id === s.host) &&
              s.kind === kind &&
              (job || s.state === "running"),
          )
          .map(view),
        ...(job
          ? history(a)
              .filter((r) => !sessions.has(r.id))
              .map(({ stdout, stderr, ...r }) => r)
          : []),
      ],
    );
    tool(
      job ? "read_job_log" : "read_session",
      job ? "读取任务日志" : "读取终端输出",
      job
        ? "分页读取任务日志（stdout 与 stderr 双游标），可带 waitMs 等待结束；等待超时不停止任务。state=unknown 时看 reason：channel_error=通道出错，closed_without_exit=关闭时无退出码，server_restarted=本进程重启后读出的历史记录。已结束的任务读落盘记录，只能查状态与日志。"
        : "读取终端输出；带 match 时等待新输出出现匹配文本（默认等 15000 毫秒），reason 为 matched、timeout 或 finished。",
      {
        ...id,
        ...position,
        waitMs,
        ...(job
          ? {}
          : {
              match: path.max(1024).optional(),
              until: z
                .enum(["output", "closed"])
                .optional()
                .describe("等待游标后输出或会话关闭，不能与 match 混用"),
            }),
      },
      true,
      async (a, p, signal) => {
        const match =
          "match" in p && typeof p.match === "string" ? p.match : undefined;
        if (job && !sessions.has(p.id)) {
          const r = await recover(a, p.id);
          return a ||
            p.mode ||
            p.limit ||
            p.cursor !== undefined ||
            p.stderrCursor !== undefined
            ? page(r, p)
            : r;
        }
        const session = find(a, p.id);
        const until = "until" in p ? p.until : undefined;
        if (until && match) throw Error("until 与 match 不能混用");
        const ms = p.waitMs ?? (match || until ? 15000 : 0);
        const reason = ms
          ? await waitFor(
              session,
              ms,
              signal,
              until === "closed" ? null : match,
              p.cursor,
            )
          : undefined;
        const r = read(session);
        return {
          ...(a ||
          p.mode ||
          p.limit ||
          p.cursor !== undefined ||
          p.stderrCursor !== undefined
            ? page(r, p)
            : r),
          reason:
            until === "output" && reason === "matched" ? "output" : reason,
        };
      },
    );
    tool(
      job ? "stop_job" : "close_session",
      job ? "停止后台任务" : "关闭终端会话",
      job
        ? "请求停止仍在运行的后台任务。已结束的任务拒绝；服务重启后脱离本进程的远端进程可能继续运行，无法停止。"
        : "关闭交互终端会话；远端脱离该会话的进程可能继续运行。",
      id,
      false,
      (a, p) => {
        if (job && !sessions.has(p.id)) {
          const row = jobExistsStmt.get(p.id, a) as { id: string } | null;
          if (!row) throw Error("任务不存在");
          throw Error("任务已结束或不在本进程，无法停止；远端进程可能继续运行");
        }
        return cancel(find(a, p.id));
      },
    );
    if (job)
      tool(
        "get_job",
        "查询任务状态",
        "查询任务状态与退出码，可带 waitMs 等待结束（最长 60000 毫秒，超时不停止任务）。",
        { ...id, waitMs },
        true,
        async (a, p, signal) => {
          if (!sessions.has(p.id) || sessions.get(p.id)?.state === "unknown") {
            const { stdout, stderr, ...status } = await recover(a, p.id);
            return status;
          }
          const session = find(a, p.id);
          if (p.waitMs) await waitFor(session, p.waitMs, signal);
          return view(session);
        },
      );
    else {
      tool(
        "screen_session",
        "读取终端屏幕",
        "读取终端当前屏幕快照与光标位置。",
        id,
        true,
        (a, p) => snapshot(find(a, p.id)),
      );
      tool(
        "write_session",
        "写入终端",
        "向终端写入输入，回车用 CR（\r）。match 仅匹配文本，可能命中回显。POSIX Shell 提示符下用 completion=true 发送单条命令（不带回车），检查 commandExitCode，null 表示未知。带 match 或 waitMs 时等待并返回新输出，reason 为 matched 或 timeout。Web 端正在操作同一会话时拒绝。",
        {
          ...id,
          data: str,
          completion: z.boolean().optional(),
          match: path.max(1024).optional(),
          waitMs,
          limit,
        },
        false,
        async (a, p, signal) => {
          const session = find(a, p.id);
          if (session.writer) throw Error("Web 终端正在操作");
          const cursor = session.total,
            stderrCursor = session.errorTotal;
          signal?.throwIfAborted();
          if (p.completion) {
            if (
              p.match ||
              !p.data.trim() ||
              Array.from(p.data).some((c) => c.charCodeAt(0) < 32) ||
              /windows|powershell/i.test(target(session.host).os)
            )
              throw Error("完成检测仅支持 POSIX 单行命令且不能带 match");
            const nonce = crypto.randomUUID();
            const marker = new RegExp("\\x1e" + nonce + ":([0-9]{1,3})\\x1f");
            const quoted = p.data.replaceAll("'", "'\\''");
            session.ch.write(
              "sh -c '" +
                quoted +
                "'; printf '\\036" +
                nonce +
                ':%s\\037\' "$?"\r',
            );
            const reason = await waitFor(
              session,
              p.waitMs ?? 15000,
              signal,
              marker,
              cursor,
            );
            const code = marker.exec(read(session, cursor).stdout)?.[1];
            return {
              ...page(read(session), { cursor, stderrCursor, limit: p.limit }),
              reason: code ? "completed" : reason,
              commandExitCode: code ? Number(code) : null,
            };
          }
          session.ch.write(p.data);
          if (p.match || p.waitMs) {
            const reason = await waitFor(
              session,
              p.waitMs ?? 15000,
              signal,
              p.match,
              cursor,
            );
            return {
              ...page(read(session), {
                cursor,
                stderrCursor,
                limit: p.limit,
              }),
              reason,
            };
          }
        },
      );
      tool(
        "resize_session",
        "调整终端尺寸",
        "调整终端尺寸：cols 为 1~500，rows 为 1~250。",
        {
          ...id,
          cols: z.number().int().positive(),
          rows: z.number().int().positive(),
        },
        false,
        (a, p) => resize(find(a, p.id), p.cols, p.rows),
      );
    }
  }
  async function use(
    a: string,
    h: string,
    run: (f: Awaited<ReturnType<typeof files>>) => Promise<unknown>,
  ) {
    const f = await files(a, h);
    try {
      return await run(f);
    } finally {
      releaseFiles(a, h, f);
    }
  }
  tool(
    "list_directory",
    "列出目录",
    "按文件名排序，支持类型、名称和修改时间筛选，用 cursor 续页。",
    { ...file, ...filters },
    true,
    (a, p, signal) =>
      use(a, p.host, async (f) => {
        if (!a) return listEntries(f, p.path, signal, p.cursor, p.limit);
        return search(f, p, signal);
      }),
  );
  tool(
    "search_files",
    "搜索文件名",
    "按目录和名称等条件查找，depth=0 只查本层。跳过隐藏项、常见构建目录，不跟随子目录链接。用 cursor 续页。",
    { ...file, ...searchOptions },
    true,
    (a, p, s) => use(a, p.host, (f) => search(f, p, s)),
  );
  tool(
    "search_content",
    "搜索文件内容",
    "按字面文本或 regex=true 查 UTF-8 文件，返回路径、行号与片段。跳过隐藏项、常见构建目录、二进制和超限文件。续页传 cursor 和 lineCursor。",
    {
      ...file,
      ...searchOptions,
      ...contentOptions,
      type: z.enum(["file"]).optional(),
    },
    true,
    (a, p, s) => use(a, p.host, (f) => search(f, p, s)),
  );
  tool(
    "stat_file",
    "读取文件属性",
    "读取路径属性：mode（十进制）、uid、gid、size、atime、mtime（Unix 秒）及 isFile、isDirectory、isSymlink。",
    file,
    true,
    (a, p) =>
      use(a, p.host, async (f) => {
        const s = await cb<import("ssh2").Stats>((done) =>
          f.lstat(p.path, done),
        );
        return {
          mode: s.mode,
          uid: s.uid,
          gid: s.gid,
          size: s.size,
          atime: s.atime,
          mtime: s.mtime,
          isFile: s.isFile(),
          isDirectory: s.isDirectory(),
          isSymlink: s.isSymbolicLink(),
        };
      }),
  );
  const readOptions = {
    path: file.path,
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().positive().max(8388608).default(32768),
    base64: z.boolean().optional(),
  };
  const readItem = z.strictObject(readOptions);
  async function readFile(f: SFTPWrapper, p: z.infer<typeof readItem>) {
    // offset 落在多字节字符中间时向前回探至字符边界，返回的 offset 为真实下一位置，
    // 客户端以回参 offset 续读即可拼接出完整文本；不回退会 fatal 解码整页失败。
    let start = p.offset;
    if (!p.base64 && p.offset > 0) {
      const back = Math.min(3, p.offset);
      const pre = await readRange(f, p.path, p.offset - back, back);
      for (let i = pre.bytes.length - 1; i >= 0; i--) {
        const b = pre.bytes[i]!;
        if ((b & 0xc0) !== 0x80) {
          const need = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
          const have = pre.bytes.length - i;
          if (have < need) start = p.offset - have;
          break;
        }
      }
    }
    const { bytes, ...meta } = await readRange(
      f,
      p.path,
      start,
      p.limit + (start < p.offset ? p.offset - start : 0),
    );
    const complete = meta.offset === meta.size;
    const data = p.base64
      ? bytes.toString("base64")
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes,
          { stream: !complete },
        );
    if (bytes.length && !data.length) throw Error("请增大 limit 或使用 base64");
    return {
      ...meta,
      offset: p.base64 ? meta.offset : start + Buffer.byteLength(data),
      version: p.offset === 0 && complete ? hash(bytes) : undefined,
      data,
    };
  }
  async function batch<T extends { path: string }>(
    items: T[],
    signal: AbortSignal | undefined,
    run: (item: T) => Promise<object>,
  ) {
    const results = [];
    for (const item of items) {
      if (signal?.aborted) {
        results.push({
          path: item.path,
          ok: false,
          code: "ABORTED",
          error: "请求已中止，未执行",
        });
        continue;
      }
      try {
        results.push({ path: item.path, ok: true, ...(await run(item)) });
      } catch (e) {
        results.push({
          path: item.path,
          ok: false,
          code: errorCode(e),
          error: message(e).slice(0, 256),
        });
      }
    }
    return { results, failed: results.filter((r) => !r.ok).length };
  }
  tool(
    "read_file",
    "读取文件",
    "按字节读取：offset 与 limit 为字节单位，返回 size、下一 offset、mtime。仅从 offset=0 完整读到 EOF 时返回 version（内容 SHA-256），后续写入须带它防冲突。文本默认 UTF-8 并按字符边界回退 offset；二进制任意切片用 base64=true。可编辑上限 8 MiB。",
    { ...host, ...readOptions },
    true,
    (a, p) => use(a, p.host, (f) => readFile(f, p)),
  );
  tool(
    "read_files",
    "批量读取文件",
    "每项支持 offset、limit 和 base64。合计最多读取 256 KiB，按顺序分配，budgetLimited 表示额度不足。",
    { ...host, files: z.array(readItem).min(1).max(16) },
    true,
    (a, p, signal) =>
      use(a, p.host, async (f) => {
        let remaining = 262144;
        return batch(p.files, signal, async (item) => {
          if (!remaining) throw Error("读取预算已耗尽");
          const limit = Math.min(remaining, item.limit);
          const result = await readFile(f, { ...item, limit });
          remaining -= result.offset - item.offset;
          return {
            ...result,
            budgetLimited: limit < item.limit && result.offset < result.size,
          };
        });
      }),
  );
  tool(
    "write_file",
    "写入文件",
    "写入文件：无 version 时只新建，已存在则拒绝；带 version 时校验摘要一致后覆盖并留下 .bak 备份。base64=true 时 data 按 base64 解码（严格校验）。版本校验只约束本进程写者与发布前的远端状态，外部 SSH/Shell 在校验与重命名之间修改仍可能竞争。返回新内容 version 与 backup 路径。",
    {
      ...file,
      data: str,
      version: version.optional(),
      base64: z.boolean().optional(),
    },
    false,
    (a, p) =>
      use(a, p.host, (f) =>
        write(
          f,
          p.path,
          p.base64
            ? Buffer.from(z.base64().parse(p.data), "base64")
            : Buffer.from(p.data, "utf8"),
          p.version,
        ),
      ),
  );
  const change = z.strictObject({ search: path, replacement: str });
  const editOptions = {
    path: file.path,
    version,
    search: path.optional(),
    replacement: str.optional(),
    edits: z.array(change).min(1).max(64).optional(),
  };
  const editItem = z.strictObject(editOptions);
  const apply = z.boolean().default(false);
  async function edit(
    f: SFTPWrapper,
    p: z.infer<typeof editItem>,
    commit: boolean,
    budget: number,
    fullPreview?: boolean,
  ) {
    if (p.edits && (p.search !== undefined || p.replacement !== undefined))
      throw Error("替换参数不能混用");
    const edits = p.edits ?? [
      change.parse({ search: p.search, replacement: p.replacement }),
    ];
    // 快照一次打开读全量；提交时整份快照传给 write 复用（免重开重读与末次复核的整文件读）
    const snap = await snapshotFile(f, p.path);
    try {
      const before = snap.data;
      if (hash(before) !== p.version) throw Error("文件版本冲突");
      let data = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(before);
      const changes = [];
      for (const { search, replacement } of edits) {
        const offset = data.indexOf(search);
        if (offset < 0 || data.indexOf(search, offset + 1) >= 0)
          throw Error("版本或匹配数量错误");
        changes.push({
          offset,
          removed: search.length,
          added: replacement.length,
        });
        data =
          data.slice(0, offset) +
          replacement +
          data.slice(offset + search.length);
        if (Buffer.byteLength(data) > 8388608)
          throw Error("编辑结果超过 8 MiB");
      }
      const version = hash(data);
      const meta = { previousVersion: p.version, version };
      if (commit)
        return version === p.version
          ? { ...meta, unchanged: true, applied: false }
          : {
              ...meta,
              applied: true,
              ...(await write(f, p.path, Buffer.from(data), p.version, snap)),
            };
      const old = before.toString();
      let start = 0,
        end = 0;
      while (start < old.length && old[start] === data[start]) start++;
      while (
        end < Math.min(old.length, data.length) - start &&
        old.at(-end - 1) === data.at(-end - 1)
      )
        end++;
      const cap = Math.min(1024, Math.floor(budget / 4));
      const diff = {
        start,
        before: old.slice(start, Math.min(old.length - end, start + cap)),
        after: data.slice(start, Math.min(data.length - end, start + cap)),
        truncated: Math.max(old.length, data.length) - end - start > cap,
      };
      // 默认只交 diff 与摘要，正文回传给调用方改用 read_file 按需翻页；
      // fullPreview=true 时预览上限收敛至 64 KiB，超出仍靠 read_file。
      // applied 显式标记是否落盘，摘要层不按字段是否存在推断。
      if (!fullPreview) return { ...meta, diff, changes, applied: false };
      const previewBudget = Math.min(budget, 65536);
      return {
        ...meta,
        diff,
        changes,
        applied: false,
        preview: data.slice(0, previewBudget),
        truncated: data.length > previewBudget,
      };
    } finally {
      await closeSnapshot(f, snap);
    }
  }
  tool(
    "edit_file",
    "替换文件内容",
    "传 search 和 replacement 或有序 edits，每步须唯一匹配。默认只返回 diff、变更摘要与新旧版本，不返回完整正文；fullPreview=true 时额外返回上限 64 KiB 的正文预览，超出部分用 read_file 读取。apply=true 一次保存和备份。",
    {
      ...host,
      ...editOptions,
      apply,
      fullPreview: z
        .boolean()
        .optional()
        .describe("返回上限 64 KiB 的完整正文预览，默认 false"),
    },
    false,
    (a, p) =>
      use(a, p.host, (f) => edit(f, p, p.apply, 8388608, p.fullPreview)),
  );
  tool(
    "edit_files",
    "批量替换文件内容",
    "逐文件独立校验版本及有序 edits。默认只返回 diff、变更摘要与版本，不返回完整正文；fullPreview=true 时每项额外返回上限 64 KiB/项数 的正文预览。apply=true 逐项提交，部分失败仅重试失败项。",
    {
      ...host,
      files: z.array(editItem).min(1).max(16),
      apply,
      fullPreview: z
        .boolean()
        .optional()
        .describe("每项返回正文预览，总额外正文上限 64 KiB，默认 false"),
    },
    false,
    (a, p, signal) =>
      use(a, p.host, (f) =>
        batch(p.files, signal, (item) =>
          edit(
            f,
            item,
            p.apply,
            Math.floor(65536 / p.files.length),
            p.fullPreview,
          ),
        ),
      ),
  );
  tool(
    "restore_file",
    "恢复备份文件",
    "用 write_file 或 edit_file 留下的备份覆盖目标文件；须带目标当前内容的 version 校验。成功后返回新备份路径。",
    { ...file, backup: path, version },
    false,
    (a, p) =>
      use(a, p.host, async (f) =>
        write(f, p.path, await get(f, p.backup), p.version),
      ),
  );
  tool(
    "manage_file",
    "管理文件",
    "文件操作：mkdir、unlink、rmdir、rename（需 to）、chmod（需 mode，如 384 表示 0600）、chown（需 uid 与 gid）。",
    {
      ...file,
      op: z.enum(["mkdir", "unlink", "rmdir", "rename", "chmod", "chown"]),
      to: path.optional(),
      mode: z.number().int().optional(),
      uid: z.number().int().optional(),
      gid: z.number().int().optional(),
    },
    false,
    (a, p) =>
      use(a, p.host, (f) =>
        cb<void>((done) => {
          switch (p.op) {
            case "rename":
              return f.rename(p.path, path.parse(p.to), done);
            case "chmod":
              return f.chmod(p.path, z.number().parse(p.mode), done);
            case "chown":
              return f.chown(
                p.path,
                z.number().parse(p.uid),
                z.number().parse(p.gid),
                done,
              );
            default:
              f[p.op](p.path, done);
          }
        }),
      ),
  );
  tool(
    "read_chunk",
    "分块读取",
    "分块读取文件为 base64：offset 与 limit 为字节单位，limit 最大 1048576。返回本块 data、size、下一 offset、mtime 与块 sha256，适合下载任意二进制。",
    {
      ...file,
      offset: z.number().int().nonnegative(),
      limit: z.number().int().min(1).max(1048576).default(32768),
    },
    true,
    (a, p) => use(a, p.host, (f) => range(f, p.path, p.offset, p.limit)),
  );
  tool(
    "upload_chunk",
    "分块上传",
    "分块新建文件：首块不传 id 且 offset=0，可指定随机 firstId，响应丢失时用该值作为 id 取消或确认完成，后续传 id 与当前 offset；每块 data 为 base64。末块 finish=true 时校验整文件 sha256 后落盘，目标已存在则拒绝。cancel=true 取消并删除临时文件。",
    {
      ...file,
      firstId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      id: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional()
        .describe("首块返回的上传会话 ID"),
      offset: z.number().int().nonnegative(),
      data: z.base64().max(1500000),
      finish: z.boolean().optional(),
      cancel: z.boolean().optional(),
    },
    false,
    (a, p, s) => use(a, p.host, (f) => chunk(f, a, p, s)),
  );
  tool(
    "transfer_file",
    "跨设备复制文件",
    "把源设备文件流式复制到目标设备路径（toHost + to）；目标已存在时拒绝，不覆盖。",
    {
      ...file,
      toHost: z.string().min(1).max(64),
      to: path,
    },
    false,
    (a, p, s) =>
      use(a, p.host, (f) =>
        use(a, p.toHost, (dest) => copyFile(f, p.path, dest, p.to, s)),
      ),
  );
}
register();
export function message(e: unknown) {
  if (e instanceof z.ZodError) {
    const issue = e.issues[0];
    if (!issue) return "输入格式错误";
    const at = issue.path.length ? issue.path.join(".") + ": " : "";
    return "输入格式错误（" + at + issue.message + "）";
  }
  if (e instanceof AggregateError) {
    const first: unknown = e.errors[0];
    return first instanceof Error ? first.message : "操作失败";
  }
  return e instanceof Error ? e.message : "操作失败";
}
export function invoke(key: string, p: unknown, signal?: AbortSignal) {
  const fn = actions.get(key);
  if (!fn) throw Error("未知操作");
  return fn("", p, signal);
}
export function mcp() {
  return createMcpHandler(
    () => {
      const server = new McpServer(
        {
          name: "momo-ssh",
          title: "MoMo SSH",
          version: packageJson.version,
        },
        {
          instructions: MCP_INSTRUCTIONS,
        },
      );
      register(server, "mcp");
      return server;
    },
    // 与 Bun 入口 16 MiB 上限对齐：8 MiB 文件的 base64 约 11 MiB，需要超过 SDK 默认 4 MiB
    { maxRequestBodySize: 16 * 1024 * 1024 },
  );
}
