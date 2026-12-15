// The Paco side of the portable dispatch UI: transcript renderers, monitor bridge and checklist.
import { readFileSync } from "node:fs";

import type { AgentToolResult, Theme, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { InspectTarget } from "../tui/buffer/inspector.js";
import { piTui } from "../tui/pi-tui.js";
import { CallLine, LinesComponent } from "../tui/tools/common.js";
import type { ToolRenderers } from "../tui/tools/types.js";
import { renderPacoDispatchResult, taskRenderers } from "./dispatch-paco-calls.js";
import type { DispatchRuntime } from "./dispatch/runtime.js";
import { stripSystemFraming, textOf } from "./dispatch/task-content.js";
import { receipt } from "./dispatch/task-notices.js";
import { outcome, sanitizeDispatchLine, statusLabel, statusStyle, taskText, type TaskState } from "./dispatch/task-state.js";
import type { DispatchExtraItem, DispatchUiAdapter } from "./dispatch/types.js";
import type { MonitorBridgeSummary, TaskMonitorBridge } from "./task-monitor-bridge.js";

export { renderPacoDispatchResult } from "./dispatch-paco-calls.js";

function readTailLines(filePath: string, limit: number): string[] {
  try {
    const clean = readFileSync(filePath, "utf8").replace(/\r\n?/g, "\n").trimEnd();
    return clean === "" ? [] : clean.split("\n").slice(-limit).map(sanitizeDispatchLine);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [`Cannot read ${taskText(filePath)}`];
  }
}

export function monitorRow(theme: Theme, mon: MonitorBridgeSummary): string {
  const sup = mon.suppressedCount > 0 ? ` (${mon.suppressedCount} suppressed)` : "";
  return `${statusLabel(theme, mon)}  ${theme.bold(taskText(mon.description))} · ${mon.eventCount} events${sup}`;
}

export function monitorViewTarget(theme: Theme, mon: MonitorBridgeSummary): InspectTarget {
  const facts = [mon.kind, `${mon.eventCount} events`, ...(mon.suppressedCount > 0 ? [`${mon.suppressedCount} suppressed`] : []), ...(mon.exitCode != null ? [`exit ${mon.exitCode}`] : [])];
  const out = readTailLines(mon.outputPath, 80);
  const err = readTailLines(mon.stderrPath, 20);
  const lines = [
    `${theme.fg("accent", "monitor")} ${statusLabel(theme, mon)} ${theme.fg("muted", facts.join(" · "))}`,
    theme.fg("muted", `${taskText(mon.description)} — ${taskText(mon.target)}`),
    theme.fg("dim", `stdout: ${taskText(mon.outputPath)}`),
    "",
    ...(out.length === 0 ? [theme.fg("muted", "(no stdout lines yet)")] : out),
    ...(err.length === 0 ? [] : ["", theme.fg("warning", "stderr:"), ...err.map(l => theme.fg("dim", l))]),
  ];
  return { title: `monitor ${mon.id}`, subtitle: outcome(mon), lines, text: lines.map(sanitizeDispatchLine).join("\n"), wrap: true };
}

function monitorUiHooks(bridge: TaskMonitorBridge): Partial<DispatchUiAdapter> {
  return {
    extraItems: (): readonly DispatchExtraItem[] => bridge.listMonitors().map((mon) => ({
      id: mon.id,
      active: mon.status === "running",
      status: outcome(mon),
      row: (theme) => monitorRow(theme, mon),
      detail: (theme) => monitorViewTarget(theme, mon),
    })),
    onExtraChange: (listener) => bridge.onMonitorChange(listener),
    unknownRefHint: (ref) => (bridge.getMonitor(ref) === undefined ? undefined : `(that ID belongs to a background monitor — use monitor_stop({ id: "${ref}" }) instead)`),
  };
}

function footer(items: readonly TaskState[], seq: number, theme: Theme | undefined): string | undefined {
  if (!items.length || !theme) return undefined;
  const counts = new Map<string, number>();
  for (const item of items) {
    const { glyph } = statusStyle(outcome(item));
    counts.set(glyph, (counts.get(glyph) ?? 0) + 1);
  }
  const parts = [theme.fg("accent", `Tasks ${items.length}`)];
  for (const status of ["running", "waiting", "failed", "completed", "cancelled", "exited"]) {
    const { glyph, tone } = statusStyle(status);
    const count = counts.get(glyph);
    if (count) parts.push(theme.fg(tone, `${glyph} ${count}`));
  }
  if (seq) parts.push(theme.fg("muted", `#${seq}`));
  return parts.join("  ");
}

const pacoNotifyRenderer: NonNullable<DispatchUiAdapter["notifyRenderer"]> = (message, options, theme) => {
  const raw = typeof message.content === "string" ? message.content : textOf(message.content);
  const rows = stripSystemFraming(raw).replace(/\r\n/g, "\n").split("\n").map(sanitizeDispatchLine).filter(line => line.trim().length > 0);
  const shown = options.expanded ? rows : rows.slice(0, 4);
  const lines = shown.map((line) => {
    const report = receipt(line);
    const style = report === undefined ? { tone: "muted", glyph: "·" } as const : statusStyle(outcome(report.item));
    return `   ${theme.fg(style.tone, style.glyph)} ${theme.fg("toolOutput", line)}`;
  });
  if (rows.length > shown.length) lines.push(`   ${theme.fg("muted", `… ${rows.length - shown.length} more`)}`);
  return new LinesComponent(lines);
};

function simpleCall(verb: string, detail: (args: Record<string, unknown>) => string): ToolRenderers {
  return {
    renderCall(args, theme, context) {
      const label = piTui.truncateToWidth(taskText(detail(args ?? {})), 52);
      return new CallLine("◆", theme, `${theme.fg("toolTitle", verb)} ${theme.fg("toolOutput", label)}`, context);
    },
    renderResult: renderPacoDispatchResult,
  };
}

export function createPacoUiAdapter(
  getRuntime: () => DispatchRuntime | undefined,
  bridge: TaskMonitorBridge | undefined,
): DispatchUiAdapter {
  const renderers: Record<string, ToolRenderers> = {
    task: taskRenderers("task"),
    task_status: taskRenderers("status"),
    task_wait: taskRenderers("wait"),
    task_cancel: taskRenderers("cancel"),
    task_input: taskRenderers("input"),
    board_post: simpleCall("board_post", a => `"${taskText(a.text)}"`),
    board_read: simpleCall("board_read", a => a.since !== undefined ? `since #${String(a.since)}` : "latest"),
    board_wait: simpleCall("board_wait", a => `since #${String(a.since ?? 0)}`),
    timer: simpleCall("timer", a => `${String(a.kind ?? "follow_up")} "${taskText(a.prompt)}"`),
    outbox: simpleCall("outbox", a => `${String(a.action ?? "notify")} "${taskText(a.summary)}"`),
  };
  return {
    toolRenderers: renderers as NonNullable<DispatchUiAdapter["toolRenderers"]>,
    notifyRenderer: pacoNotifyRenderer,
    status: (items, seq) => footer([...items, ...(bridge?.listMonitors() ?? [])], seq, getRuntime()?.gate.ctx?.ui.theme),
    ...(bridge === undefined ? {} : monitorUiHooks(bridge)),
  };
}

type TodoStatus = "pending" | "in_progress" | "completed";
interface TodoItem { id: string; text: string; status: TodoStatus }

export class SessionTodoStore {
  private readonly items = new Map<string, TodoItem>();
  private nextId = 1;

  apply(action: string, id?: string, text?: string): TodoItem[] {
    if (action === "list") return [...this.items.values()];
    if (action === "add") {
      if (!text || text.trim().length === 0) throw new Error("todo add requires non-empty text");
      const item: TodoItem = { id: `todo-${this.nextId++}`, text: text.trim(), status: "pending" };
      this.items.set(item.id, item);
      return [...this.items.values()];
    }
    if (!id) throw new Error(`todo ${action} requires id`);
    const item = this.items.get(id);
    if (!item) throw new Error(`unknown todo item ${id}`);
    if (action === "remove") this.items.delete(id);
    else if (action === "start") item.status = "in_progress";
    else if (action === "done") item.status = "completed";
    else throw new Error(`unknown todo action ${action}`);
    return [...this.items.values()];
  }
}

function renderTodoResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme): Component {
  const wrap = (rows: string[]): Component => ({ render: (w) => rows.map((r) => piTui.truncateToWidth(r, w)), invalidate() {} });
  const details = result.details as { error: string } | { items: TodoItem[] } | undefined;
  if (details !== undefined && "error" in details) return wrap([theme.fg("error", details.error)]);
  const items = details?.items ?? [];
  if (items.length === 0) return wrap([theme.fg("muted", "No items.")]);
  if (!options.expanded) {
    const done = items.filter((i) => i.status === "completed").length;
    return wrap([theme.fg("muted", `${items.length} item${items.length === 1 ? "" : "s"}, ${done} done`)]);
  }
  return wrap(items.map((i) => {
    const tone = i.status === "completed" ? "success" : i.status === "in_progress" ? "customMessageLabel" : "muted";
    const glyph = i.status === "completed" ? "✓" : i.status === "in_progress" ? "◐" : "☐";
    return `${theme.fg(tone, glyph)} ${taskText(i.text)}`;
  }));
}

export function createTodoTool(store: SessionTodoStore): ToolDefinition {
  return {
    name: "todo",
    label: "Todo",
    description: "Manage the current Paco session checklist.",
    renderResult: renderTodoResult as unknown as NonNullable<ToolDefinition["renderResult"]>,
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("add"), Type.Literal("start"), Type.Literal("done"), Type.Literal("remove")]),
      id: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
    }),
    async execute(_id, rawParams) {
      const params = rawParams as { action: string; id?: string; text?: string };
      try {
        const items = store.apply(params.action, params.id, params.text);
        return { content: [{ type: "text", text: JSON.stringify(items, null, 2) }], details: { items } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: { error: message } };
      }
    },
  };
}
