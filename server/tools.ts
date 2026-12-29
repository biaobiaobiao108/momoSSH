import { toolResult } from "./response";
import { readRange, range, chunk } from "./transfer";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { pipeline } from "node:stream/promises";
import { allowed, audit, db, hash, name, grants } from "./store";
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
  get,
  write,
} from "./ssh";
const str = z.string(),
  path = str.min(1),
  host = { host: name },
  id = { id: str },
  limit = z.number().int().min(2).max(32768).optional(),
  // idleTimeout 已关闭，等待上限只受 MCP 客户端与反代超时约束
  waitMs = z.number().int().min(0).max(60000).optional(),
  cmd = {
    ...host,
    command: path,
    cwd: path.optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), str).optional(),
    // exec_command 同步等待，超过反代 proxy_read_timeout 时走 start_job
    timeoutMs: z.number().int().min(100).max(86400000).optional(),
  },
  file = { ...host, path },
  version = str.length(64),
  cursor = z.number().int().nonnegative().optional(),
  position = { cursor, stderrCursor: cursor, limit };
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
    description: string,
    shape: S,
    ro: boolean,
    run: (
      a: string,
      p: z.infer<z.ZodObject<S>>,
      signal?: AbortSignal,
    ) => unknown,
  ) {
    const schema = z.object(shape);
    const invoke: Handler = async (a, input, signal) => {
      const p = schema.parse(input);
      const h =
        "host" in p
          ? String(p.host)
          : "id" in p
            ? sessions.get(String(p.id))?.host || ""
            : "";
      const who = a ? grants().find((g) => g.digest === a)?.id : "Web";
      if (!who) throw Error("授权已失效");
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
          return {
            isError: true,
            content: [{ type: "text" as const, text: message(e) }],
          };
        }
      },
    );
  }
  tool("list_hosts", "授权设备", {}, true, (a) =>
    allowed(a).map(({ id, os, group, username, enabled }) => ({
      id,
      os,
      group,
      username,
      enabled,
    })),
  );
  tool("get_host", "查询设备信息", host, true, (a, p) => {
    const { credential, ...info } = target(a, p.host);
    return info;
  });
  tool("test_connection", "测试 SSH 握手", host, true, async (a, p) => {
    const t = Date.now();
    await connect(a, target(a, p.host));
    return { elapsedMs: Date.now() - t };
  });
  tool(
    "exec_command",
    "执行 Shell，hasMore 时用 read_output",
    { ...cmd, limit },
    false,
    (a, p, s) =>
      start(a, p.host, "exec", command(a, p), p.timeoutMs ?? 30000, s, p.limit),
  );
  tool(
    "read_output",
    "用 id 和双游标续读命令输出",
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
    "每台按序独立执行 command 或 commands，最多四台并发",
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
      const cap = p.limit ?? Math.min(4096, Math.floor(16384 / count));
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
            rows.push({ host: h, index, error: message(e) });
            if (p.stopOnError) break;
          }
        }
        return rows;
      }
      const results: Awaited<ReturnType<typeof execute>>[] = [];
      const queue = ids.entries();
      await Promise.all(
        ids.slice(0, 4).map(async () => {
          for (const [i, h] of queue) results[i] = await execute(h);
        }),
      );
      return results.flat();
    },
  );
  tool("open_session", "创建交互终端", host, false, (a, p) =>
    start(a, p.host, "session", "", 0),
  );
  tool("start_job", "运行后台命令", cmd, false, (a, p) =>
    start(a, p.host, "job", command(a, p), p.timeoutMs ?? 0),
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
      const visible = new Set(allowed(a).map((h) => h.id));
      return db
        .query<{ v: string }, [string]>(
          "select json_remove(v,'$.stdout','$.stderr') as v from jobs where actor=?1 or ?1='' order by t desc limit 50",
        )
        .all(a)
        .map((row) => JSON.parse(row.v) as ReturnType<typeof read>)
        .filter((r) => visible.has(r.host));
    }
    tool("list_" + kind + "s", "列出" + kind, {}, true, (a) => [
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
    ]);
    tool(
      job ? "read_job_log" : "read_session",
      job ? "分页日志，可等待任务结束" : "分页输出，可等待指定文本",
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
        const r = read(find(a, p.id));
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
      "请求停止" + kind,
      id,
      false,
      (a, p) => {
        if (job && !sessions.has(p.id)) {
          const row = db
            .query<{ id: string }, [string, string]>(
              "select id from jobs where id=?1 and (actor=?2 or ?2='')",
            )
            .get(p.id, a);
          if (!row) throw Error("任务不存在");
          throw Error("任务不在本进程，无法停止；远端进程可能继续运行");
        }
        return cancel(find(a, p.id));
      },
    );
    if (job)
      tool(
        "get_job",
        "查询或等待任务结束",
        { ...id, waitMs },
        true,
        async (a, p, signal) => {
          if (!sessions.has(p.id) || sessions.get(p.id)?.state === "unknown") {
            const { stdout, stderr, ...status } = await recover(a, p.id);
            return status;
          }
          const session = find(a, p.id);
          if (p.waitMs) await waitFor(session, p.waitMs, signal);
          return view(find(a, p.id));
        },
      );
    else {
      tool("screen_session", "终端屏幕和光标", id, true, (a, p) =>
        snapshot(find(a, p.id)),
      );
      tool(
        "write_session",
        "输入，回车用 CR",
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
              ...page(read(find(a, p.id)), {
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
      f.end();
    }
  }
  tool("list_directory", "列出目录", file, true, (a, p) =>
    use(a, p.host, (f) => cb((done) => f.readdir(p.path, done))),
  );
  tool("stat_file", "文件属性", file, true, (a, p) =>
    use(a, p.host, async (f) => {
      const s = await cb<import("ssh2").Stats>((done) => f.lstat(p.path, done));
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
    "按字节读取，完整读取才返回 version",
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
    "覆盖已有文件需 version，无 version 只新建",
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
    "唯一文本替换，默认预览",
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
    "从远端备份恢复",
    { ...file, backup: path, version },
    false,
    (a, p) =>
      use(a, p.host, async (f) =>
        write(f, p.path, await get(f, p.backup), p.version),
      ),
  );
  tool(
    "manage_file",
    "文件管理，mode 为十进制权限值",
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
    "分块读取 base64",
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
    "base64 新建，续传带 id、offset，末块 finish",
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
    "流式复制到新文件",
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
    const server = new McpServer({
      name: "momo-ssh",
      title: "MoMo SSH",
      version: "1.0.0",
      icons: [
        {
          src: origin + "/icon-192.png",
          mimeType: "image/png",
          sizes: ["192x192"],
        },
      ],
    });
    register(server, actor);
    return server;
  });
}
