// Shared with Paco's inspector. Keep the shell portable so dispatch also works in plain Pi.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

export interface WindowActions {
  terminalRows(): number;
  requestRender(): void;
  close(): void;
}

export interface WindowContent {
  title: string;
  compactTitle?: string | undefined;
  rows: readonly string[];
  position: string;
  hints: string;
  edge?: readonly string[];
}

export const floatingWindowOptions = { width: "88%", minWidth: 24, anchor: "center" } as const;

/** The body gets local coordinates and a row budget. Header hit regions come from the drawn cells. */
export abstract class FloatingWindow<Actions extends WindowActions = WindowActions> implements Component {
  private header: { width: number; escape: number; close: number } | undefined;
  private bodyHeight = 0;

  constructor(protected readonly theme: Theme, protected readonly actions: Actions) {}

  protected abstract escapeAction(): "close" | "back" | "cancel search" | "cancel";
  protected abstract escape(): void;
  protected abstract key(data: string): void;
  protected abstract mouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  protected abstract content(width: number, height: number): WindowContent;

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "escape")) this.escape();
    else this.key(data);
    this.actions.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (event.type === "wheel") return this.mouse(event) ?? { handled: true };
    if (event.type !== "click" || event.button !== "left") return { handled: true };
    if (event.y === 0) return this.clickHeader(event);
    if (event.y < 1 || event.y > this.bodyHeight || event.x < 2 || event.x >= event.width - 2) return { handled: true };
    return this.mouse({ ...event, x: event.x - 2, y: event.y - 1, width: event.width - 4, height: this.bodyHeight }) ?? { handled: true };
  }

  private clickHeader({ x, width }: TuiMouseEvent): TuiMouseEventResult {
    const hit = this.header;
    if (hit?.width !== width) return { handled: true };
    if (x >= hit.close && x < hit.close + 3) this.actions.close();
    else if (x >= hit.escape && x < hit.close - 1) this.escape();
    return { handled: true, render: true };
  }

  /** Pi closes nested backgrounds with SGR 49 and resets all styles before an ellipsis. */
  protected background(color: "customMessageBg" | "selectedBg", row: string): string {
    const fill = this.theme.getBgAnsi?.(color) ?? "";
    const painted = row.replaceAll("\x1b[0m", `\x1b[0m${fill}`).replaceAll("\x1b[49m", `\x1b[49m${fill}`);
    return this.theme.bg(color, painted);
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - 4);
    const height = Math.max(1, Math.floor(this.actions.terminalRows() * 0.82) - 2);
    const view = this.content(inner, height);
    const border = (s: string) => this.theme.fg("border", s);
    const body = view.rows.slice(0, height).map((row, i) =>
      `${border("│")} ${truncateToWidth(row, inner, "…", true)} ${view.edge?.[i] ?? border("│")}`);
    this.bodyHeight = body.length;
    const left = truncateToWidth(view.position, inner, "…");
    const room = inner - visibleWidth(left) - 2;
    const right = room >= 12 ? ` ${this.theme.fg("muted", truncateToWidth(view.hints, room - 2, "…"))} ` : "";
    const bottom = border("╰─") + left + border("─".repeat(inner - visibleWidth(left) - visibleWidth(right))) + right + border("─╯");
    const frame = [this.topBorder(width, view), ...body, bottom];
    return frame.map(row => this.background("customMessageBg", truncateToWidth(row, width, "", true)));
  }

  private topBorder(width: number, view: WindowContent): string {
    const border = (s: string) => this.theme.fg("border", s);
    if (width < 10) {
      const close = Math.max(0, width - 3);
      this.header = { width, escape: close, close };
      return border("─".repeat(close)) + this.theme.fg("accent", "[×]");
    }
    const action = this.escapeAction();
    const label = `${action === "back" ? "← " : ""}Esc ${action}`;
    const esc = width >= visibleWidth(label) + 11 ? label : width >= 13 ? "Esc" : "";
    const close = width - 5;
    const escape = close - 1 - visibleWidth(esc);
    this.header = { width, escape, close };
    const room = Math.max(0, escape - 3);
    const title = view.compactTitle && visibleWidth(view.title) + 2 > room ? view.compactTitle : view.title;
    const name = truncateToWidth(` ${title} `, room, "…");
    const rule = "─".repeat(Math.max(0, room - visibleWidth(name)));
    return `${border("╭─")}${name}${border(rule)} ${this.theme.fg("muted", esc)} ${this.theme.fg("accent", "[×]")}${border("─╮")}`;
  }

  invalidate(): void { this.header = undefined; }
}
