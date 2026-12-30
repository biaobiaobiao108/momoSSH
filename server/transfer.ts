import type { SFTPWrapper, Stats } from "ssh2";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { cb, publish } from "./ssh";
import { token, hash } from "./store";
const pending = new Map<
  string,
  {
    wrapper: SFTPWrapper;
    actor: string;
    host: string;
    path: string;
    offset: number;
    digest: ReturnType<typeof createHash>;
    reserved: number;
    busy: boolean;
    last: number;
  }
>();
// 上传完成记录：发布成功后保留一小段时间，使响应丢失时重复 finish/cancel
// 能返回原结果而不是把已落盘误报为失败。重启后记录丢失（内存态），不承诺跨重启。
const completed = new Map<
  string,
  {
    actor: string;
    host: string;
    path: string;
    offset: number;
    sha256: string;
    t: number;
  }
>();
export const UPLOAD_MAX_FILE = 8 * 1024 * 1024 * 1024;
export const UPLOAD_MAX_PENDING_BYTES = 16 * 1024 * 1024 * 1024;
export const UPLOAD_MAX_PER_ACTOR = 32;
const UPLOAD_TTL_MS = 900000;
type UploadSize = { offset: number; reserved: number };
export function reserveUpload(
  uploads: Iterable<UploadSize>,
  current: UploadSize,
  bytes: number,
) {
  let total = bytes;
  for (const v of uploads) total += v.offset + v.reserved;
  if (total > UPLOAD_MAX_PENDING_BYTES) throw Error("未完成上传总量已达上限");
  current.reserved = bytes;
}
function actorPending(actor: string) {
  let n = 0;
  for (const v of pending.values()) if (v.actor === actor) n++;
  return n;
}
// 分块上传的临时文件统一存放在目标同目录下的专用目录 .momo-tmp/ 内（同文件系统，
// 发布时 rename/hardlink 到同目录目标、跨目录 publish 语义不变）。孤儿回收只允许
// 删除该专用目录内的过期文件，绝不按文件名后缀删除目标目录中的用户文件：
// 用户可能恰好创建了以 .momo-<64 hex> 结尾的普通文件，曾在真实 VPS 上复现误删。
const UPLOAD_TMP_DIR = ".momo-tmp";
function tmpDirOf(path: string) {
  const slash = path.lastIndexOf("/");
  return slash > 0
    ? path.slice(0, slash) + "/" + UPLOAD_TMP_DIR
    : slash === 0
      ? "/" + UPLOAD_TMP_DIR
      : UPLOAD_TMP_DIR;
}
function tmpPathOf(path: string, id: string) {
  return tmpDirOf(path) + "/" + id;
}
async function ensureTmpDir(f: SFTPWrapper, path: string) {
  const dir = tmpDirOf(path);
  try {
    await cb<void>((done) => f.mkdir(dir, { mode: 0o700 }, done));
  } catch (e) {
    if ((e as { code?: number }).code !== 2) {
      // 已存在（code 2 或服务端 errno 形式）由 lstat 复核，非目录则报错
      const st = await cb<Stats>((done) => f.lstat(dir, done)).catch(
        () => null,
      );
      if (!st?.isDirectory()) throw e;
    }
  }
  // 预置的符号链接不能把清理带出专用目录：是链接即拒绝本轮上传
  const st = await cb<Stats>((done) => f.lstat(dir, done));
  if (st.isSymbolicLink() || !st.isDirectory())
    throw Error("临时目录不可用，请先清理目标目录下的 .momo-tmp");
  // 已有目录（用户预置或旧 umask 建成）权限不对时修正为 0700，保证专用目录不被同组/其他
  // 用户枚举；修正失败即拒绝本轮上传，不静默降级继续写临时文件。
  if ((st.mode & 0o777) !== 0o700) {
    try {
      await cb<void>((done) => f.chmod(dir, 0o700, done));
    } catch {
      throw Error(
        "临时目录权限无法修正为 0700，请先清理目标目录下的 .momo-tmp",
      );
    }
  }
  return dir;
}
async function sweepOrphanDir(f: SFTPWrapper, path: string, now: number) {
  const dir = tmpDirOf(path);
  let names: string[];
  try {
    names = (
      await cb<{ filename: string }[]>((done) => f.readdir(dir, done))
    ).map((e) => e.filename);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    if (pending.has(name) || completed.has(name)) continue;
    const full = dir + "/" + name;
    try {
      const st = await cb<Stats>((done) => f.stat(full, done));
      if (st.isFile() && now - st.mtime * 1000 >= UPLOAD_TTL_MS)
        await cb<void>((done) => f.unlink(full, done));
    } catch {
      // 刚被并发删除或无权：跳过，下轮再试
    }
  }
}
export async function reapUploads(now = Date.now()) {
  for (const [id, v] of completed)
    if (now - v.t >= UPLOAD_TTL_MS) completed.delete(id);
  while (completed.size > 256) {
    const first = completed.keys().next().value;
    if (first === undefined) break;
    completed.delete(first);
  }
  for (const [id, v] of pending) {
    if (v.busy || now - v.last < 900000) continue;
    pending.delete(id);
    try {
      await cb<void>((done) => v.wrapper.unlink(tmpPathOf(v.path, id), done));
    } catch {
      console.warn("上传临时文件清理失败", v.host);
    }
  }
}
setInterval(() => void reapUploads(), 60000).unref();
export async function chunk(
  f: SFTPWrapper,
  actor: string,
  p: {
    id?: string;
    firstId?: string;
    host: string;
    path: string;
    offset: number;
    data: string;
    finish?: boolean;
    cancel?: boolean;
  },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  // 已完成记录优先：响应丢失后以同一 id 的 finish/cancel 重试返回原结果
  if (p.firstId && (p.id || p.offset !== 0 || p.cancel))
    throw Error("首块 ID 只能用于新上传");
  const id = p.id ?? p.firstId ?? token();
  if (p.id || p.firstId) {
    const done = completed.get(id);
    if (
      done &&
      done.actor === actor &&
      done.host === p.host &&
      done.path === p.path
    ) {
      if (
        p.firstId &&
        (!p.finish || hash(Buffer.from(p.data, "base64")) !== done.sha256)
      )
        throw Error("上传 ID 已使用");
      return {
        id,
        offset: done.offset,
        sha256: done.sha256,
        alreadyCompleted: true,
      };
    }
  }
  if (!p.id && (p.offset !== 0 || p.cancel))
    throw Error("上传 ID 或偏移量无效");
  if (!p.id && pending.size >= 256) throw Error("上传会话数量已达上限");
  if (!p.id && actorPending(actor) >= UPLOAD_MAX_PER_ACTOR)
    throw Error("单个操作者上传会话已达上限");
  if (!p.id && (pending.has(id) || completed.has(id)))
    throw Error("上传 ID 已使用");
  if (!p.id)
    pending.set(id, {
      wrapper: f,
      actor,
      host: p.host,
      path: p.path,
      offset: 0,
      digest: createHash("sha256"),
      reserved: 0,
      busy: false,
      last: Date.now(),
    });
  const v = pending.get(id);
  if (
    !v ||
    v.wrapper !== f ||
    v.actor !== actor ||
    v.host !== p.host ||
    v.path !== p.path ||
    v.busy ||
    (!p.cancel && p.offset !== v.offset)
  )
    throw Error("上传 ID 或偏移量无效");
  const tmp = tmpPathOf(p.path, id);
  v.busy = true;
  let created = false;
  try {
    await ensureTmpDir(f, p.path);
    if (p.cancel) {
      if (p.id) await cb<void>((done) => f.unlink(tmp, done));
      pending.delete(id);
      return { id, cancelled: true };
    }
    const bytes = Buffer.from(p.data, "base64");
    if (v.offset + bytes.length > UPLOAD_MAX_FILE)
      throw Error("上传文件超过大小上限");
    // 不同设备的写锁独立，在下一次 await 前计入全局额度。
    reserveUpload(pending.values(), v, bytes.length);
    if (p.id) {
      const st = await cb<Stats>((done) => f.lstat(tmp, done));
      if (!st.isFile() || st.size !== v.offset) throw Error("临时文件已更改");
    }
    await cb<void>((done) =>
      f.writeFile(tmp, bytes, { flag: p.id ? "a" : "wx", mode: 384 }, done),
    );
    created = true;
    signal?.throwIfAborted();
    v.offset += bytes.length;
    v.reserved = 0;
    v.digest.update(bytes);
    const result = {
      id,
      offset: v.offset,
      sha256: v.digest.copy().digest("hex"),
    };
    if (!p.id) await sweepOrphanDir(f, p.path, Date.now());
    if (p.finish) {
      const verify = createHash("sha256");
      for await (const b of f.createReadStream(tmp)) {
        signal?.throwIfAborted();
        verify.update(b as Buffer);
      }
      signal?.throwIfAborted();
      if (verify.digest("hex") !== result.sha256) throw Error("文件校验失败");
      await publish(f, tmp, p.path);
      pending.delete(id);
      completed.set(id, {
        actor,
        host: p.host,
        path: p.path,
        offset: result.offset,
        sha256: result.sha256,
        t: Date.now(),
      });
      return { ...result, alreadyCompleted: false };
    }
    return result;
  } catch (e) {
    if (!p.id || signal?.aborted) {
      pending.delete(id);
      if (created || p.id)
        try {
          await cb<void>((done) => f.unlink(tmp, done));
        } catch (cleanup) {
          throw new AggregateError([e, cleanup], "上传失败，临时文件清理失败", {
            cause: cleanup,
          });
        }
    }
    throw e;
  } finally {
    v.reserved = 0;
    v.busy = false;
    v.last = Date.now();
  }
}
export async function readRange(
  f: SFTPWrapper,
  path: string,
  offset: number,
  limit: number,
) {
  const st = await cb<Stats>((done) => f.stat(path, done));
  if (!st.isFile()) throw Error("需要普通文件");
  const bytes = Buffer.alloc(Math.min(limit, Math.max(0, st.size - offset)));
  if (bytes.length) {
    const handle = await cb<Buffer>((done) => f.open(path, "r", done));
    try {
      // 并行分段读：每段独立按 position 读取，互不依赖；
      // ssh2 每个请求自动分配 request-id，可并发在途。
      const SEG = 262144;
      const segments: Promise<void>[] = [];
      for (let base = 0; base < bytes.length; base += SEG) {
        segments.push(
          (async () => {
            const end = Math.min(bytes.length, base + SEG);
            let pos = base;
            while (pos < end) {
              const count = await cb<number>((done) =>
                f.read(handle, bytes, pos, end - pos, offset + pos, done),
              );
              if (!count) throw Error("文件在读取中发生变化");
              pos += count;
            }
          })(),
        );
      }
      await Promise.all(segments);
    } finally {
      await cb<void>((done) => f.close(handle, done));
    }
  }
  return {
    size: st.size,
    offset: offset + bytes.length,
    mtime: st.mtime,
    bytes,
  };
}
export async function range(
  f: SFTPWrapper,
  path: string,
  offset: number,
  limit: number,
) {
  const { bytes, ...meta } = await readRange(f, path, offset, limit);
  return { ...meta, data: bytes.toString("base64"), sha256: hash(bytes) };
}

