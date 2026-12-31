import { getSupportedThinkingLevels, normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { AgentContext } from "@earendil-works/pi-agent-core";
import {
  DEFAULT_COMPACTION_SETTINGS,
  type AgentSession,
  type AgentSessionEvent,
  type ModelRuntime,
  type SessionBeforeCompactEvent,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

export const PACO_CONTEXT_WINDOW = 400_000;
const HEADROOM = DEFAULT_COMPACTION_SETTINGS.reserveTokens;

type ChatModel = Model<Api>;

/** Pi checks a new run before appending its prompt, then checks again
 * between tool calls. Reuse that same Pi 1.10 check when the newly
 * appended user input can push a previously safe session over the line.
 * The original prepareRequest rebuilds the projection and routes virtual models. */
function checkIncomingPrompt(session: AgentSession): void {
  const prepare = session.agent.prepareRequest;
  if (!prepare) return;
  const pi = session as unknown as {
    _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext>;
  };
  session.agent.prepareRequest = async (request, signal) => {
    const messages = request.context.messages;
    const last = messages.findLast(message => message.role === "user" || message.role === "assistant");
    if (last?.role === "user" && request.model.api !== "pi-virtual" && !signal?.aborted) {
      // Keep custom, earlier thresholds at Pi's existing turn boundaries.
      // A fresh session with no previous reply has no history to reclaim.
      const usage = messages.some(message => message.role === "assistant") && session.getContextUsage();
      if (usage && usage.tokens !== null && usage.tokens > usage.contextWindow - HEADROOM) {
        await pi._compactBeforeNextAssistantResponse(request.context);
      }
    }
    return (await prepare(request, signal)) ?? undefined;
  };
}

/** The SDK retries transient summary errors itself. Once a threshold attempt
 * has failed, avoid paying for the same failing summary again after each
 * tool result and at the end of this run. The next prompt gets a fresh try. */
function pauseFailedCompaction(session: AgentSession): void {
  const settings = session.settingsManager;
  const get = settings.getCompactionSettings.bind(settings);
  let paused = false;
  settings.getCompactionSettings = model => {
    const policy = get(model);
    return paused ? { ...policy, enabled: false } : policy;
  };
  session.subscribe(event => {
    if (event.type === "agent_settled") paused = false;
    if (event.type === "compaction_end" && event.reason === "threshold") paused = !event.result;
  });
}

/** Pi moves the cut past an oversized, still-unanswered user message when it
 * omits a failed assistant attempt. Keep that input verbatim on the one retry.
 * Completed or partially answered turns stay under Pi's normal split policy. */
export function retainUnansweredInput(event: SessionBeforeCompactEvent): void {
  if (event.reason !== "overflow" || !event.willRetry) return;
  const plan = event.preparation;
  const [input] = plan.turnPrefixMessages;
  if (!plan.isSplitTurn || plan.turnPrefixMessages.length !== 1 || input?.role !== "user") return;
  const entry = event.branchEntries.findLast(e => e.type === "message" && e.message === input);
  if (!entry || !plan.messagesToSummarize.length) return;
  plan.firstKeptEntryId = entry.id;
  plan.turnPrefixMessages = [];
  plan.isSplitTurn = false;
}

/** Preserve more aggressive thresholds, including reserves computed for an uncapped catalog.
 * For example, 1M - 616384 and 400k - 16384 describe the same compaction point. */
function effectiveReserve(window: number, reserved: number, worker: boolean): number {
  if (window <= 0) return reserved;
  const limit = Math.min(window, PACO_CONTEXT_WINDOW);
  // An obsolete model override can be bigger than the entire new model.
  if (reserved > window) reserved = Math.min(HEADROOM, Math.floor(limit / 4));
  if (worker) reserved = Math.min(reserved, Math.floor(window / 4));
  return window > limit ? Math.max(HEADROOM, reserved - (window - limit)) : reserved;
}

/** Apply the same budget to startup, resume, reload, virtual routing and model changes.
 * The SDK and the header read model.contextWindow directly. Keep catalog/cache objects intact. */
export function installContextWindow(runtime: ModelRuntime, settings: SettingsManager, worker = false): void {
  const capped = new WeakMap<ChatModel, ChatModel>();
  const nativeWindows = new WeakMap<object, number>();
  function limit(model: ChatModel): ChatModel {
    if (model.contextWindow <= PACO_CONTEXT_WINDOW) return model;
    let copy = capped.get(model);
    if (!copy) {
      copy = { ...model, contextWindow: PACO_CONTEXT_WINDOW };
      if (copy.maxTokens > PACO_CONTEXT_WINDOW) copy.maxTokens = PACO_CONTEXT_WINDOW;
      capped.set(model, copy);
      nativeWindows.set(copy, model.contextWindow);
    }
    return copy;
  }
  const get = runtime.getModel.bind(runtime);
  const physical = runtime.getPhysicalModel.bind(runtime);
  const models = runtime.getModels.bind(runtime);
  const available = runtime.getAvailable.bind(runtime);
  const snapshot = runtime.getAvailableSnapshot.bind(runtime);
  runtime.getModel = (...args) => {
    const model = get(...args);
    return model && limit(model);
  };
  runtime.getPhysicalModel = (...args) => {
    const model = physical(...args);
    return model && limit(model);
  };
  runtime.getModels = (...args) => models(...args).map(limit);
  runtime.getAvailable = async (...args) => (await available(...args)).map(limit);
  runtime.getAvailableSnapshot = () => snapshot().map(limit);

  // Resolve on each read. Pi discards applyOverrides on settings saves and reload.
  const reserve = settings.getCompactionReserveTokens.bind(settings);
  settings.getCompactionReserveTokens = model => {
    const value = reserve(model);
    if (!model) return value;
    const window = nativeWindows.get(model) ?? get(model.provider, model.id)?.contextWindow;
    return window === undefined ? value : effectiveReserve(window, value, worker);
  };
  if (worker) {
    // A worker has no human to run /compact. Keep the recent tail bounded on smaller models.
    settings.getCompactionEnabled = () => true;
    const keep = settings.getCompactionKeepRecentTokens.bind(settings);
    settings.getCompactionKeepRecentTokens = model => {
      const value = keep(model);
      const window = model && runtime.getModel(model.provider, model.id)?.contextWindow;
      return window ? Math.min(value, Math.floor(window * 0.4)) : value;
    };
  }
}

function failureKind(error: string): string {
  if (/after one compact-and-retry/i.test(error)) return "retry";
  if (/context_length_exceeded|prompt is too long|context exceeds/i.test(error)) return "overflow";
  if (/token cap|incomplete/i.test(error)) return "length";
  if (/rate.limit|quota|429|402/i.test(error)) return "quota";
  if (/authenticat|sign.in|401|403|api key/i.test(error)) return "auth";
  if (/timeout|timed out|ECONN|network|terminated|socket|connection lost|EOF/i.test(error)) return "connection";
  if (/tool call|call a tool/i.test(error)) return "tool";
  return "other";
}

interface CompactionAttempt {
  started: number;
  model: string;
  threshold?: number;
  retries: number;
}

function beginAttempt(session: AgentSession): CompactionAttempt {
  const model = session.model;
  const attempt = {
    started: Date.now(), model: model ? model.provider + "/" + model.id : "unknown", retries: 0,
  };
  if (!model?.contextWindow) return attempt;
  return { ...attempt, threshold: model.contextWindow - session.settingsManager.getCompactionReserveTokens(model) };
}

function recordFailure(
  session: AgentSession,
  event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
  attempt: CompactionAttempt | undefined,
): void {
  if (event.result || !session.sessionManager.getSessionFile()) return;
  // The original provider error can include prompts or credentials. Store categories only.
  const error = event.errorMessage ?? "";
  const kind = event.aborted ? "cancelled" : failureKind(error);
  const stage = kind === "retry" ? "retry" : /turn prefix/i.test(error) ? "prefix" : /summarization/i.test(error) ? "summary" : "compaction";
  try {
    session.sessionManager.appendCustomEntry("paco:compaction-failed", {
      reason: event.reason, kind, stage, model: (attempt ?? beginAttempt(session)).model,
      ...(attempt && { elapsedMs: Date.now() - attempt.started, retries: attempt.retries, threshold: attempt.threshold }),
    });
  } catch { /* a logging failure must not mask Pi's original error */ }
}

type RequestOptions = NonNullable<Parameters<ModelRuntime["streamSimple"]>[2]>;

/** When resuming on a smaller model, Pi's retained tail can contain a reply
 * larger than the whole window. Only excerpt a single plain, unsigned text
 * block. Leave user input, tool exchanges and the saved history untouched. */
function fitRetainedReplies(context: Context, window: number): Context {
  const messages = context.messages.map(message => {
    if (message.role !== "assistant" || message.content.length !== 1) return message;
    const block = message.content[0];
    if (block?.type !== "text" || block.textSignature || estimateMessageTokens(message) < window) return message;
    const size = Math.min(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, Math.floor(window / 4));
    const first = block.text.slice(0, size).replace(/[\uD800-\uDBFF]$/, "");
    const last = block.text.slice(-size).replace(/^[\uDC00-\uDFFF]/, "");
    const text = `${first}\n[Paco omitted the middle of an oversized reply]\n${last}`;
    return { ...message, content: [{ ...block, text }] };
  });
  return { ...context, messages };
}

/** Only a rejected, unsent user prompt may leave the next request. This is a
 * Pi projection edit, so the original input remains in the session file. */
function recoverOrExclude(session: AgentSession, context: Context, window: number): boolean {
  const { messages } = normalizeContext(context);
  const input = messages.findLast(m => m.role !== "system");
  const recover = session.settingsManager.getCompactionSettings(session.model).enabled
    && messages.some(m => m.role === "assistant");
  if (input?.role !== "user") return recover;
  if (recover && estimateMessageTokens(input) < window) return true;
  const manager = session.sessionManager;
  const entry = manager.buildSessionProjection().entries.findLast(e => e.messages.some(m => m.role !== "system"));
  const source = entry?.sourceEntry;
  if (source?.type === "message" && source.message.role === "user" && source.message.timestamp === input.timestamp) {
    manager.appendContextEdit(source.id, null);
  }
  return false;
}

function budgetRequest(context: Context, window: number, session?: AgentSession) {
  let remaining = window - estimateContextTokens(normalizeContext(context)).tokens;
  if (remaining <= 0 && session) {
    context = fitRetainedReplies(context, window);
    remaining = window - estimateContextTokens(normalizeContext(context)).tokens;
  }
  if (remaining <= 0) {
    const recover = session && recoverOrExclude(session, context, window);
    const prefix = recover ? "context_length_exceeded: " : "";
    throw new Error(`${prefix}Context exceeds ${window.toLocaleString("en-US")} tokens. Split the input or reduce attachments.`);
  }
  return { context, remaining };
}

function requestOptions(model: ChatModel, options: RequestOptions = {}, room: number, summarizing: boolean): RequestOptions {
  const result = { ...options };
  // Leave provider defaults alone when there is room, including models
  // with an unspecified output limit. Pi may apply its own, tighter margin.
  const desired = options.maxTokens ?? (model.maxTokens || Infinity);
  if (desired > room) result.maxTokens = room;
  if (summarizing && (options.reasoning === "max" || options.reasoning === "xhigh")) {
    const supported = getSupportedThinkingLevels(model);
    const level = supported.findLast(value => value !== "max" && value !== "xhigh");
    if (level === "off") delete result.reasoning;
    else if (level) result.reasoning = level;
  }
  return result;
}

/** The SDK calls streamSimple after its context hooks and also for its one-off summaries.
 * Keep Pi's own compaction, cut points, provider auth, cache routing and retries. */
export function guardSessionRequests(session: AgentSession): void {
  checkIncomingPrompt(session);
  pauseFailedCompaction(session);
  const runtime = session.modelRuntime;
  const stream = runtime.streamSimple.bind(runtime);
  let active: CompactionAttempt | undefined;
  session.subscribe(event => {
    if (event.type === "compaction_start") {
      active = beginAttempt(session);
    } else if (event.type === "summarization_retry_scheduled" && active) {
      active.retries++;
    } else if (event.type === "compaction_end") {
      const attempt = active;
      active = undefined;
      recordFailure(session, event, attempt);
    }
  });
  runtime.streamSimple = (model, context, options) => {
    // Virtual calls route back through this method with the actual model.
    if (model.api === "pi-virtual") return stream(model, context, options);
    const window = Math.min(model.contextWindow || PACO_CONTEXT_WINDOW, PACO_CONTEXT_WINDOW);
    const conversational = !active && session.isStreaming && options?.sessionId === session.sessionManager.getSessionId();
    const budget = budgetRequest(context, window, conversational ? session : undefined);
    const effective = model.contextWindow === window ? model : { ...model, contextWindow: window };
    const summarizing = active !== undefined && options?.cacheRetention === "none";
    return stream(effective, budget.context, requestOptions(effective, options, budget.remaining, summarizing));
  };
}
