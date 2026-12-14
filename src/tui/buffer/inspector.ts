// Floating viewer for a block's full content: the transcript cuts
// long tool output to a few rows; clicking the `… N more lines` row opens this overlay with every
// line, read-only. A frame (title, close button, scrollbar edge, footer) around a BufferViewport.
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { FloatingWindow, type WindowActions, type WindowContent } from "../../extensions/dispatch/floating-window.js";

import { piTui } from "../pi-tui.js";
import { scrollbar } from "./scrollbar.js";
import { printable } from "./search.js";
import { BufferViewport } from "./viewport.js";

const { matchesKey } = piTui;

/** What a block hands the inspector: the untruncated lines and how to label them. */
export interface InspectTarget {
  /** e.g. `read src/app.ts:1-100`, `$ npm test`. */
  title: string;
  /** e.g. `129 lines · exit 0`. */
  subtitle?: string;
  /** Styled lines, one per logical line. */
  lines: readonly string[];
  /** Gutter number of lines[0]; no gutter when the lines carry their own numbers (a diff). */
  firstLineNumber?: number;
  /** Plain text `y` copies. */
  text: string;
  /** Start with long lines wrapped (prose); off by default (code, logs). */
  wrap?: boolean;
  /** Set when the content can be edited: `e` closes the inspector and calls it. */
  edit?: () => void;
  /** Content that changes while shown (a running task): the inspector calls `subscribe` once open
   * and stops the subscription when it closes. With `follow`, the page starts at the end and stays
   * there while new lines arrive (a log); without, it keeps its place (a list, newest first). */
  live?: { subscribe(update: (target: InspectTarget) => void): () => void; follow?: boolean };
  /** Lines that open something (a list of tasks): a click on logical line `line` (0-based), or
   * Enter on the first line shown, opens the page this returns on top; Esc comes back. */
  openLine?: (line: number) => InspectTarget | undefined;
}

export interface InspectorActions extends WindowActions {
  copy(text: string): Promise<void>;
}
const WHEEL_ROWS = 3;

/** One page of the inspector: a list opens an item on top of itself, and Esc goes back. */
interface View {
  target: InspectTarget;
  viewport: BufferViewport;
  stopLive?: () => void;
  /** The page's own `live.follow`, fixed when it opens: a refresh brings new content, not a new
   * page, so it need not repeat `live`. */
  follow: boolean;
  /** A following page stays at the end: true until the reader scrolls up, true again at the end.
   * Kept apart from the scroll position, which a page not drawn yet does not have. */
  atEnd: boolean;
}

export class BlockInspectorOverlay extends FloatingWindow<InspectorActions> {
  private readonly views: View[] = [];

  constructor(theme: Theme, target: InspectTarget, actions: InspectorActions) {
    super(theme, actions);
    this.push(target);
  }

  /** The page on top. */
  get viewport(): BufferViewport {
    return this.view.viewport;
  }

  private get view(): View {
    return this.views[this.views.length - 1]!;
  }

  private get target(): InspectTarget {
    return this.view.target;
  }

  private push(target: InspectTarget): void {
    const content = target.firstLineNumber === undefined
      ? { lines: target.lines }
      : { lines: target.lines, firstLineNumber: target.firstLineNumber };
    const viewport = new BufferViewport(content, {
      gutter: (text) => this.theme.fg("dim", text),
      separator: (text) => this.theme.fg("borderMuted", text),
      match: (text) => this.theme.inverse(text),
    });
    viewport.wrap = target.wrap === true;
    const follow = target.live?.follow === true;
    const view: View = { target, viewport, follow, atEnd: follow };
    this.views.push(view);
    if (target.live !== undefined) view.stopLive = target.live.subscribe((next) => this.update(view, next));
  }

  /** Leaves the page on top for the one under it; false when it is the only one. */
  private back(): boolean {
    if (this.views.length <= 1) return false;
    this.views.pop()?.stopLive?.();
    this.actions.requestRender();
    return true;
  }

  private close(): void {
    if (!this.back()) this.actions.close();
  }

  /** Ends live updates; the host calls it when it hides the overlay. */
  dispose(): void {
    for (const view of this.views) view.stopLive?.();
  }

  /** New content for a live page: the position is kept, and a following page at the end moves to
   * the new end at once, so a key or click before the next frame sees where it will be drawn. The
   * page keeps its own `live` (a refresh's content need not carry it). */
  private update(view: View, target: InspectTarget): void {
    const live = view.target.live;
    view.target = live === undefined ? target : { ...target, live };
    view.viewport.setLines(target.lines);
    if (view.atEnd) view.viewport.scrollTo(view.viewport.maxScroll);
    this.actions.requestRender();
  }

  /** `openLine`'s page for logical line `line`, opened on top. */
  private open(line: number): void {
    const next = this.target.openLine?.(line);
    if (next !== undefined) this.push(next);
    this.actions.requestRender();
  }

