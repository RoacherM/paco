import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

const LOG_CHARS = 12_000;
const DIFF_CHARS = 800;

function collapseProgress(output: string): string {
  if (!output.includes("\r")) return output;
  return output.replaceAll("\r\n", "\n").split("\n").map(line => {
    if (!line.includes("\r")) return line;
    return line.split("\r").findLast(frame => frame.trim()) ?? "";
  }).join("\n");
}

/** A bounded Pi result between our display threshold and Pi's own spill threshold. */
function saveLog(output: string): string | undefined {
  try {
    const path = join(tmpdir(), "paco-bash-" + randomBytes(12).toString("hex") + ".log");
    writeFileSync(path, output, { mode: 0o600, flag: "wx" });
    return path;
  } catch {
    return undefined;
  }
}

function prefix(text: string, size: number): string {
  return text.slice(0, size).replace(/[\uD800-\uDBFF]$/, "");
}

function logPreview(output: string, path: string, incomplete: boolean): string {
  const full = "Full output: " + path;
  if (output.length <= LOG_CHARS) return output + "\n\n[" + full + "]";
  const head = prefix(output, LOG_CHARS / 3);
  const tail = output.slice(-2 * LOG_CHARS / 3).replace(/^[\uDC00-\uDFFF]/, "");
  const end = head.lastIndexOf("\n");
  const start = tail.indexOf("\n");
  const first = end > head.length / 2 ? head.slice(0, end) : head;
  const last = start >= 0 && start < tail.length / 2 ? tail.slice(start + 1) : tail;
  const omitted = incomplete ? "middle" : (output.length - first.length - last.length) + " chars";
  return first + "\n[... " + omitted + " omitted. " + full + " (grep or sed) ...]\n" + last;
}

function shellResult(event: ToolResultEvent) {
  const data = event.structuredContent;
  if (!data || typeof data !== "object" || !("output" in data)) return undefined;
  if (typeof data.output !== "string" || !data.output || typeof data.exit_code !== "number") return undefined;
  const details = event.details as { fullOutputPath?: string; fullOutputError?: string; dispatch?: unknown } | undefined;
  if (details?.dispatch || details?.fullOutputError) return undefined;
  return { raw: data.output, incomplete: data.truncated === true, path: details?.fullOutputPath };
}

/** Pi supplies both ends even above its structured output cap. Never open a path
 * from command text, and keep exit status and any later guard notes verbatim. */
function bashFeedback(event: ToolResultEvent, text: string): string {
  const result = shellResult(event);
  if (!result) return text;
  const { raw, incomplete, path } = result;
  const marker = path ? "Full output: " + path + "]" : raw;
  const offset = path ? text.lastIndexOf(marker) : text.startsWith(marker) ? 0 : -1;
  if (offset < 0 || (incomplete && !path)) return text;
  const suffix = text.slice(offset + marker.length);
  const output = collapseProgress(raw);
  if (!path && output.length <= LOG_CHARS) return output + suffix;
  const log = path ?? saveLog(raw);
  return log ? logPreview(output, log, incomplete) + suffix : text;
}

/** Use Pi's numbered lines. Prefer the result and one adjacent line on each
 * side. A deletion-only patch still needs an anchor when the file is empty. */
function editPreview(diff: string): string {
  const lines = diff.split("\n").filter(line => /^[ +\-]\s*\d+\s/.test(line));
  const added = lines.some(line => line.startsWith("+"));
  const kept = added ? lines.filter(line => !line.startsWith("-")) : lines;
  const changed = (i: number): boolean => kept[i]?.startsWith(added ? "+" : "-") ?? false;
  const preview = kept.filter((_, i) => changed(i) || changed(i - 1) || changed(i + 1)).join("\n");
  if (preview.length <= DIFF_CHARS) return preview;
  // A long neighboring line must not crowd the actual change out of the receipt.
  const changes = kept.filter((_, i) => changed(i)).join("\n");
  return changes.length > DIFF_CHARS ? prefix(changes, DIFF_CHARS - 2) + "\n…" : changes;
}

function feedbackText(event: ToolResultEvent, text: string): string {
  if (event.toolName === "bash") return bashFeedback(event, text);
  if (event.isError) return text;
  if (event.toolName === "edit") {
    const diff = (event.details as { diff?: unknown } | undefined)?.diff;
    const preview = typeof diff === "string" ? editPreview(diff) : "";
    return preview ? text + "\n" + preview : text;
  }
  const path = event.input?.path;
  if (event.toolName === "read" && typeof path === "string" && event.content.some(item => item.type === "image")) {
    return text.replace(/^Read image file \[image\/[^\]\n]+\]/, label => label + " · " + path);
  }
  return text;
}

/** Only replace model-visible text. Leave Pi's diff, images, structured
 * payload, error flag and the live terminal updates available to consumers. */
export function toolFeedback(event: ToolResultEvent): ToolResultEventResult | undefined {
  const block = event.content.find(item => item.type === "text");
  if (!block) return undefined;
  const text = feedbackText(event, block.text);
  if (text === block.text) return undefined;
  return {
    content: event.content.map(item => item === block ? { ...block, text } : item),
    ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
  };
}
