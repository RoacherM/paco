import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { SessionManager } from "@earendil-works/pi-coding-agent";

import { sanitizeTerminalLine } from "../terminal-sanitize.js";

function shellArgument(value: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Pi discovers only .jsonl files by ID. A .jsonl suffix on the ID itself is parsed as a path. */
function canResumeById(manager: SessionManager, file: string): boolean {
  const id = manager.getSessionId();
  return file.endsWith(".jsonl") && dirname(resolve(file)) === resolve(manager.getSessionDir()) &&
    resolve(manager.getCwd()) === process.cwd() &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) && !id.endsWith(".jsonl");
}

/** Use the final session, including a switch or fork. Pi assigns a filename before the first
 * message, but the file may never have been created. Never replay launch flags or credentials. */
export function sessionExitText(manager: SessionManager): string {
  const file = manager.getSessionFile();
  if (!manager.isPersisted() || !file || !existsSync(file)) return "";

  const id = manager.getSessionId();
  const byId = canResumeById(manager, file);
  const args = ["paco"];
  if (byId && !manager.usesDefaultSessionDir()) args.push("--session-dir", resolve(manager.getSessionDir()));
  args.push("--session", byId ? id : resolve(file));
  const label = `Session ID  ${sanitizeTerminalLine(id)}\n`;
  // Stripping a control character from a path could point to a different file.
  if (args.some(arg => sanitizeTerminalLine(arg) !== arg)) return label;
  return `${label}${args.map(shellArgument).join(" ")}\n`;
}
