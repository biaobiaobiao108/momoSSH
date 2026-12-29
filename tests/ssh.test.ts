import { spawn } from "node:child_process";
import { test, expect, afterAll } from "bun:test";
import { Server, utils } from "ssh2";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
const dir = mkdtempSync("/tmp/momo-");
process.env.DATA_DIR = dir;
process.env.KEY_FILE = dir + "/key";
writeFileSync(process.env.KEY_FILE, randomBytes(32).toString("hex"));
const store = await import("../server/store");
const { connect, start, reset, sessions, read } = await import("../server/ssh");
let sftpCount = 0;
const ptyExecs: string[] = [];
const decodedCommands: string[] = [];
const stdinCommands: string[] = [];
const rawWrappedCommands: string[] = [];
let pwshAvailable = true;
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
          let chPty = false;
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
              if (
                info.command.startsWith("pwsh ") ||
                info.command.startsWith("powershell ")
              ) {
                const stream = accept();
                if (chPty) ptyExecs.push(info.command);
                const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(
                  info.command,
                );
                if (encoded) {
                  rawWrappedCommands.push(info.command);
                  const outerScript = Buffer.from(
                    encoded[1]!,
                    "base64",
                  ).toString("utf16le");
                  const innerEncoded =
                    /-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(outerScript);
                  decodedCommands.push(
                    innerEncoded
                      ? Buffer.from(innerEncoded[1]!, "base64").toString(
                          "utf16le",
                        )
                      : outerScript,
                  );
                  const chunks: Buffer[] = [];
                  stream.on("data", (b: Buffer) => chunks.push(b));
                  stream.on("end", () => {
                    stdinCommands.push(Buffer.concat(chunks).toString("utf8"));
                    stream.write("PSOUT");
                    stream.exit(0);
                    stream.end();
                  });
                  return;
                }
                if (info.command.includes("-Command exit")) {
                  const missingPwsh =
                    !pwshAvailable && info.command.startsWith("pwsh ");
                  setTimeout(() => {
                    stream.exit(missingPwsh ? 1 : 0);
                    stream.end();
                  }, 10);
                  return;
                }
                if (!pwshAvailable && info.command.startsWith("pwsh ")) {
                  stream.exit(1);
                  stream.end();
                  return;
                }
                stream.write("PS>\r\n");
                stream.on("data", (b: Buffer) => stream.write(b));
                stream.on("end", () => {
                  stream.exit(0);
                  stream.end();
                });
                return;
              }
              const stream = accept();
              if (chPty) ptyExecs.push(info.command);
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
            .on("pty", (accept) => {
              chPty = true;
              accept();
            })
            .on("shell", (accept) => {
              const stream = accept();
              stream.on("data", (b: Buffer) => {
                stream.write(b);
                if (b.toString().startsWith("sh -c 'sleep 0.05; exit 7'")) {
                  const child = spawn("/bin/sh", ["-c", b.toString().trim()]);
                  child.stdout.on("data", (data: Buffer) => {
                    stream.write(data.subarray(0, 8));
                    setTimeout(() => stream.write(data.subarray(8)), 15);
                  });
                }
              });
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
  // Windows 设备交互会话优先 pwsh：探测通过后以 PTY exec 开 pwsh -NoLogo
  ptyExecs.length = 0;
  pwshAvailable = true;
  store.put("host", { ...h, id: "winpc", os: "Windows" });
  const winId = (await start("", "winpc", "session", "", 0)).id;
  expect(ptyExecs).toEqual(["chcp 65001 >nul && pwsh -NoLogo"]);
  sessions.get(winId)!.ch.destroy();
  // pwsh 不可用时回退 powershell
  ptyExecs.length = 0;
  pwshAvailable = false;
  reset(new Set(["winpc"]));
  const winId2 = (await start("", "winpc", "session", "", 0)).id;
  expect(ptyExecs).toEqual(["chcp 65001 >nul && powershell -NoLogo"]);
  sessions.get(winId2)!.ch.destroy();
  store.remove("host", "winpc");
  pwshAvailable = true;
  // exec 路径同样走 pwsh 并以 EncodedCommand 包装，解码后与原命令一致
  store.put("host", { ...h, id: "winpc", os: "Windows 11 & WSL" });
  decodedCommands.length = 0;
  stdinCommands.length = 0;
  const winExec = await start("", "winpc", "exec", "Write-Output 你好", 5000);
  expect(winExec).toMatchObject({ stdout: "PSOUT", exitCode: 0 });
  expect(decodedCommands).toHaveLength(1);
  expect(stdinCommands).toEqual(["Write-Output 你好"]);
  expect(rawWrappedCommands[0]!).not.toContain("Write-Output");
  expect(rawWrappedCommands[0]!.length).toBeLessThan(8192);
  expect(decodedCommands[0]).toContain("$LASTEXITCODE");
  expect(rawWrappedCommands).toHaveLength(1);
  expect(rawWrappedCommands[0]).toStartWith(
    "pwsh -NoLogo -NonInteractive -EncodedCommand ",
  );
  expect(rawWrappedCommands[0]).not.toContain("-OutputEncoding UTF8");
  const inner = decodedCommands[0]!;
  expect(inner).toContain("[scriptblock]::Create");
  expect(inner).toContain("ConciseView");
  // 错误与 Write-Host 经父层临时文件回放；命令不进管道吞 stdout
  expect(inner).not.toContain("2>&1");
  expect(inner).toContain("2>$ef");
  expect(inner).toContain("6>$hf");
  expect(inner).toContain("$env:ME");
  expect(inner.indexOf("$ok=$?")).toBeLessThan(
    inner.indexOf("$rc=$LASTEXITCODE"),
  );
  expect(inner.indexOf("$rc=$LASTEXITCODE")).toBeLessThan(
    inner.indexOf("-not $ok"),
  );
  // 非零原生码优先；原生 0 不得盖过已置假的 $ok（后续 Write-Error 须归一 1）
  expect(inner).toContain("$rc -ne 0");
  expect(inner.indexOf("$rc -ne 0")).toBeLessThan(inner.indexOf("-not $ok"));
  expect(inner.lastIndexOf("exit $rc")).toBeGreaterThan(
    inner.indexOf("-not $ok"),
  );
  const outer = Buffer.from(
    /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(rawWrappedCommands[0]!)![1]!,
    "base64",
  ).toString("utf16le");
  expect(outer).toContain("Start-Process pwsh");
  expect(outer).toContain("$env:ME=");
  expect(outer).toContain("$ProgressPreference='SilentlyContinue'");
  expect(outer).toContain("#< CLIXML");
  expect(outer.indexOf("Start-Process")).toBeLessThan(
    outer.indexOf("exit ([int]$p.ExitCode)"),
  );
  // pwsh 不可用时 exec 回退 powershell 同样包装
  pwshAvailable = false;
  decodedCommands.length = 0;
  // 缓存按连接 5 分钟：换新连接以绕过缓存（reset 后重新连接才会重新探测）
  reset(new Set(["winpc"]));
  const winExec2 = await start("", "winpc", "exec", "Get-Date", 5000);
  expect(winExec2).toMatchObject({ stdout: "PSOUT" });
  expect(decodedCommands).toHaveLength(1);
  expect(stdinCommands).toContain("Get-Date");
  pwshAvailable = true;
  store.remove("host", "winpc");
  const { invoke, mcp } = await import("../server/tools");
  const actor = "mcp";
  const handler = mcp();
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
  expect(
    await invoke("write_session", {
      id,
      data: "sleep 0.05; exit 7",
      completion: true,
      waitMs: 1000,
    }),
  ).toMatchObject({ reason: "completed", commandExitCode: 7 });
  expect(
    await invoke("write_session", {
      id,
      data: "missing",
      completion: true,
      waitMs: 30,
    }),
  ).toMatchObject({ reason: "timeout", commandExitCode: null });
  expect(await invoke("test_connection", { host: "local" })).toMatchObject({
    reused: true,
    verification: "pool",
  });
  for (const [mode, stdout] of [
    ["summary", ""],
    ["tail", "lo"],
    ["head_tail", "ho"],
  ]) {
    const clipped = (
      await call("exec_command", {
        host: "local",
        command: "demo",
        limit: 2,
        mode,
      })
    ).structuredContent;
    expect(clipped).toMatchObject({
      stdout,
      hasMore: true,
      truncated: false,
      total: 5,
    });
    expect(
      (await call("read_output", { id: clipped.id })).structuredContent.stdout,
    ).toBe("hello");
  }
  expect(
    await invoke("read_session", { id, until: "closed", waitMs: 5 }),
  ).toMatchObject({ reason: "timeout" });
  expect(
    await invoke("read_session", { id, until: "output", waitMs: 5 }),
  ).toMatchObject({ reason: "output" });
  const controller = new AbortController();
  const pending = waitFor(s, 1000, controller.signal, "never emitted");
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
      const host = "local";
      mkdirSync(dir + "/configs");
      const paths = ["configs/a", "configs/b", "configs/c"];
      const original = "one=1\ntwo=2\n";
      for (const path of [...paths, "configs/.hidden"])
        writeFileSync(dir + "/" + path, original);
      const edits = [
        { search: "one=1", replacement: "one=3" },
        { search: "two=2", replacement: "two=4" },
      ];
      const items = paths.map((path) => ({
        path,
        version: store.hash(original),
        edits,
      }));
      const firstPage = (
        await call("list_directory", { host, path: "configs", limit: 2 })
      ).structuredContent;
      expect(firstPage).toMatchObject({
        hasMore: true,
        cursor: 2,
        entries: [{ filename: ".hidden" }, { filename: "a" }],
      });
      expect(
        (
          await call("search_files", {
            host,
            path: "configs",
            name: "b",
            type: "file",
          })
        ).structuredContent.entries,
      ).toMatchObject([{ path: "configs/b" }]);
      const query = { host, path: "configs", query: "=", limit: 1 };
      const found = (await call("search_content", query)).structuredContent;
      expect(found).toMatchObject({
        entries: [{ path: "configs/a", line: 1 }],
        hasMore: true,
      });
      expect(
        (
          await call("search_content", {
            ...query,
            cursor: found.cursor,
            lineCursor: found.lineCursor,
          })
        ).structuredContent.entries,
      ).toMatchObject([{ path: "configs/a", line: 2 }]);
      expect(
        (
          await call("read_files", {
            host,
            files: paths.map((path) => ({ path })),
          })
        ).structuredContent.results,
      ).toMatchObject(
        paths.map((path) => ({
          path,
          data: original,
          version: store.hash(original),
        })),
      );
      expect(
        (await call("edit_files", { host, files: items })).structuredContent
          .results,
      ).toMatchObject(
        paths.map((path) => ({
          path,
          applied: false,
          diff: { before: "1\ntwo=2", after: "3\ntwo=4" },
        })),
      );
      // 默认预览不带正文且 applied=false，摘要文案不得误报已保存
      const noPreviewResult = await call("edit_file", {
        host,
        path: paths[0]!,
        version: store.hash(original),
        edits,
      });
      const noPreview = noPreviewResult.structuredContent;
      expect(noPreview).not.toHaveProperty("preview");
      expect(noPreview.applied).toBe(false);
      expect(noPreviewResult.content[0]!.text).toBe(
        "已生成编辑预览，文件未修改。",
      );
      const noDiff = noPreview.diff as { after: string };
      expect(noDiff.after).toBe("3\ntwo=4");
      const withPreviewResult = await call("edit_file", {
        host,
        path: paths[0]!,
        version: store.hash(original),
        edits,
        fullPreview: true,
      });
      const withPreview = withPreviewResult.structuredContent;
      expect(withPreview.preview).toBe("one=3\ntwo=4\n");
      expect(withPreview.applied).toBe(false);
      expect(withPreviewResult.content[0]!.text).toBe(
        "已生成编辑预览，文件未修改。",
      );
      // SFTP 状态码分类：不存在文件归 NOT_FOUND，权限错误归 PERMISSION_DENIED
      const { sftpErrorCode, errorCode } = await import("../server/tools");
      // 连接层错误按结构化字段分类：网络码、ssh2 level、指纹标记
      expect(
        errorCode(
          Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        ),
      ).toBe("CONNECTION_LOST");
      expect(
        errorCode(
          Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }),
        ),
      ).toBe("TIMEOUT");
      expect(
        errorCode(
          Object.assign(
            new Error("All configured authentication methods failed"),
            { level: "client-authentication" },
          ),
        ),
      ).toBe("AUTH_FAILED");
      expect(
        errorCode(Object.assign(new Error(""), { level: "client-timeout" })),
      ).toBe("TIMEOUT");
      expect(
        errorCode(
          Object.assign(new Error("Host denied (verification failed)"), {
            momoHostKeyMismatch: true,
          }),
        ),
      ).toBe("HOST_KEY_MISMATCH");
      expect(
        errorCode(
          Object.assign(new Error("SSH closed"), {
            momoCode: "CONNECTION_LOST",
          }),
        ),
      ).toBe("CONNECTION_LOST");
      // write_file 的 base64 严格校验：非法字符与错误 padding 拒绝、合法解码写入
      const badB64 = await call("write_file", {
        host,
        path: "configs/bad-b64.txt",
        data: "not*base64!!",
        base64: true,
      });
      expect(badB64.isError).toBe(true);
      const badPad = await call("write_file", {
        host,
        path: "configs/bad-pad.txt",
        data: "aGVsbG8",
        base64: true,
      });
      expect(badPad.isError).toBe(true);
      const okB64 = await call("write_file", {
        host,
        path: "configs/ok-b64.txt",
        data: Buffer.from("你好").toString("base64"),
        base64: true,
      });
      expect(okB64.isError).toBeUndefined();

      expect(
        sftpErrorCode(Object.assign(new Error("No such file"), { code: 2 })),
      ).toBe("NOT_FOUND");
      expect(
        sftpErrorCode(
          Object.assign(new Error("Permission denied"), { code: 3 }),
        ),
      ).toBe("PERMISSION_DENIED");
      expect(
        sftpErrorCode(Object.assign(new Error("Connection lost"), { code: 7 })),
      ).toBe("CONNECTION_LOST");
      expect(
        sftpErrorCode(Object.assign(new Error("No connection"), { code: 6 })),
      ).toBe("CONNECTION_LOST");
      expect(sftpErrorCode(new Error("Connection lost"))).toBe(
        "CONNECTION_LOST",
      );
      expect(
        sftpErrorCode(Object.assign(new Error("Bad message"), { code: 5 })),
      ).toBe("INVALID_ARGUMENT");
      expect(sftpErrorCode(new Error("No such file or directory"))).toBe(
        "NOT_FOUND",
      );
      expect(
        sftpErrorCode(Object.assign(new Error("EOF"), { code: 1 })),
      ).toBeUndefined();
      const missing = await call("read_files", {
        host,
        files: [{ path: "configs/no-such-file" }],
      });
      expect(missing.structuredContent.results).toMatchObject([
        { ok: false, code: "NOT_FOUND" },
      ]);
      expect(missing.isError).toBeUndefined();
      // Web 目录分页对象形态与续页游标
      const webRaw = await invoke("list_directory", {
        host,
        path: "configs",
        limit: 2,
      });
      const webPage = webRaw as {
        entries: unknown[];
        total: number;
        cursor?: number;
        hasMore: boolean;
      };
      expect(webPage.entries).toHaveLength(2);
      expect(webPage.hasMore).toBe(true);
      expect(webPage.cursor).toBe(2);
      const webNextRaw = await invoke("list_directory", {
        host,
        path: "configs",
        limit: 2,
        cursor: webPage.cursor,
      });
      const webNext = webNextRaw as {
        entries: unknown[];
        hasMore: boolean;
      };
      expect(webNext.entries.length).toBeGreaterThan(0);
      expect((await get(f, paths[0]!)).toString()).toBe(original);
      const applied = (
        await call("edit_files", {
          host,
          files: [
            ...items,
            { ...items[0], path: "configs/.hidden", version: "0".repeat(64) },
          ],
          apply: true,
        })
      ).structuredContent;
      expect(applied.results).toMatchObject([
        ...paths.map((path) => ({
          path,
          ok: true,
          applied: true,
          version: store.hash("one=3\ntwo=4\n"),
        })),
        { ok: false, code: "VERSION_CONFLICT" },
      ]);
      expect(
        (
          await call("search_content", {
            host,
            path: "configs",
            query: "^one=[13]$",
            regex: true,
          })
        ).structuredContent.entries,
      ).toHaveLength(3);
      expect(
        (await call("search_content", { host, path: "configs", query: "one=" }))
          .structuredContent.entries,
      ).toHaveLength(3);
      const rows = store.db
        .query("select detail from audit where requestId=?")
        .all(String(applied.requestId));
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).toContain("backupHash");
      expect(JSON.stringify(rows)).not.toContain("one=3");
      const saved = (
        applied.results as { backup: string; version: string }[]
      )[0]!;
      expect(
        await invoke("restore_file", {
          host,
          path: paths[0],
          backup: saved.backup,
          version: saved.version,
        }),
      ).toMatchObject({ version: store.hash(original) });
      const race = await Promise.all([
        call("edit_file", { host, ...items[0], apply: true }),
        call("edit_file", {
          host,
          ...items[0],
          path: "./configs/a",
          apply: true,
        }),
      ]);
      expect(race.filter((r) => r.isError)).toHaveLength(1);
      expect(
        race.find((r) => r.isError)?.structuredContent.error,
      ).toMatchObject({ code: "VERSION_CONFLICT" });
      store.db.run(
        "create trigger fail_audit before insert on audit begin select raise(abort,'test'); end",
      );
      try {
        await expect(
          invoke("write_file", { host, path: "blocked", data: "x" }),
        ).rejects.toThrow("审计写入失败");
      } finally {
        store.db.run("drop trigger fail_audit");
      }
      expect(readdirSync(dir)).not.toContain("blocked");
      const { reapUploads } = await import("../server/transfer");
      await invoke("upload_chunk", {
        host,
        path: "stale",
        offset: 0,
        data: "YQ==",
      });
      await reapUploads(Infinity);
      expect(readdirSync(dir).some((n) => n.startsWith("stale"))).toBe(false);
      // 普通用户文件恰好符合旧命名（.momo-<64hex> 结尾）且过期：绝不能被清理
      const { utimesSync } = await import("node:fs");
      const past = new Date(Date.now() - 20 * 60000);
      const userFile = "keep.momo-" + "e".repeat(64);
      writeFileSync(dir + "/" + userFile, "user-data");
      utimesSync(dir + "/" + userFile, past, past);
      // 专用目录内的过期孤儿才在新上传首块时回收
      mkdirSync(dir + "/.momo-tmp", { recursive: true });
      const orphan = "f".repeat(64);
      writeFileSync(dir + "/.momo-tmp/" + orphan, "junk");
      utimesSync(dir + "/.momo-tmp/" + orphan, past, past);
      await invoke("upload_chunk", {
        host,
        path: "after-orphan",
        offset: 0,
        data: "YQ==",
      });
      expect(readdirSync(dir)).toContain(userFile);
      expect(readFileSync(dir + "/" + userFile, "utf8")).toBe("user-data");
      expect(readdirSync(dir + "/.momo-tmp")).not.toContain(orphan);
      // 已有专用目录权限被放宽时，ensureTmpDir 在下一次上传时修正为 0700
      const { chmodSync: chmodDir } = await import("node:fs");
      chmodDir(dir + "/.momo-tmp", 0o755);
      expect(
        (await import("node:fs")).statSync(dir + "/.momo-tmp").mode & 0o777,
      ).toBe(0o755);
      await invoke("upload_chunk", {
        host,
        path: "after-chmod",
        offset: 0,
        data: "YQ==",
      });
      expect(
        (await import("node:fs")).statSync(dir + "/.momo-tmp").mode & 0o777,
      ).toBe(0o700);
      await expect(
        invoke("edit_file", {
          host,
          path: "configs/a",
          version: store.hash("one=3\ntwo=4\n"),
          edits: [{ search: "=", replacement: "-" }],
          apply: true,
        }),
      ).rejects.toThrow("匹配数量");
      expect((await get(f, "configs/a")).toString()).toBe("one=3\ntwo=4\n");
      expect(
        (
          await call("search_content", {
            host,
            path: "configs",
            query: "[",
            regex: true,
          })
        ).structuredContent.error,
      ).toMatchObject({ code: "INVALID_ARGUMENT" });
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
      // 完成幂等：重复 finish 与其后的 cancel 均返回原结果，不误报失败
      const again = await chunk(f, "", {
        ...p,
        offset: 6,
        id: first.id,
        finish: true,
      });
      expect(again).toMatchObject({
        id: first.id,
        offset: 6,
        alreadyCompleted: true,
      });
      const cancelDone = await chunk(f, "", {
        ...p,
        offset: 6,
        id: first.id,
        cancel: true,
      });
      expect(cancelDone).toMatchObject({ alreadyCompleted: true });
      // 单 actor 并发上限：建满后新上传拒绝，清理后恢复
      const many: string[] = [];
      for (let i = 0; i < 32; i++)
        many.push(
          (
            await chunk(f, "quota-actor", {
              path: "q" + i,
              host: "local",
              offset: 0,
              data: "YQ==",
            })
          ).id,
        );
      await expect(
        chunk(f, "quota-actor", {
          path: "q33",
          host: "local",
          offset: 0,
          data: "YQ==",
        }),
      ).rejects.toThrow("单个操作者上传会话已达上限");
      for (const [i, id] of many.entries())
        await chunk(f, "quota-actor", {
          path: "q" + i,
          host: "local",
          offset: 1,
          id,
          data: "",
          cancel: true,
        });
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
      expect(
        (
          await call("read_files", {
            host,
            files: [{ path: "huge", limit: 500000 }, { path: "text" }],
          })
        ).structuredContent.results,
      ).toMatchObject([
        { offset: 262144, budgetLimited: true },
        { code: "LIMIT_EXCEEDED", ok: false },
      ]);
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
      // offset 落在多字节字符中间：回探至边界并以真实下一 offset 续读
      expect(
        await invoke("read_file", { host: "local", path: "text", offset: 3 }),
      ).toMatchObject({ offset: 9, data: "中🌍" });
      expect(
        await invoke("read_file", { host: "local", path: "text", offset: 6 }),
      ).toMatchObject({ offset: 9, data: "🌍" });
      // 分页拼接与整文件一致（limit 4 逐页推进，4 字节字符不丢字）
      let joined = "",
        cursor = 0;
      for (;;) {
        const page1 = (await invoke("read_file", {
          host: "local",
          path: "text",
          offset: cursor,
          limit: 4,
        })) as { data: string; offset: number; size: number };
        joined += page1.data;
        cursor = page1.offset;
        if (cursor >= page1.size) break;
      }
      expect(joined).toBe("ab中🌍");
      // limit 不足一个完整字符时明确报错（offset 已在边界上）
      await expect(
        invoke("read_file", {
          host: "local",
          path: "text",
          offset: 5,
          limit: 2,
        }),
      ).rejects.toThrow("请增大 limit 或使用 base64");
      expect(joined).toBe("ab中🌍");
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
      // 不可读条目容错：无权限子目录与无权限文件跳过计 skipped，不整体失败
      mkdirSync(dir + "/configs/lockeddir", { recursive: true });
      writeFileSync(dir + "/configs/lockeddir/secret", "one=hidden\n");
      writeFileSync(dir + "/configs/noperm", "one=hidden\n");
      const { chmodSync } = await import("node:fs");
      chmodSync(dir + "/configs/lockeddir", 0o000);
      chmodSync(dir + "/configs/noperm", 0o000);
      try {
        const found = await invoke("search_content", {
          host: "local",
          path: "configs",
          query: "one=3",
          limit: 50,
        });
        const page = found as {
          entries: unknown[];
          skipped: number;
        };
        expect(page.entries.length).toBeGreaterThan(0);
        expect(page.skipped).toBeGreaterThan(0);
        const files = await invoke("search_files", {
          host: "local",
          path: "configs",
          name: "a",
          limit: 50,
        });
        const filesPage = files as { entries: unknown[]; skipped: number };
        expect(filesPage.entries.length).toBeGreaterThan(0);
        expect(filesPage.skipped).toBeGreaterThan(0);
        // 根目录整体不可读时仍报错，不静默返回空
        await expect(
          invoke("search_files", {
            host: "local",
            path: "configs/lockeddir",
            limit: 50,
          }),
        ).rejects.toThrow();
      } finally {
        chmodSync(dir + "/configs/lockeddir", 0o755);
        chmodSync(dir + "/configs/noperm", 0o644);
      }
      // 任务保留上限：插入超限行后 pruneJobs 从最旧淘汰
      const { pruneJobs } = await import("../server/ssh");
      const ins = store.db.prepare(
        "insert into jobs(id,actor,t,v) values(?,?,?,?)",
      );
      ins.run("a".repeat(64), "", 1, "{}");
      ins.run("b".repeat(64), "", 2, "x".repeat(100));
      pruneJobs();
      const kept = store.db.prepare("select id from jobs").all() as {
        id: string;
      }[];
      // 旧测试行仍在集合内（总数未超 200），此调用只验证不抛且幂等；
      // 超限淘汰由下方灌入 205 行验证
      expect(kept.length).toBeGreaterThan(0);
      for (let i = 0; i < 205; i++)
        ins.run(String(i).padStart(64, "0"), "", 1000 + i, "{}");
      pruneJobs();
      const after = store.db
        .prepare("select count(*) as n from jobs")
        .get() as { n: number };
      expect(after.n).toBeLessThanOrEqual(200);
      // 历史 unknown 任务（无 reason 落盘）：recover 补 server_restarted 且不伪造退出码
      const { recover } = await import("../server/ssh");
      const histId = "f".repeat(64);
      ins.run(
        histId,
        "",
        Date.now(),
        JSON.stringify({
          id: histId,
          host: "local",
          state: "unknown",
          exitCode: null,
          kind: "job",
          cursor: 0,
          stderrCursor: 0,
          stdout: "",
          stderr: "",
          tracked: false,
        }),
      );
      const hist = await recover("", histId);
      expect(hist).toMatchObject({
        state: "unknown",
        exitCode: null,
        reason: "server_restarted",
      });
    } finally {
      f.end();
    }
  }
}, 15000);
