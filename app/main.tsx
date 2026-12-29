import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  PanelsTopLeft,
  Terminal,
  Folder,
  Activity,
  KeyRound,
  Plug,
  History,
  Settings,
  Search,
  PanelLeft,
  Plus,
  Server,
  Router,
  HardDrive,
  Monitor,
  ChevronRight,
  Grid2X2,
  List,
  X,
  LogOut,
  LockKeyhole,
  ArrowRight,
  Columns2,
  Copy,
  RefreshCw,
  LoaderCircle,
} from "lucide-react";
import { api, type Tab, type Host, type State, type Prefs } from "./api";
import { Modal, ask, copy, dirty, leave, toast } from "./ui";
import { Shell } from "./Shell";
import { Files } from "./Files";
import { Jobs, Audit } from "./Records";
import "./style.css";
const pages = {
  设备与会话: PanelsTopLeft,
  终端: Terminal,
  文件: Folder,
  后台任务: Activity,
  凭据: KeyRound,
  "MCP 授权": Plug,
  审计记录: History,
  设置: Settings,
};
type Page = keyof typeof pages;
const home = "设备与会话";
function device(h: Host) {
  const Icon = /mac|windows/i.test(h.os)
    ? Monitor
    : /router|wrt|路由/i.test(h.os + h.id)
      ? Router
      : /nas|飞牛/i.test(h.os)
        ? HardDrive
        : Server;
  return <Icon />;
}
function Grip({ axis }: { axis: "x" | "y" }) {
  function set(el: HTMLElement, n: number) {
    el.parentElement!.style.setProperty(
      "--ratio",
      Math.min(76, Math.max(24, n)) + "%",
    );
  }
  return (
    <button
      className={"grip " + axis}
      aria-label="调整面板大小"
      onDoubleClick={(e) => set(e.currentTarget, 50)}
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => {
        const el = e.currentTarget;
        if (!el.hasPointerCapture(e.pointerId)) return;
        const r = el.parentElement!.getBoundingClientRect();
        set(
          el,
          axis === "x" && !matchMedia("(max-width:850px)").matches
            ? ((e.clientX - r.left) * 100) / r.width
            : ((e.clientY - r.top) * 100) / r.height,
        );
      }}
      onKeyDown={(e) => {
        const el = e.currentTarget;
        const n =
          parseFloat(el.parentElement!.style.getPropertyValue("--ratio")) || 50;
        if (["ArrowRight", "ArrowDown"].includes(e.key)) set(el, n + 5);
        if (["ArrowLeft", "ArrowUp"].includes(e.key)) set(el, n - 5);
      }}
    />
  );
}
function App() {
  const [state, setState] = useState<State>(),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(""),
    [page, setPage] = useState<Page>(home),
    [host, setHost] = useState(""),
    [tabs, setTabs] = useState<Tab[]>([]),
    [live, setLive] = useState<Tab[]>([]),
    [active, setActive] = useState(""),
    [panel, setPanel] = useState(""),
    [edit, setEdit] = useState<Partial<Host>>({}),
    [query, setQuery] = useState(""),
    [url, setUrl] = useState(""),
    [secret, setSecret] = useState(false),
    [collapsed, setCollapsed] = useState(false),
    [mobile, setMobile] = useState(false),
    [split, setSplit] = useState(""),
    [side, setSide] = useState(false),
    [offline, setOffline] = useState<string[]>([]),
    [prefs, setPrefs] = useState<Prefs>(() => ({
      theme: "system",
      size: 14,
      line: 1.25,
      cursor: "block",
      compact: false,
      reduce: false,
      list: false,
      ...((JSON.parse(localStorage.getItem("appearance") || "{}") ??
        {}) as Partial<Prefs>),
    }));
  const indicator = useRef<HTMLDivElement>(null);
  const previews = useRef(new Map<string, string>());
  React.useLayoutEffect(() => {
    const mark = indicator.current;
    if (!mark) return;
    const aside = mark.parentElement!;
    const place = () => {
      const b = aside.querySelector<HTMLElement>(":scope > button.selected");
      if (b) {
        mark.style.height = b.offsetHeight + "px";
        mark.style.transform = "translateY(" + b.offsetTop + "px)";
      }
    };
    const ob = new ResizeObserver(place);
    ob.observe(aside);
    place();
    return () => ob.disconnect();
  }, [page, state, prefs.compact, loading]);
  const [visited, visit] = useState<string[]>([]);
  const shown =
    page === "终端" && side
      ? tabs.find((t) => t.id === active)?.host
      : page === "文件"
        ? host
        : undefined;
  useEffect(() => {
    if (shown) visit((ids) => (ids.includes(shown) ? ids : [...ids, shown]));
  }, [shown]);
  const changed = useRef(false),
    req = useRef(0);
  function pref(p: Partial<Prefs>) {
    setPrefs({ ...prefs, ...p });
  }
  useEffect(() => {
    localStorage.setItem("appearance", JSON.stringify(prefs));
    const d = document.documentElement;
    d.style.colorScheme = prefs.theme === "system" ? "light dark" : prefs.theme;
    d.classList.toggle("compact", prefs.compact);
    d.classList.toggle("reduce", prefs.reduce);
  }, [prefs]);
  async function reload() {
    const i = ++req.current;
    const [s, l] = await Promise.all([
      api<State>("state"),
      api<Tab[]>("list_sessions"),
    ]);
    if (i === req.current) {
      setState(s);
      setLive(l);
    }
  }
  useEffect(() => {
    function fail(e: PromiseRejectionEvent) {
      e.preventDefault();
      const r: unknown = e.reason;
      toast(r instanceof Error ? r.message : "操作失败", true);
    }
    function guard(e: BeforeUnloadEvent) {
      if (dirty.size || changed.current) e.preventDefault();
    }
    function click(e: MouseEvent) {
      document.querySelectorAll("article details[open]").forEach((d) => {
        if (
          !d.contains(e.target as Node) ||
          (e.target as Element).closest("button")
        )
          d.removeAttribute("open");
      });
    }
    window.addEventListener("unhandledrejection", fail);
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", click);
    void reload()
      .catch((e) => {
        const err = e instanceof Error ? e : new Error("加载失败");
        if (err.message !== "请登录") setError(err.message);
      })
      .finally(() => setLoading(false));
    return () => {
      window.removeEventListener("unhandledrejection", fail);
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", click);
    };
  }, []);
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (e.key === "Escape") setMobile(false);
      if (
        state &&
        !document.querySelector("dialog[open]") &&
        (e.ctrlKey || e.metaKey) &&
        e.key === "k" &&
        !(e.target as Element).closest(".shell,.editor")
      ) {
        e.preventDefault();
        setQuery("");
        setPanel("快速连接");
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [state]);
  if (loading) return <div className="skeleton" />;
  if (!state)
    return (
      <main className="welcome">
        <form
          className="login"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy("login");
            setError("");
            try {
              await api("login", new FormData(e.currentTarget).get("password"));
              await reload();
            } catch (e) {
              setError(String((e as Error).message));
            } finally {
              setBusy("");
            }
          }}
        >
          <img src="/icon.svg" width="84" alt="" />
          <h1>MoMo SSH</h1>
          <p>登录你的 SSH 工作台</p>
          <label className="search">
            <LockKeyhole />
            <input
              required
              autoFocus
              type="password"
              name="password"
              autoComplete="current-password"
              placeholder="管理员密码"
            />
          </label>
          {error && <small className="danger">{error}</small>}
          <button disabled={!!busy} className="primary">
            {busy ? (
              <LoaderCircle className="spin" />
            ) : (
              <>
                登录 <ArrowRight />
              </>
            )}
          </button>
        </form>
      </main>
    );
  const hosts = state.hosts,
    groups = hosts.reduce<Record<string, Host[]>>((acc, h) => {
      const k = h.group || "未分组";
      (acc[k] ??= []).push(h);
      return acc;
    }, {}),
    target = hosts.find((h) => h.id === host);
  const filtered = hosts.filter((h) =>
    [h.id, h.address, h.group, h.os]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  function go(p: Page) {
    setMobile(false);
    setPage(p);
    setQuery("");
    if (p === home || p === "审计记录") void reload();
  }
  function open(t: Tab) {
    setOffline((old) => old.filter((id) => id !== t.id));
    setTabs((old) => [...old.filter((x) => x.id !== t.id), t]);
    setActive(t.id);
    setHost(t.host);
    go("终端");
    setPanel("");
  }
  async function connect(id: string) {
    if (busy) return;
    setBusy(id);
    try {
      const t = await api<Tab>("open_session", { host: id });
      setLive((old) => [...old, t]);
      open(t);
    } finally {
      setBusy("");
    }
  }
  function add(h?: Host) {
    setEdit(h || {});
    setQuery("");
    setPanel(!state?.keys.length ? "添加凭据" : h ? "编辑设备" : "添加设备");
  }
  async function close() {
    if (busy === "save" || busy === "probe") return;
    if (changed.current && !(await ask("放弃未保存的修改？"))) return;
    changed.current = false;
    setUrl("");
    setPanel("");
    setSecret(false);
    setQuery("");
  }
  async function remove(kind: string, id: string) {
    if (kind === "host" && !(await leave())) return;
    if (await ask((kind === "grant" ? "撤销授权 " : "删除 ") + id + "？")) {
      await api("remove", { kind, id });
      if (kind === "host" && host === id) setHost("");
      await reload();
      toast("已完成");
    }
  }
  function values(form: HTMLFormElement) {
    const fd = new FormData(form),
      v = Object.fromEntries(fd);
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
      if (busy) return;
      const f = e.currentTarget;
      const idValue = new FormData(f).get("id");
      const id = typeof idValue === "string" ? idValue : "";
      if (op === "host" && visited.includes(id) && !(await leave())) return;
      if (op === "grant" && !new FormData(f).has("hosts"))
        throw Error("请选择设备");
      if (
        ((op === "key" && state?.keys.includes(id)) ||
          (op === "grant" && state?.tokens.some((t) => t.id === id)) ||
          (op === "host" && !edit.id && hosts.some((h) => h.id === id))) &&
        !(await ask("替换现有配置 " + id + "？"))
      )
        return;
      if (
        op === "grant" &&
        query &&
        !(await ask(
          "授权以下全部设备？",
          undefined,
          ["授权"],
          <p>
            {new FormData(f)
              .getAll("hosts")
              .map((v) => (typeof v === "string" ? v : ""))
              .join("、")}
          </p>,
        ))
      )
        return;
      setBusy("save");
      try {
        const r = await api<{ url?: string }>(op, values(f));
        changed.current = false;
        setPanel("");
        setSecret(false);
        setQuery("");
        if (op === "host") {
          setHost(id);
          visit((old) => old.filter((x) => x !== id));
        }
        if (r.url) setUrl(r.url);
        else toast("已保存");
        await reload();
        if (op === "key" && page === home) {
          setEdit({});
          setPanel("添加设备");
        }
      } finally {
        setBusy("");
      }
    };
  }
  const nav = Object.entries(pages).map(([k, Icon]) => (
    <button
      key={k}
      className={page === k ? "selected" : ""}
      onClick={() => go(k as Page)}
    >
      <Icon />
      {k}
    </button>
  ));
  const choose = (
    <select
      aria-label="目标设备"
      value={host}
      onChange={(e) => setHost(e.target.value)}
    >
      <option value="">选择设备</option>
      {hosts.map((h) => (
        <option key={h.id} disabled={!h.enabled}>
          {h.id}
        </option>
      ))}
    </select>
  );
  const picker = (
    <label className="search">
      <Search />
      <input
        placeholder="搜索设备"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
    </label>
  );
  return (
    <div
      className={
        "frame" + (collapsed ? " collapsed" : "") + (mobile ? " mobile" : "")
      }
    >
      {mobile && (
        <button
          className="shade"
          aria-label="关闭导航"
          onClick={() => setMobile(false)}
        />
      )}
      <aside>
        <div className="indicator" ref={indicator} />
        <h2>
          <img width="34" src="/icon.svg" alt="" />
          MoMo SSH
        </h2>
        <button
          className="search"
          onClick={() => {
            setMobile(false);
            setQuery("");
            setPanel("快速连接");
          }}
        >
          <Search />
          快速连接<kbd>⌘ K</kbd>
        </button>
        {nav.slice(0, 4)}
        <nav>
          {Object.entries(groups).map(([name, list]) => (
            <details key={name} open>
              <summary>
                <ChevronRight />
                {name}
              </summary>
              {list?.map((h) => (
                <button
                  key={h.id}
                  disabled={!h.enabled}
                  onClick={() => {
                    const t = tabs.find((x) => x.host === h.id);
                    if (t) {
                      setActive(t.id);
                      setHost(t.host);
                      go("终端");
                    } else void connect(h.id);
                  }}
                >
                  {device(h)}
                  <span>{h.id}</span>
                </button>
              ))}
            </details>
          ))}
        </nav>
        {nav.slice(4)}
        <button
          onClick={async () => {
            if (await leave()) {
              await api("logout");
              location.reload();
            }
          }}
        >
          <LogOut />
          退出登录
        </button>
      </aside>
      <main>
        <header className="toolbar">
          <button
            aria-label="切换侧栏"
            onClick={() =>
              matchMedia("(max-width: 850px)").matches
                ? setMobile(!mobile)
                : setCollapsed(!collapsed)
            }
          >
            <PanelLeft />
          </button>
          <h2>{page}</h2>
          <i />
          {page === home && (
            <>
              {picker}
              <button className="primary" onClick={() => add()}>
                <Plus />
                添加设备
              </button>
            </>
          )}
          {["终端", "文件", "后台任务"].includes(page) && choose}
          {page === "终端" && (
            <button
              className="primary"
              disabled={!host || !!busy}
              onClick={() => connect(host)}
            >
              <Plus />
              连接
            </button>
          )}
          {page === "凭据" && (
            <button className="primary" onClick={() => setPanel("添加凭据")}>
              <Plus />
              添加凭据
            </button>
          )}
          {page === "MCP 授权" && (
            <button
              className="primary"
              onClick={() => {
                setQuery("");
                setPanel("新建授权");
              }}
            >
              <Plus />
              新建授权
            </button>
          )}
        </header>
        {page === home && (
          <section key="home">
            <div className="sub">
              <h3>活动会话</h3>
              <button aria-label="刷新" onClick={reload}>
                <RefreshCw />
              </button>
            </div>
            {live.length ? (
              <div className="grid">
                {live.map((t) => (
                  <div className="sessionBox" key={t.id}>
                    <button
                      className="session"
                      onClick={() => {
                        if (
                          !offline.includes(t.id) &&
                          tabs.some((x) => x.id === t.id)
                        ) {
                          setActive(t.id);
                          setHost(t.host);
                          go("终端");
                        } else open(t);
                      }}
                    >
                      <Terminal />
                      <span>
                        {t.host} · {t.id.slice(0, 5)}
                        <small>{previews.current.get(t.id)}</small>
                      </span>
                      <i />
                      <ArrowRight />
                    </button>
                    <button
                      className="end"
                      aria-label={"结束会话 " + t.host}
                      onClick={async () => {
                        if (
                          !(await ask(
                            "结束 " + t.host + " 的远端会话？",
                            undefined,
                            ["结束会话"],
                          ))
                        )
                          return;
                        await api("close_session", { id: t.id });
                        setTabs((old) => old.filter((x) => x.id !== t.id));
                        if (active === t.id)
                          setActive(tabs.find((x) => x.id !== t.id)?.id || "");
                        previews.current.delete(t.id);
                        await reload();
                      }}
                    >
                      <X />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="quiet">
                <Terminal />
                暂无活动会话
              </div>
            )}
            <div className="sub">
              <h3>
                全部设备 <small>{filtered.length}</small>
              </h3>
              <i />
              <div className="seg">
                {[Grid2X2, List].map((Icon, i) => (
                  <button
                    aria-label={i ? "列表" : "网格"}
                    key={i}
                    className={prefs.list === !!i ? "selected" : ""}
                    onClick={() => pref({ list: !!i })}
                  >
                    <Icon />
                  </button>
                ))}
              </div>
            </div>
            {!hosts.length ? (
              <div className="empty">
                <div className="art">
                  <Monitor />
                  <Server />
                  <Terminal />
                </div>
                <h2>连接第一台设备</h2>
                <p>
                  {state.keys.length
                    ? "选择凭据并填写 SSH 地址"
                    : "先保存 SSH 密码或私钥，再添加设备。"}
                </p>
                <button className="primary" onClick={() => add()}>
                  <Plus />
                  {state.keys.length ? "添加设备" : "添加 SSH 凭据"}
                </button>
              </div>
            ) : !filtered.length ? (
              "未找到设备"
            ) : (
              <div className={prefs.list ? "list" : "grid"}>
                {filtered.map((h) => (
                  <article key={h.id} className="device">
                    <div className="badge">{device(h)}</div>
                    <div>
                      <strong>{h.id}</strong>
                      <small>
                        {h.username}@{h.address} · {h.port}
                      </small>
                    </div>
                    <details>
                      <summary aria-label="更多操作">•••</summary>
                      <div>
                        <button
                          onClick={async () => {
                            setBusy(h.id);
                            try {
                              toast(
                                "连接成功 · " +
                                  (
                                    await api<{ elapsedMs: number }>(
                                      "test_connection",
                                      { host: h.id },
                                    )
                                  ).elapsedMs +
                                  " ms",
                              );
                            } finally {
                              setBusy("");
                            }
                          }}
                        >
                          测试连接
                        </button>
                        <button onClick={() => add(h)}>编辑设备</button>
                        <button
                          className="danger"
                          onClick={() => remove("host", h.id)}
                        >
                          删除设备
                        </button>
                      </div>
                    </details>
                    <footer>
                      <small>
                        {h.enabled
                          ? live.some((t) => t.host === h.id)
                            ? "会话中"
                            : h.group || h.os
                          : "已停用"}
                      </small>
                      <i />
                      <button
                        disabled={!h.enabled}
                        onClick={() => {
                          setHost(h.id);
                          go("文件");
                        }}
                      >
                        <Folder />
                        文件
                      </button>
                      <button
                        className="tint"
                        disabled={!h.enabled || !!busy}
                        onClick={() => connect(h.id)}
                      >
                        {busy === h.id ? (
                          <LoaderCircle className="spin" />
                        ) : (
                          <Terminal />
                        )}
                        连接
                      </button>
                    </footer>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}
        <div className="desk" hidden={page !== "终端" && page !== "文件"}>
          <div className="workspace" hidden={page !== "终端"}>
            <header>
              {tabs.map((t) => (
                <span key={t.id} className={active === t.id ? "selected" : ""}>
                  <button
                    onClick={() => {
                      setActive(t.id);
                      setHost(t.host);
                    }}
                  >
                    {t.host}
                  </button>
                  <button
                    aria-label="关闭标签"
                    onClick={async () => {
                      const b = await ask(t.host, undefined, [
                        "仅断开",
                        "结束会话",
                      ]);
                      if (!b) return;
                      previews.current.delete(t.id);
                      if (b === "结束会话")
                        await api("close_session", { id: t.id });
                      setTabs(tabs.filter((x) => x !== t));
                      if (active === t.id) {
                        const next = tabs.find((x) => x !== t);
                        setActive(next?.id || "");
                        if (next) setHost(next.host);
                      }
                    }}
                  >
                    <X />
                  </button>
                </span>
              ))}
              <i />
              <button onClick={() => setSide(!side)}>
                <Folder />
                文件
              </button>
              <button
                onClick={() =>
                  setSplit(
                    split === "" ? "row" : split === "row" ? "column" : "",
                  )
                }
              >
                <Columns2 />
                分屏
              </button>
            </header>
            {!tabs.length && (
              <div className="empty">
                <Terminal />
                <h2>打开终端</h2>
                <button onClick={() => go(home)}>选择设备或恢复会话</button>
              </div>
            )}
            <div className={"panes " + split}>
              {tabs.map((t) => (
                <div
                  key={t.id}
                  hidden={
                    active !== t.id &&
                    (!split || tabs.find((x) => x.id !== active)?.id !== t.id)
                  }
                  className={"pane " + (t.id === active ? "front" : "back")}
                  onPointerDown={() => setHost(t.host)}
                >
                  {offline.includes(t.id) && (
                    <button onClick={() => connect(t.host)}>
                      连接已关闭 · 新建连接
                    </button>
                  )}
                  {!offline.includes(t.id) && (
                    <Shell
                      tab={t}
                      account={hosts.find((h) => h.id === t.host)?.username}
                      previews={previews.current}
                      prefs={prefs}
                      lost={() => {
                        setOffline((o) => [...o, t.id]);
                        previews.current.delete(t.id);
                        void reload();
                      }}
                    />
                  )}
                </div>
              ))}
              {split && tabs.length > 1 && (
                <Grip axis={split === "row" ? "x" : "y"} />
              )}
            </div>
          </div>
          {page === "终端" && shown && <Grip axis="x" />}
          {visited
            .filter((id) => hosts.some((h) => h.id === id))
            .map((id) => (
              <div key={id} className="fileWrap" hidden={id !== shown}>
                <Files host={id} />
              </div>
            ))}
          {page === "文件" && !target && <section>请在工具栏选择设备</section>}
        </div>
        {page === "后台任务" && <Jobs host={host} />}
        {page === "审计记录" && <Audit rows={state.audit} />}
        {page === "凭据" && (
          <section>
            {state.keys.map((k) => (
              <article key={k}>
                <KeyRound />
                {k}
                <small>
                  {hosts.filter((h) => h.credential === k).length} 台设备
                </small>
                <i />
                <button className="danger" onClick={() => remove("key", k)}>
                  删除
                </button>
              </article>
            ))}
            {!state.keys.length && (
              <div className="empty">
                <KeyRound />
                尚未添加 SSH 凭据
              </div>
            )}
          </section>
        )}
        {page === "MCP 授权" && (
          <section>
            {state.tokens.map((t) => (
              <article key={t.id}>
                <Plug />
                {t.id}
                <small>{t.hosts.join("、")}</small>
                <i />
                <button
                  className="danger"
                  onClick={() => remove("grant", t.id)}
                >
                  撤销
                </button>
              </article>
            ))}
            {!state.tokens.length && (
              <div className="empty">
                <Plug />
                尚未授权客户端
              </div>
            )}
          </section>
        )}
        {page === "设置" && (
          <section>
            <h3>外观</h3>
            <article>
              主题
              <i />
              <select
                value={prefs.theme}
                onChange={(e) => pref({ theme: e.target.value })}
              >
                <option value="system">跟随系统</option>
                <option value="light">浅色</option>
                <option value="dark">深色</option>
              </select>
            </article>
            <article>
              紧凑侧栏
              <i />
              <input
                type="checkbox"
                checked={prefs.compact}
                onChange={(e) => pref({ compact: e.target.checked })}
              />
            </article>
            <article>
              减少动态效果
              <i />
              <input
                type="checkbox"
                checked={prefs.reduce}
                onChange={(e) => pref({ reduce: e.target.checked })}
              />
            </article>
            <h3>终端</h3>
            {(["size", "line"] as const).map((k) => (
              <article key={k}>
                {k === "size" ? "字号" : "行高"} {prefs[k]}
                <i />
                <input
                  type="range"
                  min={k === "size" ? 11 : 1}
                  max={k === "size" ? 24 : 2}
                  step={k === "size" ? 1 : 0.05}
                  value={prefs[k]}
                  onChange={(e) => pref({ [k]: +e.target.value })}
                />
              </article>
            ))}
            <article>
              光标
              <i />
              <select
                value={prefs.cursor}
                onChange={(e) =>
                  pref({ cursor: e.target.value as Prefs["cursor"] })
                }
              >
                <option value="block">方块</option>
                <option value="bar">竖线</option>
                <option value="underline">下划线</option>
              </select>
            </article>
          </section>
        )}
      </main>
      {panel && (
        <Modal title={panel} drawer={panel !== "快速连接"} close={close}>
          {panel === "快速连接" ? (
            <div
              onKeyDown={(e) => {
                const nodes = Array.from(
                  e.currentTarget.querySelectorAll<HTMLElement>(
                    "input,button:not(:disabled)",
                  ),
                );
                const i = nodes.indexOf(e.target as HTMLElement);
                if (e.key === "Enter" && !i) nodes[1]?.click();
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  nodes[i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                }
              }}
            >
              {picker}
              {filtered.map((h) => (
                <button
                  key={h.id}
                  disabled={!h.enabled}
                  onClick={() => connect(h.id)}
                >
                  {device(h)}
                  {h.id}
                </button>
              ))}
            </div>
          ) : (
            <div onChange={() => (changed.current = true)}>
              {panel === "添加凭据" ? (
                <form onSubmit={submit("key")}>
                  <label>
                    凭据名称
                    <input name="id" required placeholder="例如 Home NAS" />
                  </label>
                  <div className="seg">
                    {["密码", "私钥"].map((v, i) => (
                      <button
                        key={v}
                        type="button"
                        className={secret === !!i ? "selected" : ""}
                        onClick={() => setSecret(!!i)}
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                  {secret ? (
                    <>
                      <label
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={async (e) => {
                          e.preventDefault();
                          const field =
                            e.currentTarget.querySelector("textarea")!;
                          if (e.dataTransfer.files[0])
                            field.value = await e.dataTransfer.files[0].text();
                        }}
                      >
                        SSH 私钥
                        <textarea
                          required
                          name="privateKey"
                          rows={8}
                          placeholder="粘贴或拖入私钥文件"
                        />
                        <input
                          type="file"
                          onChange={async (e) => {
                            const field =
                              e.target.form!.querySelector("textarea")!;
                            if (e.target.files?.[0])
                              field.value = await e.target.files[0].text();
                          }}
                        />
                      </label>
                      <label>
                        口令（可选）
                        <input type="password" name="passphrase" />
                      </label>
                    </>
                  ) : (
                    <label>
                      SSH 密码
                      <input type="password" name="password" required />
                    </label>
                  )}
                  <button className="primary" disabled={!!busy}>
                    加密保存
                  </button>
                </form>
              ) : panel === "新建授权" ? (
                <form onSubmit={submit("grant")}>
                  <label>
                    客户端名称
                    <input name="id" required />
                  </label>
                  长期授权完整 Shell{picker}
                  {Object.entries(groups).map(([g, l]) => (
                    <fieldset key={g}>
                      <legend>
                        <button
                          type="button"
                          onClick={(e) => {
                            const items = Array.from(
                              e.currentTarget
                                .closest("fieldset")!
                                .querySelectorAll<HTMLInputElement>(
                                  "label:not([hidden]) input",
                                ),
                            );
                            changed.current = true;
                            const all = items.every((x) => x.checked);
                            items.forEach((x) => (x.checked = !all));
                          }}
                        >
                          {g} · 全选 / 取消
                        </button>
                      </legend>
                      {l?.map((h) => (
                        <label key={h.id} hidden={!filtered.includes(h)}>
                          <input type="checkbox" name="hosts" value={h.id} />
                          {h.id}
                        </label>
                      ))}
                    </fieldset>
                  ))}
                  <button className="primary" disabled={!!busy}>
                    生成长期授权链接
                  </button>
                </form>
              ) : (
                <form key={edit.id || "new"} onSubmit={submit("host")}>
                  <h3>基本信息</h3>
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
                    <React.Fragment key={k}>
                      {k === "address" && <h3>SSH 连接</h3>}
                      {k === "jump" && <h3>高级选项</h3>}
                      <label>
                        {v}
                        <input
                          name={k}
                          defaultValue={
                            edit[k as keyof Host]?.toString() ??
                            (k === "port" ? 22 : k === "os" ? "Linux" : "")
                          }
                          required={!["group", "jump", "notes"].includes(k)}
                          readOnly={k === "id" && !!edit.id}
                        />
                      </label>
                    </React.Fragment>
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
                    disabled={!!busy}
                    onClick={async (e) => {
                      const f = e.currentTarget.form!;
                      setBusy("probe");
                      try {
                        const r = await api<{ fingerprint: string }>(
                          "probe",
                          values(f),
                        );
                        if (
                          await ask(
                            "核对主机指纹",
                            undefined,
                            ["确认一致"],
                            <>
                              <code>{r.fingerprint}</code>
                              <button onClick={() => copy(r.fingerprint)}>
                                <Copy />
                                复制指纹
                              </button>
                            </>,
                          )
                        )
                          f.querySelector<HTMLInputElement>(
                            "[name=fingerprint]",
                          )!.value = r.fingerprint;
                      } finally {
                        setBusy("");
                      }
                    }}
                  >
                    {busy === "probe" ? (
                      <>
                        <LoaderCircle className="spin" />
                        获取中
                      </>
                    ) : (
                      "获取指纹"
                    )}
                  </button>
                  <button disabled={!!busy} className="primary">
                    保存设备
                  </button>
                </form>
              )}
            </div>
          )}
        </Modal>
      )}
      {url && (
        <Modal title="授权链接仅显示一次" close={close}>
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
          <button className="primary" onClick={() => copy(url)}>
            <Copy />
            复制链接
          </button>
        </Modal>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
