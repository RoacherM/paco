// Offline showcase for the shell transcript and /tasks. The model is scripted and the commands run
// inside the capture driver's temporary project.
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFaux } from "../../../test/fixtures/faux-register.mjs";

export const columns = 104;
export const rows = 25;
export const files = {
  "src/greet.mjs": 'export const greet = name => `Hello, ${name.trim() || "world"}!`;\n',
  "test/greet.test.mjs": [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { greet } from "../src/greet.mjs";',
    'test("trims the name", () => assert.equal(greet(" Ada "), "Hello, Ada!"));',
    'test("greets the world for an empty name", () => assert.equal(greet(" "), "Hello, world!"));',
    "",
  ].join("\n"),
};

export default function showcase(pi) {
  const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  registerFaux(pi, {
    models: ["offline-demo"],
    responses: [
      call("read", { path: "src/greet.mjs" }),
      call("bash", { command: "grep -n 'test(' test/greet.test.mjs | head -5" }),
      call("bash", { command: 'node -e \'import("./src/greet.mjs").then(({greet}) => console.log(greet(" ")))\'' }),
      fauxAssistantMessage(fauxText("`greet` trims the name. If it is blank, the greeting is **Hello, world!**")),
      call("bash", { command: "node --check src/greet.mjs", mode: "background" }),
      call("bash", { command: "node --test --test-reporter=spec test/greet.test.mjs", mode: "background" }),
      fauxAssistantMessage(fauxText("Both checks are running in the background.")),
      fauxAssistantMessage(fauxText("The syntax check has finished.")),
      fauxAssistantMessage(fauxText("The greeting tests have finished.")),
    ],
  });
}

export async function play(app) {
  await app.type("What does greet do when the name is blank? Check its tests and try it.");
  await app.waitFor("Hello, world!");
  await app.waitFor("Worked for");
  await app.waitFor("› grep");
  await app.waitFor("› node -e");
  app.record();
  await app.still("commands");
  await app.type("Run the syntax check and the tests in the background.");
  await app.waitFor("Tasks 2");
  await app.clickText("Tasks 2");
  await app.waitFor(/completed.*node --test/);
  await app.waitFor(/completed.*node --check/);
  await app.still("tasks");
  app.key("enter");
  await app.waitFor("greets the world for an empty name");
  app.key("esc");
  await app.waitFor("↑↓ select");
  app.key("esc");
}

export const clips = [];
export const stills = ["commands", "tasks"];
