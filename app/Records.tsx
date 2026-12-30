import { useCallback, useEffect, useState, useRef } from "react";
import { api, type AuditRow, type Job } from "./api";
import { ask, copy, Modal } from "./ui";
type AuditPage = {
  entries: AuditRow[];
  cursor: number | null;
  hasMore: boolean;
  filters: Record<string, string[]>;
};
export function Audit() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [options, setOptions] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(false);
  const [filter, set] = useState<Record<string, string>>({});
  const query = useRef<HTMLInputElement>(null);
  const [report, setReport] = useState<string>();
  async function inspect(requestId: string) {
    const records = await api<unknown[]>("audit", { requestId });
    setReport(
      records.length ? JSON.stringify(records, null, 2) : "未找到该请求",
    );
  }
  const seq = useRef(0);
  const [error, setError] = useState("");
  const load = useCallback(
    async (nextCursor?: number | null, append = false) => {
      const id = ++seq.current;
      setError("");
      if (!append) {
        setRows([]);
        setCursor(null);
        setHasMore(false);
      }
      setLoading(true);
      try {
        const r = await api<AuditPage>("audit", {
          ...(nextCursor ? { cursor: nextCursor } : {}),
          ...filter,
          limit: 50,
        });
        if (id !== seq.current) return;
        setRows((old) => (append ? [...old, ...r.entries] : r.entries));
        setCursor(r.cursor);
        setHasMore(r.hasMore);
        setOptions(r.filters);
      } catch (e) {
        if (id === seq.current)
          setError(e instanceof Error ? e.message : "加载失败");
      } finally {
        if (id === seq.current) setLoading(false);
      }
    },
    [filter],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const cols = ["actor", "host", "action", "result"] as const;
  const labels = ["客户端", "设备", "操作", "结果"];
  return (
    <section>
      <header className="audit-bar">
        {cols.map((k, i) => (
          <select
            key={k}
            aria-label={labels[i]}
            value={filter[k] || ""}
            title={filter[k] || labels[i]}
            onChange={(e) => set({ ...filter, [k]: e.target.value })}
          >
            <option value="">{labels[i]}</option>
            {(options[k] ?? []).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ))}
        {Object.values(filter).some(Boolean) && (
          <button onClick={() => set({})}>清空筛选</button>
        )}
        <form
          className="audit-search"
          onSubmit={async (e) => {
            e.preventDefault();
            await inspect(query.current!.value.trim());
          }}
        >
          <input
            ref={query}
            aria-label="请求 ID"
            placeholder="请求 ID"
            required
          />
          <button type="submit">查询</button>
        </form>
        <button disabled={loading} onClick={() => void load()}>
          刷新
        </button>
      </header>
      {report && (
        <Modal title="审计详情" close={() => setReport(undefined)}>
          <pre>{report}</pre>
          <button onClick={() => copy(report)}>复制详情</button>
        </Modal>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button onClick={() => void load(cursor, rows.length > 0)}>
            重试
          </button>
        </p>
      )}
      <div className="audit-table">
        <table aria-busy={loading}>
          <thead>
            <tr>
              {["时间", "客户端", "设备", "操作", "结果", "请求 ID"].map(
                (s) => (
                  <th key={s}>{s}</th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.rowid}>
                <td data-label="时间">{new Date(r.t).toLocaleString()}</td>
                {cols.map((k, i) => (
                  <td
                    data-label={labels[i]}
                    key={k}
                    data-result={k === "result" ? r[k] : undefined}
                  >
                    {r[k]}
                  </td>
                ))}
                <td data-label="请求 ID">
                  {r.requestId && (
                    <button
                      title={r.requestId}
                      onClick={() => inspect(r.requestId!)}
                    >
                      {r.requestId.slice(0, 8)}
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!rows.length && !error && (
              <tr>
                <td colSpan={6}>
                  {loading
                    ? "加载中…"
                    : Object.values(filter).some(Boolean)
                      ? "没有匹配记录"
                      : "暂无记录"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <footer className="audit-pager">
        <span>已加载 {rows.length} 条</span>
        <button
          disabled={!hasMore || loading}
          onClick={() => void load(cursor ?? undefined, true)}
        >
          {loading ? "加载中…" : hasMore ? "加载更多" : "已到最早记录"}
        </button>
      </footer>
    </section>
  );
}
const labels: Record<string, string> = {
  running: "运行中",
  failed: "失败",
  succeeded: "成功",
  cancelled: "已取消",
  unknown: "未知",
  timed_out: "超时",
};
export function Jobs({ host }: { host: string }) {
  const [jobs, setJobs] = useState<Job[]>([]),
    [id, setId] = useState(""),
    [log, setLog] = useState(""),
    [follow, setFollow] = useState(true),
    [open, setOpen] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let alive = true,
      t: ReturnType<typeof setTimeout>,
      cursor = 0,
      stderrCursor = 0;
    async function poll() {
      try {
        const rows = await api<Job[]>("list_jobs");
        if (!alive) return;
        setJobs(rows);
        if (id) {
          const r = await api<{
            cursor: number;
            stderrCursor: number;
            stdout: string;
            stderr: string;
          }>("read_job_log", { id, cursor, stderrCursor, limit: 32768 });
          if (!alive) return;
          cursor = r.cursor;
          stderrCursor = r.stderrCursor;
          setLog((old) => (old + r.stdout + r.stderr).slice(-524288));
        }
      } finally {
        if (alive)
          t = setTimeout(
            () => {
              void poll();
            },
            document.hidden ? 15000 : 3000,
          );
      }
    }
    setLog("");
    void poll();
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [id]);
  useEffect(() => {
    if (follow && pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [log, follow]);
  return (
    <section>
      <button
        className="primary"
        disabled={!host}
        onClick={() => setOpen(true)}
      >
        {host ? "新建任务" : "请先选择设备"}
      </button>
      <div className="jobs">
        <div>
          {!jobs.length && <div className="quiet">暂无后台任务</div>}
          {jobs.map((j) => (
            <article className={id === j.id ? "selected" : ""} key={j.id}>
              <button aria-pressed={id === j.id} onClick={() => setId(j.id)}>
                <strong>{j.host}</strong>
                <small data-state={j.state}>
                  {labels[j.state]} {j.exitCode}
                </small>
              </button>
              {j.state === "running" && (
                <button
                  onClick={async () => {
                    if (
                      await ask(
                        "停止 " + j.host + " 的任务 " + j.id.slice(0, 8) + "？",
                      )
                    )
                      await api("stop_job", { id: j.id });
                  }}
                >
                  停止
                </button>
              )}
            </article>
          ))}
        </div>
        <div>
          <header>
            <button onClick={() => setFollow(!follow)}>
              {follow ? "暂停跟随" : "跟随输出"}
            </button>
            <button disabled={!log} onClick={() => copy(log)}>
              复制
            </button>
          </header>
          <pre ref={pre}>{id ? log || "暂无输出" : "选择任务查看输出"}</pre>
        </div>
      </div>
      {open && (
        <Modal drawer title={"新建任务 · " + host} close={() => setOpen(false)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await api<Job>("start_job", {
                host,
                command: new FormData(e.currentTarget).get("command"),
              });
              setId(r.id);
              setOpen(false);
            }}
          >
            <textarea rows={8} name="command" required />
            <button className="primary">执行</button>
          </form>
        </Modal>
      )}
    </section>
  );
}
