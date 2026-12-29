import { parentPort } from "node:worker_threads";

// 正则匹配与 SSH 事件循环隔离，主线程在取消或超时时终止本线程。
parentPort!.on(
  "message",
  ({
    query,
    text,
    start,
    limit,
  }: {
    query: string;
    text: string;
    start: number;
    limit: number;
  }) => {
    const pattern = new RegExp(query, "u");
    const lines = text.split("\n");
    const hits = [];
    for (let i = start; i < lines.length && hits.length < limit; i++) {
      const line = lines[i]!;
      const match = pattern.exec(line);
      if (!match) continue;
      hits.push({
        line: i + 1,
        snippet: line.slice(
          Math.max(0, match.index - 80),
          match.index + Math.min(256, match[0].length) + 80,
        ),
      });
    }
    parentPort!.postMessage(hits);
  },
);