  /** After the reader moved: a following page follows again once back at the end. */
  private noteScroll(view: View): void {
    if (view.follow) view.atEnd = view.viewport.scrollTop >= view.viewport.maxScroll;
  }

  protected escapeAction() {
    const { prompt, pending } = this.viewport.navigation;
    if (prompt?.kind === "/") return "cancel search" as const;
    if (prompt || pending) return "cancel" as const;
    return this.views.length > 1 ? "back" as const : "close" as const;
  }

  protected escape(): void { this.handleKey("\x1b"); }

  protected key(data: string): void {
    const view = this.view;
    this.handleKey(data);
    if (this.views.includes(view)) this.noteScroll(view);
  }

  private handleKey(data: string): void {
    // Esc in a prompt only leaves the prompt; Esc in NORMAL (nothing pending) goes back or closes.
    const result = this.viewport.handleInput(data);
    if (result === "close") {
      this.close();
      return;
    }
    if (result === "yank") this.yank();
    if (result === "ignored" && data === "e" && this.target.edit !== undefined) {
      const edit = this.target.edit;
      this.actions.close();
      edit();
      return;
    }
    if (result === "ignored" && matchesKey(data, "enter") && this.target.openLine !== undefined) {
      this.open(this.viewport.visibleLines().first - 1);
      return;
    }
    if (result === "ignored" && matchesKey(data, "ctrl+c")) {
      this.actions.close();
      return;
    }
    this.actions.requestRender();
  }

  protected mouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (event.type === "wheel") {
      this.viewport.wheel((event.wheelDelta ?? 1) * WHEEL_ROWS);
      this.noteScroll(this.view);
      return { handled: true, render: true };
    }
    const line = this.viewport.lineAtRow(event.y);
    if (line !== undefined && this.target.openLine !== undefined) {
      this.open(line);
      return { handled: true, render: true };
    }
    // Clicks inside never fall through to the transcript underneath.
    return { handled: true };
  }

  protected content(inner: number, maxBody: number): WindowContent {
    const th = this.theme;
    const bodyHeight = Math.max(1, Math.min(maxBody, this.viewport.measure(inner)));
    // The end is known only now (rows depend on the width): a following page is pinned to it here.
    if (this.view.atEnd) this.viewport.scrollTop = Number.MAX_SAFE_INTEGER;
    const body = this.viewport.render(inner, bodyHeight);
    // The right frame edge doubles as the scrollbar; a plain edge when everything fits.
    const bar = scrollbar(th, this.viewport.rowCount, bodyHeight, this.viewport.scrollTop, bodyHeight, { thumb: "accent", track: "borderMuted", fits: "borderAccent" });
    const subtitle = this.target.subtitle === undefined ? "" : ` ${th.fg("muted", `(${this.target.subtitle})`)}`;
    return { title: th.bold(th.fg("accent", this.target.title)) + subtitle, rows: body, edge: bar, position: this.positionLabel(), hints: this.keyHint() };
  }

  /** The position readout on the bottom border's left, or the prompt/status in its place. */
  private positionLabel(): string {
    const th = this.theme;
    const viewport = this.viewport;
    const { prompt, status, pending: typed } = viewport.navigation;
    if (prompt !== undefined) return th.fg("text", ` ${prompt.kind}${printable(prompt.text)}█ `);
    if (status !== undefined) return th.fg(status.tone === "error" ? "error" : "success", ` ${status.text} `);
    const { first, last } = viewport.visibleLines();
    const percent = viewport.maxScroll === 0 ? 100 : Math.round((viewport.scrollTop / viewport.maxScroll) * 100);
    const pending = typed === "" ? "" : ` · ${typed}`;
    return ` ${th.fg("accent", viewport.mode)}${th.fg("muted", ` · L${first}–${last}/${viewport.lineCount} (${percent}%)${pending}`)} `;
  }

  /** The keys the bottom border lists: the page's own action first, `q back` on a page opened from
   * a list. */
  private keyHint(): string {
    const prompt = this.viewport.navigation.prompt;
    if (prompt !== undefined) return prompt.kind === "/" ? "Enter search · Esc back" : "Enter go to line · Esc back";
    const action = this.target.edit !== undefined ? "e edit · " : this.target.openLine !== undefined ? "click/Enter open · " : "";
    const close = this.views.length > 1 ? "q back" : "q close";
    return `${action}j/k · gg/G · / search · :line · w wrap:${this.viewport.wrap ? "on" : "off"} · y copy · ${close}`;
  }

  private yank(): void {
    const count = this.target.lines.length;
    void this.actions.copy(this.target.text).then(
      () => {
        this.viewport.navigation.status = { text: `Copied ${count} ${count === 1 ? "line" : "lines"}`, tone: "info" };
        this.actions.requestRender();
      },
      (error: unknown) => {
        this.viewport.navigation.status = { text: `Copy failed: ${error instanceof Error ? error.message : String(error)}`, tone: "error" };
        this.actions.requestRender();
      },
    );
  }
}
