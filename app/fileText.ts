import type { EditorView } from "codemirror";

export function decodeFile(bytes: Uint8Array) {
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  const newline = text.match(/\r\n?|\n/)?.[0] ?? "\n";
  const mixed =
    newline === "\n"
      ? text.includes("\r")
      : /[\r\n]/.test(text.replaceAll(newline, ""));
  let endings: string[] | null = mixed ? text.match(/\r\n?|\n/g) : null;
  return {
    data: text.replace(/\r\n?/g, "\n"),
    // 混合换行文件中，未编辑行的分隔符随行移动。
    update(
      changes: ReturnType<EditorView["state"]["changes"]>,
      doc: EditorView["state"]["doc"],
    ) {
      if (!endings) return;
      const old = endings;
      let start = 0;
      const next: string[] = [];
      changes.iterChanges((from, to, _a, _b, inserted) => {
        const first = doc.lineAt(from).number - 1;
        const last = doc.lineAt(to).number - 1;
        if (last - first === inserted.lines - 1) return;
        while (start < first) next.push(old[start++]!);
        for (let i = 0; i < inserted.lines - 1; i++)
          next.push(first + i < last ? old[first + i]! : newline);
        start = last;
      });
      if (start || next.length) endings = next.concat(old.slice(start));
    },
    encode(data: string) {
      let index = 0;
      return (
        (bom ? "\ufeff" : "") +
        (endings
          ? data.replace(/\n/g, () => endings?.[index++] ?? newline)
          : newline === "\n"
            ? data
            : data.replaceAll("\n", newline))
      );
    },
  };
}
