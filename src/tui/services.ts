// Terminal-free construction of the Pi session, for every mode that runs one: Paco's interactive
// host and print/json/rpc (src/noninteractive.ts; decision N1). Everything that decides what the
// model sees lives here, so it can be tested without a terminal.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type AgentSession,
  type AgentSessionRuntime,
  type AgentSessionServices,
  type CreateAgentSessionFromServicesOptions,
  type CreateAgentSessionRuntimeFactory,
  type InlineExtension,
  type ScopedModel,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  parseArgs,
  resolveCliModel,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { builtInOffInstruction, type ResolvedAssembly } from "../assembly.js";
import { guardSessionRequests, installContextWindow } from "../context-window.js";
import { type Diagnostic, extensionLoadDiagnostics } from "../diagnostics.js";
import { BUILT_IN_EXTENSION_NAMES, type BuiltInExtensionName } from "../manifest.js";
import { PacoArgumentError } from "../errors.js";
import { extensionLoadFailureHint } from "../pi-output.js";
import { notRunningWarnings, settleRegisteredProviders } from "../provider-startup.js";
import { createPacoSettings } from "../session-settings.js";
import { PACO_PREAMBLE } from "../system-prompt.js";
import { crossProjectRefusal, type ProjectIdentity } from "./project-guard.js";
import { availableDefault, customProviderAvailable, modelKey, requireModelChoice, savedDefault, withDefaultOnly } from "../model-availability.js";
import { type ModelScope, resolveSavedScope } from "./model-scope.js";
import { SessionModels, type SessionSelection } from "./session-models.js";

export interface PacoSessionOptions {
  cwd: string;
  agentDir: string;
  /** Arguments Paco passes through to Pi (model, thinking, session flags). */
  piArgs: readonly string[];
  extensionFactories: InlineExtension[];
  externalExtensionPaths: string[];
  /** Names the file to turn a built-in off in, when one fails to load (`extensionLoadFailureHint`). */
  assembly: Pick<ResolvedAssembly, "globalManifest" | "inlineExtensions">;
  /** The project this process assembled its manifest from; --session/--fork targets from another
   * project are refused up front, the same way a later /resume would be (project-guard.ts). */
  projectIdentity: ProjectIdentity;
  /** Where startup warnings go before a session exists. Default: stderr, as `paco: <message>`. */
  warn?: (message: string) => void;
}

/** The initial runtime's error diagnostics. `message` is what the TUI path prints; a host that
 * prints diagnostics its own way (print/json/rpc: Pi's `Error: ` / `Warning: ` lines) reads the rest. */
export class StartupDiagnosticsError extends Error {
  constructor(
    message: string,
    /** Every startup diagnostic, in Pi's order, warnings included. */
    readonly diagnostics: readonly Diagnostic[],
    /** `extensionLoadFailureHint`, when an extension failed to load. */
    readonly hint: string | undefined,
  ) {
    super(message);
    this.name = "StartupDiagnosticsError";
  }
}

type ParsedPiArgs = ReturnType<typeof parseArgs>;
export type { Diagnostic } from "../diagnostics.js";

// pi-internals row `http-dispatcher` (dogfood D38): Pi's own core/http-dispatcher.js, not in the
// package "exports" map, so imported by file path. The package root already loaded it (through
// settings-manager.js), so this is the same module instance -- and the same shouldInstallGlobals
// state (an extension's own globalThis.fetch is kept) -- as Pi's own callers.
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { applyHttpProxySettings, configureHttpDispatcher } = (await import(
  pathToFileURL(join(piDist, "core", "http-dispatcher.js")).href
)) as {
  applyHttpProxySettings(httpProxy: string | undefined): void;
  configureHttpDispatcher(timeoutMs?: number): void;
};

/** Pi's startup (main.js): the settings' `httpProxy` fills HTTP_PROXY/HTTPS_PROXY once, then the
 * dispatcher. Later rebinds only reconfigure the dispatcher (configureHttp), like Pi. */
export function configureHttpAtStartup(settingsManager: SettingsManager): void {
  applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
  configureHttp(settingsManager);
}

