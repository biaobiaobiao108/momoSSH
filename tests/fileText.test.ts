import { expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { decodeFile } from "../app/fileText";

test("编辑后保留 BOM、换行符和末尾空行", () => {
  for (const bom of ["", "\ufeff"]) {
    for (const newline of ["\n", "\r\n", "\r"]) {
      const source = bom + ["甲", "乙", "", ""].join(newline);
      const file = decodeFile(Buffer.from(source));
      expect(file.data).toBe("甲\n乙\n\n");
      expect(Buffer.from(file.encode(file.data.replace("乙", "三")))).toEqual(
        Buffer.from(source.replace("乙", "三")),
      );
    }
  }
  expect(() => decodeFile(Uint8Array.of(255))).toThrow();
});

test("混合换行随未修改行移动", () => {
  const file = decodeFile(Buffer.from("a\r\nb\nc\rd"));
  let state = EditorState.create({ doc: file.data });
  function edit(from: number, to: number, insert: string) {
    const tr = state.update({ changes: { from, to, insert } });
    file.update(tr.changes, state.doc);
    state = tr.state;
    return file.encode(state.doc.toString());
  }
  expect(edit(0, 0, "X\n")).toBe("X\r\na\r\nb\nc\rd");
  expect(edit(2, 4, "")).toBe("X\r\nb\nc\rd");
  expect(edit(2, 3, "B")).toBe("X\r\nB\nc\rd");
});
