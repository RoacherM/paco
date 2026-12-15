import { readFileSync } from "node:fs";

import type { Theme } from "@earendil-works/pi-coding-agent";

import { highlightBashCommand } from "./bash-highlight.js";
import type { BoardMessage } from "./protocol.js";
import { resolvePrefix } from "./registry.js";
import { singleLine } from "./result.js";
import type { DispatchRuntime } from "./runtime.js";
import { sanitizeDispatchLine, statusLabel, taskName, taskSummary, taskText, type TaskRecord } from "./task-state.js";
import type { JobSnapshot } from "./worker-host.js";

const RESULT_PREVIEW_CHARS = 500;
const ARGS_PREVIEW_CHARS = 140;

export function stripSystemFraming(text: string): string {
  return text.replace(/^\[SYSTEM NOTIFICATION - NOT USER INPUT\][^\n]*\n?/, "");
}

interface SessionPart { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }
interface SessionEntry { type?: string; summary?: string; message?: { role?: string; content?: unknown; isError?: boolean } }

function partsOf(content: unknown): SessionPart[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as SessionPart[]) : [];
}

export function textOf(content: unknown): string {
  return partsOf(content).filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text!).join("\n");
}

function previewArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  const rec = args as Record<string, unknown>;
  for (const key of ["command", "path", "pattern", "url", "query", "task", "text", "prompt"]) {
    if (typeof rec[key] === "string") return sanitizeDispatchLine(singleLine(rec[key] as string, ARGS_PREVIEW_CHARS));
  }
  return sanitizeDispatchLine(singleLine(JSON.stringify(args), ARGS_PREVIEW_CHARS));
}

function assistantPartLines(theme: Theme, part: SessionPart): string[] {
  if (part.type === "text") return part.text?.trim() ? part.text.replace(/\r\n/g, "\n").trim().split("\n").map(sanitizeDispatchLine) : [];
  if (part.type === "thinking" && part.thinking?.trim()) {
    const excerpt = sanitizeDispatchLine(singleLine(part.thinking, ARGS_PREVIEW_CHARS));
    return [`${theme.fg("accent", "∴")} ${theme.fg("dim", excerpt)}`];
  }
  if (part.type === "toolCall") {
    const name = sanitizeDispatchLine(part.name ?? "tool");
    const args = previewArgs(part.arguments);
    const painted = part.name === "bash" ? highlightBashCommand(args, theme) : theme.fg("toolOutput", args);
    return [`${theme.fg("accent", "◆")} ${theme.fg("toolTitle", name)} ${painted}`];
  }
  return [];
}

function entryLines(theme: Theme, entry: SessionEntry): string[] {
  if (entry.type === "compaction") return [theme.fg("warning", `── compacted: ${sanitizeDispatchLine(singleLine(entry.summary ?? "", ARGS_PREVIEW_CHARS))}`), ""];
  const msg = entry.type === "message" ? entry.message : undefined;
  if (msg === undefined) return [];
  if (msg.role === "user") return [theme.fg("accent", "❯ user"), ...textOf(msg.content).replace(/\r\n/g, "\n").split("\n").map(sanitizeDispatchLine), ""];
  if (msg.role === "toolResult") {
    const raw = textOf(msg.content).replace(/\r\n/g, "\n").trimEnd();
    const cut = raw.length > RESULT_PREVIEW_CHARS ? `${raw.slice(0, RESULT_PREVIEW_CHARS)}…` : (raw || "(no output)");
    return [...cut.split("\n").map((line) => theme.fg(msg.isError ? "error" : "dim", `  ${sanitizeDispatchLine(line)}`)), ""];
  }
  if (msg.role !== "assistant") return [];
  const out = partsOf(msg.content).flatMap((part) => assistantPartLines(theme, part));
  return out.length === 0 ? [] : [theme.fg("accent", "◇ assistant"), ...out, ""];
}

export function conversationLines(theme: Theme, sessionPath: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(sessionPath, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return [theme.fg("muted", missing ? "(no conversation yet — appears after the first reply)" : `(cannot read ${sessionPath})`)];
  }
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(...entryLines(theme, JSON.parse(line) as SessionEntry)); } catch { /* partial trailing line */ }
  }
  return out.length > 0 ? out : [theme.fg("muted", "(session started; waiting for first reply)")];
}

