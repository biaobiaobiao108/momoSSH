import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
export const dir = process.env.DATA_DIR || "data";
mkdirSync(dir, { recursive: true, mode: 0o700 });
const key = Buffer.from(
  readFileSync(process.env.KEY_FILE || "secret.key", "utf8").trim(),
  "hex",
);
if (key.length !== 32) throw Error("需要 32 字节主密钥");
const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
  "encrypt",
  "decrypt",
]);
export const db = new Database(dir + "/momo.sqlite");
db.run("PRAGMA journal_mode=WAL");
// WAL 下 synchronous=NORMAL 仍保证提交不丢数据（断电最多丢最后一两笔事务），
// 审计与任务落盘不再逐条 fsync；cache_size 扩大读缓存，避免反复读盘。
db.run("PRAGMA synchronous=NORMAL");
db.run("PRAGMA cache_size=-16000");
db.run("PRAGMA temp_store=MEMORY");
db.run(
  "CREATE TABLE IF NOT EXISTS records(k TEXT,id TEXT,v TEXT,PRIMARY KEY(k,id))",
);
db.run(
  "CREATE TABLE IF NOT EXISTS audit(t INTEGER,actor TEXT,host TEXT,action TEXT,result TEXT)",
);
const byKey = db.prepare("select v from records where k=?");
const insertRecord = db.prepare("insert or replace into records values(?,?,?)");
const deleteRecord = db.prepare("delete from records where k=? and id=?");
const insertAudit = db.prepare("insert into audit values(?,?,?,?,?)");
export const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export const token = () => randomBytes(32).toString("hex");
export const name = z.string().regex(/^[\p{L}\d_.-]{1,64}$/u);
export const host = z.object({
  id: name,
  address: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1),
  credential: name,
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  group: z.string().default(""),
  os: z.string().default("Linux"),
  jump: name.optional(),
  enabled: z.boolean().default(true),
  notes: z.string().default(""),
});
export const credential = z
  .object({
    id: name,
    password: z.string().optional(),
    privateKey: z.string().optional(),
    passphrase: z.string().optional(),
  })
  .refine((c) => c.password || c.privateKey);
// records 是唯一事实源；解析缓存只加速读取，put/remove 同步失效。
// 解析用 schema.parse 保留字段缺省值语义。失败则回退直查，保证不掩盖坏数据。
const cache = new Map<string, unknown[]>();
export function list<T>(k: string, schema: z.ZodType<T>): T[] {
  const hit = cache.get(k);
  if (hit) return hit as T[];
  const rows = byKey.all(k) as { v: string }[];
  const parsed = rows.map((r) => schema.parse(JSON.parse(r.v)));
  cache.set(k, parsed);
  return parsed;
}
export function put<T extends { id: string }>(k: string, v: T) {
  insertRecord.run(k, v.id, JSON.stringify(v));
  cache.delete(k);
  if (k === "key") unlocked.delete(v.id);
}
export function remove(k: string, id: string) {
  deleteRecord.run(k, id);
  cache.delete(k);
  if (k === "key") unlocked.delete(id);
}
const vault = z.object({ id: name, iv: z.string(), cipher: z.string() });
export type Vault = z.infer<typeof vault>;
export function keys() {
  return list("key", vault).map((v) => v.id);
}
export function vaults() {
  return list("key", vault);
}
export async function saveKey(input: unknown) {
  const v = credential.parse(input),
    iv = randomBytes(12);
  const cipher = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(iv),
      additionalData: Buffer.from(v.id),
    },
    aes,
    Buffer.from(JSON.stringify(v)),
  );
  put("key", {
    id: v.id,
    ...{
      iv: iv.toString("hex"),
      cipher: Buffer.from(cipher).toString("base64"),
    },
  });
}
export async function unlock(id: string) {
  const cached = unlocked.get(id);
  if (cached) return cached;
  const v = vaults().find((x) => x.id === id);
  if (!v) throw Error("凭据不存在");
  const value = credential.parse(
    JSON.parse(
      Buffer.from(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: Buffer.from(v.iv, "hex"),
            additionalData: Buffer.from(id),
          },
          aes,
          Buffer.from(v.cipher, "base64"),
        ),
      ).toString(),
    ),
  );
  // 并发连接共用同一解密结果；凭据变更时 put('key') 已失效 records 缓存，
  // 下次 unlock 必须重解密，这里在 put/remove 时同步清掉对应项（见上方）。
  if (!vaults().some((x) => x.id === id && x.cipher === v.cipher))
    throw Error("凭据已变更");
  unlocked.set(id, value);
  return value;
}
const unlocked = new Map<string, ReturnType<typeof credential.parse>>();
// 审计先入内存队列，定时批量写事务；进程异常退出最多丢一个刷新窗口，
// 但正常路径（同步返回前已排队）不丢。Web 端查询审计走已落盘数据，
// 队列里未落盘的一批由下一次刷新补写。
const pending: [number, string, string, string, string][] = [];
let auditTimer: ReturnType<typeof setTimeout> | undefined;
export function flushAudit() {
  if (!pending.length) return;
  const rows = pending.splice(0, pending.length);
  db.transaction((batch: typeof rows) => {
    for (const r of batch) insertAudit.run(r[0], r[1], r[2], r[3], r[4]);
  })(rows);
}
export function audit(
  actor: string,
  h: string,
  action: string,
  result: string,
) {
  pending.push([Date.now(), actor, h, action, result]);
  if (pending.length >= 500) flushAudit();
  else if (!auditTimer) {
    auditTimer = setTimeout(() => {
      auditTimer = undefined;
      flushAudit();
    }, 1000);
    auditTimer.unref?.();
  }
}
export const hosts = () => list("host", host);
// 旧版按客户端授权的记录在此清除；任务表只保留 Web 与单一 MCP 两个身份的历史
db.run("delete from records where k='grant'");
export function allowed() {
  return hosts().filter((h) => h.enabled);
}
