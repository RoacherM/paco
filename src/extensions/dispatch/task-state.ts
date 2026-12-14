// Presentation only. The process registry still distinguishes an exited process from a cancelled one.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export interface TaskState {
  status: string;
  exitCode?: number | null | undefined;
  stoppedBy?: string | undefined;
  parked?: boolean | undefined;
}

export interface TaskRecord extends TaskState {
  id: string;
  sessionId?: string;
  name?: string;
  agent?: string;
  label?: string;
  task?: string;
  currentActivity?: string;
  lastSummary?: string;
  result?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

// A saved result supplies display text and timing only. In particular it never supplies file paths.
function displayFields(item: Record<string, unknown>, id: string, status: string): TaskRecord {
  const record: TaskRecord = { id, status };
  for (const key of ["name", "agent", "label", "task", "currentActivity", "lastSummary", "result", "error", "stoppedBy"] as const) {
    const field = item[key];
    if (typeof field === "string") record[key] = field;
  }
  for (const key of ["startedAt", "finishedAt", "exitCode"] as const) {
    const field = item[key];
    if (typeof field === "number" && Number.isFinite(field)) record[key] = field;
  }
  if (typeof item.parked === "boolean") record.parked = item.parked;
  return record;
}

/** Registry summaries and worker reports name the same owner differently. */
function withOwner(record: TaskRecord, item: Record<string, unknown>): TaskRecord | undefined {
  for (const owner of [item.sessionId, item.originSessionId]) {
    if (owner === undefined) continue;
    if (typeof owner !== "string" || !owner || (record.sessionId !== undefined && owner !== record.sessionId)) return undefined;
    record.sessionId = owner;
  }
  return record;
}

/** Accept the three shapes stored in tool history: registry rows, job reports and bash receipts. */
export function taskRecord(raw: unknown): TaskRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const details = raw as Record<string, unknown>;
  const item = (details.job ?? details.dispatch ?? details) as Record<string, unknown>;
  const id = taskText(item.id);
  const status = taskText(item.status);
  if (!id || id !== item.id || !status) return undefined;
  return withOwner(displayFields(item, id, status), item);
}

/** Only the registry can confirm that work is still active. */
export function archived(item: TaskRecord): TaskRecord {
  return ["running", "queued", "pending"].includes(item.status) ? { ...item, status: "unavailable" } : item;
}

export function recordsFrom(raw: unknown): TaskRecord[] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const details = raw as Record<string, unknown>;
  const list = details.items ?? details.jobs;
  if (Array.isArray(list)) {
    const records = list.map(taskRecord);
    return records.every(item => item !== undefined) ? records : undefined;
  }
  const single = taskRecord(details);
  return single ? [single] : undefined;
}

export function outcome(item: TaskState): string {
  if (item.stoppedBy === "timeout" || item.status === "timed_out") return "timed out";
  if (item.stoppedBy === "aborted") return "cancelled";
  if (item.status === "running" && item.parked) return "waiting";
  if (item.status !== "exited") return item.status;
  if (typeof item.exitCode !== "number") return "exited";
  return item.exitCode === 0 ? "completed" : "failed";
}

export function statusStyle(status: string) {
  if (["completed", "fired"].includes(status)) return { tone: "success", glyph: "✓" } as const;
  if (["failed", "lost", "timed out", "flooded"].includes(status)) return { tone: "error", glyph: "✗" } as const;
  if (status === "running") return { tone: "customMessageLabel", glyph: "◐" } as const;
  if (["waiting", "pending", "queued"].includes(status)) return { tone: "warning", glyph: "◷" } as const;
  if (["partial", "cancelled", "stopped"].includes(status)) return { tone: "warning", glyph: "–" } as const;
  return { tone: "muted", glyph: "·" } as const;
}

export function statusLabel(theme: Theme, item: TaskState): string {
  const state = outcome(item);
  const { tone, glyph } = statusStyle(state);
  const exit = state === "failed" && typeof item.exitCode === "number" ? ` · exit ${item.exitCode}` : "";
  return theme.fg(tone, `${glyph} ${state}${exit}`);
}

export function statusCounts(theme: Theme, items: readonly TaskState[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    const state = outcome(item);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, count]) => theme.fg(statusStyle(state).tone, `${count} ${state}`)).join(", ");
}

/** Strip ANSI/OSC/DCS/APC terminal sequences, CR/C0/C1 controls and bidi overrides. */
export function sanitizeDispatchLine(text: string): string {
  return stripTerminalSequences(text)
    .replace(/\r/g, "")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function taskText(value: unknown): string {
  return typeof value === "string" ? sanitizeDispatchLine(value).replace(/\s+/g, " ").trim() : "";
}

export function taskName(item: TaskRecord): string {
  const name = taskText(item.name);
  const label = taskText(item.task ?? item.label);
  return [name ? `@${name}` : "", label].filter(Boolean).join("  ") || taskText(item.agent) || taskText(item.id);
}

export function taskSummary(item: TaskRecord): string {
  if (item.parked && item.status === "running") return "Waiting on the board";
  if (item.status === "running" || item.status === "queued") return taskText(item.currentActivity ?? item.lastSummary);
  return taskText(item.error ?? item.result);
}
