import type { SFTPWrapper, Stats } from "ssh2";
import { createHash } from "node:crypto";
import {
  cb,
  publish,
  writeAllAt,
  readInto,
  hashHandle,
  IO_CONCURRENCY,
  IO_SEGMENT,
} from "./ssh";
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
    handle?: Buffer;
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
  // 每块都复核（lstat 一次往返）：已存在且为 0700 普通目录直接续用，
  // 不存在才 mkdir。预置符号链接不能把清理带出专用目录，lstat 见链接即拒绝。
  let st: Stats | undefined;
  try {
    st = await cb<Stats>((done) => f.lstat(dir, done));
  } catch (e) {
    if ((e as { code?: number }).code !== 2) throw e;
    await cb<void>((done) => f.mkdir(dir, { mode: 0o700 }, done));
    st = await cb<Stats>((done) => f.lstat(dir, done));
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    throw Error("临时目录不可用，请先清理目标目录下的 .momo-tmp");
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
    if (v.handle)
      try {
        await cb<void>((done) => v.wrapper.close(v.handle!, done));
      } catch {
        // 句柄已失效时 unlink 仍须执行
      }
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
  const closeHandle = async () => {
    if (!v.handle) return;
    const h = v.handle;
    v.handle = undefined;
    await cb<void>((done) => f.close(h, done));
  };
  try {
    if (p.cancel) {
      await closeHandle().catch(() => {});
      if (p.id) await cb<void>((done) => f.unlink(tmp, done));
      pending.delete(id);
      return { id, cancelled: true };
    }
    const bytes = Buffer.from(p.data, "base64");
    if (v.offset + bytes.length > UPLOAD_MAX_FILE)
      throw Error("上传文件超过大小上限");
    // 不同设备的写锁独立，在下一次 await 前计入全局额度。
    reserveUpload(pending.values(), v, bytes.length);
    await ensureTmpDir(f, p.path);
    if (!v.handle) {
      // 句柄只开一次并跨块复用：顺序写免去每块 open+fstat+close，且句柄
      // 绑定后路径被替换不影响写入目标。开句柄时 fstat 复核类型与长度。
      v.handle = await cb<Buffer>((done) =>
        f.open(tmp, p.id ? "r+" : "xw+", 384, done),
      );
      created = !p.id;
      const st = await cb<Stats>((done) => f.fstat(v.handle!, done));
      if (!st.isFile() || st.size !== v.offset) {
        await closeHandle().catch(() => {});
        throw Error("临时文件已更改");
      }
    }
    await writeAllAt(f, v.handle, bytes, v.offset);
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
      const st = await cb<Stats>((done) => f.fstat(v.handle!, done));
      if (st.size !== v.offset) throw Error("文件校验失败");
      if (
        (await hashHandle(f, v.handle, v.offset, createHash("sha256"))) !==
        result.sha256
      )
        throw Error("文件校验失败");
      signal?.throwIfAborted();
      await closeHandle();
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
    await closeHandle().catch(() => {});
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
      // 单句柄并行分段读：段间无依赖，实测 1MiB 段并行 8MiB 约 1.9s，
      // 上限 8MiB 时至多 8 段在途，与 IO_CONCURRENCY 一致。
      const tasks: Promise<void>[] = [];
      for (let base = 0; base < bytes.length; base += IO_SEGMENT) {
        const len = Math.min(IO_SEGMENT, bytes.length - base);
        tasks.push(readInto(f, handle, bytes, base, offset + base, len));
      }
      await Promise.all(tasks);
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
  const destHandle = await cb<Buffer>((done) =>
    dest.open(tmp, "xw+", 0o600, done),
  );
  let srcHandle: Buffer | undefined;
  try {
    const before = await cb<Stats>((done) => source.stat(path, done));
    if (!before.isFile()) throw Error("需要普通文件");
    srcHandle = await cb<Buffer>((done) => source.open(path, "r", done));
    // 窗口预取：并行读段、按序写段并同步增量哈希。写入字节即内存段缓冲，
    // 写完后同句柄 fstat + 并行回读摘要兜底校验（与旧回读校验等价）。
    const digest = createHash("sha256");
    const size = before.size;
    const segments = Math.ceil(size / IO_SEGMENT);
    const pending = new Map<number, Promise<Buffer>>();
    const launch = (i: number) => {
      const base = i * IO_SEGMENT,
        len = Math.min(IO_SEGMENT, size - base);
      const buf = Buffer.alloc(len);
      pending.set(
        i,
        readInto(source, srcHandle!, buf, 0, base, len).then(() => buf),
      );
    };
    // 失败时未消费的预取 Promise 拒绝无人接听会变 unhandledRejection：统一兜底。
    const guard = (pr: Promise<Buffer>) => pr.catch(() => undefined as never);
    for (let i = 0; i < Math.min(segments, IO_CONCURRENCY); i++) {
      launch(i);
      void guard(pending.get(i)!);
    }
    for (let i = 0; i < segments; i++) {
      signal?.throwIfAborted();
      const buf = await pending.get(i)!;
      pending.delete(i);
      if (i + IO_CONCURRENCY < segments) {
        launch(i + IO_CONCURRENCY);
        void guard(pending.get(i + IO_CONCURRENCY)!);
      }
      digest.update(buf);
      await writeAllAt(dest, destHandle, buf, i * IO_SEGMENT);
    }
    signal?.throwIfAborted();
    const after = await cb<Stats>((done) => source.stat(path, done));
    if (after.size !== before.size || after.mtime !== before.mtime)
      throw Error("源文件在复制过程中发生变化");
    const dst = await cb<Stats>((done) => dest.fstat(destHandle, done));
    if (dst.size !== size) throw Error("复制校验失败");
    if (
      (await hashHandle(dest, destHandle, size, createHash("sha256"))) !==
      digest.digest("hex")
    )
      throw Error("复制校验失败");
    signal?.throwIfAborted();
    if (srcHandle) {
      await cb<void>((done) => source.close(srcHandle!, done));
      srcHandle = undefined;
    }
    await cb<void>((done) => dest.close(destHandle, done));
    await publish(dest, tmp, to);
  } catch (error) {
    if (srcHandle)
      await cb<void>((done) => source.close(srcHandle!, done)).catch(() => {});
    await cb<void>((done) => dest.close(destHandle, done)).catch(() => {});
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
