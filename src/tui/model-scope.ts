import {
  type AgentSession,
  type ModelRuntime,
  type ResolveModelScopeResult,
  type ScopedModel,
  resolveModelScopeWithDiagnostics,
} from "@earendil-works/pi-coding-agent";
import { modelKey } from "../model-availability.js";

type Model = ScopedModel["model"];

const thinkingSuffix = /:(off|minimal|low|medium|high|xhigh|max)$/;

function isSavedId(pattern: string): boolean {
  return pattern.includes("/") && !/[?*[]/.test(pattern);
}

/** Prefer a literal ID (including any colon) before interpreting a thinking suffix. */
function literalModel(pattern: string, available: Map<string, Model>): ScopedModel | undefined {
  const literal = available.get(pattern.toLowerCase());
  if (literal) return { model: literal };
  const suffix = thinkingSuffix.exec(pattern);
  if (!suffix) return undefined;
  const model = available.get(pattern.slice(0, suffix.index).toLowerCase());
  if (model) return { model, thinkingLevel: suffix[1] as AgentSession["thinkingLevel"] };
  return undefined;
}

export type ModelScope = ResolveModelScopeResult & { unavailable: string[] };

/** A retired provider/id must never become a substring search for another subscription. */
export async function resolveSavedScope(patterns: string[], runtime: ModelRuntime): Promise<ModelScope> {
  const available = new Map(runtime.getAvailableSnapshot().map(model => [modelKey(model).toLowerCase(), model]));
  const selected = new Map<Model, ScopedModel>();
  const missing = new Set<string>();
  let needsExpansion = false;
  for (const pattern of patterns) {
    const match = literalModel(pattern, available);
    if (match) {
      if (!selected.has(match.model)) selected.set(match.model, match);
    } else if (isSavedId(pattern)) missing.add(pattern);
    else needsExpansion = true;
  }
  const unavailable = [...missing];
  if (!needsExpansion) return { scopedModels: [...selected.values()], diagnostics: [], unavailable };
  // Pi expands globs and bare names in order, keeping the first occurrence's thinking level.
  const active = patterns.filter(pattern => !missing.has(pattern));
  const result = await resolveModelScopeWithDiagnostics(active, runtime, { signal: AbortSignal.timeout(15_000) });
  return { ...result, unavailable };
}

function scopedId({ model, thinkingLevel }: ScopedModel): string {
  return thinkingLevel === undefined ? modelKey(model) : `${modelKey(model)}:${thinkingLevel}`;
}

/** Pi stores only runnable models on the session. Keep unsaved patterns here, including IDs
 * that temporarily disappeared. null means the user chose all models. */
export type ScopeEdit = string[] | null;
const overrides = new WeakMap<AgentSession, { source: "cli" | "editor"; patterns: ScopeEdit }>();

export function useCliScope(session: AgentSession): void {
  const patterns = session.scopedModels.length ? session.scopedModels.map(scopedId) : null;
  overrides.set(session, { source: "cli", patterns });
}

export function scopeEdit(session: AgentSession): ScopeEdit | undefined {
  const override = overrides.get(session);
  return override?.source === "editor" ? override.patterns : undefined;
}

export function applyScopeEdit(session: AgentSession, patterns: ScopeEdit): void {
  overrides.set(session, { source: "editor", patterns });
}

function inactivePatterns(scope: ModelScope): Set<string> {
  const missing = new Set(scope.unavailable);
  for (const item of scope.diagnostics) if (item.code === "no-match") missing.add(item.pattern);
  return missing;
}

function editorIds(patterns: string[], scope: ModelScope): string[] {
  if (patterns.every(isSavedId)) {
    const models = new Map(scope.scopedModels.map(({ model }) => [modelKey(model).toLowerCase(), model]));
    const ids = patterns.map(pattern => {
      const match = literalModel(pattern, models);
      return match ? modelKey(match.model) : pattern;
    });
    return [...new Set(ids)];
  }
  const ids = scope.scopedModels.map(({ model }) => modelKey(model));
  return [...ids, ...inactivePatterns(scope)];
}

/** The editor emits full IDs. Keep a model's explicit level even across a disable/re-enable. */
function selectedModels(ids: string[], available: Map<string, Model>, previous: Map<string, ScopedModel>): ScopedModel[] {
  const scoped: ScopedModel[] = [];
  for (const id of ids) {
    const model = available.get(id);
    if (model) scoped.push(previous.get(id) ?? { model });
  }
  return scoped;
}

function editedPatterns(ids: string[], original: string[], scope: ModelScope, selected: ScopedModel[]): string[] {
  // Removing retired entries alone should not freeze a wildcard at today's catalog.
  if (!original.every(isSavedId) && selected.length === scope.scopedModels.length &&
      selected.every((entry, index) => entry === scope.scopedModels[index])) {
    const missing = inactivePatterns(scope);
    return original.filter(pattern => !missing.has(pattern) || ids.includes(pattern));
  }
  const references = new Map(selected.map(entry => [modelKey(entry.model), scopedId(entry)]));
  return ids.map(id => references.get(id) ?? id);
}

/** Apply editor changes against one snapshot. A slow auth lookup from an earlier keypress
 * must not overwrite a later selection. Only Ctrl+S changes the stored preferences. */
export async function editableScope(session: AgentSession, available: Map<string, Model>) {
  const override = overrides.get(session);
  const saved = override ? override.patterns : session.settingsManager.getEnabledModels();
  const patterns = saved ?? [];
  const scope = await resolveSavedScope(patterns, session.modelRuntime);
  session.setScopedModels(scope.scopedModels);
  const previous = new Map(scope.scopedModels.map(entry => [modelKey(entry.model), entry]));
  return {
    ids: saved?.length ? editorIds(saved, scope) : null,
    apply(ids: string[] | null) {
      const selected = selectedModels(ids ?? [], available, previous);
      session.setScopedModels(selected);
      applyScopeEdit(session, ids === null ? null : editedPatterns(ids, patterns, scope, selected));
    },
    save() {
      const edited = overrides.get(session)?.patterns;
      if (edited === undefined) return;
      const all = edited?.length === available.size && edited.every(id => available.has(id));
      session.settingsManager.setEnabledModels(edited === null || all ? undefined : edited);
      overrides.delete(session);
    },
  };
}
