import type { SFTPWrapper, Stats } from "ssh2";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { cb, publish } from "./ssh";
import { token, hash } from "./store";
const pending = new Map<
  string,
  {
    actor: string;
    host: string;
    path: string;
    offset: number;
    digest: ReturnType<typeof createHash>;
    busy: boolean;
    last: number;
  }
>();
setInterval(() => {
  for (const [id, v] of pending)
    if (!v.busy && Date.now() - v.last > 3600000) pending.delete(id);
}, 60000).unref();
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
) {
  const id = p.id ?? token();
  if (!p.id)
    pending.set(id, {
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
    v.actor !== actor ||
    v.host !== p.host ||
    v.path !== p.path ||
    v.busy ||
    (!p.cancel && p.offset !== v.offset)
  )
    throw Error("上传 ID 或偏移量无效");
  const tmp = p.path + ".momo-" + id;
  v.busy = true;
  try {
    if (p.cancel) {
      if (p.id) await cb<void>((done) => f.unlink(tmp, done));
      pending.delete(id);
      return { id, cancelled: true };
    }
    const bytes = Buffer.from(p.data, "base64");
    if (p.id) {
      const st = await cb<Stats>((done) => f.lstat(tmp, done));
      if (!st.isFile() || st.size !== v.offset) throw Error("临时文件已更改");
    }
    await cb<void>((done) =>
      f.writeFile(tmp, bytes, { flag: p.id ? "a" : "wx", mode: 384 }, done),
    );
    v.offset += bytes.length;
    v.digest.update(bytes);
    const result = {
      id,
      offset: v.offset,
      sha256: v.digest.copy().digest("hex"),
    };
    if (p.finish) {
      const verify = createHash("sha256");
      for await (const b of f.createReadStream(tmp)) verify.update(b as Buffer);
      if (verify.digest("hex") !== result.sha256) throw Error("文件校验失败");
      await publish(f, tmp, p.path);
      pending.delete(id);
    }
    return result;
  } catch (e) {
    if (!p.id) pending.delete(id);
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
    await pipeline(
      source.createReadStream(path),
      dest.createWriteStream(tmp, { handle }),
      { signal },
    );
    signal?.throwIfAborted();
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
