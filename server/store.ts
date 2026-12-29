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
db.run(
  "CREATE TABLE IF NOT EXISTS records(k TEXT,id TEXT,v TEXT,PRIMARY KEY(k,id))",
);
db.run(
  "CREATE TABLE IF NOT EXISTS audit(t INTEGER,actor TEXT,host TEXT,action TEXT,result TEXT)",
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
export const grant = z.object({
  id: name,
  hosts: z.array(name),
  digest: z.string(),
});
export const credential = z
  .object({
    id: name,
    password: z.string().optional(),
    privateKey: z.string().optional(),
    passphrase: z.string().optional(),
  })
  .refine((c) => c.password || c.privateKey);
export function list<T>(k: string, schema: z.ZodType<T>): T[] {
  return db
    .query<{ v: string }, [string]>("select v from records where k=?")
    .all(k)
    .map((r) => schema.parse(JSON.parse(r.v)));
}
export function put<T extends { id: string }>(k: string, v: T) {
  db.run("insert or replace into records values(?,?,?)", [
    k,
    v.id,
    JSON.stringify(v),
  ]);
}
export function remove(k: string, id: string) {
  db.run("delete from records where k=? and id=?", [k, id]);
}
const vault = z.object({ id: name, iv: z.string(), cipher: z.string() });
export function keys() {
  return list("key", vault).map((v) => v.id);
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
  const v = list("key", vault).find((x) => x.id === id);
  if (!v) throw Error("凭据不存在");
  return credential.parse(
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
}
export function audit(
  actor: string,
  h: string,
  action: string,
  result: string,
) {
  db.run("insert into audit values(?,?,?,?,?)", [
    Date.now(),
    actor,
    h,
    action,
    result,
  ]);
}
export const hosts = () => list("host", host);
export const grants = () => list("grant", grant);
export function allowed(actor: string) {
  if (actor === "") return hosts();
  const ids = grants().find((g) => g.digest === actor)?.hosts;
  return hosts().filter((h) => h.enabled && ids?.includes(h.id));
}
