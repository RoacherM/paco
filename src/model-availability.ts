import type { AgentSession, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";

type ModelRef = { provider: string; id: string };

export function modelKey(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}

export function savedDefault(settings: SettingsManager): ModelRef | undefined {
  const provider = settings.getDefaultProvider();
  const id = settings.getDefaultModel();
  return provider && id ? { provider, id } : undefined;
}

export function availableDefault(settings: SettingsManager, runtime: ModelRuntime) {
  const saved = savedDefault(settings);
  if (!saved) return undefined;
  return runtime.getAvailableSnapshot().find(model => model.provider === saved.provider && model.id === saved.id);
}

export function defaultModelIssue(settings: SettingsManager): string {
  const saved = savedDefault(settings);
  const reason = saved ? `Default model "${modelKey(saved)}" unavailable.` : "No default model set.";
  return `${reason} Choose a model with /model or --model.`;
}

/** Pi restores the branch and then the default by ID. Its last step would pick an unrelated
 * provider from the available list. Hide that choice during construction. After a failed
 * launch override, Paco supplies the exact default itself and passes no restorable IDs. */
export async function withDefaultOnly<T>(runtime: ModelRuntime, create: () => Promise<T>, restorable = runtime.getAvailableSnapshot()): Promise<T> {
  const { getModel, getAvailableSnapshot } = runtime;
  runtime.getModel = (provider, id) => restorable.find(model => model.provider === provider && model.id === id);
  runtime.getAvailableSnapshot = () => [];
  try {
    return await create();
  } finally {
    runtime.getModel = getModel;
    runtime.getAvailableSnapshot = getAvailableSnapshot;
  }
}

const needsChoice = new WeakSet<AgentSession>();
const pendingLogin = new WeakMap<AgentSession, string>();

/** Pi accepts --model before login. Let its auth check handle that selection until the
 * user signs in or selects a different model. Only a previously usable model can expire. */
export function rememberPendingLogin(session: AgentSession, model: ModelRef): void {
  pendingLogin.set(session, modelKey(model));
}

export function awaitingLogin(session: AgentSession, model: ModelRef): boolean {
  const id = pendingLogin.get(session);
  if (!id) return false;
  if (id === modelKey(model) && !session.modelRuntime.hasConfiguredAuth(model.provider)) return true;
  pendingLogin.delete(session);
  return false;
}

const customModels = new WeakSet<NonNullable<AgentSession["model"]>>();

export function rememberCustomModel(model: NonNullable<AgentSession["model"]>): void {
  customModels.add(model);
}

/** A custom ID has no catalog entry. It still needs access to its original provider. */
export function customProviderAvailable(runtime: ModelRuntime, provider: string): boolean {
  return runtime.getAvailableSnapshot().some(model => model.provider === provider);
}

export function currentModelAvailable(session: AgentSession): boolean {
  const current = session.model;
  if (!current || current.provider === "unknown") return false;
  if (customModels.has(current)) return customProviderAvailable(session.modelRuntime, current.provider);
  return session.modelRuntime.getAvailableSnapshot().some(model => model.provider === current.provider && model.id === current.id);
}

export function requireModelChoice(session: AgentSession): string {
  needsChoice.add(session);
  return defaultModelIssue(session.settingsManager);
}

export function modelChoiceRequired(session: AgentSession): boolean {
  return needsChoice.has(session) && (!session.model || session.model.provider === "unknown");
}

/** Pi refreshes a model in place if its ID still exists, but leaves a removed model attached.
 * Use the agent's unselected state without writing a fictitious model change to the transcript. */
export async function reconcileModel(session: AgentSession): Promise<string | undefined> {
  const current = session.model;
  if (!current || session.isStreaming) return undefined;
  if (current.provider === "unknown" && !modelChoiceRequired(session)) return undefined;
  if (awaitingLogin(session, current) || currentModelAvailable(session)) return undefined;
  const preferred = availableDefault(session.settingsManager, session.modelRuntime);
  if (preferred) {
    await session.setModel(preferred);
    return undefined;
  }
  if (current.provider !== "unknown") {
    session.agent.state.model = {
      id: "unknown", provider: "unknown", name: "unknown", api: "unknown", baseUrl: "", reasoning: false, input: [],
      contextWindow: 0, maxTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }
  return requireModelChoice(session);
}
