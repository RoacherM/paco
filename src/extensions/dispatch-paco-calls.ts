// Compact dispatch rows in the Paco transcript. The registry is consulted only for live activity
// and when opening a page. A finished call describes its own result even if a job is later resumed.
import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import { piTui } from "../tui/pi-tui.js";
import { CallLine, failureRow, formatToolDuration, LinesComponent, setCallSummary, textContent } from "../tui/tools/common.js";
import { bashRenderers } from "../tui/tools/mutating.js";
import type { ToolRenderContext, ToolRenderers } from "../tui/tools/types.js";
import type { DispatchRuntime } from "./dispatch/runtime.js";
import { recordsFrom, sanitizeDispatchLine, statusCounts, statusLabel, taskName, taskRecord, taskSummary, taskText, type TaskRecord } from "./dispatch/task-state.js";
import type { TaskPage } from "./dispatch/task-window.js";

const { truncateToWidth, visibleWidth } = piTui;
type Runtime = () => DispatchRuntime | undefined;
type Args = Record<string, unknown>;
interface State { records?: TaskRecord[] }

function shortId(value: unknown): string {
  const id = taskText(value);
  return id.slice(0, /^(job|bg|tm)_/.test(id) ? 12 : 8);
}

function references(args: Args): string[] {
  const ids = Array.isArray(args.ids) ? args.ids : [args.id ?? args.jobId ?? args.name];
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

function openTarget(runtime: Runtime, page: TaskPage) {
  const id = page.kind === "detail" ? page.id : "";
  const title = id ? `task ${taskText(id).replace(/^job_/, "")}` : "Tasks";
  return { title, open: () => runtime()?.openView?.(page) };
}

function pageFor(verb: string, args: Args, items: TaskRecord[] | undefined): TaskPage {
  const records = items ?? references(args).map(id => ({ id, status: "unavailable" }));
  const first = records[0];
  if (first && records.length === 1 && !Array.isArray(args.tasks) && !(verb === "status" && !args.id && !args.jobId)) {
    return { kind: "detail", id: first.id, saved: first };
  }
  const title = verb === "wait" ? "Wait results" : verb === "task" ? "Parallel tasks" : "Tasks";
  return records.length || items ? { kind: "items", items: records, title } : { kind: "items", title };
}

function callBody(verb: string, args: Args, theme: Theme): string {
  const target = references(args);
  if (verb !== "task") {
    const subject = target.length > 1 ? `${target.length} tasks` : shortId(target[0]) || "all";
    return `${theme.fg("toolTitle", verb)} ${theme.fg("toolOutput", subject)}`;
  }
  if (Array.isArray(args.tasks)) return theme.fg("toolTitle", `task · ${args.tasks.length} tasks`);
  const action = args.jobId ? args.background ? "resume" : taskText(args.strategy) || "steer" : "task";
  const name = args.jobId ? shortId(args.jobId) : args.name ? `@${taskText(args.name)}` : taskText(args.agent);
  const prefix = name ? ` ${theme.fg("accent", name)}` : "";
  const label = theme.fg("toolOutput", `"${taskText(args.task)}"`);
  return `${theme.fg("toolTitle", action)}${prefix} ${label}`;
}

class TaskCall extends CallLine {
  private readonly hits = new Map<number, TaskRecord>();
  private renderedRows = 1;

  constructor(private readonly verb: string, private readonly args: Args, theme: Theme, context: ToolRenderContext, private readonly runtime: Runtime) {
    super("◆", theme, callBody(verb, args, theme), context, args.background || args.role === "peer" ? theme.fg("muted", "bg") : "");
  }

  private get records(): TaskRecord[] | undefined { return (this.context.state as State | undefined)?.records; }

  override inspectTargetAt(row: number) {
    if (row < 0 || row >= this.renderedRows) return undefined;
    const item = this.hits.get(row);
    return openTarget(this.runtime, item ? { kind: "detail", id: item.id, saved: item } : pageFor(this.verb, this.args, this.records));
  }

  override render(width: number): string[] {
    const records = this.records;
    this.hits.clear();
    const rows = !records || this.context.isError ? super.render(width) : this.summaryRows(width);
    if (records && Array.isArray(this.args.tasks) && !this.context.expanded) {
      for (const item of records.slice(0, 4)) {
        this.hits.set(rows.length, item);
        const name = this.theme.fg("text", taskName(item));
        const summary = taskSummary(item);
        const tail = summary ? this.theme.fg("toolOutput", ` · ${summary}`) : "";
        rows.push(truncateToWidth(`  ${statusLabel(this.theme, item)}  ${name}${tail}`, width, "…"));
      }
    }
    this.renderedRows = rows.length;
    return rows;
  }

  private summaryRows(width: number): string[] {
    const summary: string = this.context.state.callSummary ?? "";
    const duration = this.context.durationMs;
    const time = duration === undefined ? "" : this.theme.fg("muted", `  ${formatToolDuration(duration)}`);
    const avail = Math.max(1, width - visibleWidth(time));
    const line = `${this.body}  ${summary}`;
    if (visibleWidth(line) <= avail) return [truncateToWidth(line, avail, "…", true) + time];
    return [truncateToWidth(this.body, avail, "…", true) + time, truncateToWidth(summary, width, "…")];
  }
}

function singleSummary(theme: Theme, item: TaskRecord): string {
  const detail = item.status === "failed" ? "" : taskSummary(item);
  return statusLabel(theme, item) + (detail ? theme.fg("toolOutput", ` · ${detail}`) : "");
}

function expandedRows(theme: Theme, items: TaskRecord[]): string[] {
  return items.flatMap(item => {
    const line = `${theme.fg("accent", taskName(item))}  ${statusLabel(theme, item)}  ${theme.fg("muted", taskText(item.id))}`;
    const raw = item.error ?? item.result ?? item.currentActivity;
    return typeof raw === "string" ? [line, ...raw.split("\n").map(sanitizeDispatchLine)] : [line];
  });
}

function resultRows(theme: Theme, items: TaskRecord[], options: ToolRenderResultOptions): LinesComponent {
  if (!options.expanded) {
    const item = items.length === 1 ? items[0] : undefined;
    return new LinesComponent(item?.error ? [failureRow(theme, taskText(item.error))] : []);
  }
  const lines = expandedRows(theme, items);
  if (lines.length <= 10) return new LinesComponent(lines);
  const target = { title: "Task results", lines, text: lines.map(piTui.stripTerminalSequences).join("\n"), wrap: true };
  return new LinesComponent([...lines.slice(0, 10), theme.fg("accent", `… ${lines.length - 10} more lines`)], { rows: [10], target });
}

function summarize(theme: Theme, items: TaskRecord[], waitEnd: unknown): string {
  const first = items[0];
  const summary = first && items.length === 1 ? singleSummary(theme, first) : statusCounts(theme, items) || theme.fg("muted", "none");
  const end = taskText(waitEnd);
  const note = end && end !== "settled" ? theme.fg("warning", `wait ${end} · `) : "";
  return note + summary;
}

export function renderPacoDispatchResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme, context: ToolRenderContext): Component {
  const details = (result.details ?? {}) as Args;
  const items = recordsFrom(details);
  if (items) {
    const state: State = context.state;
    if (state) state.records = items;
    setCallSummary(context, summarize(theme, items, details.waitEnd));
    return resultRows(theme, items, options);
  }
  const text = textContent(result).trim();
  if (typeof details.error === "string" || context.isError || (result as { isError?: boolean }).isError) {
    setCallSummary(context, undefined);
    return new LinesComponent([failureRow(theme, taskText(details.error ?? text) || "Failed.")]);
  }
  const first = taskText(text.split("\n")[0]);
  setCallSummary(context, first ? theme.fg("muted", truncateToWidth(first, 48)) : undefined);
  return new LinesComponent(options.expanded ? text.split("\n").map(sanitizeDispatchLine) : []);
}

export function taskRenderers(verb: string, runtime: Runtime): ToolRenderers {
  return {
    renderCall: (args, theme, context) => new TaskCall(verb, args ?? {}, theme, context, runtime),
    renderResult: renderPacoDispatchResult,
  };
}

export function dispatchBashRenderers(runtime: Runtime): ToolRenderers {
  return {
    renderCall(args, theme, context) {
      const line = bashRenderers.renderCall!(args, theme, context) as CallLine;
      line.inspect = () => {
        const item = (context.state as State | undefined)?.records?.[0];
        return item && openTarget(runtime, { kind: "detail", id: item.id, saved: item });
      };
      return line;
    },
    renderResult(result, options, theme, context) {
      const item = taskRecord(result.details?.dispatch);
      if (item && context.state) {
        context.state.records = [item];
        setCallSummary(context, theme.fg("accent", "Log ›"));
      }
      return bashRenderers.renderResult!(result, options, theme, context);
    },
  };
}