/** Pi's applyRuntimeSettings (rebind, /reload, /settings): the dispatcher with the idle timeout. */
export function configureHttp(settingsManager: SettingsManager): void {
  configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
}

/**
 * Mirrors the tilde-expansion half of Pi's own `normalizePath` (utils/paths.js, not exported by
 * the SDK): `~` and `~/...` only. SessionManager's own statics already call the real
 * `normalizePath` on whatever sessionDir they're given, so this only has to get `~` out of the way
 * before Paco's own pre-SessionManager code (resolveSessionArg, below) touches the same string.
 */
function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/**
 * Which Pi CLI arguments Paco's TUI host understands, in one place, so it's easy to see what's
 * missing. `isInteractivePiRun` (../interactive.ts) already keeps `--print`/`-p`, `--mode json/rpc`,
 * `--help`/`-h`, `--list-models` and `--export` off the TUI (print/json/rpc reach this module through
 * ../noninteractive.ts instead; `--resume` is refused there, since it needs the TUI's selector). Resource flags (`--extension`,
 * `--skill`, `--theme`, `--system-prompt`, ...) are rejected even earlier, in parsePacoArgs
 * (../args.ts), before Pi's own parser ever sees them.
 *
 * Supported here (mirrors Pi's own handling in dist/main.js and dist/cli/args.js):
 *   --provider, --model, --thinking, --continue/-c, --session, --session-id, --session-dir,
 *   --no-session, --fork, --name/-n, --models, --tools/-t, --exclude-tools/-xt, --no-tools/-nt,
 *   --no-builtin-tools/-nbt, --api-key, --offline, --resume (opens the same session selector
 *   `/resume` uses, once the TUI has started). `--verbose` is read by `createPacoRuntimeExtension`
 *   (../extensions/runtime.ts), which shows startup details on `session_start`. Only print and
 *   JSON accept initial messages and `@file` input. The TUI always waits for a submission.
 *
 * Anything else Pi's parser can set is unsupported: this throws before the TUI starts rather
 * than silently dropping it.
 */
const UNSUPPORTED_PI_ARGS: ReadonlyArray<{ present: (parsed: ParsedPiArgs) => boolean; flag: string; reason: string }> = [
  { present: (parsed) => parsed.useTheme !== undefined, flag: "--use-theme", reason: "Paco has its own theme" },
  { present: (parsed) => parsed.tuiMode !== undefined, flag: "--tui-mode", reason: "Paco's TUI is fullscreen only" },
];

function unsupportedFlagError(flag: string, reason: string): PacoArgumentError {
  return new PacoArgumentError(`${flag} is not supported by Paco: ${reason}.`);
}

function validateSupportedPiArgs(parsed: ParsedPiArgs): void {
  const fatal = parsed.diagnostics.find((diagnostic) => diagnostic.type === "error");
  if (fatal !== undefined) {
    throw new PacoArgumentError(fatal.message);
  }
  for (const { present, flag, reason } of UNSUPPORTED_PI_ARGS) {
    if (present(parsed)) {
      throw unsupportedFlagError(flag, reason);
    }
  }
}

/** Pi's assertValidSessionId (core/session-manager.js, not exported from the package root), checked
 * as early as Pi's main.js does: before anything looks the id up. */
function assertValidSessionId(id: string): void {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
    throw new PacoArgumentError(
      "Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
    );
  }
}

/** Mirrors Pi's validateForkFlags/validateSessionIdFlags (main.js): reject flag combinations that
 * would otherwise have one silently win over the other. */
function validateSessionFlagCombinations(parsed: ParsedPiArgs): void {
  if (parsed.sessionId !== undefined) assertValidSessionId(parsed.sessionId);
  if (parsed.fork !== undefined) {
    const conflicts = [
      parsed.session !== undefined ? "--session" : undefined,
      parsed.continue === true ? "--continue" : undefined,
      parsed.resume === true ? "--resume" : undefined,
      parsed.noSession === true ? "--no-session" : undefined,
    ].filter((flag): flag is string => flag !== undefined);
    if (conflicts.length > 0) {
      throw new PacoArgumentError(`--fork cannot be combined with ${conflicts.join(", ")}`);
    }
  }
  if (parsed.sessionId !== undefined) {
    const conflicts = [
      parsed.session !== undefined ? "--session" : undefined,
      parsed.continue === true ? "--continue" : undefined,
      parsed.resume === true ? "--resume" : undefined,
    ].filter((flag): flag is string => flag !== undefined);
    if (conflicts.length > 0) {
      throw new PacoArgumentError(`--session-id cannot be combined with ${conflicts.join(", ")}`);
    }
  }
}

