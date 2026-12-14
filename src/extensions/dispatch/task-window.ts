import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { FloatingWindow, type WindowActions, type WindowContent } from "./floating-window.js";
import { isLocalRecord, type TaskInventory } from "./task-inventory.js";
import { LinePrompt } from "./search.js";
import { boardLines, itemDetailView, recordedDetail } from "./task-content.js";
import { movement, TaskLog } from "./task-log.js";
import { archived, statusCounts, statusLabel, taskName, taskSummary, type TaskRecord } from "./task-state.js";

type Collection = { kind: "items"; title?: string; items?: readonly TaskRecord[] };
type Detail = { kind: "detail"; id: string; saved?: TaskRecord };
export type TaskPage = Collection | { kind: "board" } | Detail;
interface Row { item: TaskRecord; custom?: string }

/** Include recorded rows when a restored call outlives its worker, without broadening its scope. */
function taskRows(inventory: TaskInventory, scope: Collection, theme: Theme): Row[] {
  const { runtime } = inventory;
  const rows: Row[] = inventory.list().map(item => ({ item }));
  for (const extra of [...(runtime.host.ui?.extraItems?.() ?? [])].reverse()) {
    rows.push({ item: { id: extra.id, status: extra.status ?? (extra.active ? "running" : "stopped") }, custom: extra.row(theme) });
  }
  if (!scope.items) return rows;
  const byId = new Map(rows.map(row => [row.item.id, row]));
  return scope.items.filter(item => isLocalRecord(runtime, item))
    .map(item => byId.get(item.id) ?? { item: archived(item) });
}

