import { Worker } from "node:worker_threads";
import type { FileEntryWithStats, SFTPWrapper } from "ssh2";
import { z } from "zod";
import { cb } from "./ssh";
import { readRange } from "./transfer";

export const filters = {
  name: z.string().min(1).max(256).optional().describe("文件名包含的文本"),
  type: z.enum(["file", "directory", "symlink", "other"]).optional(),
  modifiedSince: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("最早修改时间，Unix 秒"),
  limit: z.number().int().positive().max(200).default(50),
  cursor: z.number().int().nonnegative().default(0),
};
export const searchOptions = {
  ...filters,
  depth: z.number().int().min(0).max(8).default(3),
};
export const contentOptions = {
  regex: z
    .boolean()
    .optional()
    .describe("按 JavaScript Unicode 正则逐行匹配，默认字面搜索"),
  query: z.string().min(1).max(256).describe("区分大小写的单行字面文本"),
  lineCursor: z.number().int().nonnegative().default(0),
  maxBytes: z.number().int().positive().max(1048576).default(262144),
};
type Options = {
  path: string;
  depth?: number;
  regex?: boolean;
  query?: string;
  lineCursor?: number;
  maxBytes?: number;
} & z.output<z.ZodObject<typeof filters>>;
async function directory(f: SFTPWrapper, path: string, signal: AbortSignal) {
  const handle = await cb<Buffer>((done) => f.opendir(path, done));
  const rows: FileEntryWithStats[] = [];
  try {
    while (true) {
      signal.throwIfAborted();
      let entries;
      try {
        entries = await cb<FileEntryWithStats[]>((done) =>
          f.readdir(handle, done),
        );
      } catch (e) {
        if ((e as { code?: number }).code === 1) break;
        throw e;
      }
      rows.push(...entries);
      if (rows.length > 20000) throw Error("目录超过 20000 项，请缩小范围");
    }
  } finally {
    try {
      await cb<void>((done) => f.close(handle, done));
    } catch {
      // 读取已完成时关闭失败不丢弃结果
    }
  }
  return rows.sort((a, b) =>
    a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
  );
}
const ignored = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "vendor",
  "__pycache__",
]);
// 目录短时缓存：实测 3000 项单目录每页重复 readdir 约 6.1s，续页游标从头重扫使整轮线性变慢。
// 仅续页（cursor>0）读缓存，首屏恒新鲜；缓存 60s、每连接最多 512 个目录，TTL 后自然失效。
// 失效语义：续页可能漏掉 60s 内新增/删除的条目，目录变化时重新从第一页查。
const DIR_TTL_MS = 60000,
  DIR_CACHE_MAX = 512;
const dirCache = new WeakMap<
  SFTPWrapper,
  Map<string, { at: number; rows: FileEntryWithStats[] }>
