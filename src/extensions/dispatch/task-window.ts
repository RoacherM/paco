import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { FloatingWindow, type WindowActions, type WindowContent } from "./floating-window.js";
import { boardLines, itemDetailView, sessionTasks } from "./task-content.js";
import type { DispatchRuntime } from "./runtime.js";
import { movement, TaskLog } from "./task-log.js";
import { statusLabel, taskName, taskSummary, type TaskRecord } from "./task-state.js";

export type TaskPage = { kind: "items" } | { kind: "board" } | { kind: "detail"; id: string };
interface Row { item: TaskRecord; custom?: string }

/** This session's tasks, with host extras (e.g. monitor streams) below them. */
function taskRows(runtime: DispatchRuntime, theme: Theme): Row[] {
  const rows: Row[] = sessionTasks(runtime).map(item => ({ item }));
  for (const extra of [...(runtime.host.ui?.extraItems?.() ?? [])].reverse()) {
    rows.push({ item: { id: extra.id, status: extra.status ?? (extra.active ? "running" : "stopped") }, custom: extra.row(theme) });
  }
  return rows;
}

function elapsed(item: TaskRecord): string {
  if (item.startedAt === undefined || item.finishedAt === undefined && !["running", "queued", "pending"].includes(item.status)) return "";
  const seconds = Math.max(0, Math.round(((item.finishedAt ?? Date.now()) - item.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function rowLine(theme: Theme, row: Row, width: number): string {
  if (row.custom !== undefined) return row.custom;
  const { item } = row;
  const status = statusLabel(theme, item);
  const time = elapsed(item);
  const summary = taskSummary(item);
  const tail = summary ? theme.fg("muted", ` · ${summary}`) : "";
  const room = Math.max(1, width - visibleWidth(status) - time.length - 4);
  const main = truncateToWidth(theme.bold(theme.fg("text", taskName(item))) + tail, room, "…", true);
  return `${status}  ${main}  ${theme.fg("muted", time)}`;
}

/** The `/tasks` list and detail viewer: pick a task, read its output, scroll, go back. */
export class TaskWindow extends FloatingWindow {
  private readonly page: TaskPage;
  private readonly board: TaskLog | undefined;
  private detail: { id: string; log: TaskLog; fromList: boolean } | undefined;
  private liveDetail = false;
  private selected: string | undefined;
  private top = 0;
  private height = 1;
  private visible: Row[] = [];

  constructor(theme: Theme, private readonly runtime: DispatchRuntime, initial: TaskPage, actions: WindowActions) {
    super(theme, actions);
    this.page = initial;
    if (initial.kind === "board") this.board = new TaskLog();
    if (initial.kind === "detail") this.detail = { id: initial.id, log: new TaskLog(), fromList: false };
  }

  /** A settled conversation can be large. Redraw it only on input or a real runtime change. */
  refresh(): void {
    if (!this.detail || this.liveDetail) this.actions.requestRender();
  }

  protected escapeAction() {
    return this.detail?.fromList ? "back" as const : "close" as const;
  }

  protected escape(): void {
    if (this.detail?.fromList) this.detail = undefined;
    else this.actions.close();
  }

  private move(delta: number): void {
    const at = this.visible.findIndex(row => row.item.id === this.selected);
    const index = Math.max(0, Math.min(this.visible.length - 1, at + delta));
    this.selected = this.visible[index]?.item.id;
  }

  protected key(data: string): void {
    if (matchesKey(data, "ctrl+c")) return this.actions.close();
    if (data === "q" || matchesKey(data, "backspace")) return this.escape();
    const log = this.detail?.log ?? this.board;
    if (log) return log.key(data);
    if (matchesKey(data, "enter")) return this.open(this.visible.find(row => row.item.id === this.selected));
    this.move(movement(data, this.height) ?? 0);
  }

  private open(row: Row | undefined): void {
    if (!row) return;
    this.selected = row.item.id;
    this.detail = { id: row.item.id, log: new TaskLog(), fromList: true };
  }

  protected mouse(event: TuiMouseEvent) {
    if (event.type !== "wheel") return { handled: true };
    const delta = event.wheelDelta ?? 0;
    const log = this.detail?.log ?? this.board;
    if (log) log.scroll(delta * 3);
    else this.move(Math.sign(delta));
    return { handled: true, render: true };
  }

  private listContent(width: number, height: number): WindowContent {
    const rows = taskRows(this.runtime, this.theme);
    this.height = Math.max(1, height);
    this.visible = rows;
    const at = rows.findIndex(row => row.item.id === this.selected);
    const index = Math.max(0, at);
    this.selected = rows[index]?.item.id;
    this.top = Math.min(this.top, Math.max(0, rows.length - this.height));
    if (index < this.top) this.top = index;
    if (index >= this.top + this.height) this.top = index - this.height + 1;
    const body = rows.slice(this.top, this.top + this.height).map((row, i) => {
      const prefix = this.top + i === index ? this.theme.fg("accent", "▸ ") : "  ";
      const fitted = truncateToWidth(prefix + rowLine(this.theme, row, Math.max(1, width - 2)), width, "…", true);
      return this.top + i === index ? this.background("selectedBg", fitted) : fitted;
    });
    if (body.length === 0) body.push(this.theme.fg("muted", "No tasks yet"));
    while (body.length < Math.min(height, 10)) body.push("");
    return {
      title: "Tasks",
      rows: body,
      position: rows.length > 0 ? ` ${index + 1}/${rows.length} ` : "",
      hints: "↑↓ select · Enter open · Esc close",
    };
  }

  private detailContent(width: number, height: number): WindowContent {
    const { id, log, fromList } = this.detail!;
    const data = itemDetailView(this.theme, this.runtime, id);
    this.liveDetail = data?.active ?? false;
    const hints = `↑↓ scroll · G end · Esc ${fromList ? "back" : "close"}`;
    if (data === undefined) {
      return { title: id, rows: [this.theme.fg("muted", "Task no longer available.")], position: "", hints };
    }
    const title = `${this.theme.bold(data.title)} · ${data.subtitle ?? ""}`;
    return { title, compactTitle: data.subtitle, ...log.show(this.theme, data.lines, width, height, this.liveDetail), hints };
  }

  private boardContent(width: number, height: number): WindowContent {
    const lines = boardLines(this.theme, this.runtime.board?.read({ limit: 100 }) ?? []);
    return { title: "Board", ...this.board!.show(this.theme, lines, width, height, true), hints: "↑↓ scroll · G end · Esc close" };
  }

  protected content(width: number, height: number): WindowContent {
    if (this.detail) return this.detailContent(width, height);
    if (this.page.kind === "board") return this.boardContent(width, height);
    return this.listContent(width, height);
  }
}
