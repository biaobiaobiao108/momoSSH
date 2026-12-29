import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
export const dir = process.env.DATA_DIR || "data";
mkdirSync(dir, { recursive: true, mode: 0o700 });
try {
  if ((statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
} catch {
  // 目录刚由 mkdirSync 创建时 stat 必成功；失败保留原错误语义，由后续打开数据库报错
}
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
for (const suffix of ["", "-wal", "-shm"]) {
  try {
    chmodSync(dir + "/momo.sqlite" + suffix, 0o600);
  } catch {
    // 文件尚不存在时跳过，创建后在下方收紧
  }
}
db.run("PRAGMA journal_mode=WAL");
db.run("PRAGMA synchronous=FULL");
db.run("PRAGMA cache_size=-16000");
db.run("PRAGMA temp_store=MEMORY");
for (const suffix of ["", "-wal", "-shm"]) {
  try {
    chmodSync(dir + "/momo.sqlite" + suffix, 0o600);
  } catch {
    // WAL 辅助文件可能尚未生成，下次启动会再次收紧
  }
}
db.run(
  "CREATE TABLE IF NOT EXISTS records(k TEXT,id TEXT,v TEXT,PRIMARY KEY(k,id))",
);
db.run(
  "CREATE TABLE IF NOT EXISTS audit(t INTEGER,actor TEXT,host TEXT,action TEXT,result TEXT)",
);
const byKey = db.prepare("select v from records where k=?");
const insertRecord = db.prepare("insert or replace into records values(?,?,?)");
const deleteRecord = db.prepare("delete from records where k=? and id=?");
for (const field of ["requestId", "detail"]) {
  if (
    !db
      .query("select 1 from pragma_table_info('audit') where name=?")
      .get(field)
  )
    db.run("alter table audit add column " + field + " TEXT");
}
const insertAudit = db.prepare(
  "insert into audit(t,actor,host,action,result,requestId,detail) values(?,?,?,?,?,?,?)",
);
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
// 返回缓存数组的浅拷贝，调用方筛选/排序不会污染缓存；坏数据 schema.parse 抛错。
const cache = new Map<string, unknown[]>();
export function list<T>(k: string, schema: z.ZodType<T>): T[] {
  const hit = cache.get(k);
  if (hit) return [...(hit as T[])];
  const rows = byKey.all(k) as { v: string }[];
  const parsed = rows.map((r) => schema.parse(JSON.parse(r.v)));
  cache.set(k, parsed);
  return [...parsed];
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
export function audit(
  actor: string,
  h: string,
  action: string,
  result: string,
  requestId: string = crypto.randomUUID(),
  detail: unknown = {},
) {
  try {
    insertAudit.run(
      Date.now(),
      actor,
      h,
      action,
      result,
      requestId,
      JSON.stringify(detail),
    );
  } catch {
    throw Error("审计写入失败，操作结果可能未知，请先核实");
  }
}
export const hosts = () => list("host", host);
export function allowed() {
  return hosts().filter((h) => h.enabled);
}
