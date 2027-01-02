import { reapUploads } from "./transfer";
import {
  db,
  host,
  hosts,
  keys,
  name,
  put,
  remove,
  saveKey,
  token,
  audit,
} from "./store";
import { createHash, timingSafeEqual } from "node:crypto";
import { invoke, mcp, message } from "./tools";
import {
  attachWriter,
  buffered,
  checkJumps,
  connect,
  reset,
  sessions,
  resize,
} from "./ssh";
import { z } from "zod";
const origin = new URL(process.env.PUBLIC_URL || "http://localhost:3000")
  .origin;
const originHost = new URL(origin).host;
// 仅当部署明确声明入口是可信反向代理时才采信 X-Forwarded-For 首跳，否则按连接来源限流。
// 反代部署下直连来源恒为代理回环地址，必须由运维显式开启 TRUSTED_PROXY=1。
const trustedProxy = process.env.TRUSTED_PROXY === "1";
const password = process.env.ADMIN_PASSWORD;
if (!password || password.length < 16) throw Error("ADMIN_PASSWORD 至少 16 位");
const mcpToken = process.env.MCP_TOKEN || "";
if (mcpToken.length < 32) throw Error("MCP_TOKEN 至少 32 位");
delete process.env.MCP_TOKEN;
const digest = await Bun.password.hash(password);
delete process.env.ADMIN_PASSWORD;
const tokenDigest = createHash("sha256").update(mcpToken).digest();
function tokenOk(supplied: string) {
  const a = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(a, tokenDigest);
}
const logins = new Map<string, number>();
const buckets = new Map<string, { count: number; reset: number }>();
function limited(key: string, max: number) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    b = { count: 0, reset: now + 60000 };
    buckets.set(key, b);
  }
  return ++b.count > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [id, b] of buckets) if (b.reset <= now) buckets.delete(id);
  for (const [id, t] of logins) if (t < Date.now()) logins.delete(id);
}, 60000).unref();
const reply = (v: unknown, status = 200, headers = {}) =>
  Response.json(v, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...(origin.startsWith("https:")
        ? { "Strict-Transport-Security": "max-age=31536000" }
        : {}),
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
const cookie = (id: string, maxAge = 43200) => ({
  "Set-Cookie":
    "momo=" +
    id +
    "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
    maxAge +
    (origin.startsWith("https:") ? "; Secure" : ""),
});
const writers = new Set<string>();
const handler = mcp();
// 静态资源预读进内存（含预压缩 .gz），重复请求不走 exists/open；
// 资源名带 hash 后内容不变，缓存与进程生命周期一致。
type AssetBytes = Uint8Array<ArrayBuffer>;
const assetCache = new Map<string, { gzip?: AssetBytes; raw?: AssetBytes }>();
async function loadAsset(name: string) {
  const hit = assetCache.get(name);
  if (hit) return hit;
  const entry: { gzip?: AssetBytes; raw?: AssetBytes } = {};
  const gz = Bun.file("dist/" + name + ".gz");
  if (await gz.exists()) entry.gzip = new Uint8Array(await gz.arrayBuffer());
  const raw = Bun.file("dist/" + name);
  if (await raw.exists()) entry.raw = new Uint8Array(await raw.arrayBuffer());
  if (entry.raw || entry.gzip) assetCache.set(name, entry);
  return entry;
}
db.run("create index if not exists audit_request on audit(requestId)");
const auditRequest = db.prepare(
  "select * from audit where requestId=? order by rowid",
);
const auditFilterCols = ["actor", "host", "action", "result"] as const;
// 筛选索引：查询计划由 index.ts 按位生成并预编译（见下 auditPageFor），
// 每个筛选列建索引，索引项按 rowid 隐式有序，等值检索可倒序取页；
// 无筛选走 rowid 倒序主键；多列等值由 SQLite 选一索引再过滤，
// 远胜旧 (? is null or col=?) 恒全表扫描。
for (const col of auditFilterCols)
  db.run(
    "create index if not exists audit_" + col + ' on audit("' + col + '")',
  );
// rowid 游标分页：新记录插入不影响已翻页面的位置，游标传上一页最后一行的 rowid。
// 按筛选子集预编译 16 条语句（列名来自代码常量，非外部输入），命中索引计划。
const auditPageCache = new Map<string, ReturnType<typeof db.prepare>>();
function auditPageFor(active: readonly string[]) {
  const key = active.join(",");
  const hit = auditPageCache.get(key);
  if (hit) return hit;
  const conds = active.map((col) => '"' + col + '"=?').join(" and ");
  const where =
    "rowid<?" + (conds ? " and " + conds : "") + " order by rowid desc limit ?";
  const stmt = db.prepare(
    "select rowid,t,actor,host,action,result,requestId from audit where " +
      where,
  );
  auditPageCache.set(key, stmt);
  return stmt;
}
// 筛选选项按固定列名预编译（列名来自代码常量，非外部输入）
const auditFilterStmts = Object.fromEntries(
  auditFilterCols.map((col) => [
    col,
    db.prepare(
      'select distinct "' +
        col +
        '" as v from audit where "' +
        col +
        '" is not null and "' +
        col +
        "\"<>'' order by v",
    ),
  ]),
);
const app = Bun.serve<{ id: string; login: string; detach?: () => void }>({
  port: Number(process.env.PORT || 3000),
  maxRequestBodySize: 16 * 1024 * 1024,
  idleTimeout: 0,
  async fetch(req, server) {
    const url = new URL(req.url),
      path = url.pathname;
    try {
      if (req.headers.has("origin") && req.headers.get("origin") !== origin)
        return reply({ error: "Origin" }, 403);
      if (path.startsWith("/mcp/")) {
        // Host 头须与 PUBLIC_URL 主机一致；无 Origin 的重绑定请求在此拒绝，不依赖 SDK 配置
        if (req.headers.get("host") !== originHost)
          return reply({ error: "Host" }, 403);
        if (!tokenOk(path.slice(5)))
          return reply({}, limited("unauthorized", 120) ? 429 : 401);
        if (limited("mcp", 600)) return reply({}, 429);
        return await handler.fetch(req);
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        path != "/socket"
      ) {
        const asset = path === "/" ? "index.html" : path.slice(1);
        if (!/^[\w.-]+\.(html|js|css|svg|png|ico|webmanifest)$/.test(asset))
          return reply({}, 404);
        const entry = await loadAsset(asset);
        const wantsGzip = /(?:^|,)\s*gzip\b/.test(
          req.headers.get("accept-encoding") || "",
        );
        const body = wantsGzip && entry.gzip ? entry.gzip : entry.raw;
        if (!body) return reply({}, 404);
        const hashed = /-[A-Za-z0-9_-]+\.(js|css)$/.test(asset);
        const type = asset.endsWith(".html")
          ? "text/html; charset=utf-8"
          : asset.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : asset.endsWith(".css")
              ? "text/css; charset=utf-8"
              : asset.endsWith(".svg")
                ? "image/svg+xml"
                : asset.endsWith(".png")
                  ? "image/png"
                  : asset.endsWith(".ico")
                    ? "image/x-icon"
                    : "application/manifest+json";
        return new Response(body, {
          headers: {
            "Content-Type": type,
            ...(hashed
              ? { "Cache-Control": "public, max-age=31536000, immutable" }
              : { "Cache-Control": "no-cache" }),
            "Content-Security-Policy":
              "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'",
            "Referrer-Policy": "no-referrer",
            ...(origin.startsWith("https:")
              ? { "Strict-Transport-Security": "max-age=31536000" }
              : {}),
            "X-Content-Type-Options": "nosniff",
            ...(wantsGzip && entry.gzip
              ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" }
              : {}),
            "Content-Length": String(body.byteLength),
          },
        });
      }
      if (req.headers.get("origin") !== origin) return reply({}, 403);
      const login =
        new Bun.CookieMap(req.headers.get("cookie") || "").get("momo") || "";
      if (path === "/login" && req.method === "POST") {
        const forwarded = trustedProxy
          ? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
          : undefined;
        const src = forwarded || server.requestIP(req)?.address || "unknown";
        if (limited("login:" + src, 12))
          return reply({ error: "请稍后再试" }, 429);
        if (!(await Bun.password.verify(await req.text(), digest)))
          return reply({ error: "密码错误" }, 401);
        buckets.delete("login:" + src);
        const id = token();
        logins.set(id, Date.now() + 43200000);
        return reply({}, 200, cookie(id));
      }
      if ((logins.get(login) || 0) < Date.now())
        return reply({ error: "请登录" }, 401);
      if (path === "/socket") {
        const id = url.searchParams.get("id") || "",
          s = sessions.get(id);
        if (
          !s ||
          s.state !== "running" ||
          s.kind !== "session" ||
          writers.has(id)
        )
          return reply({}, 409);
        if (server.upgrade(req, { data: { id, login } })) {
          writers.add(id);
          return;
        }
        return reply({}, 400);
      }
      if (req.method !== "POST") return reply({}, 405);
      const p = z.record(z.string(), z.unknown()).parse(await req.json());
      const op = path.slice(1);
      if (op === "logout") {
        logins.delete(login);
        return reply({}, 200, cookie("", 0));
      }
      if (op === "audit") {
        if (typeof p.requestId === "string" && p.requestId) {
          const requestId = z.uuid().parse(p.requestId);
          return reply(
            (auditRequest.all(requestId) as { detail: string }[]).map(
              (row) => ({
                ...row,
                detail: JSON.parse(row.detail) as unknown,
              }),
            ),
          );
        }
        const cursor = z.number().int().positive().optional().parse(p.cursor);
        const limit = z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .parse(p.limit);
        const activeCols = auditFilterCols.filter((col) =>
          z.string().optional().parse(p[col]),
        );
        const rows = auditPageFor(activeCols).all(
          cursor ?? Number.MAX_SAFE_INTEGER,
          ...activeCols.map((col) => z.string().parse(p[col])),
          limit + 1,
        ) as Record<string, unknown>[];
        const hasMore = rows.length > limit;
        const entries = hasMore ? rows.slice(0, limit) : rows;
        return reply({
          entries,
          total: null,
          cursor: hasMore ? (entries[entries.length - 1]?.rowid ?? null) : null,
          hasMore,
          filters: Object.fromEntries(
            auditFilterCols.map((col) => [
              col,
              (auditFilterStmts[col]!.all() as { v: string }[]).map((r) => r.v),
            ]),
          ),
        });
      }
      if (op === "state") {
        return reply({
          hosts: hosts(),
          keys: keys(),
        });
      }
      if (op === "probe") {
        const h = host.omit({ fingerprint: true }).parse(p);
        let fingerprint = "";
        try {
          await connect("", { ...h, fingerprint: "" }, (fp) => {
            fingerprint = fp;
          });
        } catch (e) {
          if (!fingerprint) throw e;
        }
        return reply({ fingerprint });
      }
      if (["host", "key", "remove"].includes(op)) {
        try {
          const id = name.parse(p.id);
          if (op === "key") {
            await saveKey(p);
            reset(
              new Set(
                hosts()
                  .filter((h) => h.credential === id)
                  .map((h) => h.id),
              ),
            );
          }
          if (op === "host") {
            const h = host.parse(p);
            if (!keys().includes(h.credential)) throw Error("凭据不存在");
            checkJumps(h);
            const prior = hosts().find((x) => x.id === id);
            if (
              prior &&
              (
                [
                  "address",
                  "port",
                  "fingerprint",
                  "username",
                  "jump",
                  "credential",
                  "enabled",
                ] as const
              ).some((k) => prior[k] !== h[k])
            ) {
              reset(new Set([id]));
              audit("Web", id, "identity_changed", "sessions_reset");
            }
            put("host", h);
          }
          if (op === "remove") {
            const k = z.enum(["key", "host"]).parse(p.kind);
            if (
              (k === "key" && hosts().some((h) => h.credential === id)) ||
              (k === "host" && hosts().some((h) => h.jump === id))
            )
              throw Error("仍被设备引用");
            if (k === "host") reset(new Set([id]));
            remove(k, id);
          }
          audit("Web", id, op, "ok");
          return reply({});
        } catch (e) {
          audit("Web", name.safeParse(p.id).data ?? op, op, "error");
          throw e;
        }
      }
      return reply(await invoke(op, p, req.signal));
    } catch (e) {
      return reply({ error: message(e) }, 400);
    }
  },
  websocket: {
    open(ws) {
      const s = sessions.get(ws.data.id);
      if (!s) return ws.close();
      ws.send(buffered(s));
      // 数据合并：高频小片攒 8ms 或满 16KiB 发一帧，减少 WS 帧与
      // 浏览器 xterm write 次数；低延迟交互仍在同帧内（8ms 内）。
      let pendingData = "",
        flushTimer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        flushTimer = undefined;
        if (!pendingData) return;
        const v = pendingData;
        pendingData = "";
        if (ws.send(v) === 0) ws.close();
      };
      const send = (v: string) => {
        pendingData += v;
        if (pendingData.length >= 16384) {
          if (flushTimer) clearTimeout(flushTimer);
          flush();
        } else if (!flushTimer) flushTimer = setTimeout(flush, 8);
      };
      const ended = () => {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = undefined;
        try {
          if (pendingData) flush();
          ws.send("\u0000momo-ended");
        } catch {
          // WS 已断开时无需再通知
        }
        ws.close();
      };
      const detach = attachWriter(s, send, ended);
      const timer = setInterval(() => {
        if (
          !sessions.has(s.id) ||
          (logins.get(ws.data.login) || 0) < Date.now() ||
          ws.readyState !== 1
        ) {
          clearInterval(timer);
          ws.close();
        }
      }, 1000);
      ws.data.detach = () => {
        clearInterval(timer);
        if (flushTimer) clearTimeout(flushTimer);
        detach();
      };
    },
    message(ws, msg) {
      const s = sessions.get(ws.data.id);
      if (!s || !logins.has(ws.data.login)) return ws.close();
      s.last = Date.now();
      if (typeof msg === "string") {
        const size = /^(\d{1,4}),(\d{1,4})$/.exec(msg);
        if (size)
          try {
            resize(s, Number(size[1]), Number(size[2]));
          } catch {
            ws.close(1008);
          }
      } else s.ch.write(msg);
    },
    close(ws) {
      ws.data.detach?.();
      delete ws.data.detach;
      writers.delete(ws.data.id);
    },
  },
});
console.info("MoMo SSH", app.port);

process.once("SIGTERM", () => {
  void app.stop(true);
  setTimeout(() => process.exit(1), 5000).unref();
  void reapUploads(Infinity).then(() => process.exit(0));
});