>();
async function directoryCached(
  f: SFTPWrapper,
  path: string,
  signal: AbortSignal,
  useCache: boolean,
) {
  if (useCache) {
    const hit = dirCache.get(f)?.get(path);
    if (hit && Date.now() - hit.at < DIR_TTL_MS) return hit.rows;
  }
  const rows = await directory(f, path, signal);
  let cache = dirCache.get(f);
  if (!cache) {
    cache = new Map();
    dirCache.set(f, cache);
  }
  cache.delete(path);
  cache.set(path, { at: Date.now(), rows });
  while (cache.size > DIR_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return rows;
}
// Web 文件页单目录列表：按 cursor/limit 分页，单目录超 20000 项由 directory() 上限报错。
export async function listEntries(
  f: SFTPWrapper,
  path: string,
  signal?: AbortSignal,
  cursor = 0,
  limit = 2000,
) {
  const timeout = AbortSignal.timeout(15000);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const rows = await directoryCached(f, path, merged, cursor > 0);
  const entries = rows.slice(cursor, cursor + limit);
  const next = cursor + entries.length;
  return {
    entries,
    total: rows.length,
    truncated: rows.length > 2000,
    cursor: next < rows.length ? next : undefined,
    hasMore: next < rows.length,
  };
}
async function* walk(
  f: SFTPWrapper,
  p: Options,
  signal: AbortSignal,
  stats: { skipped: number },
) {
  const queue = [{ path: p.path, level: 0 }];
  let visited = 0;
  for (const dir of queue) {
    let entries;
    try {
      entries = await directoryCached(
        f,
        dir.path,
        signal,
        p.cursor > 0 || (p.lineCursor ?? 0) > 0,
      );
    } catch (e) {
      signal.throwIfAborted();
      // 根目录不可读时报错；子目录无权访问只跳过该子树，不丢弃整批结果
      if (dir.level === 0) throw e;
      stats.skipped++;
      continue;
    }
    for (const entry of entries) {
      signal.throwIfAborted();
      if (++visited > 50000) throw Error("搜索超过 50000 项，请缩小范围");
      const { filename, attrs } = entry;
      if (filename.includes("/") || filename === ".." || filename === ".")
        continue;
      if (
        p.depth !== undefined &&
        (filename.startsWith(".") ||
          /\.momo-[a-f0-9]{64}(?:\.bak)?$/.test(filename) ||
          ignored.has(filename))
      )
        continue;
      const path = dir.path.replace(/\/$/, "") + "/" + filename;
      const type = attrs.isFile()
        ? "file"
        : attrs.isDirectory()
          ? "directory"
          : attrs.isSymbolicLink()
            ? "symlink"
            : "other";
      if (type === "directory" && dir.level < (p.depth ?? 0))
        queue.push({ path, level: dir.level + 1 });
      if (
        (p.name && !filename.includes(p.name)) ||
        (p.type && type !== p.type) ||
        attrs.mtime < (p.modifiedSince ?? 0)
      )
        continue;
      yield { entry, path, type };
    }
  }
}
let activePatterns = 0;
type Hit = { line: number; snippet: string };
function literalHits(
  query: string,
  text: string,
  start: number,
  limit: number,
) {
  const hits: Hit[] = [];
  const lines = text.split("\n");
  for (let i = start; i < lines.length && hits.length < limit; i++) {
    const line = lines[i]!;
    const at = line.indexOf(query);
    if (at >= 0)
      hits.push({
        line: i + 1,
        snippet: line.slice(Math.max(0, at - 80), at + query.length + 80),
      });
  }
  return hits;
}
async function regexHits(
  worker: Worker,
  query: string,
  text: string,
  start: number,
  limit: number,
) {
  const { promise, resolve } = Promise.withResolvers<Hit[]>();
  worker.once("message", resolve);
  worker.postMessage({ query, text, start, limit });
  return promise;
}
export async function search(f: SFTPWrapper, p: Options, abort?: AbortSignal) {
  const timeout = AbortSignal.timeout(15000);
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
  signal.throwIfAborted();
  let worker: Worker | undefined;
  const stop = Promise.withResolvers<never>();
  const cancel = () => stop.reject(new Error("搜索已中止或超时"));
  if (p.regex) {
    if (activePatterns >= 4) throw Error("正则搜索已达上限");
    try {
      new RegExp(p.query!, "u");
    } catch {
      throw Error("正则表达式无效");
    }
    worker = new Worker(new URL("./search-regex.ts", import.meta.url));
    worker.on("error", stop.reject);
    activePatterns++;
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([scan(f, p, signal, worker), stop.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (worker) {
      activePatterns--;
      void worker.terminate();
    }
  }
}
async function scan(
  f: SFTPWrapper,
  p: Options,
  signal: AbortSignal,
  worker?: Worker,
) {
  const entries: object[] = [];
  let index = 0,
    bytes = 0,
    scanned = 0,
    skipped = 0;
  const stats = { skipped: 0 };
  const page = (cursor?: number, lineCursor = 0) => ({
    entries,
    cursor,
    lineCursor,
    hasMore: cursor !== undefined,
    skipped: skipped + stats.skipped,
  });
  for await (const { entry, path, type } of walk(f, p, signal, stats)) {
    const current = index++;
    if (current < p.cursor) continue;
    const { size, mtime } = entry.attrs;
    if (p.query === undefined) {
      const item = p.depth === undefined ? entry : { path, type, size, mtime };
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (entries.length >= p.limit || bytes > 131072) return page(current);
      entries.push(item);
      continue;
    }
    if (type !== "file") continue;
    if (size > (p.maxBytes ?? 262144)) {
      skipped++;
      continue;
    }
    if (entries.length >= p.limit || scanned + size > 4194304)
      return page(current);
    scanned += size;
    let data;
    try {
      data = await readRange(f, path, 0, size);
    } catch {
      signal.throwIfAborted();
      skipped++;
      continue;
    }
    signal.throwIfAborted();
    if (data.size !== size || data.bytes.includes(0)) {
      skipped++;
      continue;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(data.bytes);
    } catch {
      skipped++;
      continue;
    }
    const start = current === p.cursor ? (p.lineCursor ?? 0) : 0;
    const limit = p.limit - entries.length + 1;
    const hits = worker
      ? await regexHits(worker, p.query, text, start, limit)
      : literalHits(p.query, text, start, limit);
    for (const hit of hits) {
      const item = { path, ...hit };
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (entries.length >= p.limit || bytes > 131072)
        return page(current, hit.line - 1);
      entries.push(item);
    }
  }
  return page();
}
