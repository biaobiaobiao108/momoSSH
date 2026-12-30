import { test, expect } from "bun:test";
import { selectPane, closePane, single } from "../app/panes";
test("分屏切换焦点保持位置，第三个标签替换焦点窗格", () => {
  const left = { ...single("a"), partner: "b" };
  const right = selectPane(left, "b");
  expect(right).toEqual({ active: "b", partner: "a", right: true });
  expect(selectPane(right, "a")).toEqual(left);
  expect(selectPane(right, "c")).toEqual({ ...right, active: "c" });
  expect(closePane(right, "b", "c")).toEqual(single("a"));
  expect(closePane(right, "a", "c")).toEqual(single("b"));
  expect(closePane(right, "c", "")).toEqual(right);
});
