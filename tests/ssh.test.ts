import { spawn } from "node:child_process";
import { test, expect, afterAll } from "bun:test";
import { Server, utils } from "ssh2";
import { readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
const dir = mkdtempSync("/tmp/momo-");
process.env.DATA_DIR = dir;
process.env.KEY_FILE = dir + "/key";
writeFileSync(process.env.KEY_FILE, randomBytes(32).toString("hex"));
const store = await import("../server/store");
const { connect, start, reset, sessions, read } = await import("../server/ssh");
let sftpCount = 0;
const ssh = new Server(
  { hostKeys: [utils.generateKeyPairSync("rsa", { bits: 2048 }).private] },
  (c) => {
    c.on("error", () => {})
      .on("authentication", (ctx) =>
        ctx.method === "password" && ctx.password === "demo"
          ? ctx.accept()
          : ctx.reject(),
      )
      .on("ready", () =>
        c.on("session", (accept) => {
          accept()
            .on("subsystem", (accept) => {
              sftpCount++;
              const ch = accept();
              const child = spawn(process.env.SFTP_SERVER!, [], { cwd: dir });
              ch.pipe(child.stdin);
              child.stdout.pipe(ch);
              ch.once("close", () => child.kill());
            })
            .on("exec", (accept, _reject, info) => {
              const stream = accept();
              if (info.command === "wait") return;
              if (info.command === "long")
                stream.write("中".repeat(4095) + "🌍end");
              else if (info.command === "overflow") {
                // 超过 stdout 保留窗口（512KiB）：只应保留尾部
                stream.write("A".repeat(600000) + "TAILEND");
              } else stream.write("hello");
              stream.stderr.write("warning");
              stream.exit(3);
              stream.end();
            })
            .on("pty", (accept) => accept())
            .on("shell", (accept) => {
              const stream = accept();
              stream.on("data", (b: Buffer) => stream.write(b));
            });
        }),
      );
  },
);
await new Promise<void>((r) => ssh.listen(0, "127.0.0.1", r));
afterAll(() => {
  reset();
  ssh.close();
  store.db.close();
  rmSync(dir, { recursive: true });
});
test("pinned SSH exec and terminal", async () => {
  await store.saveKey({ id: "test", password: "demo" });
  const addr = ssh.address();
  if (!addr || typeof addr === "string") throw Error();
  const h = store.host.parse({
    id: "local",
    address: "127.0.0.1",
    port: addr.port,
    username: "test",
    credential: "test",
    fingerprint: "SHA256:" + "a".repeat(43),
  });
  await expect(
    connect("", h, (fp) => {
      h.fingerprint = fp;
    }),
  ).rejects.toThrow();
  await expect(
    connect("", { ...h, fingerprint: "SHA256:" + "a".repeat(43) }),
  ).rejects.toThrow();
  store.put("host", h);
  expect(store.allowed()).toHaveLength(1);
  const a = { ...h, id: "a", jump: "b" },
    b = { ...h, id: "b", jump: "a" };
  store.put("host", a);
  store.put("host", b);
  await Promise.all([
    expect(connect("", a)).rejects.toThrow("循环"),
    expect(connect("", b)).rejects.toThrow("循环"),
  ]);
  store.remove("host", "a");
  store.remove("host", "b");
  const concurrent = await Promise.allSettled(
    Array.from({ length: 33 }, () =>
      start("concurrent", "local", "exec", "demo", 3000),
    ),
  );
  expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(32);
  expect(concurrent[32]).toMatchObject({
    status: "rejected",
    reason: new Error("会话数量已达上限"),
  });
  expect(
    await start("concurrent", "local", "exec", "demo", 3000),
  ).toMatchObject({
    stdout: "hello",
  });
  const r = await start("", "local", "exec", "demo", 1500);
  expect(r).toMatchObject({ stdout: "hello", stderr: "warning", exitCode: 3 });
  expect(await start("", "local", "exec", "wait", 100)).toMatchObject({
    state: "timed_out",
  });
  const id = (await start("", "local", "session", "", 0)).id;
  const s = sessions.get(id)!;
  const other = { ...h, id: "other" };
  store.put("host", other);
  const second = await start("", "other", "session", "", 0);
  store.put("host", { ...other, jump: "gateway" });
  reset(new Set(["gateway"]));
  expect(sessions.has(second.id)).toBe(false);
  expect(sessions.has(id)).toBe(true);
  store.remove("host", "other");
  s.ch.write("echo");
  await Bun.sleep(150);
  expect(read(s).stdout).toBe("echo");
  expect((await (await import("../server/ssh")).snapshot(s)).screen).toContain(
    "echo",
  );
  const { invoke, mcp } = await import("../server/tools");
  const actor = "mcp";
  const handler = mcp(actor, "http://localhost");
  async function call(name: string, args: unknown) {
    const response = await handler.fetch(
      new Request("http://localhost/mcp/test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    const body = await response.text();
    const data =
      body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? body;
    const parsed = JSON.parse(data) as {
      result: {
        content: { type: string; text: string }[];
        structuredContent: Record<string, unknown>;
        isError?: boolean;
      };
    };
    return parsed.result;
  }
  const deviceList = await call("list_hosts", {});
  expect(deviceList.structuredContent.hosts).toMatchObject([{ id: "local" }]);
  expect(deviceList.content[0]!.text).not.toContain("local");
  const result = await call("exec_command", { host: "local", command: "demo" });
  expect(result.structuredContent).toMatchObject({
    stdout: "hello",
    stderr: "warning",
    exitCode: 3,
  });
  expect(result.content).toEqual([{ type: "text", text: "命令退出码 3。" }]);
  const batch = await call("exec_batch", {
    hosts: ["local"],
    commands: ["one", "two"],
  });
  expect(batch.structuredContent.results).toHaveLength(2);
  expect(batch.content[0]!.text).not.toContain("hello");
  expect((await call("get_host", { host: "missing" })).isError).toBe(true);
  const { reapIdle, waitFor } = await import("../server/ssh");
  // 显式小 limit 验证分页语义；默认 limit 已放宽到 16384
  const long = await start("", "local", "exec", "long", 1500, undefined, 4096);
  expect(long).toMatchObject({ hasMore: true, cursor: 4095, stderrCursor: 7 });
  expect(
    await invoke("read_output", { id: long.id, cursor: 4095, stderrCursor: 7 }),
  ).toMatchObject({ stdout: "🌍end", stderr: "", hasMore: false });
  // 默认 limit 下同一输出一次读完
  const longFull = await start("", "local", "exec", "long", 1500);
  expect(longFull).toMatchObject({ hasMore: false });
  if (!("stdout" in longFull)) throw Error("exec 应返回 stdout");
  expect(longFull.stdout).toContain("end");
  // 超过保留窗口：游标从 0 读应 truncated，且分页读尾部与总量一致
  const overflow = await start("", "local", "exec", "overflow", 5000);
  expect(overflow).toMatchObject({ truncated: true, hasMore: true });
  const tailRead = await invoke("read_output", {
    id: overflow.id,
    cursor: 600000,
    stderrCursor: 7,
  });
  expect(tailRead).toMatchObject({ stdout: "TAILEND", hasMore: false });
  expect(
    await invoke("exec_batch", { hosts: ["local"], commands: ["one", "two"] }),
  ).toMatchObject([
    { index: 0, exitCode: 3 },
    { index: 1, exitCode: 3 },
  ]);
  expect(
    await invoke("exec_batch", {
      hosts: ["local"],
      commands: ["one", "two"],
      stopOnError: true,
    }),
  ).toHaveLength(1);
  await expect(
    invoke("exec_batch", {
      hosts: ["local"],
      command: "one",
      commands: ["two"],
    }),
  ).rejects.toThrow();
  expect(
    await invoke("write_session", {
      id,
      data: "ready",
      match: "ready",
      waitMs: 1000,
    }),
  ).toMatchObject({ reason: "matched", stdout: "ready" });
  expect(
    await invoke("read_session", { id, match: "ready", cursor: 9, waitMs: 10 }),
  ).toMatchObject({ reason: "timeout", stdout: "" });
  const controller = new AbortController();
  const pending = waitFor(s, 1000, controller.signal, "missing");
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(s.changed.size).toBe(0);
  const job = await start("", "local", "job", "demo", 1500);
  // 已结束的 job 立即离开内存，状态与日志走落盘记录
  for (let i = 0; i < 40 && sessions.has(job.id); i++) await Bun.sleep(50);
  expect(sessions.has(job.id)).toBe(false);
  expect(await invoke("get_job", { id: job.id, waitMs: 1000 })).toMatchObject({
    state: "failed",
    exitCode: 3,
  });
  const jobLog = await invoke("read_job_log", { id: job.id });
  expect(jobLog).toMatchObject({ stdout: "hello", exitCode: 3 });
  // 已结束的任务 stop_job 明确拒绝，不谎报已停止
  await expect(invoke("stop_job", { id: job.id })).rejects.toThrow("无法停止");
  await expect(invoke("stop_job", { id: "0".repeat(64) })).rejects.toThrow(
    "任务不存在",
  );
  // 跳板已停用时拒绝建连
  store.put("host", { ...h, id: "other", enabled: false });
  store.put("host", { ...h, id: "via", jump: "other" });
  await expect(
    connect(
      actor,
      store.hosts().find((x) => x.id === "via")!,
    ),
  ).rejects.toThrow("跳板不可用");
  const client = await connect("", h);
  reapIdle(Date.now() + 2000000);
  expect(await connect("", h)).toBe(client);
  const closing = new Promise((r) => s.ch.once("close", r));
  s.ch.close();
  await closing;
  reapIdle(Date.now() + 2000000);
  expect(await connect("", h)).not.toBe(client);
  if (process.env.SFTP_SERVER) {
    const { files, get, write } = await import("../server/ssh");
    const f = await files("", "local");
    try {
      const invalid = Buffer.from([0x61, 0xff]);
      await write(f, "invalid", invalid);
      await expect(
        invoke("edit_file", {
          host: "local",
          path: "invalid",
          search: "a",
          replacement: "b",
          apply: true,
          version: store.hash(invalid),
        }),
      ).rejects.toThrow();
      expect(await get(f, "invalid")).toEqual(invalid);
      const copy = {
        host: "local",
        toHost: "local",
        path: "invalid",
        to: "copy",
      };
      await expect(
        invoke("transfer_file", { ...copy, path: "missing" }),
      ).rejects.toThrow();
      expect(readdirSync(dir).filter((x) => x.startsWith("copy"))).toEqual([]);
      const big = randomBytes(1024 * 1024);
      writeFileSync(dir + "/big", big);
      const abort = new AbortController();
      const interrupted = invoke(
        "transfer_file",
        { ...copy, path: "big" },
        abort.signal,
      );
      for (
        let i = 0;
        i < 100 && !readdirSync(dir).some((x) => x.startsWith("copy.momo-"));
        i++
      )
        await Bun.sleep(1);
      abort.abort();
      await expect(interrupted).rejects.toThrow();
      expect(readdirSync(dir).filter((x) => x.startsWith("copy"))).toEqual([]);
      await invoke("transfer_file", { ...copy, path: "big", to: "complete" });
      expect(store.hash(await get(f, "complete"))).toBe(store.hash(big));
      await invoke("transfer_file", copy);
      expect(await get(f, "copy")).toEqual(invalid);
      await expect(invoke("transfer_file", copy)).rejects.toThrow("已存在");
      expect(readdirSync(dir).filter((x) => x.startsWith("copy"))).toEqual([
        "copy",
      ]);
      const { chunk, range } = await import("../server/transfer");
      const p = { path: "large", host: "local", offset: 0, data: "YWJj" };
      const first = await chunk(f, "", p);
      await chunk(f, "", { ...p, offset: 3, id: first.id, finish: true });
      expect((await range(f, "large", 1, 4)).data).toBe(
        Buffer.from("bcab").toString("base64"),
      );
      expect(
        await invoke("read_file", {
          host: "local",
          path: "large",
          offset: 1,
          limit: 3,
        }),
      ).toEqual(
        expect.objectContaining({ data: "bca", offset: 4, version: undefined }),
      );
      writeFileSync(dir + "/huge", Buffer.alloc(10 * 1024 * 1024, 97));
      const partial = await invoke("read_file", {
        host: "local",
        path: "huge",
        offset: 9000000,
        limit: 8,
      });
      expect(partial).toMatchObject({ data: "aaaaaaaa", offset: 9000008 });
      expect((await range(f, "huge", 0, 1048576)).offset).toBe(1048576);
      writeFileSync(dir + "/text", "ab中🌍");
      const file = await call("read_file", { host: "local", path: "text" });
      expect(file.structuredContent.data).toBe("ab中🌍");
      expect(file.content[0]!.text).not.toContain("ab中🌍");
      expect(
        await invoke("read_file", { host: "local", path: "text", limit: 4 }),
      ).toMatchObject({ offset: 2, data: "ab" });
      expect(
        await invoke("read_file", { host: "local", path: "text", offset: 2 }),
      ).toMatchObject({ offset: 9, data: "中🌍" });
      expect(
        await invoke("read_file", { host: "local", path: "text" }),
      ).toMatchObject({ version: store.hash("ab中🌍") });
      // stat_file 经 MCP 返回普通对象而非 ssh2 Stats 实例
      const stat = await call("stat_file", { host: "local", path: "text" });
      expect(stat.isError).toBeUndefined();
      expect(stat.structuredContent).toMatchObject({
        isFile: true,
        size: 9,
      });
      const v = await write(f, "test", Buffer.from("original"));
      expect((await get(f, "test")).toString()).toBe("original");
      const w = await write(f, "test", Buffer.from("updated"), v.version);
      expect((await get(f, w.backup!)).toString()).toBe("original");
      await expect(
        write(f, "test", Buffer.from("bad"), v.version),
      ).rejects.toThrow("冲突");
      // 无 version 只新建，已有文件拒绝覆盖
      await expect(write(f, "test", Buffer.from("x"))).rejects.toThrow(
        "文件已存在",
      );
      expect((await get(f, "test")).toString()).toBe("updated");
      // SFTP 子系统复用：经 invoke 的多次文件操作不再新建子系统
      const before = sftpCount;
      await invoke("stat_file", { host: "local", path: "test" });
      await invoke("stat_file", { host: "local", path: "test" });
      expect(sftpCount).toBe(before);
    } finally {
      f.end();
    }
  }
}, 15000);
