import { test, expect } from "bun:test";
import { download } from "../app/api";
test("下载限制并发，乱序完成时按偏移组装", async () => {
  const chunk = 1048576;
  const meta = { size: chunk * 7 + 1, mtime: 1 };
  let active = 0,
    peak = 0;
  const blob = await download(
    meta,
    async (offset, limit) => {
      peak = Math.max(++active, peak);
      await Bun.sleep(offset === 0 ? 20 : 1);
      active--;
      const end = Math.min(meta.size, offset + limit);
      return {
        ...meta,
        offset: end,
        data: Buffer.alloc(end - offset, offset / chunk).toString("base64"),
      };
    },
    () => {},
  );
  expect(peak).toBe(6);
  expect(blob.size).toBe(meta.size);
  const data = await blob.bytes();
  for (let i = 0; i < 8; i++) expect(data[i * chunk]).toBe(i);
});
test("空文件也校验修改时间", async () => {
  const empty = { size: 0, mtime: 1, offset: 0, data: "" };
  expect(
    (
      await download(
        empty,
        () => Promise.resolve(empty),
        () => {},
      )
    ).size,
  ).toBe(0);
  await expect(
    download(
      empty,
      () => Promise.resolve({ ...empty, mtime: 2 }),
      () => {},
    ),
  ).rejects.toThrow("文件已变化");
});