type SessionArgResolution =
  | { type: "path" | "local"; path: string }
  | { type: "global"; path: string; cwd: string }
  | { type: "not_found" };

/** Mirrors Pi's resolveSessionPath (main.js, not exported) with the exported SessionManager
 * statics: a literal-looking path is used as-is, otherwise it's matched as a session id prefix,
 * first against this cwd's sessions, then across every project. */
async function resolveSessionArg(
  argument: string,
  cwd: string,
  sessionDir: string | undefined,
): Promise<SessionArgResolution> {
  if (argument.includes("/") || argument.includes("\\") || argument.endsWith(".jsonl")) {
    return { type: "path", path: resolvePath(cwd, argument) };
  }
  const exact = SessionManager.findById(cwd, argument, sessionDir);
  if (exact !== undefined) {
    return { type: "local", path: exact };
  }
  const local = await SessionManager.list(cwd, sessionDir);
  const localMatch = local.find((session) => session.id.startsWith(argument));
  if (localMatch !== undefined) {
    return { type: "local", path: localMatch.path };
  }
  const all = await SessionManager.listAll(sessionDir);
  const globalMatch = all.find((session) => session.id === argument) ??
    all.find((session) => session.id.startsWith(argument));
  if (globalMatch !== undefined) {
    return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
  }
  return { type: "not_found" };
}

/** Unlike /resume mid-run, there's no current session to protect at startup, but a --session target
 * from another project would still leave this process's Rules mismatched to its cwd -- same check
 * /resume uses, applied whether the target came from a fuzzy id match or a literal path. */
function refuseCrossProjectSession(argument: string, sessionPath: string, projectIdentity: ProjectIdentity): void {
  const refusal = crossProjectRefusal(sessionPath, projectIdentity);
  if (refusal !== undefined) {
    // Pi's own CLI offers to fork a cross-project match in interactively (promptConfirm); Paco has
    // no prompt this early, so it names the flag that does the same thing without one.
    throw new PacoArgumentError(`${refusal}\nOr use --fork ${argument} to copy it into this project.`);
  }
}

/** Pi's own resolution order (main.js ~536-539): --session-dir, then its ENV_SESSION_DIR
 * (PI_CODING_AGENT_SESSION_DIR), then the sessionDir setting. Paco never reads Pi's variable here --
 * a Pi user's own PI_CODING_AGENT_SESSION_DIR must not silently redirect Paco's sessions (no shared
 * config) -- so this is PACO_SESSION_DIR instead, same semantics. `~` is
 * expanded here; SessionManager's own statics expand it again (harmless). */
function startupSessionDir(parsed: ParsedPiArgs, settingsManager: SettingsManager): string | undefined {
  const envSessionDir = process.env.PACO_SESSION_DIR;
  return (parsed.sessionDir !== undefined ? expandTilde(parsed.sessionDir) : undefined) ??
    (envSessionDir !== undefined && envSessionDir !== "" ? expandTilde(envSessionDir) : undefined) ??
    settingsManager.getSessionDir();
}