function elapsed(item: TaskRecord): string {
  if (item.startedAt === undefined || item.finishedAt === undefined && !["running", "queued", "pending"].includes(item.status)) return "";
  const seconds = Math.max(0, Math.round(((item.finishedAt ?? Date.now()) - item.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function rowLines(theme: Theme, row: Row, width: number, height: number): string[] {
  if (row.custom !== undefined) return [row.custom];
  const { item } = row;
  const status = statusLabel(theme, item);
  const time = elapsed(item);
  const summary = taskSummary(item);
  const room = Math.max(1, width - visibleWidth(status) - time.length - 4);
  const split = width < 74 && !!summary && height > 1;
  const name = truncateToWidth(taskName(item), split || !summary ? room : Math.ceil(room * 0.6), "…");
  const detail = !split && summary ? theme.fg("muted", ` · ${summary}`) : "";
  const main = truncateToWidth(theme.bold(theme.fg("text", name)) + detail, room, "…", true);
  const first = `${status}  ${main}  ${theme.fg("muted", time)}`;
  return split ? [first, theme.fg("toolOutput", `  ${summary}`)] : [first];
}

export class TaskWindow extends FloatingWindow {
  private readonly collection: Collection;
  private liveDetail = false;
  private tab: "items" | "board";
  private readonly board: TaskLog;
  private detail: { page: Detail; log: TaskLog; origin: "list" | "direct" } | undefined;
  private filter: LinePrompt | undefined;
  private selected: string | undefined;
  private top = 0;
  private height = 1;
  private visible: Row[] = [];
  private hits: Row[] = [];
  private tabs: { items: number; end: number } | undefined;

  constructor(theme: Theme, private readonly inventory: TaskInventory, initial: TaskPage, actions: WindowActions) {
    super(theme, actions);
    this.collection = initial.kind === "items" ? initial : { kind: "items" };
    this.tab = initial.kind === "board" ? "board" : "items";
    this.board = this.reader();
    if (initial.kind === "detail") this.detail = { page: initial, log: this.reader(), origin: "direct" };
  }

  private get runtime() { return this.inventory.runtime; }

  refresh(): void {
    // A settled conversation can be large. Redraw it only on input or a real runtime change.
    if (!this.detail || this.liveDetail) this.actions.requestRender();
  }

  private reader() { return new TaskLog(this.actions.requestRender, this.runtime.host.ui?.copy); }

  private get log(): TaskLog | undefined {
    return this.detail?.log ?? (this.tab === "board" ? this.board : undefined);
  }

  protected escapeAction() {
    const log = this.log;
    if (log ? log.searching : this.filter) return "cancel search" as const;
    return this.detail?.origin === "list" ? "back" as const : "close" as const;
  }

  protected escape(): void {
    const log = this.log;
    if (log?.searching) log.cancelSearch();
    else if (!log && this.filter) this.filter = undefined;
    else if (this.detail?.origin === "list") this.detail = undefined;
    else this.actions.close();
  }

  private open(row: Row | undefined): void {
    if (!row) return;
    this.selected = row.item.id;
    this.detail = { page: { kind: "detail", id: row.item.id, saved: row.item }, log: this.reader(), origin: "list" };
  }

  private move(delta: number): void {
    const at = this.visible.findIndex(row => row.item.id === this.selected);
    const index = Math.max(0, Math.min(this.visible.length - 1, at + delta));
    this.selected = this.visible[index]?.item.id;
  }

  protected key(data: string): void {
    const log = this.log;
    if (matchesKey(data, "ctrl+c")) return this.actions.close();
    if (log?.searching) return log.key(data);
    if (!this.detail && (matchesKey(data, "tab") || matchesKey(data, "shift+tab"))) {
      this.tab = this.tab === "items" ? "board" : "items";
      return;
    }
    if (!log && this.filter) return this.filterKey(data);
    if (data === "q" || matchesKey(data, "backspace")) return this.escape();
    if (log) return log.key(data);
    if (data === "/") this.filter = new LinePrompt("/");
    else this.listKey(data);
  }

  private listKey(data: string): void {
    // Enter can arrive in the same terminal read as a paste, before the next render.
    if (this.filter) this.selectRows(taskRows(this.inventory, this.collection, this.theme));
    if (matchesKey(data, "enter")) this.open(this.visible.find(row => row.item.id === this.selected));
    else this.move(movement(data, this.height) ?? 0);
  }

  private filterKey(data: string): void {
    if (matchesKey(data, "up") || matchesKey(data, "down")) return this.listKey(data);
    const outcome = this.filter!.handleInput(data);
    if (outcome === "submit") this.listKey(data);
    if (outcome === "cancel") this.filter = undefined;
  }

  protected mouse(event: TuiMouseEvent) {
    const log = this.log;
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      if (log) log.scroll(delta * 3);
      else this.move(Math.sign(delta));
    } else if (!this.detail && event.y === 0 && this.tabs) {
      if (event.x < this.tabs.items) this.tab = "items";
      else if (event.x > this.tabs.items && event.x < this.tabs.end) this.tab = "board";
    } else if (!log) this.open(this.hits[event.y - 2]);
    else if (event.y === (this.detail ? 0 : 1)) log.click(event.x);
    return { handled: true, render: true };
  }

  private selectRows(rows: Row[]): number {
    const query = this.filter?.text.toLowerCase();
    this.visible = query ? rows.filter(({ item, custom }) =>
      [item.id, taskName(item), taskSummary(item), stripTerminalSequences(custom ?? statusLabel(this.theme, item))].join(" ").toLowerCase().includes(query)) : rows;
    const index = Math.max(0, this.visible.findIndex(row => row.item.id === this.selected));
    this.selected = this.visible[index]?.item.id;
    return index;
  }

  private list(rows: Row[], width: number, height: number): WindowContent {
    this.height = Math.max(1, height - 2);
    const index = this.selectRows(rows);
    const body = this.listBody(width, index);
    const summary = this.filter ? `/${this.filter.text}█  ${this.visible.length}/${rows.length}` : statusCounts(this.theme, rows.map(row => row.item));
    const position = this.selected ? ` ${index + 1}/${this.visible.length} ` : "";
    const hints = this.filter ? "↑↓ select · Enter open" : "↑↓ select · Enter open · / search · Tab board";
    return { title: this.collection.title ?? "Session activity", rows: [summary, ...body], position, hints };
  }

  private reveal(index: number, lines: (row: Row) => string[]): void {
    this.top = Math.max(0, Math.min(index, this.top));
    let used = lines(this.visible[index]!).length;
    for (let prev = index - 1; prev >= this.top; prev--) {
      used += lines(this.visible[prev]!).length;
      if (used > this.height) { this.top = prev + 1; break; }
    }
  }

  private listBody(width: number, index: number): string[] {
    this.hits = [];
    if (!this.visible.length) return [this.theme.fg("muted", this.filter ? "No matching tasks" : "No tasks yet")];
    const lines = (row: Row) => rowLines(this.theme, row, Math.max(1, width - 2), this.height);
    this.reveal(index, lines);
    const body: string[] = [];
    for (let i = this.top; i < this.visible.length && body.length < this.height; i++) {
      const row = this.visible[i]!;
      for (const [part, line] of lines(row).entries()) {
        const prefix = i === index && !part ? this.theme.fg("accent", "▸ ") : "  ";
        const fitted = truncateToWidth(prefix + line, width, "…", true);
        body.push(i === index ? this.background("selectedBg", fitted) : fitted);
        this.hits.push(row);
      }
    }
    return body.slice(0, this.height);
  }

  private detailContent(page: Detail, log: TaskLog, width: number, height: number): WindowContent {
    this.tabs = undefined;
    const live = itemDetailView(this.theme, this.runtime, page.id);
    this.liveDetail = live?.active ?? false;
    const saved = page.saved && isLocalRecord(this.runtime, page.saved) ? page.saved : undefined;
    const data = live ?? recordedDetail(this.theme, this.inventory.find(page.id) ?? saved ?? { id: page.id, status: "unavailable" });
    const title = `${this.theme.bold(data.title)} · ${data.subtitle ?? ""}`;
    return { title, compactTitle: data.subtitle, ...log.show(this.theme, data.lines, width, height, this.liveDetail ? "live" : "finished") };
  }

  protected content(width: number, height: number): WindowContent {
    if (this.detail) return this.detailContent(this.detail.page, this.detail.log, width, height);
    const rows = taskRows(this.inventory, this.collection, this.theme);
    const tasks = ` Tasks (${rows.length}) `;
    const board = ` Board (#${this.runtime.board?.maxSeq() ?? 0}) `;
    const tab = (label: string, kind: "items" | "board") => this.tab === kind ? this.theme.fg("accent", this.theme.bold(label)) : this.theme.fg("muted", label);
    const header = `${tab(tasks, "items")} ${tab(board, "board")}`;
    this.tabs = { items: tasks.length, end: Math.min(width, visibleWidth(header)) };
    const view = this.tab === "items" ? this.list(rows, width, height) : {
      title: "Board", ...this.board.show(this.theme, boardLines(this.theme, this.runtime.board?.read({ limit: 100 }) ?? []), width, height - 1, "live"),
    };
    const body = [header, ...view.rows];
    while (body.length < Math.min(height, 10)) body.push("");
    return { ...view, rows: body };
  }
}
