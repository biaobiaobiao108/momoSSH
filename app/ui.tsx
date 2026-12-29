import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { createRoot } from "react-dom/client";
export function toast(message: string, error = false) {
  const el = document.createElement("div");
  el.className = "toast" + (error ? " danger" : "");
  el.role = "status";
  el.textContent = message;
  const parent =
    document.querySelector("dialog[open]:last-of-type") || document.body;
  parent.querySelector(".toast")?.remove();
  parent.append(el);
  setTimeout(() => el.remove(), 3200);
}
export function Modal({
  title,
  children,
  close,
  drawer = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // 点击 backdrop 关闭必须同时满足 mousedown 与 mouseup 都落在 dialog 本身上，
  // 否则在内容上按住拖出（选中文本）再松开会被当成点 backdrop 而误关。
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      className={drawer ? "drawer" : ""}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === ref.current;
      }}
      onClick={(e) => {
        if (e.target === ref.current && downOnBackdrop.current) close();
        downOnBackdrop.current = false;
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button aria-label="关闭" onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
export function ask(
  title: string,
  value?: string,
  buttons = ["确认"],
  body?: ReactNode,
) {
  return new Promise<string | null>((resolve) => {
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    function end(v: string | null) {
      root.unmount();
      el.remove();
      resolve(v);
    }
    root.render(
      <Modal title={title} close={() => end(null)}>
        {body}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const v = f.get("value");
            end(
              value === undefined
                ? (buttons[0] ?? null)
                : typeof v === "string"
                  ? v
                  : "",
            );
          }}
        >
          {value !== undefined && (
            <input autoFocus required name="value" defaultValue={value} />
          )}
          <footer>
            <button type="button" onClick={() => end(null)}>
              取消
            </button>
            {buttons.map((b, i) => (
              <button
                key={b}
                type={i ? "button" : "submit"}
                onClick={i ? () => end(b) : undefined}
                className={i ? "danger" : "primary"}
              >
                {b}
              </button>
            ))}
          </footer>
        </form>
      </Modal>,
    );
  });
}
export const dirty = new Set<symbol>();
export async function leave() {
  return (
    !dirty.size ||
    !!(await ask("放弃未保存的文件修改？", undefined, ["放弃修改"]))
  );
}
export async function copy(text: string) {
  await navigator.clipboard.writeText(text);
  toast("已复制");
}
