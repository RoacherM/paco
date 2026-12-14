import { parseArgs } from "@earendil-works/pi-coding-agent";

import { PacoArgumentError } from "./errors.js";
import { sanitizeTerminalLine } from "./terminal-sanitize.js";

const USAGE = 'Run paco to open a session or paco -p "prompt" to print a reply.';

function validateInteractiveInput(parsed: ReturnType<typeof parseArgs>): void {
  const error = parsed.diagnostics.find(diagnostic => diagnostic.type === "error");
  if (error) throw new PacoArgumentError(error.message);
  const file = parsed.fileArgs[0];
  const argument = file === undefined ? parsed.messages[0] : `@${file}`;
  if (argument !== undefined) {
    throw new PacoArgumentError(`Unexpected argument ${JSON.stringify(sanitizeTerminalLine(argument))}.\n${USAGE}`);
  }
}

/** Run once before project trust and assembly. Pi consumes option values, extension flags and
 * `--` first, so a literal `-p` cannot enable sending. Export's output path is also positional. */
export function isInteractivePiRun(
  piArgs: readonly string[],
  stdinIsTTY: boolean,
  stdoutIsTTY: boolean,
): boolean {
  const parsed = parseArgs([...piArgs]);
  if (parsed.help || parsed.listModels !== undefined || parsed.export !== undefined) return false;
  if (parsed.mode === "rpc" || parsed.mode === "json" || parsed.print) return false;

  validateInteractiveInput(parsed);
  if (!stdinIsTTY) throw new PacoArgumentError(`Piped input requires -p.\n${USAGE}`);
  if (!stdoutIsTTY) throw new PacoArgumentError(`Redirected output requires -p.\n${USAGE}`);
  return true;
}
