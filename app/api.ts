export type Tab = { id: string; host: string };
export type Host = {
  id: string;
  address: string;
  port: number;
  username: string;
  os: string;
  group: string;
  notes: string;
  credential: string;
  jump?: string;
  enabled: boolean;
  fingerprint: string;
};
export type State = {
  hosts: Host[];
  keys: string[];
};
export type AuditRow = {
  rowid: number;
  t: number;
  actor: string;
  host: string;
  action: string;
  result: string;
  requestId: string | null;
};
export type Job = Tab & { state: string; exitCode: number | null };
export type Prefs = {
  theme: string;
  size: number;
  line: number;
  cursor: "block" | "bar" | "underline";
  compact: boolean;
  reduce: boolean;
  list: boolean;
};
export async function api<T = unknown>(
  key: string,
  p: unknown = {},
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch("/" + key, {
    method: "POST",
    body: key === "login" ? String(p) : JSON.stringify(p),
    signal,
  });
  const value: unknown = await res.json();
  if (!res.ok)
    throw Error(
      typeof value === "object" &&
        value !== null &&
        "error" in value &&
        typeof value.error === "string"
        ? value.error
        : res.statusText,
    );
  return value as T;
}
export function b64encode(bytes: Uint8Array) {
  let s = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk)
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}
export function b64decode(text: string) {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

type Metadata = { size: number; mtime: number };
export async function download(
  { size, mtime }: Metadata,
  read: (
    offset: number,
    limit: number,
  ) => Promise<Metadata & { offset: number; data: string }>,
  advance: (bytes: number, total: number) => void,
) {
  const chunk = 1048576;
  const parts: Blob[] = [];
  const count = Math.max(1, Math.ceil(size / chunk));
  let next = 0,
    received = 0;
  async function worker() {
    while (next < count) {
      const index = next++;
      const offset = index * chunk;
      const b = await read(offset, chunk);
      const bytes = b64decode(b.data);
      if (
        b.size !== size ||
        b.mtime !== mtime ||
        b.offset !== Math.min(size, offset + chunk) ||
        bytes.length !== b.offset - offset
      )
        throw Error("文件已变化，请刷新目录");
      parts[index] = new Blob([bytes]);
      received += bytes.length;
      advance(received, size);
    }
  }
  await Promise.all(Array.from({ length: Math.min(count, 6) }, worker));
  return new Blob(parts);
}