/** Mirrors Pi's createSessionManager (main.js), using only SessionManager's exported statics. */
async function buildSessionManager(
  parsed: ParsedPiArgs,
  cwd: string,
  sessionDir: string | undefined,
  projectIdentity: ProjectIdentity,
  warn: (message: string) => void,
): Promise<SessionManager> {
  if (parsed.noSession) {
    return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
  }
  if (parsed.fork !== undefined) {
    // Mirrors Pi's own createSessionManager check (main.js ~289-294): --fork --session-id <id> that
    // already names a local session would otherwise silently fork over/alongside it.
    if (parsed.sessionId !== undefined && SessionManager.findById(cwd, parsed.sessionId, sessionDir) !== undefined) {
      throw new PacoArgumentError(`Session already exists with id '${parsed.sessionId}'`);
    }
    const resolved = await resolveSessionArg(parsed.fork, cwd, sessionDir);
    if (resolved.type === "not_found") {
      throw new PacoArgumentError(`No session found matching '${parsed.fork}'`);
    }
    // --fork always lands in this cwd's project (forkFrom's targetCwd, below), regardless of which
    // project the source session came from, so it needs no project-identity check.
    try {
      return SessionManager.forkFrom(
        resolved.path,
        cwd,
        sessionDir,
        parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined,
      );
    } catch (error) {
      // Pi's forkSessionOrExit: a source that is missing or not a session file is the user's argument.
      throw new PacoArgumentError(error instanceof Error ? error.message : String(error));
    }
  }
  if (parsed.session !== undefined) {
    const resolved = await resolveSessionArg(parsed.session, cwd, sessionDir);
    if (resolved.type === "not_found") {
      throw new PacoArgumentError(`No session found matching '${parsed.session}'`);
    }
    refuseCrossProjectSession(parsed.session, resolved.path, projectIdentity);
    return SessionManager.open(resolved.path, sessionDir);
  }
  if (parsed.continue === true) {
    return SessionManager.continueRecent(cwd, sessionDir);
  }
  if (parsed.sessionId !== undefined) {
    const existing = SessionManager.findById(cwd, parsed.sessionId, sessionDir);
    if (existing !== undefined) {
      return SessionManager.open(existing, sessionDir);
    }
    warn(`No project session found with id '${parsed.sessionId}'; creating a new session with that id.`);
  }
  return SessionManager.create(cwd, sessionDir, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
}

/** main.js's collectSettingsDiagnostics: settings files that could not be read or parsed. */
export function settingsDiagnostics(settingsManager: SettingsManager): Diagnostic[] {
  return settingsManager.drainErrors().map(({ scope, path, error }): Diagnostic => ({
    type: "warning",
    message: path ? `Invalid settings file ${path}: ${error.message}` : `Invalid ${scope} settings: ${error.message}`,
  }));
}

/** Built-ins that can be turned off, as Pi names them in `<inline:NAME>`. */
const OFF_SWITCHABLE = new Set<string>(BUILT_IN_EXTENSION_NAMES);

/**
 * Two extensions may not register the same command. Pi would rename both to "/name:1" and
 * "/name:2", so the name the user types and the documentation gives silently stops working, or runs
 * the other extension's command. Paco refuses that at startup and says which extensions clash. Same
 * rule for every extension, built-in or not.
 */
function duplicateCommandDiagnostics(
  services: AgentSessionServices,
  assembly: Pick<ResolvedAssembly, "globalManifest" | "inlineExtensions">,
): Diagnostic[] {
  const owners = new Map<string, string[]>();
  for (const extension of services.resourceLoader.getExtensions().extensions) {
    for (const name of extension.commands.keys()) owners.set(name, [...(owners.get(name) ?? []), extension.path]);
  }
  return [...owners].filter(([, paths]) => paths.length > 1).map(([name, paths]) => {
    const switchable = paths
      .map((path) => /^<inline:(.+)>$/.exec(path)?.[1])
      .filter((builtIn): builtIn is BuiltInExtensionName => builtIn !== undefined && OFF_SWITCHABLE.has(builtIn));
    const turnOff = switchable.map((builtIn) => ` Or turn ${builtIn} off: ${builtInOffInstruction(builtIn, assembly)}.`).join("");
    return {
      type: "error",
      message: `The command "/${name}" is registered by more than one extension: ${paths.join(", ")}. ` +
        `Rename it in one of them, or remove one from the Manifest that declares it ("paco list" shows which).${turnOff}`,
    };
  });
}

/** A saved default wins inside the available scope. Otherwise respect the user's order. */
function pickScopedModel(scopedModels: readonly ScopedModel[], settings: SettingsManager): ScopedModel | undefined {
  const saved = savedDefault(settings);
  return scopedModels.find(({ model }) => model.provider === saved?.provider && model.id === saved.id) ?? scopedModels[0];
}

/** --provider/--model/--thinking, through Pi's resolveCliModel, as Pi's buildSessionOptions
 * (main.js) does. */
function resolveCliModelArgs(
  parsed: ParsedPiArgs,
  services: AgentSessionServices,
): { cli: ReturnType<typeof resolveCliModel> | undefined; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  // Pi's buildSessionOptions (main.js, 1.0 #10236): --provider alone is an error, not silently
  // ignored in favour of another provider's default model. resolveCliModel returns nothing
  // without a model, so the check has to be made here.
  if (parsed.provider && !parsed.model) {
    diagnostics.push({
      type: "error",
      message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
    });
  }
  const cli = parsed.model
    ? resolveCliModel({
        ...(parsed.provider === undefined ? {} : { cliProvider: parsed.provider }),
        cliModel: parsed.model,
        inlineApiKey: parsed.apiKey !== undefined,
        ...(parsed.thinking === undefined ? {} : { cliThinking: parsed.thinking }),
        modelRuntime: services.modelRuntime,
      })
    : undefined;
  if (cli?.warning !== undefined) diagnostics.push({ type: "warning", message: cli.warning });
  if (cli?.error !== undefined) diagnostics.push({ type: "error", message: cli.error });
  return { cli, diagnostics };
}

/** Explicit CLI patterns always get Pi's diagnostics. Saved IDs may come and go with a subscription. */
async function resolveScopedModels(parsed: ParsedPiArgs, services: AgentSessionServices): Promise<ModelScope> {
  if (parsed.models !== undefined) {
    const scope = await resolveModelScopeWithDiagnostics(parsed.models, services.modelRuntime, { signal: AbortSignal.timeout(15_000) });
    return { ...scope, unavailable: [] };
  }
  const saved = services.settingsManager.getEnabledModels();
  if (!saved?.length) return { scopedModels: [], diagnostics: [], unavailable: [] };
  const { scopedModels, diagnostics, unavailable } = await resolveSavedScope(saved, services.modelRuntime);
  if (parsed.verbose) {
    for (const pattern of unavailable) {
      diagnostics.push({ type: "warning", code: "no-match", pattern, message: `No models match pattern "${pattern}"` });
    }
  }
  return { scopedModels, diagnostics, unavailable };
}

/** A list can choose a model on a normal launch. It cannot replace an expired selection.
 * An explicit --models with matches still overrides the stored preferences. */
function launchNeedsDefault(parsed: ParsedPiArgs, services: AgentSessionServices, scope: ModelScope): boolean {
  if (parsed.models !== undefined) return scope.scopedModels.length === 0;
  if (savedDefault(services.settingsManager)) return !availableDefault(services.settingsManager, services.modelRuntime);
  return scope.scopedModels.length === 0 && (scope.unavailable.length > 0 || scope.diagnostics.length > 0);
}

type InitialModel = {
  options: Pick<CreateAgentSessionFromServicesOptions, "model" | "thinkingLevel" | "scopedModels">;
  /** Whether a CLI-originated thinking level (an explicit --thinking, or a --model
   * pattern:thinking shorthand) needs re-applying once the session has a real model attached
   * (main.js ~667's cliThinkingOverride/cliThinkingFromModel). */
  cliThinkingOverride?: boolean;
  autoSelect?: "default-only" | "none";
  diagnostics: Diagnostic[];
};

/** A failed launch override must not let Pi restore a different model from the target's history. */
function lostLaunchModel(services: AgentSessionServices, scope: ModelScope, errors: Diagnostic[]): InitialModel {
  const model = availableDefault(services.settingsManager, services.modelRuntime);
  return {
    options: { scopedModels: scope.scopedModels, ...(model ? { model } : {}) },
    autoSelect: "none",
    diagnostics: [...errors, ...scope.diagnostics],
  };
}

/** The model half of Pi's buildSessionOptions, used only when launch flags apply. */
function launchModel(
  parsed: ParsedPiArgs,
  services: AgentSessionServices,
  sessionManager: SessionManager,
  scope: ModelScope,
): InitialModel {
  const { cli, diagnostics: cliDiagnostics } = resolveCliModelArgs(parsed, services);
  const { scopedModels } = scope;
  if (cli?.error !== undefined) return lostLaunchModel(services, scope, cliDiagnostics);
  const restricted = !cli && (sessionManager.buildSessionContext().messages.length > 0 || launchNeedsDefault(parsed, services, scope));
  const picked = restricted ? undefined : cli ?? pickScopedModel(scopedModels, services.settingsManager);
  return {
    options: modelOptions(scopedModels, picked?.model, parsed.thinking ?? picked?.thinkingLevel),
    cliThinkingOverride: parsed.thinking !== undefined || cli?.thinkingLevel !== undefined,
    ...(restricted ? { autoSelect: "default-only" } : {}),
    diagnostics: [...cliDiagnostics, ...scope.diagnostics],
  };
}

function modelOptions(scopedModels: ScopedModel[], model: AgentSession["model"], thinkingLevel: AgentSession["thinkingLevel"] | undefined) {
  return { scopedModels, ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) };
}

