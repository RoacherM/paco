import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export function movement(data: string, page: number): number | undefined {
  if (matchesKey(data, "up") || data === "k") return -1;
  if (matchesKey(data, "down") || data === "j") return 1;
  if (matchesKey(data, "pageUp")) return -page;
  if (matchesKey(data, "pageDown")) return page;
  if (matchesKey(data, "home") || data === "g") return -Infinity;
  if (matchesKey(data, "end") || data === "G") return Infinity;
  return undefined;
}

/** Scrollable wrapped text for a task detail or the peer board. A live log follows new output
 * until the reader scrolls away; returning to the end resumes following. */
export class TaskLog {
  private lines: string[] = [];
  private top = 0;
  private height = 1;
  private follow: boolean | undefined;

  private get limit(): number { return Math.max(0, this.lines.length - this.height); }

  scroll(delta: number): void {
    this.top = Math.max(0, Math.min(this.limit, this.top + delta));
    this.follow = this.top === this.limit;
  }

  key(data: string): void {
    const delta = movement(data, this.height);
    if (delta !== undefined) this.scroll(delta);
  }

  show(theme: Theme, raw: readonly string[], width: number, height: number, live: boolean) {
    this.follow ??= live;
    this.lines = raw.flatMap(line => line ? wrapTextWithAnsi(line, width) : [""]);
    this.height = Math.max(1, height);
    this.top = this.follow ? this.limit : Math.min(this.top, this.limit);
    const visible = this.lines.slice(this.top, this.top + this.height);
    const range = `${Math.min(this.top + 1, this.lines.length)}–${this.top + visible.length}/${this.lines.length}`;
    return { rows: visible, position: theme.fg("muted", ` ${range} `) };
  }
}
