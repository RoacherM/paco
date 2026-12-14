import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { Finder, LinePrompt } from "./search.js";
import { taskText } from "./task-state.js";

export function movement(data: string, page: number): number | undefined {
  if (matchesKey(data, "up") || data === "k") return -1;
  if (matchesKey(data, "down") || data === "j") return 1;
  if (matchesKey(data, "pageUp")) return -page;
  if (matchesKey(data, "pageDown")) return page;
  if (matchesKey(data, "home") || data === "g") return -Infinity;
  if (matchesKey(data, "end") || data === "G") return Infinity;
  return undefined;
}

/** Each log has its own reader. Appending output never re-enables a paused reader. */
export class TaskLog {
  private readonly finder = new Finder();
  private prompt: LinePrompt | undefined;
  private lines: string[] = [];
  private text = "";
  private top = 0;
  private height = 1;
  // Keep the match number independent of the viewport and the line wrapping.
  private match = 0;
  private copyNote: { text?: string } | undefined;
  private buttons: { start: number; end: number; run: () => void }[] = [];

  private follow: boolean | undefined;

  constructor(private readonly redraw: () => void, private readonly copy?: (text: string) => Promise<void>) {}

  get searching(): boolean { return this.prompt !== undefined; }
  private get limit(): number { return Math.max(0, this.lines.length - this.height); }

  cancelSearch(): void {
    this.prompt = undefined;
    this.finder.query = "";
    this.match = 0;
    this.copyNote = undefined;
  }

  scroll(delta: number): void {
    this.copyNote = undefined;
    this.top = Math.max(0, Math.min(this.limit, this.top + delta));
    this.follow = delta > 0 && this.top === this.limit && !this.searching;
  }

  private find(direction: "next" | "previous" | "first"): void {
    const matches = this.finder.matches(this.lines);
    if (direction === "first" || !matches.length) this.match = 0;
    else this.match = (this.match + matches.length + (direction === "previous" ? -1 : 1)) % matches.length;
    const row = matches[this.match];
    if (row !== undefined) this.top = Math.min(this.limit, row);
  }

  private startSearch(): void {
    this.cancelSearch();
    this.follow = false;
    this.prompt = new LinePrompt("/");
  }

  key(data: string): void {
    if (this.prompt) {
      if (matchesKey(data, "shift+enter")) return this.find("previous");
      const action = this.prompt.handleInput(data);
      if (action === "cancel") return this.cancelSearch();
      if (action === "submit") return this.find("next");
      if (this.finder.query === this.prompt.text) return;
      this.finder.query = this.prompt.text;
      return this.find("first");
    }
    const delta = movement(data, this.height);
    if (delta !== undefined) this.scroll(delta);
    else if (data === "/") this.startSearch();
    else if (data === "y") this.yank();
  }

  private yank(): void {
    if (!this.copy) return;
    // A late clipboard reply must not replace a newer copy or the reader's current position.
    const note: { text?: string } = {};
    this.copyNote = note;
    void this.copy(this.text).then(
      () => { note.text = "Copied"; },
      (error: unknown) => { note.text = `Copy failed · ${taskText(String(error))}`; },
    ).finally(this.redraw);
  }

  click(x: number): void {
    this.buttons.find(b => x >= b.start && x < b.end)?.run();
  }

  private toolbar(theme: Theme, width: number, mode: "live" | "finished"): string {
    let row = "";
    const add = (label: string, run: () => void) => {
      const start = visibleWidth(row);
      const end = start + visibleWidth(label);
      if (end > width) return;
      this.buttons.push({ start, end, run });
      row += `${theme.fg("accent", label)}  `;
    };
    if (this.prompt) {
      const total = this.finder.matches(this.lines).length;
      if (this.match >= total) this.match = 0;
      const count = total ? `${this.match + 1}/${total}` : "No matches";
      return `${theme.fg("muted", count)}  /${this.prompt.text}█`;
    }
    if (mode === "live") add(this.follow ? "Pause follow" : "Follow", () => {
      this.copyNote = undefined;
      this.follow = !this.follow;
    });
    add("/ Search", () => this.startSearch());
    if (this.copy) add("y Copy", () => this.yank());
    return row;
  }

  show(theme: Theme, raw: readonly string[], width: number, height: number, mode: "live" | "finished") {
    this.buttons = [];
    this.follow ??= mode === "live";
    this.text = raw.map(stripTerminalSequences).join("\n");
    this.lines = raw.flatMap(line => line ? wrapTextWithAnsi(line, width) : [""]);
    this.height = Math.max(1, height - 1);
    this.top = this.follow ? this.limit : Math.min(this.top, this.limit);
    const visible = this.lines.slice(this.top, this.top + this.height).map(line => this.finder.highlight(line, text => theme.inverse(text)));
    const rows = height > 1 ? [this.toolbar(theme, width, mode), ...visible] : visible;
    const range = `${Math.min(this.top + 1, this.lines.length)}–${this.top + visible.length}/${this.lines.length}`;
    const position = theme.fg("muted", ` ${this.copyNote?.text ?? range} `);
    const hints = this.prompt ? "Enter next · Shift+Enter previous" : "↑↓ scroll · G end · / search";
    return { rows, position, hints };
  }
}
