// `@file` arguments, mirroring Pi's processFileArguments/buildInitialMessage
// (dist/cli/file-processor.js, dist/cli/initial-message.js). Only print and JSON read these files.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import type { ImageContent } from "@earendil-works/pi-ai";
import { detectSupportedImageMimeTypeFromFile } from "@earendil-works/pi-coding-agent";

import { PacoArgumentError } from "./errors.js";

/**
 * Mirrors Pi's resolveReadPath (dist/core/tools/path-utils.js, not exported): `~` expansion, then
 * resolved against cwd. Pi also retries a few macOS screenshot filename quirks (NFD normalization,
 * curly quotes, a narrow no-break space before AM/PM) when the plain path doesn't exist; Paco skips
 * those and reports a plain not-found error instead (documented deviation).
 */
function resolveFileArgument(fileArg: string, cwd: string): string {
  const expanded = fileArg === "~" || fileArg.startsWith("~/") ? join(homedir(), fileArg.slice(1)) : fileArg;
  return resolve(isAbsolute(expanded) ? expanded : join(cwd, expanded));
}

export interface FileArgumentsResult {
  /** `<file name="...">...</file>` blocks, same shape as Pi's processFileArguments: text files
   * inlined in full, image files noted by path (see images) without their content repeated. */
  text: string;
  /** Absolute paths of image files among the arguments, in order (kept for callers that only
   * need the paths, and for test/file-arguments.test.mjs's existing assertions). */
  imagePaths: string[];
  /** Image data for the first prompt, in the same order as `imagePaths`. */
  images: ImageContent[];
}

/** Reads each `@file` argument: text files are inlined, image files are noted by path and read as
 * an attachment, a missing file throws (instead of Pi's `console.error` + `process.exit(1)`) so
 * the caller can report it through Paco's normal preflight-error path. An empty file is skipped,
 * matching Pi. Raw bytes are kept as-is; AgentSession resizes for the model at send time
 * (agent-session.js's `_normalizePromptImages`), so there's no need to do it here too. */
export async function processFileArguments(fileArgs: readonly string[], cwd: string): Promise<FileArgumentsResult> {
  let text = "";
  const imagePaths: string[] = [];
  const images: ImageContent[] = [];
  for (const fileArg of fileArgs) {
    const absolutePath = resolveFileArgument(fileArg, cwd);
    if (!existsSync(absolutePath)) {
      throw new PacoArgumentError(`File not found: ${absolutePath}`);
    }
    if (statSync(absolutePath).size === 0) {
      continue;
    }
    const mimeType = await detectSupportedImageMimeTypeFromFile(absolutePath);
    if (mimeType) {
      imagePaths.push(absolutePath);
      images.push({ type: "image", mimeType, data: readFileSync(absolutePath).toString("base64") });
      // Pi's processFileArguments writes an empty element for an image it attaches unchanged.
      text += `<file name="${absolutePath}"></file>\n`;
      continue;
    }
    const content = readFileSync(absolutePath, "utf8").replace(/^﻿/, "");
    text += `<file name="${absolutePath}">\n${content}\n</file>\n`;
  }
  return { text, imagePaths, images };
}

/** Pi's print runner pairs stdin, file text and all attachments with the first prompt only. */
export async function buildPrintMessages(
  fileArgs: readonly string[],
  prompts: readonly string[],
  cwd: string,
  stdin = "",
): Promise<{ initialMessage?: string; initialImages?: ImageContent[]; messages: string[] }> {
  const { text, images } = await processFileArguments(fileArgs, cwd);
  const [first = "", ...messages] = prompts;
  const initialMessage = stdin + text + first;
  return {
    ...(initialMessage ? { initialMessage } : {}),
    ...(images.length ? { initialImages: images } : {}),
    messages,
  };
}
