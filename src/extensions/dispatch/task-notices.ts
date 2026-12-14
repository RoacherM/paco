// Match saved receipt headers to ledger keys. Output lines belong to the same clickable record.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

import type { DispatchRuntime } from "./runtime.js";
import { stripSystemFraming, textOf } from "./task-content.js";
import { sanitizeDispatchLine, statusLabel, type TaskRecord } from "./task-state.js";

interface Receipt { item: TaskRecord; body: string }
interface Notice { content?: unknown; details?: unknown }
interface Section { header?: Receipt; lines: string[] }

/** Later runs of a named job must not recolor an old notification. */
export function receipt(line: string): Receipt | undefined {
  const exit = /^(bg_\w+)(?: \(daemon\))? exited(?: with code (-?\d+))? after \d+s: (.*)$/.exec(line);
  if (exit) return { item: { id: exit[1]!, status: "exited", exitCode: exit[2] === undefined ? undefined : Number(exit[2]) }, body: exit[3]! };
  const stopped = /^(bg_\w+)(?: \(daemon\))? (stopped after its .+?|aborted(?: \(code -?\d+\))?|cancelled|lost) after \d+s: (.*)$/.exec(line);
  if (stopped) return { item: { id: stopped[1]!, status: stopped[2] === "lost" ? "lost" : stopped[2]!.startsWith("stopped") ? "timed out" : "cancelled" }, body: stopped[3]! };
  const progress = /^\[heartbeat\] ((?:job|bg)_\w+)(?: \(([^)]*)\))? still (running|queued) (.*)$/.exec(line);
  if (progress) return { item: { id: progress[1]!, status: progress[3]! }, body: [progress[2], progress[4]].filter(Boolean).join(" · ") };
  const job = /^(job_\w+)(?: \(([^)]*)\))? (completed|partial|failed|cancelled|running|progress)(?: \(stopped: ([^)]*)\))?: (.*)$/.exec(line);
  if (!job) return undefined;
  const body = job[2] ? `${job[2]} · ${job[5]}` : job[5]!;
  return { item: { id: job[1]!, status: job[3] === "progress" ? "running" : job[3]!, stoppedBy: job[4], result: job[5]! }, body };
}

function keysOf(details: unknown): string[] {
  const keys = (details as { keys?: unknown } | undefined)?.keys;
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string").map(key => key.split(":")[0]!) : [];
}

export function noticeSections(message: Notice): Section[] {
  const keys = keysOf(message.details).filter(key => /^(job|bg)_/.test(key));
  const raw = stripSystemFraming(textOf(message.content)).replace(/\r\n/g, "\n").trimEnd();
  let section: Section = { lines: [] };
  const sections = [section];
  let boundary = true;
  for (const line of raw.split("\n").map(sanitizeDispatchLine)) {
    const header = boundary ? receipt(line) : undefined;
    if (header && (keys[0] === header.item.id || !keys.length && sections.length === 1 && !section.lines.length)) {
      keys.shift();
      section = { header, lines: [] };
      sections.push(section);
    } else if (line.trim()) section.lines.push(line);
    boundary = !line.trim();
  }
  return sections;
}

interface NoticeRow { text: string; target?: TaskRecord }

function noticeRows(theme: Theme, message: Notice, expanded: boolean): NoticeRow[] {
  const rows: NoticeRow[] = [];
  for (const { header, lines } of noticeSections(message)) {
    if (!header) {
      for (const line of lines) rows.push({ text: theme.fg("toolOutput", line) });
      continue;
    }
    const log = header.item.id.startsWith("bg_");
    const output = lines.filter(line => !/^(?:Full log:|task_status\(|It will keep running|Inspect with task_status\()/.test(line));
    const target = { ...header.item, label: header.body, result: header.item.result ?? output.join("\n") };
    const link = theme.fg("accent", log ? "Log ›" : "Details ›");
    rows.push({ text: `${statusLabel(theme, target)}  ${link}  ${theme.fg("toolOutput", header.body)}`, target });
    for (const line of expanded ? lines : output.slice(0, 2)) rows.push({ text: theme.fg("toolOutput", `  ${line}`), target });
  }
  return rows;
}

export function taskNotice(theme: Theme, message: Notice, expanded: boolean, runtime?: DispatchRuntime): Component {
  const rows = noticeRows(theme, message, expanded);
  return {
    render: width => rows.map(row => truncateToWidth(`   ${row.text}`, width, "…")),
    invalidate() {},
    handleMouse(event: TuiMouseEvent) {
      if (event.type !== "click" || event.button !== "left" || !runtime?.openView) return undefined;
      const item = rows[event.y]?.target;
      if (item) runtime.openView({ kind: "detail", id: item.id, saved: item });
      else if (keysOf(message.details).some(key => key === "board")) runtime.openView({ kind: "board" });
      else return undefined;
      return { handled: true };
    },
  };
}
