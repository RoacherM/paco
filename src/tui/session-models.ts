import { existsSync } from "node:fs";

import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { AgentSession, SessionManager, SessionStartEvent, parseArgs } from "@earendil-works/pi-coding-agent";

import { awaitingLogin, modelChoiceRequired, modelKey, reconcileModel, rememberCustomModel, rememberPendingLogin } from "../model-availability.js";
import type { CommandHost } from "./command-host.js";
import { applyScopeEdit, scopeEdit, type ScopeEdit, useCliScope } from "./model-scope.js";

type SessionArgs = Pick<ReturnType<typeof parseArgs>, "resume" | "session" | "continue" | "noSession" | "mode" | "model" | "models">;

export async function afterCatalogChange(host: CommandHost): Promise<void> {
  const issue = await reconcileModel(host.session());
  if (issue) host.notice(issue, "warning");
}

export function opensResumePicker(args: SessionArgs): boolean {
  return args.resume === true && args.session === undefined && args.continue !== true && args.noSession !== true;
}

export type SessionSelection = { edit?: ScopeEdit } & (
  | { source: "launch"; target?: { id: string; thinkingLevel: AgentSession["thinkingLevel"] | undefined } }
  | { source: "current" | "custom"; id: string; thinkingLevel: AgentSession["thinkingLevel"] }
  | { source: "history" }
  | { source: "default" }
);

function newSelection(session: AgentSession, customId: string | undefined): SessionSelection {
  const model = session.model;
  if (modelChoiceRequired(session)) return { source: "default" };
  if (!model || model.provider === "unknown" || awaitingLogin(session, model)) return { source: "launch" };
  const id = modelKey(model);
  return { source: id === customId ? "custom" : "current", id, thinkingLevel: session.thinkingLevel };
}

function branchSelection(manager: SessionManager, current: AgentSession, customId: string | undefined): SessionSelection {
  const branch = manager.buildSessionContext();
  if (branch.messages.length) return { source: "history" };
  // Before the first message Pi ignores recorded changes. A header-only import has no
  // selection to restore and can keep using the active model just like an empty fork.
  if (!branch.model) return newSelection(current, customId);
  const id = modelKey({ provider: branch.model.provider, id: branch.model.modelId });
  const thinkingLevel = MODEL_THINKING_LEVELS.find(level => level === branch.thinkingLevel) ?? "off";
  return { source: id === customId ? "custom" : "current", id, thinkingLevel };
}

/** Pi stores the model and level in each transcript. Only unsaved cycling-list edits need to
 * survive in memory while their session is inactive. This state belongs to one runtime. */
export class SessionModels {
  private readonly edits = new Map<string, ScopeEdit>();
  private active: AgentSession | undefined;
  private startupPicker: boolean;
  private customId: string | undefined;
  private launch: SessionSelection = { source: "launch" };

  constructor(private readonly args: SessionArgs) {
    this.startupPicker = opensResumePicker(args);
  }

  /** RPC and the startup picker replay launch options. A previously catalogued ID must
   * remain exact across refreshes, even when the original CLI argument was a pattern. */
  rememberLaunch(session: AgentSession, thinkingLevel: AgentSession["thinkingLevel"] | undefined): void {
    const model = session.model;
    if (!model) return;
    if (!session.modelRuntime.hasConfiguredAuth(model.provider)) {
      rememberPendingLogin(session, model);
    } else if (!this.customId) {
      this.launch = { source: "launch", target: { id: modelKey(model), thinkingLevel } };
    }
  }

  bind(session: AgentSession, selection: SessionSelection): void {
    // Pi permits uncatalogued --model IDs. A catalog entry that disappears later isn't one.
    const model = session.model;
    if (!this.active && this.args.model && model && !session.modelRuntime.getModel(model.provider, model.id)) {
      this.customId = modelKey(model);
    }
    if (model && this.customId === modelKey(model)) rememberCustomModel(model);
    if (selection.edit !== undefined) applyScopeEdit(session, selection.edit);
    else if (this.args.models !== undefined) useCliScope(session);
    this.active = session;
  }

  private rpcSelection(current: AgentSession, reason: SessionStartEvent["reason"]): SessionSelection {
    // Without a process-level model override a new session inherits the current choice.
    if (reason === "new" && !this.args.model && !this.args.models) return newSelection(current, this.customId);
    return this.launch;
  }

  /** Pi calls the factory only after accepting a switch and before replacing the active
   * session. Take its final selection by ID. The new provider catalog supplies the model. */
  next(manager: SessionManager, event?: SessionStartEvent): SessionSelection {
    const current = this.active;
    if (!current || !event) return this.launch;
    if (this.args.mode === "rpc") return this.rpcSelection(current, event.reason);
    const edit = scopeEdit(current);
    if (edit !== undefined && current.sessionFile && existsSync(current.sessionFile)) this.edits.set(current.sessionFile, edit);
    // `paco --resume --model ...` opens its first picker as part of the launch.
    const fromPicker = this.startupPicker;
    this.startupPicker = false;
    if (fromPicker && event.reason === "resume") return this.launch;
    const selection = event.reason === "resume" || event.reason === "fork"
      ? branchSelection(manager, current, this.customId)
      : newSelection(current, this.customId);
    const nextEdit = event.reason === "resume" ? this.takeEdit(manager.getSessionFile()) : edit;
    return nextEdit === undefined ? selection : { ...selection, edit: nextEdit };
  }

  private takeEdit(path: string | undefined): ScopeEdit | undefined {
    if (!path) return undefined;
    const saved = this.edits.get(path);
    this.edits.delete(path);
    return saved;
  }
}