export async function copyFile(
  source: SFTPWrapper,
  path: string,
  dest: SFTPWrapper,
  to: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const tmp = to + ".momo-" + token();
  const handle = await cb<Buffer>((done) => dest.open(tmp, "wx", 0o600, done));
  try {
    const before = await cb<Stats>((done) => source.stat(path, done));
    if (!before.isFile()) throw Error("需要普通文件");
    const digest = createHash("sha256");
    let sent = 0;
    const tap = new Transform({
      transform(chunkData, _enc, done) {
        sent += (chunkData as Buffer).length;
        digest.update(chunkData as Buffer);
        done(null, chunkData);
      },
    });
    await pipeline(
      source.createReadStream(path),
      tap,
      dest.createWriteStream(tmp, { handle }),
      { signal },
    );
    signal?.throwIfAborted();
    const after = await cb<Stats>((done) => source.stat(path, done));
    if (
      after.size !== before.size ||
      after.mtime !== before.mtime ||
      sent !== before.size
    )
      throw Error("源文件在复制过程中发生变化");
    const verify = createHash("sha256");
    let received = 0;
    for await (const b of dest.createReadStream(tmp)) {
      signal?.throwIfAborted();
      received += (b as Buffer).length;
      verify.update(b as Buffer);
    }
    signal?.throwIfAborted();
    if (received !== sent || verify.digest("hex") !== digest.digest("hex"))
      throw Error("复制校验失败");
    await publish(dest, tmp, to);
  } catch (error) {
    try {
      await cb<void>((done) => dest.unlink(tmp, done));
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "复制失败，临时文件清理失败", {
        cause: cleanup,
      });
    }
    throw error;
  }
}