function jobDetail(theme: Theme, job: JobSnapshot) {
  const facts = [`turn ${job.turns ?? 0}`, `${job.steps} steps`, ...(job.parked ? ["parked on board"] : [])];
  const ws = job.workspace === undefined || job.workspace.removed
    ? undefined
    : `workspace (${job.workspace.mode}): ${sanitizeDispatchLine(job.workspace.path)}${job.workspace.diffStat ? ` (${sanitizeDispatchLine(job.workspace.diffStat)})` : ""}`;
  const head = [
    theme.bold(taskName(job)),
    `${theme.fg("accent", job.id)} · ${theme.fg("muted", facts.join(" · "))}`,
    ...(taskSummary(job) ? [theme.fg(job.status === "failed" ? "error" : "toolOutput", singleLine(taskSummary(job), 240))] : []),
    ...(ws ? [theme.fg("dim", ws)] : []),
    theme.fg("dim", `session: ${sanitizeDispatchLine(job.sessionPath)}`),
    "",
  ];
  const tail = job.error ? [theme.fg("error", `✗ ${taskText(job.error)}`)] : [];
  const title = job.name ? `@${taskText(job.name)}` : job.id;
  return { title, active: job.status === "running" || job.status === "queued", subtitle: statusLabel(theme, job), lines: [...head, ...conversationLines(theme, job.sessionPath), ...tail] };
}

/** This session's live dispatch items, newest first, with a pooled subagent's snapshot when one exists. */
export function sessionTasks(runtime: DispatchRuntime): TaskRecord[] {
  const jobs = new Map((runtime.pool?.list() ?? []).map(job => [job.id, job]));
  const items = runtime.registry.listForSession(runtime.gate.sessionId()).map(item => jobs.get(item.id) ?? item);
  return items.reverse() as TaskRecord[];
}

export function liveItem(runtime: DispatchRuntime, ref: string) {
  if (!ref) return undefined;
  // Reusing a name after a job settles is valid. Resolve it within this session first.
  const items = runtime.registry.listForSession(runtime.gate.sessionId());
  const named = items.findLast(item => item.name === ref);
  if (named) return named;
  const extra = runtime.host.ui?.extraItems?.().find(candidate => candidate.id.startsWith(ref));
  if (extra) return extra;
  let id: string | undefined;
  try { id = resolvePrefix(items.map(item => item.id), ref); } catch { return undefined; }
  return items.find(item => item.id === id);
}

export function itemDetailView(theme: Theme, runtime: DispatchRuntime, ref: string): { title: string; active: boolean; subtitle?: string | undefined; lines: readonly string[] } | undefined {
  const resolved = liveItem(runtime, ref);
  if (!resolved) return undefined;
  if ("detail" in resolved) return { ...resolved.detail(theme), active: resolved.active };
  if (resolved.kind === "job" && runtime.pool !== undefined) return jobDetail(theme, runtime.pool.status(resolved.id));
  const rep = resolved.kind === "bg" ? runtime.bg.report(resolved.id, 500) : runtime.timers.report(resolved.id);
  const lines = rep.text.replace(/\r\n/g, "\n").split("\n").map(sanitizeDispatchLine);
  if (resolved.kind === "bg") {
    const logPath = lines.pop()!;
    const header = lines.shift()!;
    lines.unshift(theme.fg("muted", header), "");
    lines.push("", theme.fg("dim", logPath));
  }
  return { title: resolved.id, active: rep.summary.active, subtitle: statusLabel(theme, rep.summary), lines };
}

export function boardLines(theme: Theme, messages: readonly BoardMessage[]): string[] {
  if (messages.length === 0) {
    return [theme.fg("muted", "No board messages yet.")];
  }
  const out: string[] = [];
  for (const msg of messages) {
    const clock = new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const chan = msg.channel && msg.channel !== "general" ? ` [${sanitizeDispatchLine(msg.channel)}]` : "";
    out.push(`${theme.fg("accent", `#${msg.seq}`)} ${theme.bold(`@${sanitizeDispatchLine(msg.sender)}`)}${theme.fg("dim", `${chan} · ${clock}`)}`);
    for (const rawLine of msg.text.replace(/\r\n/g, "\n").split("\n")) {
      const line = sanitizeDispatchLine(rawLine);
      const styled = line.replace(/@([a-z][a-z0-9-]{0,31}|all|coordinator)\b/g, (m) => theme.fg("accent", m));
      out.push(`  ${styled}`);
    }
    out.push("");
  }
  return out;
}
