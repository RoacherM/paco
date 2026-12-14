import type { AgentToolResult, Theme, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";

import { singleLine } from "./result.js";
import { sanitizeDispatchLine } from "./task-state.js";

function portableCall(verb: string, detail: string, theme: Theme): Component {
  const clean = sanitizeDispatchLine(singleLine(detail, 72));
  return new Text(`${theme.fg("accent", "◆")} ${theme.bold(verb)}${clean ? ` ${theme.fg("muted", clean)}` : ""}`, 0, 0);
}

function portableResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme): Component {
  const raw = result.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n").replace(/\r\n/g, "\n").trim();
  if (!raw) return new Text("", 0, 0);
  const lines = raw.split("\n").map(sanitizeDispatchLine);
  const shown = options.expanded ? lines : lines.slice(0, 3);
  const tone = (result as { isError?: boolean }).isError ? "error" : "dim";
  const out = shown.map((line) => theme.fg(tone, truncateToWidth(line, 120)));
  if (!options.expanded && lines.length > shown.length) out.push(theme.fg("muted", `… +${lines.length - shown.length} lines`));
  return new Text(out.join("\n"), 2, 0);
}

function taskCallDetail(a: Record<string, unknown>): string {
  const who = a.name ? `@${String(a.name)} ` : a.agent ? `${String(a.agent)} ` : "";
  const body = a.task ?? (Array.isArray(a.tasks) ? `${a.tasks.length} tasks` : a.jobId ?? "");
  return `${who}${String(body)}`;
}

function timerCallDetail(a: Record<string, unknown>): string {
  const kind = String(a.kind ?? "follow_up");
  const when = String(a.cadence ?? (a.delaySeconds !== undefined ? `${String(a.delaySeconds)}s` : ""));
  return `${kind} ${when} ${String(a.prompt ?? "")}`;
}

export function defaultToolRenderers(): Partial<Record<string, Pick<ToolDefinition, "renderCall" | "renderResult">>> {
  const pair = (verb: string, detailOf: (args: Record<string, unknown>) => string): Pick<ToolDefinition, "renderCall" | "renderResult"> => ({
    renderCall: (args, theme) => portableCall(verb, detailOf((args ?? {}) as Record<string, unknown>), theme),
    renderResult: (result, options, theme) => portableResult(result, options, theme),
  });
  return {
    task: pair("task", taskCallDetail),
    task_status: pair("task_status", (a) => String(a.id ?? "all")),
    task_wait: pair("task_wait", (a) => (Array.isArray(a.ids) ? a.ids.join(", ") : "")),
    task_cancel: pair("task_cancel", (a) => String(a.id ?? "")),
    task_input: pair("task_input", (a) => String(a.id ?? "")),
    board_post: pair("board_post", (a) => String(a.text ?? "")),
    board_read: pair("board_read", (a) => (a.since !== undefined ? `since #${String(a.since)}` : "latest")),
    board_wait: pair("board_wait", (a) => `since #${String(a.since ?? 0)}`),
    timer: pair("timer", timerCallDetail),
    outbox: pair("outbox", (a) => `${String(a.action ?? "notify")}: ${String(a.summary ?? "")}`),
  };
}
