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
// 同一句柄流水线读目录：同一时刻在途 40 个 readdir，服务端的 READDIR
// 状态机按序应答，后到者等前批读尽记 EOF。实测 3000 项约 0.84s（顺序 5.3s）。
const READDIR_INFLIGHT = 40;
async function directory(f: SFTPWrapper, path: string, signal: AbortSignal) {
  const handle = await cb<Buffer>((done) => f.opendir(path, done));
  const rows: FileEntryWithStats[] = [];
  let eof = false,
    issued = 0,
    failed: unknown;
  let signalFired = false;
  const onAbort = () => {
    signalFired = true;
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const pending: Promise<FileEntryWithStats[]>[] = [];
    const launch = () => {
      const pr = cb<FileEntryWithStats[]>((done) =>
        f.readdir(handle, done),
      ).then(
        (v) => v,
        (e) => {
          if ((e as { code?: number }).code === 1) {
            eof = true;
            return [] as FileEntryWithStats[];
          }
          failed = e;
          throw e;
        },
      );
      // 被取代的在途请求拒绝先接管，避免等其完成前 unhandledRejection
      pr.catch(() => undefined);
      return pr;
    };
    while (!eof && !failed) {
      if (signal.aborted) signal.throwIfAborted();
      while (pending.length < READDIR_INFLIGHT && !eof && !failed) {
        pending.push(launch());
        issued++;
        if (rows.length + issued > 20000)
          throw Error("目录超过 20000 项，请缩小范围");
      }
      const batch = await Promise.all(pending.splice(0));
      if (signalFired || signal.aborted) signal.throwIfAborted();
      for (const entries of batch) rows.push(...entries);
      if (rows.length > 20000) throw Error("目录超过 20000 项，请缩小范围");
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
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
  // 按层并行：同层目录同时 opendir+流水线 readdir，保持 BFS 产出顺序，
  // 游标按 index 计数不依赖完成顺序。根目录失败上抛，子目录记 skipped 跳子树。
  let levelDirs = [{ path: p.path, level: 0 }];
  let visited = 0;
  while (levelDirs.length) {
    const useCache = p.cursor > 0 || (p.lineCursor ?? 0) > 0;
    const listings = await Promise.all(
      levelDirs.map((dir) =>
        directoryCached(f, dir.path, signal, useCache).then(
          (rows) => ({ dir, rows }),
          (e: unknown) => {
            signal.throwIfAborted();
            if (dir.level === 0) throw e;
            stats.skipped++;
            return { dir, rows: null as FileEntryWithStats[] | null };
          },
        ),
      ),
    );
    const nextDirs: { path: string; level: number }[] = [];
    for (const { dir, rows } of listings) {
      if (!rows) continue;
      for (const entry of rows) {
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
          nextDirs.push({ path, level: dir.level + 1 });
        if (
          (p.name && !filename.includes(p.name)) ||
          (p.type && type !== p.type) ||
          attrs.mtime < (p.modifiedSince ?? 0)
        )
          continue;
        yield { entry, path, type };
      }
    }
    levelDirs = nextDirs;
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
// 内容扫描预取：事件按遍历序排队，窗口内并行发起 readRange、按序消费。
// skipped 与扫描预算只在消费事件时计，故超限返回页与原顺序版一致；
// 预取超出的已读字节至多窗口内 4 个文件，不影响结果与统计。
const SCAN_PREFETCH = 4;
type ScanEvent =
  | { kind: "skip"; current: number }
  | {
      kind: "file";
      current: number;
      path: string;
      size: number;
      result: Promise<{ bytes: Buffer; size: number } | null>;
    };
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
  const queue: ScanEvent[] = [];
  let exhausted = false;
  const gen = walk(f, p, signal, stats)[Symbol.asyncIterator]();
  const fill = async () => {
    while (!exhausted && queue.length < SCAN_PREFETCH) {
      const nxt = await gen.next();
      if (nxt.done) {
        exhausted = true;
        break;
      }
      const { entry, path, type } = nxt.value;
      const current = index++;
      if (current < p.cursor) continue;
      const { size } = entry.attrs;
      if (type !== "file") continue;
      if (size > (p.maxBytes ?? 262144)) {
        queue.push({ kind: "skip", current });
        continue;
      }
      const result = readRange(f, path, 0, size).then(
        (d) => ({ bytes: d.bytes, size: d.size }),
        () => null,
      );
      void result.catch(() => undefined);
      queue.push({ kind: "file", current, path, size, result });
    }
  };
  if (p.query === undefined) {
    for (;;) {
      const nxt = await gen.next();
      if (nxt.done) break;
      const { entry, path, type } = nxt.value;
      const current = index++;
      if (current < p.cursor) continue;
      const { size, mtime } = entry.attrs;
      const item = p.depth === undefined ? entry : { path, type, size, mtime };
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (entries.length >= p.limit || bytes > 131072) return page(current);
      entries.push(item);
    }
    return page();
  }
  for (;;) {
    await fill();
    const ev = queue.shift();
    if (!ev) break;
    if (ev.kind === "skip") {
      skipped++;
      continue;
    }
    if (entries.length >= p.limit || scanned + ev.size > 4194304)
      return page(ev.current);
    scanned += ev.size;
    const data = await ev.result;
    if (data === null) {
      signal.throwIfAborted();
      skipped++;
      continue;
    }
    signal.throwIfAborted();
    if (data.size !== ev.size || data.bytes.includes(0)) {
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
    const start = ev.current === p.cursor ? (p.lineCursor ?? 0) : 0;
    const limit = p.limit - entries.length + 1;
    const hits = worker
      ? await regexHits(worker, p.query, text, start, limit)
      : literalHits(p.query, text, start, limit);
    for (const hit of hits) {
      const item = { path: ev.path, ...hit };
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (entries.length >= p.limit || bytes > 131072)
        return page(ev.current, hit.line - 1);
      entries.push(item);
    }
  }
  return page();
}
