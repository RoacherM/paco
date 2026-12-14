import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { DispatchRuntime } from "./runtime.js";
import { noticeSections } from "./task-notices.js";
import { archived, recordsFrom, taskRecord, type TaskRecord } from "./task-state.js";
import type { TimerEntryData } from "./timers.js";
import { DISPATCH_NOTIFY_TYPE, DISPATCH_TIMER_ENTRY } from "./types.js";

/** A global task_status result may contain other sessions. Older receipts omit the owner. */
export function isLocalRecord(runtime: DispatchRuntime, item: TaskRecord): boolean {
  return item.sessionId === undefined || item.sessionId === runtime.gate.sessionId();
}

function savedItem(prefix: "tm_" | "bg_", details: unknown): TaskRecord[] {
  const item = taskRecord(details);
  return item?.id.startsWith(prefix) ? [item] : [];
}

function savedTimer(data: Partial<TimerEntryData> | undefined): TaskRecord[] {
  if (data?.op !== "fired" && data?.op !== "cancel") return [];
  const status = data.op === "fired" ? "fired" : "cancelled";
  return savedItem("tm_", { id: data.id, label: data.prompt, originSessionId: data.originSessionId, status });
}

function savedToolResult(toolName: string, details: unknown): TaskRecord[] {
  if (toolName === "bash") return savedItem("bg_", (details as { dispatch?: unknown } | undefined)?.dispatch);
  if (toolName === "timer") return savedItem("tm_", details);
  if (!["task", "task_wait", "task_status", "task_cancel"].includes(toolName)) return [];
  return recordsFrom(details) ?? [];
}

function savedItems(entry: SessionEntry): TaskRecord[] {
  if (entry.type === "custom" && entry.customType === DISPATCH_TIMER_ENTRY) {
    return savedTimer(entry.data as Partial<TimerEntryData> | undefined);
  }
  if (entry.type === "custom_message" && entry.customType === DISPATCH_NOTIFY_TYPE) {
    return noticeSections(entry).flatMap(({ header }) => header ? [header.item] : []);
  }
  if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
  return savedToolResult(entry.message.toolName, entry.message.details);
}

/** A status listing can supplement a report from the same run. A resumed job reuses its ID,
 * but the old stop reason and output no longer describe it. */
function savedRecord(item: TaskRecord, previous: TaskRecord | undefined): TaskRecord {
  const record = archived(item);
  if (!previous) return record;
  const restarted = item.startedAt !== undefined && previous.startedAt !== undefined && item.startedAt !== previous.startedAt;
  if (!restarted && previous.status === record.status) return { ...previous, ...record };
  const identity = item.task || item.label ? ["name", "agent"] as const : ["name", "agent", "task", "label"] as const;
  const next = { ...record };
  for (const field of identity) {
    if (previous[field] !== undefined) next[field] ??= previous[field];
  }
  return next;
}

/** Per UI binding, never persisted. Only the current branch can supply missing records.
 * The live registry remains the sole authority for running work, session paths and log files. */
export class TaskInventory {
  private readonly saved = new Map<string, TaskRecord>();

  constructor(readonly runtime: DispatchRuntime) {}

  restore(ctx: ExtensionContext): void {
    this.saved.clear();
    if (ctx.mode !== "tui") return;
    for (const entry of ctx.sessionManager.getBranch?.() ?? []) {
      for (const item of savedItems(entry)) {
        if (!/^(?:job|bg|tm)_[\da-f]{8}$/.test(item.id)) continue;
        if (!isLocalRecord(this.runtime, item)) continue;
        this.saved.set(item.id, savedRecord(item, this.saved.get(item.id)));
      }
    }
  }

  find(ref: string): TaskRecord | undefined {
    return this.saved.get(ref) ?? [...this.saved.values()].findLast(item => item.name === ref);
  }

  list(): TaskRecord[] {
    const jobs = new Map(this.runtime.pool?.list().map(job => [job.id, job]));
    const live = this.runtime.registry.listForSession(this.runtime.gate.sessionId()).map(item => jobs.get(item.id) ?? item);
    const ids = new Set(live.map(item => item.id));
    const records: TaskRecord[] = live.reverse();
    for (const item of this.saved.values()) {
      if (!ids.has(item.id)) records.push(item);
    }
    return records;
  }
}
