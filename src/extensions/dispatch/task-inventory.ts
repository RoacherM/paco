import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { DispatchRuntime } from "./runtime.js";
import { noticeSections } from "./task-notices.js";
import { recordsFrom, type TaskRecord } from "./task-state.js";
import { DISPATCH_NOTIFY_TYPE } from "./types.js";

function savedJobs(entry: SessionEntry): TaskRecord[] {
  if (entry.type === "custom_message" && entry.customType === DISPATCH_NOTIFY_TYPE) {
    return noticeSections(entry).flatMap(({ header }) => header ? [header.item] : []);
  }
  if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
  const { toolName, details } = entry.message;
  if (!["task", "task_wait", "task_status", "task_cancel"].includes(toolName)) return [];
  return recordsFrom(details) ?? [];
}

/** A status listing can supplement a report from the same run. A resumed job reuses its ID,
 * but the old stop reason and output no longer describe it. */
function savedRecord(item: TaskRecord, previous: TaskRecord | undefined): TaskRecord {
  const status = item.status === "running" || item.status === "queued" ? "unavailable" : item.status;
  const record = { ...item, status };
  if (!previous) return record;
  const restarted = item.startedAt !== undefined && previous.startedAt !== undefined && item.startedAt !== previous.startedAt;
  if (!restarted && previous.status === status) return { ...previous, ...record };
  for (const field of ["name", "agent"] as const) {
    if (previous[field] !== undefined) record[field] ??= previous[field];
  }
  if (!item.task && !item.label) {
    if (previous.task !== undefined) record.task = previous.task;
    else if (previous.label !== undefined) record.label = previous.label;
  }
  return record;
}

/** Per UI binding, never persisted. Only the current branch can supply missing job summaries.
 * The live registry remains the sole authority for running work, session paths and log files. */
export class TaskInventory {
  private readonly saved = new Map<string, TaskRecord>();

  constructor(readonly runtime: DispatchRuntime) {}

  restore(ctx: ExtensionContext): void {
    this.saved.clear();
    if (ctx.mode !== "tui") return;
    for (const entry of ctx.sessionManager.getBranch?.() ?? []) {
      for (const item of savedJobs(entry)) {
        if (!/^job_[\da-f]{8}$/.test(item.id)) continue;
        this.saved.set(item.id, savedRecord(item, this.saved.get(item.id)));
      }
    }
  }

  find(ref: string): TaskRecord | undefined {
    return this.saved.get(ref) ?? [...this.saved.values()].find(item => item.name === ref);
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
