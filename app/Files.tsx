import React, { useRef, useEffect, useState } from "react";
import { EditorView, basicSetup } from "codemirror";
import { json } from "@codemirror/lang-json";
import {
  Folder,
  File,
  Upload,
  FolderPlus,
  FilePlus,
  ArrowUp,
} from "lucide-react";
import { ask, toast, leave, dirty } from "./ui";
import { api, b64decode, b64encode, download } from "./api";
// MergeView 仅在保存确认时使用，动态加载避免浏览目录时拉取合并视图代码
const Diff = React.lazy(async () => {
  const { MergeView } = await import("@codemirror/merge");
  const { EditorView: EV } = await import("codemirror");
  return {
    default: function Diff({
      before,
      after,
    }: {
      before: string;
      after: string;
    }) {
      const ref = useRef<HTMLDivElement>(null);
      useEffect(() => {
        const d = new MergeView({
          parent: ref.current!,
          a: { doc: before, extensions: [EV.editable.of(false)] },
          b: { doc: after, extensions: [EV.editable.of(false)] },
        });
        return () => d.destroy();
      }, [before, after]);
      return <div className="editor" ref={ref} />;
    },
  };
});
export function Files({ host }: { host: string }) {
  const [query, setQuery] = useState(""),
    [sort, Sort] = useState("名称"),
    [modified, setModified] = useState(false);
  const save = useRef<HTMLButtonElement>(null),
    upload = useRef<HTMLInputElement>(null);
  const key = useRef(Symbol());
  useEffect(() => {
    const mark = key.current;
    function shortcut(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "s" &&
        !document.querySelector("dialog[open]") &&
        !(e.target as Element).closest(".shell") &&
        ed.current?.offsetWidth
      ) {
        e.preventDefault();
        save.current?.click();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => {
      dirty.delete(mark);
      window.removeEventListener("keydown", shortcut);
    };
  }, []);
  const [backup, setBackup] = useState(""),
    [path, setPath] = useState("."),
    [rows, setRows] = useState<
      {
        filename: string;
        attrs: { mode: number; size: number; mtime: number };
      }[]
    >([]),
    [listingMeta, setListingMeta] = useState<{
      total: number;
      cursor?: number;
      hasMore: boolean;
    }>({ total: 0, hasMore: false }),
    [file, setFile] = useState<{
      path: string;
      version: string;
      data: string;
    }>();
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
      controller.abort();
      current.current = null;
      report(undefined);
    }
  }
  const ed = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null);
  const sequence = useRef(0);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState("");
  const ls = React.useCallback(
    async (p: string, cursor = 0, append = false) => {
      const n = ++sequence.current;
      setListing(true);
      setListError("");
      try {
        setBackup("");
        const r = await api<{
          entries: typeof rows;
          total: number;
          truncated: boolean;
          cursor?: number;
          hasMore: boolean;
        }>("list_directory", { host, path: p, cursor, limit: 200 });
        if (sequence.current !== n) return;
        setRows((old) => (append ? [...old, ...r.entries] : r.entries));
        setListingMeta({
          total: r.total,
          cursor: r.cursor,
          hasMore: r.hasMore,
        });
        setPath(p);
        setQuery("");
        setFile(undefined);
      } catch (e) {
        if (sequence.current === n)
          setListError(e instanceof Error ? e.message : "读取目录失败");
        throw e;
      } finally {
        if (sequence.current === n) setListing(false);
      }
    },
    [host],
  );
  useEffect(() => {
    void ls(".");
  }, [ls]);
  const [saving, setSaving] = useState(false);
  const baseline = useRef({ data: "", version: "" });
  function track(data: string) {
    const changed = data !== baseline.current.data;
    setModified(changed);
    if (changed) dirty.add(key.current);
    else dirty.delete(key.current);
  }
  useEffect(() => {
    setModified(false);
    dirty.delete(key.current);
    if (file) {
      baseline.current = file;
      view.current = new EditorView({
        parent: ed.current!,
        doc: file.data,
        extensions: [
          basicSetup,
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              track(u.state.doc.toString());
            }
          }),
          ...(file.path.endsWith(".json") ? [json()] : []),
        ],
      });
      return () => {
        view.current?.destroy();
        view.current = null;
      };
    }
  }, [file]);
  const openSeq = useRef(0);
  const openAbort = useRef<AbortController | null>(null);
  async function open(p: string) {
    const n = ++openSeq.current;
    openAbort.current?.abort();
    const controller = new AbortController();
    openAbort.current = controller;
    const r = await api<{ version: string; data: string }>(
      "read_file",
      {
        host,
        path: p,
        limit: 8388608,
        base64: true,
      },
      controller.signal,
    );
    // 慢响应不得覆盖后来打开的文件（序号守卫，与目录列表一致）
    if (openSeq.current !== n) return;
    if (!r.version) throw Error("文件超过编辑上限，请下载");
    const bytes = b64decode(r.data);
    setFile({
      ...r,
      path: p,
      data: new TextDecoder("utf8", { fatal: true }).decode(bytes),
    });
  }
  return (
    <section
      className="files"
      onDragOver={(e) => {
        e.preventDefault();
        if (e.dataTransfer.types.includes("Files") && upload.current)
          e.currentTarget.classList.add("dragging");
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
          e.currentTarget.classList.remove("dragging");
      }}
      onDrop={(e) => {
        e.currentTarget.classList.remove("dragging");
        e.preventDefault();
        if (upload.current) {
          upload.current.files = e.dataTransfer.files;
          upload.current.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }}
    >
      {listing && <div className="skeleton" />}
      {progress && (
        <article>
          {progress}
          <progress
            max={100}
            value={Number(progress.match(/(\d+)%$/)?.[1] || 0)}
          />
          <button onClick={() => current.current?.abort()}>取消传输</button>
        </article>
      )}
      {!file && (
        <>
          <div className="crumb">
            {path.split("/").map((v, i, a) => (
              <button
                key={i}
                onClick={() => ls(a.slice(0, i + 1).join("/") || "/")}
              >
                {v === "." ? "主目录" : v || "/"} ›
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void ls(path);
            }}
          >
            <input
              aria-label="目录路径"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <button>打开目录</button>
          </form>
        </>
      )}
      {file ? (
        <>
          <header>
            <strong>{file.path}</strong>
            {modified ? " •" : ""}
            <button
              ref={save}
              className="primary"
              disabled={!modified || saving}
              onClick={async () => {
                const editor = view.current!;
                const data = editor.state.doc.toString();
                if (
                  !(await ask(
                    "确认保存修改？",
                    undefined,
                    ["保存"],
                    <React.Suspense fallback={null}>
                      <Diff before={baseline.current.data} after={data} />
                    </React.Suspense>,
                  ))
                )
                  return;
                setSaving(true);
                try {
                  const r = await api<{ backup: string; version: string }>(
                    "write_file",
                    {
                      host,
                      path: file.path,
                      version: baseline.current.version,
                      data,
                    },
                  );
                  if (view.current !== editor) return;
                  setBackup(r.backup);
                  toast("已保存，备份 " + r.backup);
                  baseline.current = { version: r.version, data };
                  track(editor.state.doc.toString());
                } finally {
                  setSaving(false);
                }
              }}
            >
              保存
            </button>
            {backup && (
              <button
                disabled={saving}
                onClick={async () => {
                  if (!(await ask("用备份替换当前文件？"))) return;
                  await api("restore_file", {
                    host,
                    path: file.path,
                    version: baseline.current.version,
                    backup,
                  });
                  setBackup("");
                  await open(file.path);
                }}
              >
                恢复备份
              </button>
            )}
            <button
              disabled={saving}
              onClick={async () => {
                if (modified && !(await leave())) return;
                setFile(undefined);
                setBackup("");
              }}
            >
              返回
            </button>
          </header>
          <div className="editor" ref={ed} />
        </>
      ) : (
        <>
          <header className="file-actions">
            <button onClick={() => ls(path + "/..")}>
              <ArrowUp />
              上一级
            </button>
            <button
              onClick={async () => {
                const n = await ask("新目录名", "");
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
              <FolderPlus />
              新建目录
            </button>
            <button
              onClick={async () => {
                const n = await ask("新文件名", "");
                if (n) {
                  await api<{ backup: string }>("write_file", {
                    host,
                    path: path + "/" + n,
                    data: "",
                  });
                  await ls(path);
                  await open(path + "/" + n);
                }
              }}
            >
              <FilePlus />
              新建文件
            </button>
            <button className="tint" onClick={() => upload.current?.click()}>
              <Upload />
              上传文件
            </button>
            <input
              hidden
              type="file"
              aria-label="上传文件"
              multiple
              ref={upload}
              onChange={async (e) => {
                const queue = Array.from(e.target.files ?? []);
                for (const [index, f] of queue.entries()) {
                  if (!f) return;
                  e.target.value = "";
                  await transfer(
                    index + 1 + "/" + queue.length + " " + f.name,
                    async (signal, advance) => {
                      const dest = path + "/" + f.name;
                      let id: string | undefined,
                        offset = 0;
                      try {
                        do {
                          signal.throwIfAborted();
                          const data = new Uint8Array(
                            await f
                              .slice(offset, offset + 1048576)
                              .arrayBuffer(),
                          );
                          const r = await api<{ id: string; offset: number }>(
                            "upload_chunk",
                            {
                              host,
                              path: dest,
                              id,
                              offset,
                              data: b64encode(data),
                              finish: offset + data.length === f.size,
                            },
                            signal,
                          );
                          id = r.id;
                          offset = r.offset;
                          advance(offset, f.size);
                        } while (offset < f.size);
                      } catch (e) {
                        if (id) {
                          // 末块可能已落盘只是响应丢失：先以 cancel 查询完成记录
                          const c = await api<{ alreadyCompleted?: boolean }>(
                            "upload_chunk",
                            {
                              host,
                              path: dest,
                              id,
                              offset,
                              data: "",
                              cancel: true,
                            },
                          ).catch(() => undefined);
                          if (c?.alreadyCompleted) return;
                        }
                        throw e;
                      }
                    },
                  );
                  await ls(path);
                }
              }}
            />
          </header>
          <header>
            <input
              aria-label="筛选文件"
              placeholder="筛选文件"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <select
              aria-label="文件排序"
              value={sort}
              onChange={(e) => Sort(e.target.value)}
            >
              <option>名称</option>
              <option>大小</option>
              <option>修改时间</option>
            </select>
          </header>
          {listError && <p role="alert">{listError}</p>}
          {!listing &&
            !listError &&
            !rows.some((r) => r.filename.includes(query)) && (
              <div className="quiet">
                {query ? "已加载的文件中没有匹配项" : "目录为空"}
              </div>
            )}
          {rows
            .filter((r) => r.filename.includes(query))
            .sort((a, b) =>
              sort === "名称"
                ? a.filename.localeCompare(b.filename)
                : sort === "大小"
                  ? b.attrs.size - a.attrs.size
                  : b.attrs.mtime - a.attrs.mtime,
            )
            .map((r) => {
              const p = path + "/" + r.filename,
                dir = (r.attrs.mode & 61440) === 16384;
              return (
                <article
                  key={r.filename}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.currentTarget
                      .querySelector("details")
                      ?.setAttribute("open", "");
                  }}
                >
                  <button onClick={() => (dir ? ls(p) : open(p))}>
                    {dir ? <Folder /> : <File />}
                    {r.filename}
                  </button>
                  <small>
                    {new Date(r.attrs.mtime * 1000).toLocaleDateString()} ·{" "}
                    {(r.attrs.mode & 511).toString(8)} · {r.attrs.size} B
                  </small>
                  <details>
                    <summary aria-label={"管理 " + r.filename}>•••</summary>
                    <div>
                      {!dir && (
                        <button
                          onClick={async () => {
                            await transfer(
                              r.filename,
                              async (signal, advance) => {
                                const blob = await download(
                                  r.attrs,
                                  async (offset, limit) =>
                                    api(
                                      "read_chunk",
                                      { host, path: p, offset, limit },
                                      signal,
                                    ),
                                  advance,
                                );
                                signal.throwIfAborted();
                                const a = document.createElement("a");
                                a.href = URL.createObjectURL(blob);
                                a.download = r.filename;
                                a.click();
                                setTimeout(
                                  () => URL.revokeObjectURL(a.href),
                                  60000,
                                );
                              },
                            );
                          }}
                        >
                          下载
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          const to = await ask("移动到", p);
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
                            const toHost = await ask("目标设备", host),
                              to = toHost && (await ask("目标路径", p));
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
                          if (await ask("删除 " + p + "？")) {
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
                    </div>
                  </details>
                </article>
              );
            })}
          {listingMeta.hasMore && (
            <button
              disabled={listing}
              onClick={() => void ls(path, listingMeta.cursor ?? 0, true)}
            >
              加载更多（已加载 {rows.length} / {listingMeta.total} 项）
            </button>
          )}
        </>
      )}
    </section>
  );
}
