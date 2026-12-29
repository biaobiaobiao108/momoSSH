import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { EditorView, basicSetup } from "codemirror";
import { json } from "@codemirror/lang-json";
import "./style.css";
type Row = Record<string, string>;
type Tab = { id: string; host: string };
type State = {
  hosts: Row[];
  keys: string[];
  tokens: { id: string; hosts: string[] }[];
  audit: Row[];
};
async function api<T = Row>(key: string, p: unknown = {}): Promise<T> {
  const res = await fetch("/" + key, {
    method: "POST",
    body: key === "login" ? String(p) : JSON.stringify(p),
  });
  const value = await res.json();
  if (!res.ok) throw Error(value.error || res.statusText);
  return value;
}
function Shell({ tab }: { tab: Tab }) {
  const send = useRef<(s: string) => void>(() => {});
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: "ui-monospace,monospace",
      theme: {
        background: "#11161d",
        foreground: "#dae4eb",
        cursor: "#5ee2c1",
      },
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(ref.current!);
    const ws = new WebSocket("/socket?id=" + tab.id);
    function resize() {
      if (ref.current?.clientWidth && ws.readyState === 1) {
        fit.fit();
        ws.send(t.cols + "," + t.rows);
      }
    }
    ws.onopen = () => {
      resize();
      t.focus();
    };
    ws.onmessage = (e) => t.write(e.data);
    ws.onclose = () => t.writeln("\r\n[连接已关闭]");
    send.current = (d) => {
      if (ws.readyState === 1) ws.send(new TextEncoder().encode(d));
      t.focus();
    };
    t.onData((d) => {
      if (ws.readyState === 1) ws.send(new TextEncoder().encode(d));
    });
    const ob = new ResizeObserver(resize);
    ob.observe(ref.current!);
    return () => {
      ob.disconnect();
      ws.close();
      t.dispose();
    };
  }, [tab.id]);
  return (
    <>
      <div className="shell" ref={ref} />
      <div className="keys">
        {Object.entries({
          Esc: "\x1b",
          Tab: "\t",
          "Ctrl C": "\x03",
          "Ctrl D": "\x04",
          "←": "\x1b[D",
          "↑": "\x1b[A",
          "↓": "\x1b[B",
          "→": "\x1b[C",
        }).map(([label, key]) => (
          <button key={label} onClick={() => send.current(key)}>
            {label}
          </button>
        ))}
      </div>
    </>
  );
}
function Files({ host }: { host: string }) {
  const [backup, B] = useState(""),
    [path, P] = useState("."),
    [rows, R] = useState<
      { filename: string; attrs: { mode: number; size: number } }[]
    >([]),
    [file, F] = useState<Row>();
  const [progress, report] = useState<string>();
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  async function transfer(
    name: string,
    run: (
      signal: AbortSignal,
      advance: (n: number, size: number) => void,
    ) => Promise<void>,
  ) {
    if (current.current) throw Error("已有传输在进行");
    const controller = new AbortController();
    current.current = controller;
    report(name);
    try {
      await run(controller.signal, (n, size) =>
        report(name + " · " + Math.round((n * 100) / Math.max(1, size)) + "%"),
      );
    } finally {
      current.current = null;
      report(undefined);
    }
  }
  const ed = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null);
  const ls = React.useCallback(
    async (p: string) => {
      B("");
      const r = await api<typeof rows>("list_directory", { host, path: p });
      R(r);
      P(p);
      F(undefined);
    },
    [host],
  );
  useEffect(() => {
    void ls(".");
  }, [ls]);
  useEffect(() => {
    if (file) {
      view.current = new EditorView({
        parent: ed.current!,
        doc: file.data,
        extensions: [
          basicSetup,
          ...(file.path.endsWith(".json") ? [json()] : []),
        ],
      });
      return () => view.current?.destroy();
    }
  }, [file]);
  async function open(p: string) {
    const r = await api("read_file", {
      host,
      path: p,
      limit: 8388608,
      base64: true,
    });
    if (!r.version) throw Error("文件超过编辑上限，请下载");
    const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
    F({
      ...r,
      path: p,
      data: new TextDecoder("utf8", { fatal: true }).decode(bytes),
    });
  }
  return (
    <section>
      {progress && (
        <article>
          {progress}
          <button onClick={() => current.current?.abort()}>取消传输</button>
        </article>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ls(path);
        }}
      >
        <input value={path} onChange={(e) => P(e.target.value)} />
        <button>打开目录</button>
      </form>
      {file ? (
        <>
          <header>
            {file.path}
            <button
              onClick={async () => {
                const r = await api("write_file", {
                  host,
                  path: file.path,
                  version: file.version,
                  data: view.current!.state.doc.toString(),
                });
                B(r.backup);
                alert("已保存，备份 " + r.backup);
                await open(file.path);
              }}
            >
              保存
            </button>
            {backup && (
              <button
                onClick={async () => {
                  await api("restore_file", {
                    host,
                    path: file.path,
                    version: file.version,
                    backup,
                  });
                  B("");
                  await open(file.path);
                }}
              >
                恢复备份
              </button>
            )}
            <button
              onClick={() => {
                F(undefined);
                B("");
              }}
            >
              返回
            </button>
          </header>
          <div className="editor" ref={ed} />
        </>
      ) : (
        <>
          <button onClick={() => ls(path + "/..")}>↑ 上一级</button>
          <button
            onClick={async () => {
              const n = prompt("新目录名");
              if (n) {
                await api("manage_file", {
                  host,
                  path: path + "/" + n,
                  op: "mkdir",
                });
                await ls(path);
              }
            }}
          >
            新建目录
          </button>
          <button
            onClick={async () => {
              const n = prompt("新文件名");
              if (n) {
                await api("write_file", {
                  host,
                  path: path + "/" + n,
                  data: "",
                });
                await ls(path);
                await open(path + "/" + n);
              }
            }}
          >
            新建文件
          </button>
          <input
            type="file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              e.target.value = "";
              await transfer(f.name, async (signal, advance) => {
                const dest = path + "/" + f.name;
                let id: string | undefined,
                  offset = 0;
                try {
                  do {
                    signal.throwIfAborted();
                    const data = new Uint8Array(
                      await f.slice(offset, offset + 1048576).arrayBuffer(),
                    );
                    const r = await api<{ id: string; offset: number }>(
                      "upload_chunk",
                      {
                        host,
                        path: dest,
                        id,
                        offset,
                        data: data.toBase64(),
                        finish: offset + data.length === f.size,
                      },
                    );
                    id = r.id;
                    offset = r.offset;
                    advance(offset, f.size);
                  } while (offset < f.size);
                } catch (e) {
                  if (id)
                    await api("upload_chunk", {
                      host,
                      path: dest,
                      id,
                      offset,
                      data: "",
                      cancel: true,
                    });
                  throw e;
                }
              });
              await ls(path);
            }}
          />
          {rows.map((r) => {
            const p = path + "/" + r.filename,
              dir = (r.attrs.mode & 61440) === 16384;
            return (
              <article key={r.filename}>
                <button onClick={() => (dir ? ls(p) : open(p))}>
                  {dir ? "▸ " : ""}
                  {r.filename}
                </button>
                <small>{r.attrs.size} B</small>
                {!dir && (
                  <button
                    onClick={async () => {
                      await transfer(r.filename, async (signal, advance) => {
                        const parts: BlobPart[] = [];
                        let offset = 0,
                          mtime: number | undefined;
                        do {
                          signal.throwIfAborted();
                          const b = await api<{
                            data: string;
                            size: number;
                            mtime: number;
                            offset: number;
                          }>("read_chunk", {
                            host,
                            path: p,
                            offset,
                            limit: 1048576,
                          });
                          if (
                            b.size !== r.attrs.size ||
                            (mtime !== undefined && mtime !== b.mtime) ||
                            (b.offset === offset && b.size > 0)
                          )
                            throw Error("文件已变化，请刷新目录");
                          mtime = b.mtime;
                          parts.push(Uint8Array.fromBase64(b.data));
                          offset = b.offset;
                          advance(offset, b.size);
                        } while (offset < r.attrs.size);
                        signal.throwIfAborted();
                        const a = document.createElement("a");
                        a.href = URL.createObjectURL(new Blob(parts));
                        a.download = r.filename;
                        a.click();
                        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
                      });
                    }}
                  >
                    下载
                  </button>
                )}
                <button
                  onClick={async () => {
                    const to = prompt("移动到", p);
                    if (to && to !== p) {
                      await api("manage_file", {
                        host,
                        path: p,
                        op: "rename",
                        to,
                      });
                      await ls(path);
                    }
                  }}
                >
                  移动
                </button>
                {!dir && (
                  <button
                    onClick={async () => {
                      const toHost = prompt("目标设备", host),
                        to = toHost && prompt("目标路径", p);
                      if (to) {
                        await api("transfer_file", {
                          host,
                          path: p,
                          toHost,
                          to,
                        });
                        await ls(path);
                      }
                    }}
                  >
                    复制
                  </button>
                )}
                <button
                  onClick={async () => {
                    if (confirm("删除 " + p + "？")) {
                      await api("manage_file", {
                        host,
                        path: p,
                        op: dir ? "rmdir" : "unlink",
                      });
                      await ls(path);
                    }
                  }}
                >
                  删除
                </button>
              </article>
            );
          })}
        </>
      )}
    </section>
  );
}
function Brand() {
  return (
    <h2 className="brand">
      <img src="/icon.svg" width="32" height="32" alt="" />
      MoMo SSH
    </h2>
  );
}
function App() {
  const [filter, Filter] = useState(""),
    [state, S] = useState<State>(),
    [error, E] = useState(""),
    [page, G] = useState("终端"),
    [host, H] = useState(""),
    [tabs, T] = useState<Tab[]>([]),
    [active, A] = useState(""),
    [query, Q] = useState(""),
    [url, U] = useState(""),
    [jobs, J] = useState<Row[]>([]),
    [log, L] = useState(""),
    [split, D] = useState(""),
    [side, Side] = useState(false),
    [live, Live] = useState<Tab[]>([]),
    [edit, B] = useState<Row>({});
  async function reload() {
    S(await api<State>("state"));
    J(await api<Row[]>("list_jobs"));
  }
  useEffect(() => {
    window.onunhandledrejection = (e) => {
      e.preventDefault();
      E(String(e.reason.message || e.reason));
    };
    void reload().catch((e) => {
      if (e.message !== "请登录") E(e.message);
    });
  }, []);
  useEffect(() => {
    if (page !== "任务") return;
    const t = setInterval(() => void api<Row[]>("list_jobs").then(J), 3000);
    return () => clearInterval(t);
  }, [page]);
  const warn = error && (
    <button className="error" onClick={() => E("")}>
      {error} ×
    </button>
  );
  if (!state)
    return (
      <main>
        <form
          className="login"
          onSubmit={async (e) => {
            e.preventDefault();
            await api("login", new FormData(e.currentTarget).get("password"));
            E("");
            await reload();
          }}
        >
          <Brand />
          <input
            name="password"
            autoComplete="current-password"
            type="password"
            placeholder="管理员密码"
            required
          />
          <button className="primary">登录</button>
          {warn}
        </form>
      </main>
    );
  async function connect(h: string) {
    const tab = await api<Tab>("open_session", { host: h });
    T((t) => [...t, tab]);
    A(tab.id);
    H(h);
    G("终端");
  }
  function del(kind: string, id: string) {
    return async () => {
      if (confirm("删除 " + id + "？")) {
        await api("remove", { kind, id });
        await reload();
      }
    };
  }
  function values(form: HTMLFormElement) {
    const fd = new FormData(form);
    const v = Object.fromEntries(fd);
    return {
      ...v,
      port: Number(v.port || 22),
      jump: v.jump || undefined,
      hosts: fd.getAll("hosts"),
      enabled: fd.has("enabled"),
      privateKey: v.privateKey || undefined,
      password: v.password || undefined,
      passphrase: v.passphrase || undefined,
    };
  }
  function submit(op: string) {
    return async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const f = e.currentTarget;
      const v = values(f);
      const r = await api(op, v);
      if (op === "host") H(String(new FormData(f).get("id")));
      U(r.url || "");
      B({});
      f.reset();
      await reload();
    };
  }
  return (
    <>
      <aside>
        <Brand />
        <input
          placeholder="搜索设备"
          value={query}
          onChange={(e) => Q(e.target.value)}
        />
        <nav>
          {state.hosts
            .filter((h) => (h.id + h.group).includes(query))
            .map((h) => (
              <button
                key={h.id}
                className={host === h.id ? "selected" : ""}
                onClick={() => {
                  H(h.id);
                  if (page === "终端" && tabs.find((t) => t.host === h.id))
                    A(tabs.find((t) => t.host === h.id)!.id);
                }}
                onDoubleClick={() => connect(h.id)}
              >
                {h.id}
                <small>{h.group || h.os}</small>
              </button>
            ))}
        </nav>
        <button
          className="primary"
          onClick={() => {
            B({});
            G("设备");
          }}
        >
          ＋ 添加设备
        </button>
        {["凭据", "授权", "审计"].map((p) => (
          <button
            key={p}
            onClick={() => {
              G(p);
              U("");
              void reload();
            }}
          >
            {p}
          </button>
        ))}
        <button
          onClick={async () => {
            await api("logout");
            location.reload();
          }}
        >
          退出登录
        </button>
      </aside>
      <main>
        <header>
          {["终端", "文件", "任务", "设备"].map((p) => (
            <button
              className={page === p ? "selected" : ""}
              key={p}
              onClick={() => G(p)}
            >
              {p}
            </button>
          ))}
          <small>{host}</small>
          <button disabled={!host} onClick={() => connect(host)}>
            ＋ 连接
          </button>
        </header>
        {warn}
        <div className="workspace" hidden={page !== "终端"}>
          <header>
            <button
              onClick={async () => {
                const pending = (await api<Tab[]>("list_sessions")).filter(
                  (s) => !tabs.some((t) => t.id === s.id),
                );
                Live(pending);
                if (!pending.length) E("没有其他活动会话");
              }}
            >
              恢复会话
            </button>
            {live.map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  T([...tabs, t]);
                  A(t.id);
                  H(t.host);
                  Live([]);
                }}
              >
                接管 {t.host} · {t.id.slice(0, 5)}
              </button>
            ))}
            {tabs.map((t) => (
              <span key={t.id}>
                <button
                  className={active === t.id ? "selected" : ""}
                  onClick={() => {
                    A(t.id);
                    H(t.host);
                  }}
                >
                  {t.host}
                </button>
                <button
                  onClick={async () => {
                    if (confirm("结束远端会话？取消将仅断开工作台。"))
                      await api("close_session", { id: t.id });
                    T(tabs.filter((x) => x !== t));
                    if (active === t.id) A(tabs.find((x) => x !== t)?.id || "");
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {active && (
              <button onClick={() => Side(!side)}>
                {side ? "收起文件" : "并排文件"}
              </button>
            )}
            {tabs.length > 1 && (
              <button
                onClick={() =>
                  D(split === "" ? "row" : split === "row" ? "column" : "")
                }
              >
                分屏
              </button>
            )}
          </header>
          {!tabs.length && (
            <center>
              <h2>{host || "连接第一台设备"}</h2>
              <button
                className="primary"
                onClick={() =>
                  host ? connect(host) : G(state.keys.length ? "设备" : "凭据")
                }
              >
                {host
                  ? "打开终端"
                  : state.keys.length
                    ? "添加设备"
                    : "添加 SSH 凭据"}
              </button>
            </center>
          )}
          <div className={"panes " + split}>
            {tabs.map((t) => (
              <div
                hidden={
                  active !== t.id &&
                  (!split || tabs.find((x) => x.id !== active)?.id !== t.id)
                }
                key={t.id}
              >
                <Shell tab={t} />
              </div>
            ))}
            {side &&
              active &&
              tabs
                .filter((t) => t.id === active)
                .map((t) => <Files key={t.host + ":files"} host={t.host} />)}
          </div>
        </div>
        {page === "文件" &&
          (host ? (
            <Files key={host} host={host} />
          ) : (
            <section>请先选择设备</section>
          ))}
        {page === "设备" && (
          <section>
            <h2>设备</h2>
            {state.hosts.map((h) => (
              <article key={h.id}>
                {h.id} · {h.username}@{h.address}
                <button onClick={() => B(h)}>编辑</button>
                <button
                  onClick={async () =>
                    alert(
                      JSON.stringify(
                        await api("test_connection", { host: h.id }),
                      ),
                    )
                  }
                >
                  测试
                </button>
                <button onClick={del("host", h.id)}>删除</button>
              </article>
            ))}
            <form key={edit.id || "new"} onSubmit={submit("host")}>
              {Object.entries({
                id: "设备别名",
                address: "主机地址",
                port: "端口",
                username: "用户名",
                os: "系统",
                group: "分组",
                jump: "跳板机别名",
                notes: "备注",
                fingerprint: "SHA256 主机指纹",
              }).map(([k, v]) => (
                <label key={k}>
                  {v}
                  <input
                    name={k}
                    defaultValue={
                      edit[k] ?? (k === "port" ? 22 : k === "os" ? "Linux" : "")
                    }
                    required={!["group", "jump", "notes"].includes(k)}
                    readOnly={k === "id" && !!edit.id}
                  />
                </label>
              ))}
              <label>
                凭据
                <select
                  name="credential"
                  defaultValue={edit.credential}
                  required
                >
                  {state.keys.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={
                    edit.enabled !== undefined ? !!edit.enabled : true
                  }
                />
                启用
              </label>
              <button
                type="button"
                onClick={async (e) => {
                  const f = e.currentTarget.form!;
                  const r = await api("probe", values(f));
                  if (
                    confirm(
                      "请通过可信渠道核对主机指纹，确认一致后接受\n" +
                        r.fingerprint,
                    )
                  )
                    f.querySelector<HTMLInputElement>(
                      "[name=fingerprint]",
                    )!.value = r.fingerprint;
                }}
              >
                获取指纹
              </button>
              <button className="primary">保存设备</button>
            </form>
          </section>
        )}
        {page === "凭据" && (
          <section>
            <h2>SSH 凭据</h2>
            {state.keys.map((k) => (
              <article key={k}>
                {k}
                <button onClick={del("key", k)}>删除</button>
              </article>
            ))}
            <form onSubmit={submit("key")}>
              <input name="id" placeholder="名称，同名替换" required />
              <input type="password" name="password" placeholder="SSH 密码" />
              <textarea
                name="privateKey"
                placeholder="或粘贴 SSH 私钥"
                rows={8}
              />
              <input type="password" name="passphrase" placeholder="私钥口令" />
              <button className="primary">加密保存</button>
            </form>
          </section>
        )}
        {page === "授权" && (
          <section>
            <h2>MCP 授权</h2>
            {state.tokens.map((t) => (
              <article key={t.id}>
                {t.id} · {t.hosts.join(", ")}
                <button onClick={del("grant", t.id)}>撤销</button>
              </article>
            ))}
            <form onSubmit={submit("grant")}>
              <input name="id" placeholder="客户端名称，同名轮换" required />
              {state.hosts.map((h) => (
                <label key={h.id}>
                  <input type="checkbox" name="hosts" value={h.id} />
                  {h.id} · 完整 Shell
                </label>
              ))}
              <button className="primary">生成长期授权链接</button>
            </form>
            {url && (
              <label>
                仅展示一次，请妥善保管
                <input
                  readOnly
                  value={url}
                  onFocus={(e) => e.target.select()}
                />
              </label>
            )}
          </section>
        )}
        {page === "审计" && (
          <section>
            <h2>最近 200 条事件</h2>
            <input
              placeholder="筛选设备、客户端或操作"
              value={filter}
              onChange={(e) => Filter(e.target.value)}
            />
            {state.audit
              .filter((r) => Object.values(r).join(" ").includes(filter))
              .map((r, i) => (
                <article key={i}>
                  {new Date(Number(r.t)).toLocaleString()} · {r.actor} ·{" "}
                  {r.host} · {r.action} · {r.result}
                </article>
              ))}
          </section>
        )}
        {page === "任务" && (
          <section>
            <h2>后台任务 · {host}</h2>
            <form onSubmit={submit("start_job")}>
              <input type="hidden" name="host" value={host} />
              <textarea name="command" required />
              <button disabled={!host}>执行</button>
            </form>
            {jobs.map((j) => (
              <article key={j.id}>
                {j.host} · {j.state} · {j.exitCode}
                <button
                  onClick={async () => {
                    const r = await api("read_job_log", { id: j.id });
                    L((r.stdout || "") + (r.stderr || ""));
                  }}
                >
                  日志
                </button>
                <button onClick={() => api("stop_job", { id: j.id })}>
                  停止
                </button>
              </article>
            ))}
            <pre>{log}</pre>
          </section>
        )}
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