/** Resolve against the new catalog before Pi writes the initial model and level to the branch. */
async function resolveInitialModel(
  parsed: ParsedPiArgs,
  services: AgentSessionServices,
  sessionManager: SessionManager,
  selection: SessionSelection,
): Promise<InitialModel> {
  const scope = selection.edit === undefined
    ? await resolveScopedModels(parsed, services)
    : await resolveSavedScope(selection.edit ?? [], services.modelRuntime);
  if (selection.source === "launch") {
    const target = selection.target;
    // A cycling list alone never overrides the selected session's history.
    if (!target || (!parsed.model && sessionManager.buildSessionContext().messages.length)) {
      return launchModel(parsed, services, sessionManager, scope);
    }
    const model = services.modelRuntime.getAvailableSnapshot().find(candidate => modelKey(candidate) === target.id);
    if (!model) {
      const message = `Model "${target.id}" not found. Use --list-models to see available models.`;
      return lostLaunchModel(services, scope, [{ type: "error", message }]);
    }
    return {
      options: modelOptions(scope.scopedModels, model, target.thinkingLevel),
      cliThinkingOverride: target.thinkingLevel !== undefined,
      diagnostics: scope.diagnostics,
    };
  }
  const { scopedModels, diagnostics } = scope;
  if ("id" in selection) {
    const model = previousModel(parsed, services, selection);
    if (model) return { options: { scopedModels, model, thinkingLevel: selection.thinkingLevel }, diagnostics };
  }
  // Unset model and level let Pi restore the target branch, including virtual models.
  return { options: { scopedModels }, diagnostics, autoSelect: "default-only" };
}

