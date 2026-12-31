// No network or model credentials. Record only provider-facing metadata.
import { appendFileSync } from "node:fs";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";

export default function contextWindowFixture(pi) {
  const ids = ["old", "new", "small"];
  const core = createFauxCore({
    provider: "paco-window",
    models: ids.map(id => ({ id, contextWindow: id === "small" ? 272_000 : 1_000_000, maxTokens: 128_000 })),
  });
  let refused = false;
  const reply = (context, options, _state, model) => {
    const summary = String(context.messages[0].content).startsWith("You are a context summarization assistant");
    if (process.env.PACO_FAUX_WINDOW_LOG) appendFileSync(process.env.PACO_FAUX_WINDOW_LOG, JSON.stringify({
      id: model.id, window: model.contextWindow, summary, reasoning: options.reasoning, maxTokens: options.maxTokens,
      userSizes: context.messages.filter(m => m.role === "user").map(m => typeof m.content === "string"
        ? m.content.length : m.content.reduce((n, c) => n + (c.text?.length ?? 0), 0)),
    }) + "\n");
    if (summary && process.env.PACO_FAUX_FAIL_SUMMARY) {
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid_request_error private-summary-detail" });
    }
    if (!summary && process.env.PACO_FAUX_FORCE_OVERFLOW && !refused && context.messages.some(m => m.role === "assistant")) {
      refused = true;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 prompt is too long" });
    }
    return fauxAssistantMessage(summary ? "Summary." : "OK");
  };
  core.setResponses(Array.from({ length: 15 }, () => reply));
  pi.registerProvider("paco-window", {
    api: core.api, baseUrl: "http://localhost:0", apiKey: "fake", streamSimple: core.streamSimple,
    models: core.models.map(({ id, name, cost, input, contextWindow, maxTokens }) => ({
      id, name, cost, input, contextWindow, maxTokens, reasoning: true,
      thinkingLevelMap: { high: "high", xhigh: "xhigh", max: "max" },
    })),
  });
  pi.registerVirtualModel({
    provider: "paco-window", id: "router", name: "Virtual model", contextWindow: 1_000_000,
    thinkingLevels: ["off", "high", "max"],
    route: ({ thinkingLevel }, ctx) => ({ model: ctx.modelRegistry.find("paco-window", "new"), thinkingLevel }),
  });
}
