// A ledger entry's first line names an item and its outcome, for unread counts and notification glyphs.
import { sanitizeDispatchLine, type TaskRecord } from "./task-state.js";

export interface Receipt { item: TaskRecord; body: string }

export function receipt(line: string): Receipt | undefined {
  const clean = sanitizeDispatchLine(line);
  const timer = /^\[timer (tm_\w+)\] Follow-up you scheduled is due: (.*)$/.exec(clean);
  if (timer) return { item: { id: timer[1]!, status: "fired", label: timer[2]! }, body: clean };
  const exit = /^(bg_\w+)(?: \(daemon\))? exited(?: with code (-?\d+))? after \d+s: (.*)$/.exec(clean);
  if (exit) return { item: { id: exit[1]!, status: "exited", exitCode: exit[2] === undefined ? undefined : Number(exit[2]) }, body: exit[3]! };
  const stopped = /^(bg_\w+)(?: \(daemon\))? (stopped after its .+?|aborted(?: \(code -?\d+\))?|cancelled|lost) after \d+s: (.*)$/.exec(clean);
  if (stopped) return { item: { id: stopped[1]!, status: stopped[2] === "lost" ? "lost" : stopped[2]!.startsWith("stopped") ? "timed out" : "cancelled" }, body: stopped[3]! };
  const progress = /^\[heartbeat\] ((?:job|bg)_\w+)(?: \(([^)]*)\))? still (running|queued) (.*)$/.exec(clean);
  if (progress) return { item: { id: progress[1]!, status: progress[3]! }, body: [progress[2], progress[4]].filter(Boolean).join(" · ") };
  const job = /^(job_\w+)(?: \(([^)]*)\))? (completed|partial|failed|cancelled|running|progress)(?: \(stopped: ([^)]*)\))?: (.*)$/.exec(clean);
  if (!job) return undefined;
  const body = job[2] ? `${job[2]} · ${job[5]}` : job[5]!;
  return { item: { id: job[1]!, status: job[3] === "progress" ? "running" : job[3]!, stoppedBy: job[4], result: job[5]! }, body };
}
