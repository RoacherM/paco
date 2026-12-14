// Entry of Paco's own interactive host: the only interactive path host.ts
// dispatches to. Non-interactive runs never reach this module.
import { type AgentSessionRuntime, type InlineExtension, parseArgs } from "@earendil-works/pi-coding-agent";

import { passthroughHasFlag } from "../args.js";
import { buildInlineExtensions } from "../extensions/index.js";
import { createPreviewInlineExtension } from "../extensions/preview.js";
import { createTraceInlineExtension } from "../extensions/trace.js";
import type { PreparedPacoRun } from "../host.js";
import { findNearestProjectManifest } from "../project.js";
import { runTuiApp } from "./app.js";
import type { ProjectIdentity } from "./project-guard.js";
import { sessionExitText } from "./resume-command.js";
import { createPacoRuntime } from "./services.js";
import { opensResumePicker } from "./session-models.js";
import { detectAppearance, installPacoTheme } from "./theme.js";

/** Extensions that are interface features (/preview) load only for the interactive TUI: print,
 * json and rpc have no screen to put them on. They go before paco:system-prompt, which has to stay
 * last (extensions/index.ts). */
function withInterfaceExtensions(extensionFactories: InlineExtension[]): InlineExtension[] {
  const last = extensionFactories.findIndex((extension) => extension.name === "paco:system-prompt");
  const at = last < 0 ? extensionFactories.length : last;
  return [...extensionFactories.slice(0, at), createPreviewInlineExtension(), createTraceInlineExtension(), ...extensionFactories.slice(at)];
}

/** The Manifest assembly, handed to the SDK. */
export async function createRuntimeFromPrepared(
  prepared: PreparedPacoRun,
  cwd: string,
  // Mirrors host.ts's own construction (same flag, same default undefined updateCheck) so a caller
  // that builds a runtime straight from `prepared` (tests; host.ts always passes its own factories
  // explicitly) still gets `--verbose` support.
  extensionFactories: InlineExtension[] = buildInlineExtensions(
    prepared.assembly,
    prepared.pacoHome,
    prepared.runtimeIdentity,
    prepared.resolveAssembly,
    undefined,
    passthroughHasFlag(prepared.args.passthrough, "--verbose"),
  ),
): Promise<AgentSessionRuntime> {
  return createPacoRuntime({
    cwd,
    agentDir: prepared.agentDir,
    piArgs: prepared.args.passthrough,
    extensionFactories: withInterfaceExtensions(extensionFactories),
    externalExtensionPaths: prepared.assembly.externalExtensions.map((extension) => extension.value),
    assembly: prepared.assembly,
    projectIdentity: projectIdentityFromPrepared(prepared, cwd),
  });
}

/** The project this process assembled its manifest from (project-guard.ts): fixed for the whole
 * run, since manifest extensions cannot be hot-loaded (DEVELOPMENT.md §8.2).
 *
 * `root` is recomputed from `cwd` directly, independent of `--no-project`/trust: with
 * `--no-project` (or an untrusted/missing manifest), `prepared.assembly.projectManifest` is
 * undefined even when a `.paco/paco.json` really does exist above `cwd`, which made a session
 * started in that very folder look like "a different project" to project-guard.ts. */
export function projectIdentityFromPrepared(prepared: PreparedPacoRun, cwd: string): ProjectIdentity {
  return {
    root: findNearestProjectManifest(cwd, prepared.assembly.globalManifest)?.root,
    globalManifestPath: prepared.assembly.globalManifest,
  };
}

export function resumeOnStart(prepared: PreparedPacoRun): boolean {
  return opensResumePicker(parseArgs(prepared.args.passthrough));
}

export async function runTuiV2(prepared: PreparedPacoRun, extensionFactories: InlineExtension[]): Promise<number> {
  const cwd = process.cwd();
  // Pi's exported components read the global theme; it must exist before any of them is built.
  const theme = installPacoTheme(prepared.agentDir, detectAppearance(process.env));
  const runtime = await createRuntimeFromPrepared(prepared, cwd, extensionFactories);
  const code = await runTuiApp({
    runtime,
    theme,
    cwd,
    agentDir: prepared.agentDir,
    logDirectory: prepared.agentDir,
    projectIdentity: projectIdentityFromPrepared(prepared, cwd),
    resumeOnStart: resumeOnStart(prepared),
  });
  // The alternate screen is gone. Flush the hint before host.ts exits the process.
  if (code === 0) {
    const hint = sessionExitText(runtime.session.sessionManager);
    if (hint) await new Promise<void>(resolve => process.stdout.write(hint, () => resolve()));
  }
  return code;
}
