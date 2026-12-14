// Match saved receipt headers to ledger keys. Output lines belong to the same clickable record.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

import type { DispatchRuntime } from "./runtime.js";
import { stripSystemFraming, textOf } from "./task-content.js";
import { sanitizeDispatchLine, statusLabel, type TaskRecord } from "./task-state.js";
import type { TaskPage } from "./task-window.js";

interface Receipt { item: TaskRecord; body: string }
interface Notice { content?: unknown; details?: unknown }
interface Section { header?: Receipt; board?: true; lines: string[] }

/** Later runs of a named job must not recolor an old notification. */
export function receipt(line: string): Receipt | undefined {
  const timer = /^\[timer (tm_\w+)\] Follow-up you scheduled is due: (.*)$/.exec(line);
  if (timer) return { item: { id: timer[1]!, status: "fired", label: timer[2]! }, body: line };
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
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
}

function startSection(line: string, key: string | undefined): Section | undefined {
  const fields = key?.split(":") ?? [];
  const id = fields[0];
  if (id === "board" && line.startsWith(`[board #${fields.at(-1)}]`)) return { board: true, lines: [line] };
  if (id === "stall" && line.startsWith("[board stall]")) return { board: true, lines: [line] };
  if (id === "inbox" && line.startsWith("[inbox ")) return { lines: [line] };
  if (line.startsWith(`[schedule ${id} `)) return { lines: [line] };
  const header = receipt(line);
  return header && (key === undefined || header.item.id === id) ? { header, lines: [] } : undefined;
}

function outputLines(lines: string[]): string[] {
  return lines.filter(line => !/^(?:Full log:|task_status\(|It will keep running|Inspect with task_status\()/.test(line));
}

/** Preserve saved output for a missing process without copying file paths or tool hints. */
function withOutput(section: Section): Section {
  const { header, lines } = section;
  if (!header || header.item.result !== undefined) return section;
  const item = { ...header.item, label: header.item.label ?? header.body, result: outputLines(lines).join("\n") };
  return { header: { ...header, item }, lines };
}

/** Match the ledger from the end so a lookalike header inside command output cannot
 * claim a later receipt's key. The first key always starts the first paragraph. */
function batchSections(parts: string[][], keys: string[]): Section[] {
  const sections: Section[] = [];
  let end = parts.length;
  for (let i = end - 1; i >= 0; i--) {
    if (i > 0 && keys.length < 2) continue;
    const [first = "", ...rest] = parts[i]!;
    const section = startSection(first, i === 0 ? keys[0] : keys.at(-1));
    if (!section && i > 0) continue;
    const block = section ?? { lines: [first] };
    const lines = block.lines.concat(rest, parts.slice(i + 1, end).flat());
    sections.push(withOutput({ ...block, lines }));
    keys.pop();
    end = i;
  }
  return sections.reverse();
}

export function noticeSections(message: Notice): Section[] {
  const raw = stripSystemFraming(textOf(message.content)).replace(/\r\n/g, "\n").trimEnd();
  if (!raw) return [];
  const parts = raw.split(/\n(?:[ \t]*\n)+/).map(part => part.split("\n").map(sanitizeDispatchLine));
  const first = parts[0]![0]!;
  const last = parts.at(-1)![0]!;
  const summary = first.startsWith("[dispatch] In flight after compaction:") ? parts.shift() : undefined;
  const footer = last.startsWith("In flight: ") ? parts.pop() : undefined;
  const sections = batchSections(parts, keysOf(message.details));
  if (summary) sections.unshift({ lines: summary });
  if (footer) sections.push({ lines: footer });
  return sections;
}

interface NoticeRow { text: string; page?: TaskPage | undefined }

function sectionRows(theme: Theme, { header, lines, board }: Section, mode: "expanded" | "collapsed"): NoticeRow[] {
  const output = (text: string) => theme.fg("toolOutput", text);
  if (!header) {
    const page = board ? { kind: "board" } as const : undefined;
    return lines.map(line => ({ text: output(line), page }));
  }
  const { item, body } = header;
  const page = { kind: "detail", id: item.id, saved: item } as const;
  if (item.id.startsWith("tm_")) return [body, ...lines].map(line => ({ text: output(line), page }));
  const link = theme.fg("accent", item.id.startsWith("bg_") ? "Log ›" : "Details ›");
  const text = `${statusLabel(theme, item)}  ${link}  ${output(body)}`;
  const visible = mode === "expanded" ? lines : outputLines(lines).slice(0, 2);
  return [{ text, page }, ...visible.map(line => ({ text: output(`  ${line}`), page }))];
}

export function taskNotice(theme: Theme, message: Notice, expanded: boolean, runtime?: DispatchRuntime): Component {
  const rows = noticeSections(message).flatMap(section => sectionRows(theme, section, expanded ? "expanded" : "collapsed"));
  return {
    render: width => rows.map(row => truncateToWidth(`   ${row.text}`, width, "…")),
    invalidate() {},
    handleMouse(event: TuiMouseEvent) {
      if (event.type !== "click" || event.button !== "left" || !runtime?.openView) return undefined;
      const page = rows[event.y]?.page;
      if (!page) return undefined;
      runtime.openView(page);
      return { handled: true };
    },
  };
}
