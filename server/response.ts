const lists = new Map<string, readonly [string, string]>([
  ["list_hosts", ["hosts", "台授权设备"]],
  ["list_sessions", ["sessions", "个终端会话"]],
  ["list_jobs", ["jobs", "个任务"]],
  ["list_directory", ["entries", "个目录项"]],
  ["exec_batch", ["results", "条命令"]],
] as const);

function fields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function summary(key: string, r: Record<string, unknown>) {
  const more = r.hasMore ? "还有后续输出。" : "";
  switch (key) {
    case "exec_command":
    case "read_output":
      return (
        (typeof r.exitCode === "number"
          ? `命令退出码 ${r.exitCode}。`
          : `命令状态 ${String(r.state)}。`) + more
      );
    case "get_host":
      return "已读取设备信息。";
    case "test_connection":
      return `${r.reused ? "复用 SSH 连接，未探测" : "SSH 握手成功"}，耗时 ${String(r.elapsedMs)} 毫秒。`;
    case "start_job":
      return "已启动后台任务。";
    case "get_job":
    case "read_job_log":
      return `任务状态 ${String(r.state)}。` + more;
    case "stop_job":
      return "已处理停止请求。";
    case "open_session":
      return "已打开终端。";
    case "close_session":
      return "已处理关闭请求。";
    case "screen_session":
      return "已读取终端屏幕。";
    case "resize_session":
      return "已调整终端尺寸。";
    case "read_session":
    case "write_session":
      return (
        (r.reason === "completed"
          ? "命令退出码 " + String(r.commandExitCode) + "。"
          : r.reason === "timeout"
            ? "等待超时。"
            : r.reason === "matched"
              ? "已匹配终端输出。"
              : key === "write_session"
                ? "已发送输入。"
                : "已读取终端输出。") + more
      );
    case "read_files":
    case "edit_files":
      return "批量处理结束，失败 " + String(r.failed) + " 项。";
    case "search_content":
    case "search_files":
    case "list_directory":
      return (
        "返回 " +
        String(Array.isArray(r.entries) ? r.entries.length : 0) +
        " 项。" +
        more
      );
    case "stat_file":
      return "已读取文件属性。";
    case "read_file":
    case "read_chunk":
      return `已读至字节偏移 ${String(r.offset)}，文件共 ${String(r.size)} 字节。`;
    case "edit_file":
      if (r.unchanged) return "内容未变化，未写入文件。";
      if (r.applied === false) return "已生成编辑预览，文件未修改。";
      return r.applied === true ? "已保存并校验文件。" : "编辑结果未确认。";
    case "write_file":
      return "已保存并校验文件。";
    case "restore_file":
      return "已恢复并校验文件。";
    case "transfer_file":
      return "文件复制完成。";
    case "upload_chunk":
      return r.cancelled ? "上传已取消。" : `已上传 ${String(r.offset)} 字节。`;
    case "manage_file":
      return "文件操作完成。";
    default:
      return "操作完成。";
  }
}
function response(structuredContent: Record<string, unknown>, text: string) {
  return { structuredContent, content: [{ type: "text" as const, text }] };
}
export function toolResult(key: string, value: unknown) {
  if (Array.isArray(value)) {
    const [field, unit] = lists.get(key) ?? ["items", "项"];
    let text = `共 ${value.length} ${unit}。`;
    if (key === "exec_batch") {
      const ok = value.filter(
        (row) => fields(row) && row.state === "succeeded",
      ).length;
      text = `已返回 ${value.length} 条命令结果，${ok} 条成功。`;
    }
    return response({ [field]: value }, text);
  }
  if (!fields(value)) throw Error("工具结果必须是对象或数组");
  return response(value, summary(key, value));
}
