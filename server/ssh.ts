import { Terminal } from "@xterm/headless";
import {
  Client,
  type ClientChannel,
  type SFTPWrapper,
  type ConnectConfig,
} from "ssh2";
import { createHash } from "node:crypto";
import { allowed, unlock, hosts, hash, token, db } from "./store";
const pool = new Map<string, Promise<Client>>();
const usage = new Map<Client, { key: string; active: number; last: number }>();
async function channel<T extends ClientChannel | SFTPWrapper>(
  client: Client,
  open: (done: (e: Error | null | undefined, v: T) => void) => void,
) {
  const entry = usage.get(client);
  if (!entry) throw Error("连接已关闭");
  entry.active++;
  const release = () => {
    entry.active--;
    entry.last = Date.now();
  };
  try {
    const ch = await cb<T>(open);
    if (usage.get(client) !== entry || !pool.has(entry.key)) {
      ch.end();
      throw Error("连接已关闭");
    }
    ch.once("close", release);
    return ch;
  } catch (e) {
    release();
    throw e;
  }
}
// 空闲连接保留 30 分钟：agent 回合间隔常以分钟计，冷重连在弱链路上要 1.4s 量级；
// keepaliveInterval 15s 维持 NAT 映射与对端存活检查，空闲连接不额外耗资源。
export function reapIdle(now = Date.now()) {
  for (const [client, u] of usage)
    if (!u.active && now - u.last >= 1800000) {
      usage.delete(client);
      pool.delete(u.key);
      client.end();
    }
}
export function reset(ids?: Set<string>) {
  if (ids) {
    for (const id of ids)
      for (const h of hosts()) if (h.jump === id) ids.add(h.id);
  }
  const matches = (k: string) => !ids || ids.has(k.slice(k.indexOf(":") + 1));
  for (const [k, pending] of sftpPending)
    if (matches(k)) {
      pending.entry.closed = true;
      sftpPending.delete(k);
    }
  for (const [k, p] of pool)
    if (matches(k)) {
      pool.delete(k);
      void p.then(
        (c) => {
          usage.delete(c);
          c.destroy();
        },
        () => {},
      );
    }
  for (const [k, e] of sftpPool)
    if (matches(k)) {
      sftpPool.delete(k);
      e.closed = true;
      try {
        e.wrapper.end();
      } catch {
        // 已关闭
      }
    }
  for (const s of sessions.values())
    if (!ids || ids.has(s.host)) {
      s.ch.destroy();
      s.screen?.dispose();
      sessions.delete(s.id);
    }
}
type Host = ReturnType<typeof hosts>[number];
export function cb<T>(
  fn: (done: (e: Error | null | undefined, v: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) =>
    fn((e, v) => (e ? reject(e) : resolve(v))),
  );
}
export function checkJumps(h: Host) {
  const seen = new Set([h.id]);
  while (h.jump) {
    if (seen.has(h.jump)) throw Error("跳板循环");
    seen.add(h.jump);
    const next = hosts().find((x) => x.id === h.jump);
    if (!next) throw Error("跳板不存在");
    h = next;
  }
}
export function pooled(actor: string, id: string) {
  return pool.has(actor + ":" + id);
}
export async function connect(
  actor: string,
  h: Host,
  probe?: (fp: string) => void,
  seen: string[] = [],
): Promise<Client> {
  if (!seen.length) checkJumps(h);
  if (seen.includes(h.id)) throw Error("跳板循环");
  const k = actor + ":" + h.id;
  const existing = pool.get(k);
  if (existing && !probe)
    return existing.then((c) => {
      const u = usage.get(c);
      if (u) u.last = Date.now();
      return c;
    });
  const p = (async () => {
    const auth = await unlock(h.credential);
    let sock: ConnectConfig["sock"];
    if (h.jump) {
      const jump = hosts().find((x) => x.enabled && x.id === h.jump);
      if (!jump) throw Error("跳板不可用");
      const c = await connect(actor, jump, undefined, [...seen, h.id]);
      sock = await channel<ClientChannel>(c, (done) =>
        c.forwardOut("127.0.0.1", 0, h.address, h.port, done),
      );
    }
    return new Promise<Client>((resolve, reject) => {
      const c = new Client();
      let hostKeyMismatch = false;
      const fail = (e: Error) => {
        if (hostKeyMismatch)
          (e as Error & { momoHostKeyMismatch?: boolean }).momoHostKeyMismatch =
            true;
        reject(e);
      };
      c.once("ready", () => resolve(c))
        .on("error", fail)
        .once("close", () => {
          usage.delete(c);
          if (pool.get(k) === p) pool.delete(k);
          const e = Error("SSH closed") as Error & {
            momoCode?: string;
            momoHostKeyMismatch?: boolean;
          };
          e.momoCode = "CONNECTION_LOST";
          if (hostKeyMismatch) e.momoHostKeyMismatch = true;
          reject(e);
        });
      c.connect({
        ...auth,
        host: h.address,
        port: h.port,
        username: h.username,
        sock,
        keepaliveInterval: 15000,
        readyTimeout: 12000,
        hostVerifier: (key: Buffer) => {
          const fp =
            "SHA256:" +
            createHash("sha256")
              .update(key)
              .digest("base64")
              .replace(/=+$/, "");
          if (probe) {
            probe(fp);
            return false;
          }
          if (fp !== h.fingerprint) hostKeyMismatch = true;
          return fp === h.fingerprint;
        },
      });
    });
  })();
  if (!probe) {
    pool.set(k, p);
    void p.then(
      (c) => {
        if (pool.get(k) !== p) c.destroy();
        else usage.set(c, { key: k, active: 0, last: Date.now() });
      },
      () => {
        if (pool.get(k) === p) pool.delete(k);
      },
    );
  }
  return p;
}
export function target(id: string) {
  const h = allowed().find((x) => x.id === id);
  if (!h) throw Error("设备未授权或已停用");
  return h;
}
type Session = {
  changed: Set<() => void>;
  errorTotal: number;
  writer?: boolean;
  screen?: Terminal;
  id: string;
  actor: string;
  host: string;
  kind: string;
  ch: ClientChannel;
  outBuf: Buffer_;
  errBuf: Buffer_;
  total: number;
  code: number | null;
  state: string;
  last: number;
  signal?: string;
  // unknown 原因：channel_error 通道出错，closed_without_exit 关闭时无退出码；
  // 服务重启后从 DB 读出的历史 unknown 在 recover 时补 server_restarted。
  reason?: string;
};
export const sessions = new Map<string, Session>();
export function view(s: Session) {
  return {
    id: s.id,
    host: s.host,
    state: s.state,
    exitCode: s.code,
    signal: s.signal,
    kind: s.kind,
    cursor: s.total,
    stderrCursor: s.errorTotal,
    ...(s.state === "unknown"
      ? { reason: s.reason ?? "closed_without_exit" }
      : {}),
  };
}
export function resize(s: Session, cols: number, rows: number) {
  if (cols < 1 || cols > 500 || rows < 1 || rows > 250)
    throw Error("终端尺寸越界");
  s.screen?.resize(cols, rows);
  s.ch.setWindow(rows, cols, 0, 0);
}
export async function snapshot(s: Session) {
  const t = s.screen;
  if (!t) throw Error("终端不存在");
  await new Promise<void>((resolve) => t.write("", resolve));
  const b = t.buffer.active;
  return {
    ...view(s),
    cursorX: b.cursorX,
    cursorY: b.cursorY,
    screen: Array.from(
      { length: t.rows },
      (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? "",
    ).join("\n"),
  };
}
// 输出保留窗口用分段缓冲：写入只 append，超过 2 倍上限才合并裁剪（摊还线性），
// 读取时按需 join。旧实现每片都做 previous+delta 再 slice(-max)，是 O(n^2)。
// 逻辑保留长度始终是 min(length, max)：超额部分读侧裁掉，与旧 trime 语义一致，
// 只是物理合并延迟到 2 倍上限，truncated 与游标基准不变。
type Buffer_ = { parts: string[]; length: number; max: number };
function bufPush(b: Buffer_, delta: string) {
  b.parts.push(delta);
  b.length += delta.length;
  if (b.length > b.max * 2) {
    let joined = b.parts.join("").slice(-b.max);
    if (/[\uDC00-\uDFFF]/.test(joined.charAt(0))) joined = joined.slice(1);
    b.parts = [joined];
    b.length = joined.length;
  }
}
function bufText(b: Buffer_) {
  if (b.parts.length === 1) return b.parts[0]!;
  const text = b.parts.join("");
  b.parts = [text];
  return text;
}
function retainedLen(b: Buffer_) {
  return Math.min(b.length, b.max);
}
function retainedText(b: Buffer_) {
  const text = bufText(b);
  if (text.length <= b.max) return text;
  const cut = text.slice(-b.max);
  return /[\uDC00-\uDFFF]/.test(cut.charAt(0)) ? cut.slice(1) : cut;
}
function bufSliceFrom(b: Buffer_, from: number) {
  // from 为保留窗口内的起始偏移；超出保留长度返回全部（调用方据 total 判 truncated）
  const text = retainedText(b);
  return from <= 0 ? text : text.slice(Math.min(from, text.length));
}
export function read(s: Session, cursor = 0) {
  const outLen = retainedText(s.outBuf).length,
    errLen = retainedText(s.errBuf).length;
  const outStart = Math.max(0, cursor - s.total + outLen);
  // 返回值契约不变：stdout 为游标起的保留文本，stderr 为完整保留文本，
  // 由 page() 按双游标再切片。这里不预先切片 stderr，避免双重切片错位。
  return {
    ...view(s),
    stdout: bufSliceFrom(s.outBuf, outStart),
    stderr: retainedText(s.errBuf),
    truncated: cursor < s.total - outLen || errLen < s.errorTotal,
  };
}
// Web 终端重连回放用：返回当前保留的 stdout 全文（与旧 s.out 等价）。
export function buffered(s: Session) {
  return retainedText(s.outBuf);
}
export const defaultLimit = 16384;
export type OutputMode = "full" | "summary" | "tail" | "head_tail";
type Position = {
  mode?: OutputMode;
  cursor?: number;
  stderrCursor?: number;
  limit?: number;
};
function slice(text: string, total: number, from: number, limit: number) {
  const base = total - text.length,
    start = Math.max(base, Math.min(total, from));
  let end = Math.min(start + limit, total);
  if (end < total && /[\uD800-\uDBFF]/.test(text.charAt(end - base - 1))) end--;
  return { text: text.slice(start - base, end - base), end, lost: from < base };
}
export function page(r: ReturnType<typeof read>, p: Position) {
  const limit = p.limit ?? defaultLimit;
  function clip(text: string, total: number, from: number) {
    const first = slice(text, total, from, p.mode === "summary" ? 0 : limit);
    if ((p.mode !== "tail" && p.mode !== "head_tail") || first.end === total)
      return { ...first, tailStart: undefined };
    const head = slice(
      text,
      total,
      from,
      p.mode === "tail" ? 0 : Math.floor(limit / 2),
    );
    let tailStart = total - limit + head.text.length;
    if (/[\uDC00-\uDFFF]/.test(text.charAt(tailStart - total + text.length)))
      tailStart++;
    return {
      ...head,
      text: head.text + text.slice(tailStart - total + text.length),
      tailStart,
    };
  }
  const total = r.cursor ?? 0,
    stderrTotal = r.stderrCursor ?? r.stderr?.length ?? 0;
  const out = clip(r.stdout ?? "", total, p.cursor ?? 0);
  const err = clip(r.stderr ?? "", stderrTotal, p.stderrCursor ?? 0);
  return {
    ...r,
    stdout: out.text,
    tailStart: out.tailStart,
    stderrTailStart: err.tailStart,
    stderr: err.text,
    cursor: out.end,
    stderrCursor: err.end,
    total,
    stderrTotal,
    cropped:
      p.mode !== undefined &&
      p.mode !== "full" &&
      (out.end < total || err.end < stderrTotal),
    hasMore: out.end < total || err.end < stderrTotal,
    truncated: out.lost || err.lost,
  };
}
export function waitFor(
  s: Session,
  ms: number,
  signal?: AbortSignal,
  match?: string | RegExp | null,
  cursor = 0,
) {
  signal?.throwIfAborted();
  return new Promise<"finished" | "matched" | "timeout">((resolve, reject) => {
    const timer = setTimeout(() => finish("timeout"), ms);
    function cleanup() {
      clearTimeout(timer);
      s.changed.delete(check);
      signal?.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      const reason: unknown = signal?.reason;
      reject(reason instanceof Error ? reason : new Error("已中止"));
    }
    function finish(reason: "finished" | "matched" | "timeout") {
      cleanup();
      resolve(reason);
    }
    let next = cursor;
    function check() {
      if (match === undefined) {
        if (s.kind === "session" && s.total > cursor) return finish("matched");
      } else if (match !== null) {
        // 增量扫描：只扫 [next, total) 与其 match.length-1 的重叠尾巴，
        // 失败后把 next 推进到 total-match.length+1，下次只扫新增部分。
        // 扫描下限钳到逻辑保留窗口起点，与旧实现只搜保留文本一致。
        const from = Math.max(next, s.total - retainedLen(s.outBuf), cursor);
        if (bufIncludesFrom(s, from, match)) return finish("matched");
        const width = typeof match === "string" ? match.length : 64;
        next = Math.max(cursor, s.total - width + 1);
      }
      if (s.state !== "running") finish("finished");
    }
    s.changed.add(check);
    signal?.addEventListener("abort", abort);
    check();
  });
}
// 只提取 [fromTotal, total) 这段窗口：从末尾分段向前收集，长度为重叠+新增，
// 不 join 整个保留窗口。match 跨越分段边界时靠重叠尾巴覆盖。
function bufIncludesFrom(
  s: Session,
  fromTotal: number,
  match: string | RegExp,
) {
  // fromTotal 按逻辑总量计；物理分段可能比保留窗口长，下限钳到保留起点后换算物理偏移。
  const retainedBase = s.total - retainedLen(s.outBuf);
  const clamped = Math.max(fromTotal, retainedBase);
  const start = Math.max(0, clamped - (s.total - s.outBuf.length));
  if (start >= s.outBuf.length) return false;
  const need = s.outBuf.length - start;
  let text = "";
  for (let i = s.outBuf.parts.length - 1; i >= 0 && text.length < need; i--)
    text = s.outBuf.parts[i]! + text;
  const tail = text.slice(text.length - need);
  return typeof match === "string" ? tail.includes(match) : match.test(tail);
}
const opening = new Map<string, number>();
// Windows 设备的 OpenSSH 默认 Shell 常是 cmd，且控制台代码页为 936（GBK），
// 中文输出会乱码。系统标记为 Windows/PowerShell 的设备先探测 pwsh(7)，不可用回退
// powershell(5.1)，两者都不可用则按原命令走默认 Shell。探测结果按连接缓存 5 分钟。
const winShellCache = new WeakMap<
  Client,
  { at: number; os: string; shell?: string }
>();
export const WIN_SHELL_TTL_MS = 300000;
export function isWindowsOs(os: string) {
  return /windows|powershell/i.test(os);
}
async function execOk(c: Client, command: string) {
  return new Promise<boolean>((resolve) => {
    c.exec(command, (e, stream) => {
      if (e || !stream) return resolve(false);
      let code: number | null = null;
      const timer = setTimeout(() => {
        stream.destroy();
        resolve(false);
      }, 5000);
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      stream.on("exit", (v: number | null) => {
        code = v;
      });
      stream.once("error", () => finish(false));
      stream.once("close", () => finish(code === 0));
      // 无 data 监听时流处于暂停态，close 不触发；resume 丢弃探测输出
      stream.resume();
    });
  });
}
export async function winShell(
  c: Client,
  os: string,
): Promise<string | undefined> {
  if (!isWindowsOs(os)) return undefined;
  const hit = winShellCache.get(c);
  if (hit && hit.os === os && Date.now() - hit.at < WIN_SHELL_TTL_MS)
    return hit.shell;
  let shell: string | undefined;
  for (const [probe, exe] of [
    ["pwsh -NoLogo -Command exit", "pwsh"],
    ["powershell -NoLogo -Command exit", "powershell"],
  ] as const) {
    if (await execOk(c, probe).catch(() => false)) {
      shell = exe;
      break;
    }
  }
  winShellCache.set(c, { at: Date.now(), os, shell });
  return shell;
}
// 非交互 Windows 命令经父子两层执行。父层只跑命令转发：经 stdin 收用户命令落临时文件，
// 用 Start-Process 拉起同名 Shell 子进程并重定向双流，结果读出后写回真实流、透传子进程
// 退出码。用户命令走 stdin 不进命令行，EncodedCommand 内容不随命令增长，避开 cmd.exe
// 8191 字符上限。子层以 [scriptblock]::Create(stdin) 执行：错误重定向父层给定的临时文件
// （exit 后内容仍在，父层补回 stderr），Write-Host(6>) 同理收为主层 stdout 尾部。
// $? 与 $LASTEXITCODE 在同一 try 内紧跟调用保存。退出码规则：非零原生码优先；原生码
// 为 0 但期间写过错误或 $? 为假则归一 1（原生成功不覆盖后续 Write-Error）；原生 0 保持 0。
// 子进程 stderr 偶发 CLIXML 头尾，父层先按 "#< CLIXML" 头与最后一个 "<Objs " 标记剥离
// 再拼接错误文件。父层须设 ProgressPreference 静默：Remove-Item 等进展记录会被宿主在
// 退出时成帧并吞掉同流先写内容，设为 SilentlyContinue 后消除。
// 实时日志未采用的实测依据（pwsh 7.7.1）：单层 -OutputFormat Text 能实时透传 stdout，
// 但用户 exit 时错误/Host 文件无人回放，且结尾错误写出在 5.1 上被宿主丢失；父层异步泵
// 与轮询泵则超 8191 上限或时序不可靠。两层方案代价是输出缓冲到命令结束，exit 路径上
// 流内顺序为 stdout 先、回放的 stderr 后。-OutputEncoding 不是启动参数，带上会以 64 退出。
const winInnerHead =
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ErrorView='ConciseView';$ProgressPreference='SilentlyContinue';$global:LASTEXITCODE=$null\n" +
  "$ef=$env:ME;if(-not $ef){$ef=[IO.Path]::GetTempFileName()}\n" +
  "$hf=$env:MH;if(-not $hf){$hf=[IO.Path]::GetTempFileName()}\n" +
  "$m=[IO.MemoryStream]::new();[Console]::OpenStandardInput().CopyTo($m);$t=[Text.Encoding]::UTF8.GetString($m.ToArray())\n" +
  "$ok=$true;$rc=$null\n" +
  "try{$s=[scriptblock]::Create($t);& $s 2>$ef 6>$hf;$ok=$?;$rc=$LASTEXITCODE}catch{$ok=$false;$rc=$LASTEXITCODE;$_|Out-String|Add-Content $ef -Encoding utf8}\n" +
  "$he=(Get-Item $ef).Length-gt 0;if($he){$ok=$false}\n";
const winExitRule =
  "if($null-ne $rc -and $rc -ne 0){exit $rc}if(-not $ok){exit 1}if($null-ne $rc){exit $rc}";
export function wrapWindowsCommand(shell: string, command: string) {
  const enc = (s: string) => Buffer.from(s, "utf16le").toString("base64");
  const childEncoded = enc(winInnerHead + winExitRule);
  const outer =
    "$ErrorActionPreference='SilentlyContinue';$ProgressPreference='SilentlyContinue'\n" +
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n" +
    "$a=[IO.Path]::GetTempFileName();$b=[IO.Path]::GetTempFileName();$c=[IO.Path]::GetTempFileName();$d=[IO.Path]::GetTempFileName();$f=[IO.Path]::GetTempFileName();$env:ME=$c;$env:MH=$d\n" +
    "$m=[IO.MemoryStream]::new();[Console]::OpenStandardInput().CopyTo($m);[IO.File]::WriteAllBytes($f,$m.ToArray())\n" +
    "$p=Start-Process " +
    shell +
    " -ArgumentList '-NoLogo','-NonInteractive','-EncodedCommand','" +
    childEncoded +
    "' -RedirectStandardInput $f -RedirectStandardOutput $a -RedirectStandardError $b -Wait -PassThru\n" +
    "$o=[IO.File]::ReadAllText($a,[Text.Encoding]::UTF8);$e=[IO.File]::ReadAllText($b,[Text.Encoding]::UTF8)\n" +
    "if($e.StartsWith('#< CLIXML')){$e=$e.Substring($e.IndexOf(\"`n\")+1);$i=$e.LastIndexOf('<Objs ');if($i-ge 0){$e=$e.Substring(0,$i)}}\n" +
    "$e+=[IO.File]::ReadAllText($c,[Text.Encoding]::UTF8);$o+=[IO.File]::ReadAllText($d,[Text.Encoding]::UTF8)\n" +
    "Remove-Item $a,$b,$c,$d,$f -Force -ErrorAction SilentlyContinue\n" +
    "if($o){[Console]::Out.Write($o)}if($e){[Console]::Error.Write($e)}exit ([int]$p.ExitCode)";
  return {
    command: shell + " -NoLogo -NonInteractive -EncodedCommand " + enc(outer),
    stdin: command,
  };
}
export async function start(
  actor: string,
  host: string,
  kind: string,
  command: string,
  timeout: number,
  signal?: AbortSignal,
  limit = defaultLimit,
  mode?: OutputMode,
) {
  const device = target(host);
  const count = opening.get(actor) ?? 0;
  if (
    count +
      [...sessions.values()].filter(
        (s) => s.actor === actor && s.state === "running",
      ).length >=
    32
  )
    throw Error("会话数量已达上限");
  opening.set(actor, count + 1);
  const id = token();
  const tracked = kind === "job" && !/windows|powershell/i.test(device.os);
  let ch: ClientChannel;
  try {
    const c = await connect(actor, device);

    if (tracked) {
      const script = command.replaceAll("'", "'\\''");
      command = `umask 077; d="$HOME/.momo-ssh/jobs/${id}"; mkdir -p "$d" || exit 125; (sh -c '${script}'); rc=$?; printf '%s' "$rc" > "$d/status"; exit "$rc"`;
    }
    let stdin: string | undefined;
    if (kind !== "session" && isWindowsOs(device.os)) {
      const shell = await winShell(c, device.os).catch(() => undefined);
      if (shell) {
        const wrapped = wrapWindowsCommand(shell, command);
        command = wrapped.command;
        stdin = wrapped.stdin;
      }
    }
    target(host);
    signal?.throwIfAborted();
    ch = await channel<ClientChannel>(c, (done) =>
      kind === "session"
        ? openShell(c, device.os, done)
        : c.exec(command, done),
    );
    if (stdin !== undefined) ch.stdin.end(Buffer.from(stdin, "utf8"));
  } finally {
    const remaining = opening.get(actor)! - 1;
    if (remaining) opening.set(actor, remaining);
    else opening.delete(actor);
  }
  const s: Session = {
    id,
    actor,
    host,
    kind,
    ch,
    outBuf: { parts: [], length: 0, max: 524288 },
    errBuf: { parts: [], length: 0, max: 65536 },
    changed: new Set(),
    errorTotal: 0,
    total: 0,
    code: null,
    state: "running",
    last: Date.now(),
  };
  if (kind === "session") {
    s.screen = new Terminal({
      cols: 100,
      rows: 30,
      allowProposedApi: true,
      scrollback: 0,
    });
  }
  sessions.set(s.id, s);
  ch.setEncoding("utf8");
  ch.stderr.setEncoding("utf8");
  ch.on("data", (v: string) => {
    s.last = Date.now();
    s.screen?.write(v);
    s.total += v.length;
    bufPush(s.outBuf, v);
    for (const notify of s.changed) notify();
  });
  ch.stderr.on("data", (v: string) => {
    s.last = Date.now();
    s.errorTotal += v.length;
    bufPush(s.errBuf, v);
    for (const notify of s.changed) notify();
  });
  const stop = () => cancel(s);
  const timer = timeout
    ? setTimeout(() => cancel(s, "timed_out"), timeout)
    : undefined;
  const finished = new Promise<void>((resolve) => {
    ch.on("exit", (code: number | null, sig?: string) => {
      s.code = code;
      s.signal = sig;
    });
    ch.on("error", () => {
      if (s.state === "running") {
        s.state = "unknown";
        s.reason = "channel_error";
      }
    });
    ch.once("close", (code?: number) => {
      if (typeof code === "number") s.code = code;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (s.state === "running")
        s.state =
          s.code === null ? "unknown" : s.code === 0 ? "succeeded" : "failed";
      s.last = Date.now();
      if (kind === "job")
        try {
          jobPutFinal.run(
            s.id,
            actor,
            s.last,
            JSON.stringify({ ...read(s), tracked }),
          );
          pruneJobs();
          sessions.delete(s.id);
        } catch {
          console.error("任务结果落盘失败", s.id);
        }
      for (const notify of s.changed) notify();
      resolve();
    });
  });
  if (kind === "job")
    try {
      jobPutStart.run(
        s.id,
        actor,
        s.last,
        JSON.stringify({ ...view(s), tracked, state: "unknown" }),
      );
    } catch {
      cancel(s);
      throw Error("任务记录写入失败，请核实远端状态");
    }
  if (kind === "exec") {
    signal?.addEventListener("abort", stop);
    if (signal?.aborted) stop();
    await finished;
    const result = page(read(s), { limit, mode });
    if (!result.hasMore || !sessions.has(id)) sessions.delete(id);
    else {
      const cached = [...sessions.values()].filter(
        (x) => x.kind === "exec" && x.state !== "running" && x.actor === actor,
      );
      for (const old of cached.slice(0, -64)) sessions.delete(old.id);
    }
    return result;
  }
  return view(s);
}
// 交互会话经默认 Shell 先设 UTF8 再进选定 Shell：cmd 控制台代码页为 936 时
// pwsh 输出的中文仍会经 OEM 码页转码。探测与正式命令一致回退到默认 Shell。
export function openShell(
  c: Client,
  os: string,
  done: (e: Error | null | undefined, v: ClientChannel) => void,
) {
  const opts = { term: "xterm-256color", cols: 100, rows: 30 };
  if (!isWindowsOs(os)) return void c.shell(opts, done);
  void (async () => {
    const shell = await winShell(c, os).catch(() => undefined);
    if (shell)
      return void c.exec(
        "chcp 65001 >nul && " + shell + " -NoLogo",
        { pty: opts },
        done,
      );
    c.shell(opts, done);
  })();
}
db.run(
  "create table if not exists jobs(id text primary key,actor text,t integer,v text)",
);

const jobPutFinal = db.prepare("insert or replace into jobs values(?,?,?,?)");
const jobPutStart = db.prepare("insert into jobs values(?,?,?,?)");
const jobById = db.prepare(
  "select v from jobs where id=?1 and (actor=?2 or ?2='')",
);
const jobUpdate = db.prepare("update jobs set v=? where id=?");
const jobPrune = db.prepare("delete from jobs where t<?");
const auditPrune = db.prepare("delete from audit where t<?");
const jobStats = db.prepare(
  "select count(*) as n, coalesce(sum(length(v)),0) as bytes from jobs",
);
const jobOldestIds = db.prepare("select id from jobs order by t asc limit 20");
const jobDelete = db.prepare("delete from jobs where id=?");
// 任务落盘保留上限：最多 200 条、v 列总量 64 MiB，超出从最旧的非运行任务开始淘汰。
// 全部为运行任务时不淘汰，任务结束落盘后下次触发再收敛。
export function pruneJobs() {
  const running = new Set(
    [...sessions.values()].filter((s) => s.kind === "job").map((s) => s.id),
  );
  for (;;) {
    const { n, bytes } = jobStats.get() as { n: number; bytes: number };
    if (n <= 200 && bytes <= 64 * 1024 * 1024) return;
    const rows = jobOldestIds.all() as { id: string }[];
    const victim = rows.find((r) => !running.has(r.id));
    if (!victim) return;
    jobDelete.run(victim.id);
  }
}
export async function recover(actor: string, id: string) {
  const row = jobById.get(id, actor) as { v: string } | null;
  if (!row) throw Error("任务不存在");
  const job = JSON.parse(row.v) as ReturnType<typeof read> & {
    tracked: boolean;
    reason?: string;
  };
  // 落盘时state=unknown且是本进程重启后读出的历史任务：原因不在记录内，
  // 以 server_restarted 呈现，不改写退出码（仍为 null），不伪造结果。
  // tracked 任务下方若查到远端 status 会改写为 succeeded/failed 并清掉该呈现。
  if (job.state === "unknown" && !job.reason) job.reason = "server_restarted";
  target(job.host);
  if (job.tracked && job.state === "unknown" && /^[a-f0-9]{64}$/.test(id)) {
    const result = await start(
      actor,
      job.host,
      "exec",
      `cat "$HOME/.momo-ssh/jobs/${id}/status"`,
      5000,
    );
    if (
      "stdout" in result &&
      typeof result.stdout === "string" &&
      result.exitCode === 0 &&
      /^\d+$/.test(result.stdout)
    ) {
      job.exitCode = Number(result.stdout);
      job.state = job.exitCode === 0 ? "succeeded" : "failed";
      delete job.reason;
      jobUpdate.run(JSON.stringify(job), id);
    }
  }
  return job;
}
export function cancel(s: Session, state = "cancelled") {
  if (s.state === "running") {
    s.state = state;
    s.ch.signal("TERM");
    s.ch.close();
  }
}
setInterval(() => {
  reapIdle();
  reapSftp();
  for (const s of sessions.values())
    if (
      (s.kind === "exec" &&
        s.state !== "running" &&
        Date.now() - s.last > 600000) ||
      (s.kind === "session" && Date.now() - s.last > 3600000) ||
      (s.state !== "running" && Date.now() - s.last > 86400000)
    ) {
      cancel(s);
      s.screen?.dispose();
      sessions.delete(s.id);
    }
  jobPrune.run(Date.now() - 30 * 86400000);
  auditPrune.run(Date.now() - 90 * 86400000);
  try {
    pruneJobs();
  } catch {
    console.error("任务保留上限清理失败");
  }
}, 60000).unref();
export async function files(actor: string, id: string) {
  const host = target(id);
  const key = actor + ":" + id;
  const pooled = sftpPool.get(key);
  if (pooled && !pooled.closed) {
    pooled.refs++;
    pooled.last = Date.now();
    return pooled.wrapper;
  }
  if (pooled) sftpPool.delete(key);
  const pendingHit = sftpPending.get(key);
  if (pendingHit) {
    return pendingHit.promise.then((w) => {
      if (sftpPool.get(key) === pendingHit.entry) pendingHit.entry.refs++;
      return w;
    });
  }
  const entry: SftpEntry = {
    wrapper: undefined as unknown as SFTPWrapper,
    refs: 1,
    last: Date.now(),
    closed: false,
  };
  const promise = (async () => {
    const c = await connect(actor, host);
    target(id);
    const wrapper = await channel<SFTPWrapper>(c, (done) => c.sftp(done));
    if (entry.closed) {
      wrapper.end();
      throw Error("连接已关闭");
    }
    entry.wrapper = wrapper;
    sftpPool.set(key, entry);
    const drop = () => {
      entry.closed = true;
      if (sftpPool.get(key) === entry) sftpPool.delete(key);
    };
    wrapper.once("close", drop);
    wrapper.once("error", drop);
    return wrapper;
  })();
  const pending = { promise, entry };
  sftpPending.set(key, pending);
  try {
    return await promise;
  } finally {
    if (sftpPending.get(key) === pending) sftpPending.delete(key);
  }
}
// SFTP 子系统每新建一次，远端要 spawn 一个 sftp-server 进程并走完整初始化；
// steelway 上实测占 stat 总耗时 80%（776ms 中 620ms）、flymoo 上 pooled stat 1ms。
// 连接池复用 wrapper，引用计数归零后保留到空闲回收（与 SSH 连接同为 30 分钟）。
type SftpEntry = {
  wrapper: SFTPWrapper;
  refs: number;
  last: number;
  closed: boolean;
};
const sftpPool = new Map<string, SftpEntry>();
const sftpPending = new Map<
  string,
  { promise: Promise<SFTPWrapper>; entry: SftpEntry }
>();
export function releaseFiles(actor: string, id: string, wrapper: SFTPWrapper) {
  const entry = sftpPool.get(actor + ":" + id);
  if (entry?.wrapper !== wrapper) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.last = Date.now();
}
export function reapSftp(now = Date.now()) {
  for (const [k, e] of sftpPool)
    if (!e.refs && now - e.last >= 1800000) {
      sftpPool.delete(k);
      e.closed = true;
      try {
        e.wrapper.end();
      } catch {
        // 已关闭
      }
    }
}
export async function get(f: SFTPWrapper, path: string) {
  const st = await cb<import("ssh2").Stats>((done) => f.stat(path, done));
  if (!st.isFile() || st.size > 8388608)
    throw Error("仅支持 8 MiB 以内普通文件，请使用流式传输");
  return cb<Buffer>((done) => f.readFile(path, done));
}
export async function write(
  f: SFTPWrapper,
  path: string,
  data: Buffer,
  version?: string,
) {
  if (data.length > 8388608) throw Error("编辑结果超过 8 MiB");
  let backup: string | undefined,
    mode = 0o600,
    owner: import("ssh2").Stats | undefined,
    beforeData: Buffer | undefined;
  const tmp = path + ".momo-" + token();
  if (version) {
    const attrs = await cb<import("ssh2").Stats>((done) => f.lstat(path, done));
    if (!attrs.isFile()) throw Error("仅允许替换普通文件");
    beforeData = await get(f, path);
    if (hash(beforeData) !== version) throw Error("文件版本冲突");
    owner = attrs;
    mode = attrs.mode & 0o777;
    backup = tmp + ".bak";
  }
  try {
    if (backup) {
      await cb<void>((done) =>
        f.writeFile(backup, beforeData!, { flag: "wx", mode: 0o600 }, done),
      );
    }
    await cb<void>((done) =>
      f.writeFile(tmp, data, { flag: "wx", mode }, done),
    );
    if (owner) {
      const st = await cb<import("ssh2").Stats>((done) => f.stat(tmp, done));
      if (st.uid !== owner.uid || st.gid !== owner.gid)
        await cb<void>((done) => f.chown(tmp, owner.uid, owner.gid, done));
      await cb<void>((done) => f.chmod(tmp, mode, done));
    }
    if (hash(await get(f, tmp)) !== hash(data)) throw Error("校验失败");
    if (version) {
      if (hash(await get(f, path)) !== version) throw Error("文件版本冲突");
      await cb<void>((done) => f.ext_openssh_rename(tmp, path, done));
    } else {
      await publish(f, tmp, path);
    }
  } catch (e) {
    const cleanups: unknown[] = [];
    for (const target of [tmp, backup]) {
      if (!target) continue;
      try {
        await cb<void>((done) => f.unlink(target, done));
      } catch (cleanup) {
        if ((cleanup as { code?: number }).code !== 2) cleanups.push(cleanup);
      }
    }
    if (cleanups.length)
      throw new AggregateError([e, ...cleanups], "写入失败，临时文件清理失败", {
        cause: e,
      });
    throw e;
  }
  return { version: hash(data), backup };
}

export async function publish(f: SFTPWrapper, tmp: string, path: string) {
  try {
    await cb<void>((done) => f.ext_openssh_hardlink(tmp, path, done));
  } catch {
    try {
      await cb<import("ssh2").Stats>((done) => f.lstat(path, done));
    } catch (e) {
      if ((e as { code?: number }).code !== 2) throw e;
      await cb<void>((done) => f.rename(tmp, path, done));
      return;
    }
    throw Error("文件已存在，请提供 version");
  }
  await cb<void>((done) => f.unlink(tmp, done));
}
