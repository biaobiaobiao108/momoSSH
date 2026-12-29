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
  clients,
} from "./store";
import { createHash } from "node:crypto";
import { invoke, mcp, message } from "./tools";
import { buffered, checkJumps, connect, reset, sessions, resize } from "./ssh";
import { z } from "zod";
const origin = new URL(process.env.PUBLIC_URL || "http://localhost:3000")
  .origin;
const password = process.env.ADMIN_PASSWORD;
if (!password || password.length < 16) throw Error("ADMIN_PASSWORD 至少 16 位");
const mcpToken = process.env.MCP_TOKEN || "";
const identities = new Map<string, string>();
function addIdentity(actor: string, secret: string) {
  const digest = createHash("sha256").update(secret).digest("hex");
  if (secret.length < 32 || identities.has(digest))
    throw Error("MCP 令牌重复或不足 32 位");
  identities.set(digest, actor);
}
if (mcpToken) addIdentity("mcp", mcpToken);
if (process.env.MCP_CLIENTS) {
  try {
    const config = z
      .array(
        z.strictObject({
          id: name,
          token: z.string().regex(/^[A-Za-z0-9._~-]{32,256}$/),
          hosts: z.array(name),
          readOnly: z.boolean().default(true),
        }),
      )
      .max(64)
      .parse(JSON.parse(process.env.MCP_CLIENTS));
    for (const c of config) {
      const actor = "client/" + c.id;
      if (clients.has(actor)) throw Error();
      addIdentity(actor, c.token);
      clients.set(actor, { hosts: c.hosts, readOnly: c.readOnly });
    }
  } catch {
    throw Error("MCP_CLIENTS 配置无效或身份、令牌重复");
  }
}
if (!identities.size) throw Error("需要 MCP_TOKEN 或 MCP_CLIENTS");
delete process.env.MCP_CLIENTS;
delete process.env.MCP_TOKEN;
const digest = await Bun.password.hash(password);
delete process.env.ADMIN_PASSWORD;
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
const cookie = (id: string) => ({
  "Set-Cookie":
    "momo=" +
    id +
    "; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200" +
    (origin.startsWith("https:") ? "; Secure" : ""),
});
const writers = new Set<string>();
const handlers = new Map<string, ReturnType<typeof mcp>>();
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
const auditRecent = db.prepare(
  "select t,actor,host,action,result,requestId from audit order by rowid desc limit 200",
);
const app = Bun.serve<{ id: string; login: string }>({
  port: Number(process.env.PORT || 3000),
  maxRequestBodySize: 16 * 1024 * 1024,
  idleTimeout: 0,
  async fetch(req, server) {
    const url = new URL(req.url),
      path = url.pathname;
    try {
      if (req.headers.has("origin") && req.headers.get("origin") !== origin)
        return reply({ error: "Origin" }, 403);
      if (path === "/mcp" || path.startsWith("/mcp/")) {
        const supplied =
          path === "/mcp"
            ? /^Bearer ([^ ]+)$/i.exec(
                req.headers.get("authorization") ?? "",
              )?.[1]
            : path.slice(5);
        const actor = supplied
          ? identities.get(createHash("sha256").update(supplied).digest("hex"))
          : undefined;
        if (!actor) return reply({}, limited("unauthorized", 120) ? 429 : 401);
        if (limited("mcp:" + actor, 600)) return reply({}, 429);
        let handler = handlers.get(actor);
        if (!handler) {
          handler = mcp(actor);
          handlers.set(actor, handler);
        }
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
        const src = server.requestIP(req)?.address || "unknown";
        if (limited("login:" + src, 12))
          return reply({ error: "请稍后再试" }, 429);
        if (!(await Bun.password.verify(await req.text(), digest)))
          return reply({ error: "密码错误" }, 401);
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
        return reply({}, 200, cookie(""));
      }
      if (op === "audit") {
        const requestId = z.uuid().parse(p.requestId);
        return reply(
          (auditRequest.all(requestId) as { detail: string }[]).map((row) => ({
            ...row,
            detail: JSON.parse(row.detail) as unknown,
          })),
        );
      }
      if (op === "state") {
        return reply({
          hosts: hosts(),
          keys: keys(),
          audit: auditRecent.all(),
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
      s.writer = true;
      ws.send(buffered(s));
      const send = (v: string) => {
        if (ws.send(v) === 0) ws.close();
      };
      s.ch.on("data", send);
      s.ch.once("close", () => ws.close());
      const timer = setInterval(() => {
        if (
          !sessions.has(s.id) ||
          (logins.get(ws.data.login) || 0) < Date.now() ||
          ws.readyState !== 1
        ) {
          clearInterval(timer);
          s.ch.off("data", send);
          ws.close();
        }
      }, 1000);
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
      const s = sessions.get(ws.data.id);
      if (s) s.writer = false;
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