function previousModel(parsed: ParsedPiArgs, services: AgentSessionServices, selection: Extract<SessionSelection, { id: string }>) {
  const runtime = services.modelRuntime;
  const model = runtime.getAvailableSnapshot().find(candidate => modelKey(candidate) === selection.id);
  // Replaying --model for a retired catalog entry would silently fabricate a custom model.
  if (model || selection.source !== "custom") return model;
  const custom = resolveCliModelArgs(parsed, services).cli?.model;
  if (custom && modelKey(custom) === selection.id && customProviderAvailable(runtime, custom.provider)) return custom;
  return undefined;
}

/** A bare --model or a --models pattern can resolve to a different provider after a refresh.
 * Bind the inline key once and restore it only on the original provider's new runtime. */
function runtimeModelSelector(parsed: ParsedPiArgs) {
  let binding: { provider: string; key: string } | undefined;
  return async (services: AgentSessionServices, manager: SessionManager, selection: SessionSelection) => {
    const runtime = services.modelRuntime;
    const errors: Diagnostic[] = [];
    if (binding) {
      if (runtime.getModels(binding.provider).length) await runtime.setRuntimeApiKey(binding.provider, binding.key);
      else {
        if (selection.source !== "launch") {
          const { diagnostics } = resolveCliModelArgs(parsed, services);
          errors.push(...diagnostics.filter(item => item.type === "error"));
        }
        errors.push({ type: "error", message: `--api-key requires a model from the unavailable provider "${binding.provider}".` });
      }
    }
    const initial = await resolveInitialModel(parsed, services, manager, selection);
    if (!binding && parsed.apiKey !== undefined) {
      // Stored preferences and fallbacks are never authorization to forward a command-line key.
      const provider = explicitLaunchModel(parsed, initial)?.provider;
      if (provider === undefined) {
        errors.push({ type: "error", message: "--api-key requires a model to be specified via --model, --provider/--model, or --models" });
      } else {
        binding = { provider, key: parsed.apiKey };
        await runtime.setRuntimeApiKey(provider, parsed.apiKey);
      }
    }
    initial.diagnostics.push(...errors);
    return initial;
  };
}

