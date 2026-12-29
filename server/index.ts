import {
  allowed,
  db,
  grant,
  grants,
  hash,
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
import { invoke, mcp, message } from "./tools";
import { connect, reset, sessions, resize } from "./ssh";
import { z } from "zod";
const origin = new URL(process.env.PUBLIC_URL || "http://localhost:3000")
  .origin;
const password = process.env.ADMIN_PASSWORD;
if (!password || password.length < 16) throw Error("ADMIN_PASSWORD 至少 16 位");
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
const handlers = new Map<string, ReturnType<typeof mcp>>();
const writers = new Set<string>();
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
        const actor = hash(path.slice(5));
        if (limited("mcp:" + actor, 600)) return reply({}, 429);
        if (!grants().some((g) => g.digest === actor)) return reply({}, 401);
        let handler = handlers.get(actor);
        if (!handler) {
          handler = mcp(actor, origin);
          handlers.set(actor, handler);
        }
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
          hosts: allowed(""),
          keys: keys(),
          tokens: grants().map(({ id, hosts }) => ({ id, hosts })),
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
      if (["host", "key", "grant", "remove"].includes(op)) {
        try {
          const id = name.parse(p.id);
          let url: string | undefined;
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
              for (const g of grants())
                if (g.hosts.includes(id))
                  put("grant", {
                    ...g,
                    hosts: g.hosts.filter((i) => i !== id),
                  });
              audit("Web", id, "identity_changed", "grants_removed");
            }
            put("host", h);
            reset();
          }
          if (op === "grant") {
            const raw = token();
            const g = grant.parse({ ...p, digest: hash(raw) });
            g.hosts.forEach((i) => {
              if (!hosts().some((h) => h.id === i)) throw Error("设备不存在");
            });
            const old = grants().find((x) => x.id === id);
            if (old) {
              reset(old.digest);
              handlers.delete(old.digest);
            }
            put("grant", g);
            url = origin + "/mcp/" + raw;
          }
          if (op === "remove") {
            const k = z.enum(["key", "host", "grant"]).parse(p.kind);
            if (
              (k === "key" && hosts().some((h) => h.credential === id)) ||
              (k === "host" && hosts().some((h) => h.jump === id))
            )
              throw Error("仍被设备引用");
            if (k === "host")
              for (const g of grants())
                put("grant", { ...g, hosts: g.hosts.filter((i) => i !== id) });
            if (k === "grant") {
              const g = grants().find((g) => g.id === id);
              if (g) {
                reset(g.digest);
                handlers.delete(g.digest);
              }
            } else reset();
            remove(k, id);
          }
          audit("Web", id, op, "ok");
          return reply({ url });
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
