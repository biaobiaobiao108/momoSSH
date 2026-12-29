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
function pendingBytes() {
  let n = 0;
  for (const v of pending.values()) n += v.offset;
  return n;
}
function actorPending(actor: string) {
  let n = 0;
  for (const v of pending.values()) if (v.actor === actor) n++;
  return n;
}
// 新上传所在目录的过期孤儿临时文件回收：仅删「 basename 以 .momo-<64 hex> 结尾、
// 不在 pending/completed 中、mtime 早于 TTL」的文件，重启遗留的同目录文件由此覆盖。
async function sweepOrphanDir(f: SFTPWrapper, path: string, now: number) {
  const slash = path.lastIndexOf("/");
  const dir = slash > 0 ? path.slice(0, slash) : slash === 0 ? "/" : ".";
  let names: string[];
  try {
    names = (
      await cb<{ filename: string }[]>((done) => f.readdir(dir, done))
    ).map((e) => e.filename);
  } catch {
    return;
  }
  for (const name of names) {
    const m = /\.momo-([a-f0-9]{64})$/.exec(name);
    if (!m || pending.has(m[1]!) || completed.has(m[1]!)) continue;
    const full =
      dir === "." ? name : dir === "/" ? "/" + name : dir + "/" + name;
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
      await cb<void>((done) => v.wrapper.unlink(v.path + ".momo-" + id, done));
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
  if (p.id) {
    const done = completed.get(p.id);
    if (
      done &&
      done.actor === actor &&
      done.host === p.host &&
      done.path === p.path
    )
      return {
        id: p.id,
        offset: done.offset,
        sha256: done.sha256,
        alreadyCompleted: true,
      };
  }
  if (!p.id && (p.offset !== 0 || p.cancel))
    throw Error("上传 ID 或偏移量无效");
  if (!p.id && pending.size >= 256) throw Error("上传会话数量已达上限");
  if (!p.id && actorPending(actor) >= UPLOAD_MAX_PER_ACTOR)
    throw Error("单个操作者上传会话已达上限");
  const id = p.id ?? token();
  if (!p.id)
    pending.set(id, {
      wrapper: f,
      actor,
      host: p.host,
      path: p.path,
      offset: 0,
      digest: createHash("sha256"),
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
  const tmp = p.path + ".momo-" + id;
  v.busy = true;
  let created = false;
  try {
    if (p.cancel) {
      if (p.id) await cb<void>((done) => f.unlink(tmp, done));
      pending.delete(id);
      return { id, cancelled: true };
    }
    const bytes = Buffer.from(p.data, "base64");
    if (v.offset + bytes.length > UPLOAD_MAX_FILE)
      throw Error("上传文件超过大小上限");
    if (pendingBytes() + bytes.length > UPLOAD_MAX_PENDING_BYTES)
      throw Error("未完成上传总量已达上限");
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
