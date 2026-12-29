import { useEffect, useState, useRef } from "react";
import { api, type State, type Job } from "./api";
import { ask, copy, Modal } from "./ui";
export function Audit({ rows }: { rows: State["audit"] }) {
  const [filter, set] = useState<Record<string, string>>({});
  const query = useRef<HTMLInputElement>(null);
  const [report, setReport] = useState<string>();
  async function inspect(requestId: string) {
    const records = await api<unknown[]>("audit", { requestId });
    setReport(
      records.length ? JSON.stringify(records, null, 2) : "未找到该请求",
    );
  }
  const cols = ["actor", "host", "action", "result"] as const;
  return (
    <section>
      <header>
        {cols.map((k, i) => (
          <select
            key={k}
            onChange={(e) => set({ ...filter, [k]: e.target.value })}
          >
            <option value="">{["客户端", "设备", "操作", "结果"][i]}</option>
            {[...new Set(rows.map((r) => r[k]))].filter(Boolean).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ))}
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
          <button>查询</button>
        </form>
      </header>
      {report && (
        <Modal title="审计详情" close={() => setReport(undefined)}>
          <pre>{report}</pre>
          <button onClick={() => copy(report)}>复制详情</button>
        </Modal>
      )}
      <table>
        <thead>
          <tr>
            {["时间", "客户端", "设备", "操作", "结果", "请求 ID"].map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows
            .filter((r) => cols.every((k) => !filter[k] || filter[k] === r[k]))
            .map((r, i) => (
              <tr key={i}>
                <td>{new Date(r.t).toLocaleString()}</td>
                {cols.map((k) => (
                  <td key={k}>{r[k]}</td>
                ))}
                <td>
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
        </tbody>
      </table>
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
          {jobs.map((j) => (
            <article className={id === j.id ? "selected" : ""} key={j.id}>
              <button onClick={() => setId(j.id)}>
                {j.host} · {labels[j.state]} {j.exitCode}
              </button>
              {j.state === "running" && (
                <button
                  onClick={async () => {
                    if (await ask("停止任务？"))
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
            <button onClick={() => copy(log)}>复制</button>
          </header>
          <pre ref={pre}>{log || "暂无输出"}</pre>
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
