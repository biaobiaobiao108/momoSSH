import {
  allowed,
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
import { connect, reset, sessions, resize } from "./ssh";
import { z } from "zod";
const origin = new URL(process.env.PUBLIC_URL || "http://localhost:3000")
  .origin;
const password = process.env.ADMIN_PASSWORD;
if (!password || password.length < 16) throw Error("ADMIN_PASSWORD 至少 16 位");
const mcpToken = process.env.MCP_TOKEN || "";
if (mcpToken.length < 32) throw Error("MCP_TOKEN 至少 32 位");
delete process.env.MCP_TOKEN;
const digest = await Bun.password.hash(password);
delete process.env.ADMIN_PASSWORD;
function tokenOk(supplied: string) {
  const a = createHash("sha256").update(supplied).digest();
  const b = createHash("sha256").update(mcpToken).digest();
  return timingSafeEqual(a, b);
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
const cookie = (id: string) => ({
  "Set-Cookie":
    "momo=" +
    id +
    "; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200" +
    (origin.startsWith("https:") ? "; Secure" : ""),
});
const writers = new Set<string>();
const handler = mcp("mcp", origin);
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
      if (path.startsWith("/mcp/")) {
        if (limited("mcp", 600)) return reply({}, 429);
        if (!tokenOk(path.slice(5))) return reply({}, 401);
        return await handler.fetch(req);
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        path != "/socket"
      ) {
        const asset = path === "/" ? "index.html" : path.slice(1);
        if (
          !/^[\w.-]+\.(html|js|css|woff2|svg|png|ico|webmanifest)$/.test(asset)
        )
          return reply({}, 404);
        const file = Bun.file("dist/" + asset);
        if (!(await file.exists())) return reply({}, 404);
        const hashed = /-[A-Za-z0-9_-]+\.(js|css)$/.test(asset);
        return new Response(file, {
          headers: {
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
      if (op === "state")
        return reply({
          hosts: allowed(),
          keys: keys(),
          audit: db
            .query("select * from audit order by rowid desc limit 200")
            .all(),
        });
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
            reset();
          }
          if (op === "host") {
            const h = host.parse(p);
            if (!keys().includes(h.credential)) throw Error("凭据不存在");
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
                ] as const
              ).some((k) => prior[k] !== h[k])
            ) {
              audit("Web", id, "identity_changed", "sessions_reset");
            }
            put("host", h);
            reset();
          }
          if (op === "remove") {
            const k = z.enum(["key", "host"]).parse(p.kind);
            if (
              (k === "key" && hosts().some((h) => h.credential === id)) ||
              (k === "host" && hosts().some((h) => h.jump === id))
            )
              throw Error("仍被设备引用");
            reset();
            remove(k, id);
          }
          audit("Web", id, op, "ok");
          return reply({});
        } catch (e) {
          audit("Web", typeof p.id === "string" ? p.id : op, op, "error");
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
      ws.send(s.out);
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
