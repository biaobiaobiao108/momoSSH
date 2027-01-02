import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
test("admin and MCP lifecycle", async () => {
  const dir = mkdtempSync("/tmp/momo-http-");
  writeFileSync(dir + "/key", randomBytes(32).toString("hex"));
  // 动态空闲端口：并行跑 bun test 时不与其它文件（及自身重启）撞端口
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {}, open() {}, close() {}, error() {} },
  });
  const freePort = probe.port;
  probe.stop(true);
  const origin = "http://127.0.0.1:" + freePort,
    password = randomBytes(16).toString("hex"),
    mcpToken = randomBytes(32).toString("hex");
  mkdirSync(dir + "/dist");
  const launch = (token: string) =>
    Bun.spawn(["bun", import.meta.dir + "/../server/index.ts"], {
      cwd: dir,
      env: {
        ...process.env,
        PORT: String(freePort),
        PUBLIC_URL: origin,
        DATA_DIR: dir,
        KEY_FILE: dir + "/key",
        ADMIN_PASSWORD: password,
        MCP_TOKEN: token,
      },
      stdout: "pipe",
    });
  let child = launch(mcpToken);
  try {
    await child.stdout.getReader().read();
    const asset = origin + "/later.js";
    expect((await fetch(asset)).status).toBe(404);
    writeFileSync(dir + "/dist/later.js", "ok");
    expect(await (await fetch(asset)).text()).toBe("ok");
    let cookie = "";
    function post(path: string, obj: unknown, bearer = "") {
      return fetch(origin + "/" + path, {
        method: "POST",
        headers: {
          origin,
          ...(bearer ? { authorization: "Bearer " + bearer } : {}),
          cookie,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: typeof obj === "string" ? obj : JSON.stringify(obj),
      });
    }
    expect((await post("state", {})).status).toBe(401);
    const login = await post("login", password);
    cookie = login.headers.get("set-cookie")!.split(";")[0] ?? "";
    expect((await post("state", {})).status).toBe(200);
    // 登出须立即过期 Cookie，且服务端会话失效后需重新登录
    const out = await post("logout", {});
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await post("state", {})).status).toBe(401);
    const relogin = await post("login", password);
    cookie = relogin.headers.get("set-cookie")!.split(";")[0] ?? "";
    expect((await post("state", {})).status).toBe(200);
    const secret = randomBytes(16).toString("hex");
    expect((await post("key", { id: "login", password: secret })).status).toBe(
      200,
    );
    const host = {
      id: "test",
      address: "127.0.0.1",
      username: "demo",
      port: 2222,
      credential: "login",
      fingerprint: "SHA256:" + "a".repeat(43),
    };
    expect((await post("host", host)).status).toBe(200);
    expect(await (await post("state", {})).text()).not.toContain(secret);
    expect((await post("host", { ...host, jump: "test" })).status).toBe(400);
    expect(
      (await post("host", { ...host, id: "other", jump: "test" })).status,
    ).toBe(200);
    expect((await post("host", { ...host, jump: "other" })).status).toBe(400);
    expect(
      (await post("host", { ...host, id: "other", enabled: false })).status,
    ).toBe(200);
    const state = (await (await post("state", {})).json()) as {
      hosts: { id: string; enabled: boolean }[];
    };
    expect(state.hosts.find((h) => h.id === "other")?.enabled).toBe(false);
    expect((await post("test_connection", { host: "other" })).status).toBe(400);
    const url = origin + "/mcp/" + mcpToken;
    expect((await post("mcp/wrong-token-value-0000000000", {})).status).toBe(
      401,
    );
    cookie = "";
    const rpc = (method: string, params: unknown = {}) =>
      post(url.slice(origin.length + 1), {
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      });
    const init = await (
      await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      })
    ).text();
    expect(init).not.toContain("icon-256");
    expect(init).not.toContain(url);
    expect(init).toContain("MoMo SSH 管理授权设备");
    expect(init).toContain("HOST_NOT_AUTHORIZED");
    const list = await (await rpc("tools/list")).text();
    expect(list).toContain("exec_command");
    expect(list).toContain('"title":"执行命令"');
    expect(list).toContain("设备别名，先用 list_hosts 查询");
    expect(list).toContain('"additionalProperties":false');
    expect(list).not.toContain("\\p{");
    const toolsList = (
      JSON.parse(
        list
          .split("\n")
          .find((x) => x.startsWith("data:"))!
          .slice(5),
      ) as { result?: { tools?: unknown } }
    ).result?.tools as {
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
      };
    }[];
    const ann = (n: string) => toolsList.find((t) => t.name === n)?.annotations;
    // 写操作不得标为非破坏；只读须只读且幂等
    for (const w of [
      "transfer_file",
      "upload_chunk",
      "write_file",
      "exec_command",
    ])
      expect(ann(w)).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    expect(ann("open_session")).toMatchObject({ destructiveHint: false });
    expect(ann("resize_session")).toMatchObject({ destructiveHint: false });
    for (const r of ["read_file", "list_hosts", "get_job"])
      expect(ann(r)).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
    expect(ann("read_file")).toMatchObject({ openWorldHint: true });
    expect(ann("list_hosts")).toMatchObject({ openWorldHint: false });

    expect(
      await (
        await rpc("tools/call", { name: "list_hosts", arguments: {} })
      ).text(),
    ).toContain("test");
    const call = async (name: string, args: unknown) =>
      await (await rpc("tools/call", { name, arguments: args })).text();
    expect(await call("list_hosts", {})).not.toContain("other");
    cookie = relogin.headers.get("set-cookie")!.split(";")[0] ?? "";
    expect((await post("host", { ...host, id: "other" })).status).toBe(200);
    cookie = "";
    expect(await call("list_hosts", {})).toContain("other");
    expect((await post("mcp/", {}, mcpToken)).status).toBe(401);
    expect((await post("mcp", {}, mcpToken)).status).toBe(401);
    expect(
      await call("exec_batch", { hosts: ["test", "missing"], command: secret }),
    ).toContain("HOST_NOT_AUTHORIZED");
    expect(
      await call("transfer_file", {
        host: "test",
        toHost: "missing",
        path: "x",
        to: "y",
      }),
    ).toContain("HOST_NOT_AUTHORIZED");
    for (let i = 0; i < 605; i++) await (await post("mcp/bad", {})).text();
    expect((await post("mcp/bad", {})).status).toBe(429);
    expect(await call("list_hosts", {})).toContain("test");
    const info = await call("get_host", { host: "test" });
    expect(info.split("127.0.0.1")).toHaveLength(2);
    expect(list).toContain("read_output");
    expect(
      await call("exec_command", { host: "missing", command: "demo" }),
    ).toContain("未授权");
    const errBody = await call("exec_command", {
      host: "missing",
      command: "demo",
    });
    expect(errBody).toContain('"code":"HOST_NOT_AUTHORIZED"');
    expect(errBody).toContain('"ok":false');
    cookie = relogin.headers.get("set-cookie")!.split(";")[0] ?? "";
    expect(
      (await post("host", { ...host, username: "different" })).status,
    ).toBe(200);
    expect(await call("get_host", { host: "test" })).toContain("test");
    // DB 文件权限收紧为 600
    const { statSync: stat2, readdirSync: readDir2 } = await import("node:fs");
    for (const name of readDir2(dir))
      if (name.startsWith("momo.sqlite"))
        expect(stat2(dir + "/" + name).mode & 0o777).toBe(0o600);
    // 错误 Host 头在 MCP 入口层拒绝（403），不进令牌与工具层
    const evilHost = await fetch(origin + "/mcp/" + mcpToken, {
      method: "POST",
      headers: {
        origin,
        host: "evil.example",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_hosts", arguments: {} },
      }),
    });
    expect(evilHost.status).toBe(403);
    // 超 4 MiB 但在 16 MiB 内的 write_file 不被 SDK 请求体上限提前拒绝，
    // 进入工具层。未授权设备在连接前拒绝，错误为结构化 HOST_NOT_AUTHORIZED 而非 413。
    const bigData = "x".repeat(5 * 1024 * 1024);
    const bigBody = await call("write_file", {
      host: "missing",
      path: "big",
      data: bigData,
    });
    expect(bigBody).not.toContain("Payload Too Large");
    expect(bigBody).toContain("HOST_NOT_AUTHORIZED");
    // 参数校验错误带字段名（MCP 路径由 SDK 先行校验，Web 路径由 message() 输出字段路径）
    const badArg = await call("exec_command", {
      host: "test",
      command: 123,
    });
    expect(badArg).toContain("command");
    const stateText = await (await post("state", {})).text();
    expect(stateText).not.toContain("exec_batch");
    const auditPage = JSON.parse(
      await (await post("audit", { limit: 2 })).text(),
    ) as {
      entries: { action: string; requestId: string; rowid: number }[];
      cursor: number | null;
      hasMore: boolean;
      filters: Record<string, string[]>;
    };
    expect(auditPage.entries).toHaveLength(2);
    expect(auditPage.hasMore).toBe(true);
    expect(auditPage.cursor).toBe(auditPage.entries[1]!.rowid);
    expect(auditPage.filters.host).toContain("test");
    const audit = JSON.stringify(auditPage);
    // 找 exec_batch 记录：从更大页里取
    const bigPage = JSON.parse(
      await (await post("audit", { limit: 200 })).text(),
    ) as { entries: { action: string; requestId: string }[] };
    const filtered = (await (
      await post("audit", { action: "exec_batch", limit: 1 })
    ).json()) as { entries: unknown[] };
    expect(filtered.entries).toEqual(
      bigPage.entries.filter((r) => r.action === "exec_batch").slice(0, 1),
    );
    expect(
      await (
        await post("audit", { host: "missing", action: "exec_batch" })
      ).json(),
    ).toMatchObject({ entries: [], hasMore: false });
    const record = bigPage.entries.find((r) => r.action === "exec_batch")!;
    // rowid 游标续页不重复首屏条目
    const nextPage = JSON.parse(
      await (
        await post("audit", { limit: 5, cursor: auditPage.cursor ?? undefined })
      ).text(),
    ) as { entries: { rowid: number }[] };
    const firstIds = new Set(auditPage.entries.map((r) => r.rowid));
    expect(nextPage.entries.some((r) => firstIds.has(r.rowid))).toBe(false);
    const detail = await (
      await post("audit", { requestId: record.requestId })
    ).text();
    expect(detail).toContain("commandHash");
    expect(detail).not.toContain(secret);
    expect(JSON.parse(detail)).toHaveLength(2);
    cookie = "";
    expect((await post("audit", { requestId: record.requestId })).status).toBe(
      401,
    );
    expect(audit).not.toContain(secret);
    expect(audit).not.toContain(mcpToken);
    child.kill();
    await child.exited;
    const rotated = randomBytes(32).toString("hex");
    child = launch(rotated);
    await child.stdout.getReader().read();
    expect((await post("mcp/" + mcpToken, {})).status).toBe(401);
    expect(
      await (
        await post("mcp/" + rotated, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_hosts", arguments: {} },
        })
      ).text(),
    ).toContain("test");
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true });
  }
});
