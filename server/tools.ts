import { toolResult } from "./response";
import { readRange, range, chunk } from "./transfer";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { pipeline } from "node:stream/promises";
import { allowed, audit, db, hash, name } from "./store";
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
} from "./ssh";
const str = z.string(),
  path = str.min(1),
  host = {
    host: name.describe("设备别名，先用 list_hosts 查询"),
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
    .describe("每个输出流最多返回的 UTF-16 代码单元数，默认 16384"),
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
    .length(64)
    .describe(
      "文件内容 SHA-256 十六进制摘要，来自 read_file 完整读取的 version",
    ),
  position = {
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
  "命令。exec_command 同步返回 stdout、stderr、exitCode，默认每流 16384 字符，hasMore=true 时用 read_output 带 id、cursor、stderrCursor 续读。可能超过反代读超时（默认 nginx 示例 3600 秒）时改用 start_job，再用 get_job 与 read_job_log 查状态和日志。exec_batch 对多台设备独立执行，任一设备未授权时整批拒绝。test_connection 在连接已建立时只返回 0 毫秒量级假耗时，不要用它判断连通性，要验证就直接执行一条真实命令。",
  "文件读取省回合：read_file 已返回 size、mtime、完整读取时的 version，不要为读小文件先调 stat_file 或 list_directory；路径不确定时才用 list_directory，属性问题才用 stat_file。",
  "终端。open_session 新建 PTY，write_session 输入并可等待 match，read_session 读输出，screen_session 看屏幕；Web 端正在操作同一会话时拒绝写入。已结束或服务重启后落盘的后台任务只能查状态与日志，不能再停止，远端脱离会话的进程可能继续运行。",
  "文件。read_file 按字节分页，完整读取才返回 version，后续 write_file、edit_file、restore_file 必须带该 version 校验，冲突时先重读再决定是否重试。无 version 的 write_file 只新建，大文件用 read_chunk 与 upload_chunk 分块（base64）。",
  "从 structuredContent 读取结果：成功看 stdout、stderr、exitCode、state 或各列表字段（hosts、sessions、jobs、entries、results），失败看 isError 与 error.code。错误码：INVALID_ARGUMENT 参数错误，HOST_NOT_AUTHORIZED 设备未授权或已停用，NOT_FOUND 对象不存在，VERSION_CONFLICT 文件版本或匹配冲突，FILE_EXISTS 目标已存在。",
].join("\n\n");
function errorCode(e: unknown): string {
  if (e instanceof z.ZodError) return "INVALID_ARGUMENT";
  const m = e instanceof Error ? e.message : "";
  if (/跳板不可用|跳板循环/.test(m)) return "JUMP_UNAVAILABLE";
  if (/设备未授权或已停用/.test(m)) return "HOST_NOT_AUTHORIZED";
  if (/不存在或已过期|会话不存在|任务不存在/.test(m)) return "NOT_FOUND";
  if (/版本冲突|版本或匹配数量错误/.test(m)) return "VERSION_CONFLICT";
  if (/文件已存在/.test(m)) return "FILE_EXISTS";
  if (/Web 终端正在操作/.test(m)) return "SESSION_BUSY";
  if (/无法停止/.test(m)) return "NOT_RUNNING";
  if (/会话数量已达上限/.test(m)) return "LIMIT_EXCEEDED";
  if (/上传 ID 或偏移量无效|临时文件已更改/.test(m)) return "INVALID_UPLOAD";
  if (/中止|aborted/i.test(m)) return "ABORTED";
  return "OPERATION_FAILED";
}
function command(
  a: string,
  p: z.infer<ReturnType<typeof z.object<typeof cmd>>>,
) {
  if (!p.cwd && !p.env) return p.command;
  if (/windows|powershell/i.test(target(a, p.host).os))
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
type Handler = (
  actor: string,
  input: unknown,
  signal?: AbortSignal,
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
    const invoke: Handler = async (a, input, signal) => {
      const p = schema.parse(input);
      const h =
        "host" in p
          ? String(p.host)
          : "id" in p
            ? sessions.get(String(p.id))?.host || ""
            : "";
      const who = a ? "MCP" : "Web";
      const label = key === "exec_batch" && "hosts" in p ? String(p.hosts) : h;
      audit(who, label, key, "started");
      try {
        const result = await run(a, p, signal);
        audit(
          who,
          label,
          key,
          result && typeof result === "object" && "state" in result
            ? String(result.state)
            : "ok",
        );
        return result ?? { ok: true };
      } catch (e) {
        audit(who, label, key, "error");
        throw e;
      }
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
          destructiveHint: !ro,
          idempotentHint: ro,
          openWorldHint: true,
        },
      },
      async (input, extra) => {
        try {
          const result = await invoke(actor, input, extra.mcpReq.signal);
          return toolResult(key, result);
        } catch (e) {
          const text = message(e);
          return {
            isError: true,
            structuredContent: {
              ok: false,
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
    "列出全部已启用设备（别名、系统、分组、用户名、是否启用）。host 参数传这里返回的 id，先调用本工具确认。",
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
    (a, p) => {
      const { credential, ...info } = target(a, p.host);
      return info;
    },
  );
  tool(
    "test_connection",
    "测试连接",
    "测试 SSH 握手与登录并返回耗时毫秒，不执行远端命令。",
    host,
    true,
    async (a, p) => {
      const t = Date.now();
      await connect(a, target(a, p.host));
      return { elapsedMs: Date.now() - t };
    },
  );
  tool(
    "exec_command",
    "执行命令",
    "在指定设备同步执行 Shell 命令并等待结束，返回 stdout、stderr、exitCode 与 state。输出超限时 hasMore=true，用 read_output 带 id 与双游标续读。cwd 与 env 仅 POSIX 设备；Windows/PowerShell 设备直接在命令中设置。可能超过反代读超时的长任务改用 start_job。",
    { ...cmd, limit },
    false,
    (a, p, s) =>
      start(a, p.host, "exec", command(a, p), p.timeoutMs ?? 30000, s, p.limit),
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
      target(a, s.host);
      s.last = Date.now();
      return page(read(s), p);
    },
  );
  tool(
    "exec_batch",
    "批量执行",
    "多台设备批量执行：command 为每台执行同一命令，commands 为每台按序执行命令数组，各项互不共享 Shell 状态。最多 16 台并发、合计最多 64 次执行；数组模式结果带 index。stopOnError=true 时某台失败后停止该台后续命令。任一设备未授权时整批拒绝。",
    {
      hosts: z.array(name).min(1).max(32),
      command: path.optional(),
      commands: z.array(path).min(1).max(32).optional(),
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
      ids.forEach((h) => target(a, h));
      const cap = p.limit ?? Math.min(16384, Math.floor(65536 / count));
      async function execute(h: string) {
        const rows = [];
        for (const [index, line] of commands.entries()) {
          s?.throwIfAborted();
          try {
            const r = await start(a, h, "exec", line, 30000, s, cap);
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
    "启动后台任务并立即返回任务 ID，不等待结束；用 get_job 查状态、read_job_log 读日志。",
    cmd,
    false,
    (a, p) => start(a, p.host, "job", command(a, p), p.timeoutMs ?? 0),
  );
  for (const kind of ["session", "job"]) {
    function find(a: string, i: string) {
      const s = sessions.get(i);
      if (!s || (a && s.actor !== a) || s.kind !== kind)
        throw Error("会话不存在");
      target(a, s.host);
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
        ? "列出任务：运行中的任务与已结束的落盘历史（每身份最近 50 条），不含日志正文。"
        : "列出运行中的终端会话（MCP 与 Web 端）。没有活动会话不代表设备离线。",
      {},
      true,
      (a) => [
        ...[...sessions.values()]
          .filter(
            (s) =>
              (!a || s.actor === a) &&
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
        ? "分页读取任务日志（stdout 与 stderr 双游标），可带 waitMs 等待结束；等待超时不停止任务。已结束的任务读落盘记录，只能查状态与日志。"
        : "读取终端输出；带 match 时等待新输出出现匹配文本（默认等 15000 毫秒），reason 为 matched、timeout 或 finished。",
      {
        ...id,
        ...position,
        waitMs,
        ...(job ? {} : { match: path.max(1024).optional() }),
      },
      true,
      async (a, p, signal) => {
        const match =
          "match" in p && typeof p.match === "string" ? p.match : undefined;
        if (job && !sessions.has(p.id)) {
          const r = await recover(a, p.id);
          return a ||
            p.limit ||
            p.cursor !== undefined ||
            p.stderrCursor !== undefined
            ? page(r, p)
            : r;
        }
        const session = find(a, p.id);
        const ms = p.waitMs ?? (match ? 15000 : 0);
        const reason = ms
          ? await waitFor(session, ms, signal, match, p.cursor)
          : undefined;
        const r = read(session);
        return {
          ...(a ||
          p.limit ||
          p.cursor !== undefined ||
          p.stderrCursor !== undefined
            ? page(r, p)
            : r),
          reason,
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
        "向终端写入输入，回车用 CR（\r）。带 match 或 waitMs 时等待并返回新输出，reason 为 matched 或 timeout。Web 端正在操作同一会话时拒绝。",
        { ...id, data: str, match: path.max(1024).optional(), waitMs, limit },
        false,
        async (a, p, signal) => {
          const session = find(a, p.id);
          if (session.writer) throw Error("Web 终端正在操作");
          const cursor = session.total,
            stderrCursor = session.errorTotal;
          signal?.throwIfAborted();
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
      releaseFiles(a, h);
    }
  }
  tool(
    "list_directory",
    "列出目录",
    "列出远端目录项（文件名、mode、size、mtime，mtime 为 Unix 秒）。",
    file,
    true,
    (a, p) => use(a, p.host, (f) => cb((done) => f.readdir(p.path, done))),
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
  tool(
    "read_file",
    "读取文件",
    "按字节读取：offset 与 limit 为字节单位，返回 size、下一 offset、mtime。仅从 offset=0 完整读到 EOF 时返回 version（内容 SHA-256），后续写入须带它防冲突。文本默认 UTF-8 并按字符边界回退 offset；二进制任意切片用 base64=true。可编辑上限 8 MiB。",
    {
      ...file,
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(8388608).default(32768),
      base64: z.boolean().optional(),
    },
    true,
    (a, p) =>
      use(a, p.host, async (f) => {
        const { bytes, ...meta } = await readRange(
          f,
          p.path,
          p.offset,
          p.limit,
        );
        const complete = meta.offset === meta.size;
        const data = p.base64
          ? bytes.toString("base64")
          : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              bytes,
              { stream: !complete },
            );
        if (bytes.length && !data.length)
          throw Error("请增大 limit 或使用 base64");
        return {
          ...meta,
          offset: p.base64 ? meta.offset : p.offset + Buffer.byteLength(data),
          version: p.offset === 0 && complete ? hash(bytes) : undefined,
          data,
        };
      }),
  );
  tool(
    "write_file",
    "写入文件",
    "写入文件：无 version 时只新建，已存在则拒绝；带 version 时校验摘要一致后覆盖并留下 .bak 备份。base64=true 时 data 按 base64 解码。返回新内容 version 与 backup 路径。",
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
          Buffer.from(p.data, p.base64 ? "base64" : "utf8"),
          p.version,
        ),
      ),
  );
  tool(
    "edit_file",
    "替换文件内容",
    "唯一文本替换：search 须恰好出现一次且 version 与当前内容一致。默认只返回 preview 不落盘，apply=true 才保存并生成备份。",
    {
      ...file,
      version,
      search: path,
      replacement: str,
      apply: z.boolean().default(false),
    },
    false,
    (a, p) =>
      use(a, p.host, async (f) => {
        const b = await get(f, p.path);
        const parts = b.toString().split(p.search);
        if (hash(b) !== p.version || parts.length !== 2)
          throw Error("版本或匹配数量错误");
        const data = parts.join(p.replacement);
        return p.apply
          ? write(f, p.path, Buffer.from(data), p.version)
          : { preview: data };
      }),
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
    "分块新建文件：首块不传 id 且 offset=0，后续传 id 与当前 offset；每块 data 为 base64。末块 finish=true 时校验整文件 sha256 后落盘，目标已存在则拒绝。cancel=true 取消并删除临时文件。",
    {
      ...file,
      id: version.optional(),
      offset: z.number().int().nonnegative(),
      data: z.base64().max(1500000),
      finish: z.boolean().optional(),
      cancel: z.boolean().optional(),
    },
    false,
    (a, p) => use(a, p.host, (f) => chunk(f, a, p)),
  );
  tool(
    "transfer_file",
    "跨设备复制文件",
    "把源设备文件流式复制到目标设备路径（toHost + to）；目标已存在时拒绝，不覆盖。",
    { ...file, toHost: name, to: path },
    false,
    (a, p, s) =>
      use(a, p.host, (f) =>
        use(a, p.toHost, async (dest) => {
          await pipeline(
            f.createReadStream(p.path),
            dest.createWriteStream(p.to, { flags: "wx", mode: 384 }),
            { signal: s },
          );
        }),
      ),
  );
}
register();
export function message(e: unknown) {
  return e instanceof z.ZodError
    ? "输入格式错误"
    : e instanceof Error
      ? e.message
      : "操作失败";
}
export function invoke(key: string, p: unknown, signal?: AbortSignal) {
  const fn = actions.get(key);
  if (!fn) throw Error("未知操作");
  return fn("", p, signal);
}
export function mcp(actor: string, origin: string) {
  return createMcpHandler(() => {
    const server = new McpServer(
      {
        name: "momo-ssh",
        title: "MoMo SSH",
        version: packageJson.version,
        icons: [
          {
            src: origin + "/icon-256.png",
            mimeType: "image/png",
            sizes: ["256x256"],
          },
        ],
      },
      { instructions: MCP_INSTRUCTIONS },
    );
    register(server, actor);
    return server;
  });
}
