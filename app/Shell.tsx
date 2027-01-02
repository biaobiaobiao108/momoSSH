import type { Panes } from "./panes";
import { useState, useEffect, useRef } from "react";
import type { Tab, Prefs } from "./api";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
export function Shell({
  focus,
  tab,
  prefs,
  lost,
  previews,
  account,
}: {
  focus: Panes | null;
  tab: Tab;
  prefs: Prefs;
  lost: () => void;
  previews: Map<string, string>;
  account?: string;
}) {
  const term = useRef<Terminal | null>(null);
  const refit = useRef<() => void>(() => {});
  const [status, set] = useState("连接中");
  const [size, setSize] = useState("");
  const closed = useRef(lost);
  closed.current = lost;
  const send = useRef<(s: string) => void>(() => {});
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const css = getComputedStyle(document.documentElement);
    const token = (name: string, fallback: string) =>
      css.getPropertyValue(name).trim() || fallback;
    const t = new Terminal({
      cursorBlink: true,
      cursorStyle: prefs.cursor,
      fontSize: prefs.size,
      lineHeight: prefs.line,
      fontFamily:
        '"Cascadia Mono","Cascadia Code",Consolas,"JetBrains Mono",ui-monospace,monospace',
      theme: {
        background: token("--term-bg", "#11161d"),
        foreground: "#dae4eb",
        cursor: token("--term-cursor", "#5ee2c1"),
        cursorAccent: token("--term-bg", "#11161d"),
      },
    });
    const fit = new FitAddon();
    term.current = t;
    t.loadAddon(fit);
    t.open(ref.current!);
    const ws = new WebSocket("/socket?id=" + tab.id);
    const encoder = new TextEncoder();
    function resize() {
      if (
        ref.current?.clientWidth &&
        ref.current.clientHeight &&
        ws.readyState === 1
      ) {
        fit.fit();
        setSize(t.cols + " × " + t.rows);
        ws.send(t.cols + "," + t.rows);
      }
    }
    refit.current = resize;
    ws.onopen = () => {
      set("已连接");
      resize();
    };
    ws.onmessage = (e) => {
      const d: unknown = e.data;
      if (d === "\u0000momo-ended") {
        set("远端会话已结束");
        return;
      }
      t.write(typeof d === "string" ? d : new Uint8Array(d as ArrayBuffer));
    };
    // 预览行推迟到下一帧：高频输出时每批 write 只读一次当前行，
    // 不在解析回调里同步 translateToString（会与渲染抢主线程）。
    let captureQueued = false;
    const capture = () => {
      if (captureQueued) return;
      captureQueued = true;
      requestAnimationFrame(() => {
        captureQueued = false;
        if (document.hidden || !ref.current?.offsetWidth) return;
        const b = t.buffer.active;
        const row = b.getLine(b.baseY + b.cursorY)?.translateToString(true);
        if (row) previews.set(tab.id, row.slice(0, 72));
      });
    };
    const observer = new ResizeObserver(capture);
    observer.observe(ref.current!);
    const parsed = t.onWriteParsed(capture);
    ws.onclose = () => {
      set((old) => (old === "远端会话已结束" ? old : "连接已断开"));
      closed.current();
    };
    send.current = (d) => {
      if (ws.readyState === 1) ws.send(encoder.encode(d));
      t.focus();
    };
    t.onData((d) => {
      if (ws.readyState === 1) ws.send(encoder.encode(d));
    });
    const ob = new ResizeObserver(resize);
    window.addEventListener("resize", resize);
    ob.observe(ref.current!);
    return () => {
      window.removeEventListener("resize", resize);
      ob.disconnect();
      observer.disconnect();
      parsed.dispose();
      ws.onclose = null;
      ws.close();
      t.dispose();
    };
    // prefs 初值只用于构造，后续变化由单独 effect 更新 options
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, previews]);
  useEffect(() => {
    if (term.current) {
      term.current.options = {
        fontSize: prefs.size,
        lineHeight: prefs.line,
        cursorStyle: prefs.cursor,
      };
      refit.current();
    }
  }, [prefs]);
  useEffect(() => {
    if (focus) term.current?.focus();
  }, [focus]);
  return (
    <>
      <div
        className="thead"
        onPointerDown={(e) => {
          e.preventDefault();
          term.current?.focus();
        }}
      >
        <span className={"dot" + (status === "已连接" ? " on" : "")} />
        <b>
          {account && account + "@"}
          {tab.host}
        </b>
        <span>{status}</span>
        {size && <span className="tsize">{size}</span>}
      </div>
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
