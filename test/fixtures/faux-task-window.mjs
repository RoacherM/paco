// Deterministic tool chain for testing the transcript and Tasks window against the same jobs.
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFaux } from "./faux-register.mjs";

const answer = text => fauxAssistantMessage(fauxText(text));
const call = (tool, args) => fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
function reply({ messages }) {
  const user = JSON.stringify(messages.find(message => message.role === "user")?.content);
  if (user?.includes("核对配置")) return answer("CONFIG-OK");
  if (user?.includes("恢复会话")) return answer("RESUME-OK");
  switch (messages.filter(message => message.role === "toolResult").length) {
    case 0: return call("task", { tasks: [{ name: "config", task: "核对配置" }, { name: "history", task: "恢复会话" }] });
    case 1: return call("bash", { command: "printf 'expected high, received low\\n'; exit 1", mode: "background" });
    case 2: return call("task_status", {});
    case 3: return call("task_wait", { ids: ["config", "history"] });
    default: return answer("DONE");
  }
}

export default function (pi) {
  registerFaux(pi, { models: ["tools"], responses: Array.from({ length: 16 }, () => reply) });
}
