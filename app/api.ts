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
  tokens: { id: string; hosts: string[] }[];
  audit: {
    t: number;
    actor: string;
    host: string;
    action: string;
    result: string;
  }[];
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
): Promise<T> {
  const res = await fetch("/" + key, {
    method: "POST",
    body: key === "login" ? String(p) : JSON.stringify(p),
  });
  const value = await res.json();
  if (!res.ok) throw Error(value.error || res.statusText);
  return value;
}