function explicitLaunchModel(parsed: ParsedPiArgs, initial: InitialModel) {
  if (initial.autoSelect || !(parsed.model || parsed.models?.length)) return undefined;
  return initial.options.model;
}

function finishModelSelection(session: AgentSession, initial: InitialModel, diagnostics: Diagnostic[]): void {
  const selected = session.model;
  if (!selected || selected.provider === "unknown") {
    if (initial.autoSelect) diagnostics.push({ type: "warning", message: requireModelChoice(session) });
    return;
  }
  // Re-apply CLI thinking after Pi clamps it to the selected model (main.js's cliThinkingOverride).
  if (initial.cliThinkingOverride) session.setThinkingLevel(session.thinkingLevel);
}

/** The tools half of Pi's buildSessionOptions (main.js). */
function toolOptions(parsed: ParsedPiArgs): Pick<CreateAgentSessionFromServicesOptions, "tools" | "excludeTools" | "noTools"> {
  const noTools: "all" | "builtin" | undefined = parsed.noTools ? "all" : parsed.noBuiltinTools ? "builtin" : undefined;
  return {
    ...(parsed.tools === undefined ? {} : { tools: [...parsed.tools] }),
    ...(parsed.excludeTools === undefined ? {} : { excludeTools: [...parsed.excludeTools] }),
    ...(noTools === undefined ? {} : { noTools }),
  };
}

export async function createPacoRuntime(options: PacoSessionOptions): Promise<AgentSessionRuntime> {
  process.env.PI_CODING_AGENT_DIR = options.agentDir;
  const parsed = parseArgs([...options.piArgs]);
  validateSupportedPiArgs(parsed);
  validateSessionFlagCombinations(parsed);
  // Non-fatal parse diagnostics (e.g. an invalid --thinking level falls back to the default
  // instead of erroring); Pi's own CLI prints these too instead of dropping them.
  const warn = options.warn ?? ((message: string) => void process.stderr.write(`paco: ${message}\n`));
  for (const diagnostic of parsed.diagnostics) {
    warn(diagnostic.message);
  }
  // Mirrors main.js's own `--offline` handling (Pi's `offline` flag only takes effect in its own main(),
  // which no session ever goes through).
  if (parsed.offline) {
    process.env.PI_OFFLINE = "1";
  }
  if (parsed.name !== undefined && parsed.name.trim() === "") {
    throw new PacoArgumentError("--name requires a non-empty value");
  }
  const startupSettingsManager = createPacoSettings(options.cwd, options.agentDir);
  configureHttpAtStartup(startupSettingsManager);

  const models = new SessionModels(parsed);
  const selectModel = runtimeModelSelector(parsed);
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const transition = models.next(sessionManager, sessionStartEvent);
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager: createPacoSettings(cwd, agentDir),
      modelRuntimeSignal: AbortSignal.timeout(15_000),
      extensionFlagValues: parsed.unknownFlags,
      resourceLoaderOptions: {
        // Same isolation as BASE_PI_RESOURCE_ARGS gives the one run still left to piMain (--export).
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: "",
        // Paco's base prompt, never the SDK default: see src/system-prompt.ts.
        systemPromptOverride: () => PACO_PREAMBLE,
        appendSystemPrompt: [""],
        additionalExtensionPaths: options.externalExtensionPaths,
        extensionFactories: options.extensionFactories,
      },
    });
    const providers = await settleRegisteredProviders(services.modelRuntime);
    installContextWindow(services.modelRuntime, services.settingsManager);
    const initial = await selectModel(services, sessionManager, transition);
    const diagnostics: Diagnostic[] = [
      ...services.diagnostics,
      ...extensionLoadDiagnostics(services.resourceLoader),
      ...duplicateCommandDiagnostics(services, options.assembly),
      ...providers.warnings,
      ...notRunningWarnings(providers, {
        defaultProvider: initial.options.model === undefined ? services.settingsManager.getDefaultProvider() : undefined,
        diagnostics: initial.diagnostics,
      }),
      ...initial.diagnostics,
    ];

    // Warnings/info used to go straight to stderr here, which runs on every /new and /resume, not
    // just startup -- after the TUI's alt screen is up, that writes raw over the fullscreen UI. Pi
    // shows startup diagnostics in the transcript instead (interactive-mode.js ~817); Paco's `bind()`
    // does the same with `runtime.diagnostics`, so nothing is dropped, it just isn't printed here.
    // Error diagnostics are fatal only for the initial runtime, like Pi: its factory never throws for
    // them, and main.js exits on them after the first createAgentSessionRuntime only (~737-746).
    // Extensions re-run on every /new, /resume, /fork and /import, so a provider extension failing
    // there can also leave --model or --api-key unresolvable (dogfood D51); on a replacement every
    // error stays a diagnostic, which bind() shows as a transcript notice, and the session goes on.
    const errors = sessionStartEvent === undefined
      ? diagnostics.filter((diagnostic) => diagnostic.type === "error")
      : [];
    if (errors.length > 0) {
      const lines = errors.map((diagnostic) => diagnostic.message);
      const extensionErrors = services.resourceLoader.getExtensions().errors;
      const hint = extensionErrors.length > 0
        ? extensionLoadFailureHint(extensionErrors.map(({ path }) => path), options.assembly)
        : undefined;
      if (hint !== undefined) lines.push(hint);
      throw new StartupDiagnosticsError(
        lines.join("\n"),
        [...settingsDiagnostics(services.settingsManager), ...diagnostics],
        hint,
      );
    }

    const create = () => createAgentSessionFromServices({
      services,
      sessionManager,
      ...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
      ...initial.options,
      ...toolOptions(parsed),
    });
    const created = initial.autoSelect
      ? await withDefaultOnly(services.modelRuntime, create, initial.autoSelect === "none" ? [] : undefined)
      : await create();
    guardSessionRequests(created.session);
    models.bind(created.session, transition);
    if (transition.source === "launch" && !transition.target && explicitLaunchModel(parsed, initial)) {
      models.rememberLaunch(created.session, initial.options.thinkingLevel);
    }
    finishModelSelection(created.session, initial, diagnostics);
    // No model at all (Pi's `unknown` placeholder) and nothing said why yet: a provider that is not
    // running may be the reason.
    if (created.session.model === undefined || created.session.model.provider === "unknown") {
      const said = new Set(diagnostics.map((diagnostic) => diagnostic.message));
      diagnostics.push(...notRunningWarnings(providers, { noModel: true }).filter(({ message }) => !said.has(message)));
    }
    return { ...created, services, diagnostics };
  };

  const sessionDir = startupSessionDir(parsed, startupSettingsManager);
  const sessionManager = await buildSessionManager(parsed, options.cwd, sessionDir, options.projectIdentity, warn);
  if (parsed.name !== undefined) {
    sessionManager.appendSessionInfo(parsed.name.trim());
  }
  // Pi prompts to continue in the launch cwd when a stored session's cwd is missing (main.js
  // ~541-554's getMissingSessionCwdIssue/promptForMissingSessionCwd), before the TUI exists to
  // prompt in. Paco fails fast here instead, pre-TUI, naming the fix Pi's own prompt offers.
  const sessionCwd = sessionManager.getCwd();
  if (sessionManager.getSessionFile() !== undefined && !existsSync(sessionCwd)) {
    throw new PacoArgumentError(
      `Session working directory does not exist: ${sessionCwd}\n` +
      `Current working directory: ${options.cwd}\n` +
      `Use --fork instead of --session/--continue/--session-id to copy it into the current directory.`,
    );
  }
  return createAgentSessionRuntime(createRuntime, {
    // Pi's main.js (~682): the runtime's cwd is the session's cwd, not the launch cwd -- otherwise
    // a --session target in a subfolder builds tools/system prompt for the launch cwd while the
    // header and !pwd (which read session.sessionManager.getCwd()) show the session's own cwd.
    cwd: sessionCwd,
    agentDir: options.agentDir,
    sessionManager,
  });
}
