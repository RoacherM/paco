import assert from "node:assert/strict";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { availableDefault, currentModelAvailable, modelChoiceRequired, reconcileModel, rememberCustomModel, rememberPendingLogin, requireModelChoice, withDefaultOnly } from "../dist/model-availability.js";

const saved = { provider: "main", id: "default" };
const other = { provider: "other", id: "default" };
const sibling = { provider: "main", id: "second" };
const expired = { provider: "main", id: "expired" };
const defaults = { defaultProvider: saved.provider, defaultModel: saved.id };

function sessionFor(model, settings = defaults) {
  const catalog = [other, sibling];
  const agent = { state: { model } };
  const switches = [];
  return {
    agent, catalog, switches,
    get model() { return agent.state.model; },
    settingsManager: SettingsManager.inMemory(settings),
    modelRuntime: {
      getAvailableSnapshot: () => catalog,
      getModels: provider => catalog.filter(candidate => candidate.provider === provider),
      getModel: (provider, id) => [...catalog, expired].find(candidate => candidate.provider === provider && candidate.id === id),
    },
    async setModel(next, options) { agent.state.model = next; switches.push([next, options]); },
  };
}

test("recovery requires the exact default provider and model, even if alternatives have the same ID", async () => {
  const session = sessionFor(expired);
  assert.equal(availableDefault(session.settingsManager, session.modelRuntime), undefined);
  assert.match(await reconcileModel(session), /Default model "main\/default" unavailable/);
  assert.equal(modelChoiceRequired(session), true);
  assert.equal(session.model.provider, "unknown");
  assert.equal(session.model.reasoning, false);
  assert.equal(session.model.contextWindow, 0);
  assert.equal(session.model.maxTokens, 0);
  assert.deepEqual(session.model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(session.switches, []);
  session.catalog.push(saved);
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(modelChoiceRequired(session), false);
  assert.deepEqual(session.switches, [[saved, undefined]]);
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(session.switches.length, 1);
});

test("without a default a retired model waits for manual selection, including across refreshes", async () => {
  const session = sessionFor(expired, {});
  assert.match(await reconcileModel(session), /No default model set/);
  const unselected = session.model;
  assert.match(await reconcileModel(session), /No default model set/);
  assert.equal(session.model, unselected);
  await session.setModel(other);
  assert.equal(modelChoiceRequired(session), false);
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(session.model, other);
});

test("a provider's custom ID works while its provider exists, and an active stream is never retargeted", async () => {
  const custom = { provider: "main", id: "private" };
  const session = sessionFor(custom, {});
  rememberCustomModel(custom);
  assert.equal(await reconcileModel(session), undefined);
  session.catalog.pop();
  session.isStreaming = true;
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(session.model, custom);
  session.isStreaming = false;
  assert.match(await reconcileModel(session), /No default model set/);
  assert.equal(modelChoiceRequired(session), true);
});

test("an explicit model awaiting login becomes subject to the normal loss policy after login", async () => {
  const session = sessionFor(other);
  session.catalog.splice(0, 1, saved);
  session.modelRuntime.hasConfiguredAuth = provider => session.catalog.some(model => model.provider === provider);
  rememberPendingLogin(session, other);
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(session.model, other);
  session.catalog.push(other);
  assert.equal(await reconcileModel(session), undefined);
  assert.equal(session.model, other);
  session.catalog.pop();
  assert.equal(await reconcileModel(session), undefined);
  assert.deepEqual(session.switches, [[saved, undefined]]);
});

test("a listed provider that has lost access can no longer serve its custom IDs", async () => {
  const custom = { provider: "main", id: "private" };
  const session = sessionFor(custom, {});
  rememberCustomModel(custom);
  session.modelRuntime.getAvailableSnapshot = () => [other];
  assert.deepEqual(session.modelRuntime.getModels("main"), [sibling]);
  assert.match(await reconcileModel(session), /No default model set/);
  assert.equal(modelChoiceRequired(session), true);
});

test("an unconfigured session keeps the original login flow until it explicitly needs a model choice", async () => {
  for (const model of [undefined, { provider: "unknown", id: "unknown" }]) {
    const session = sessionFor(model, {});
    assert.equal(currentModelAvailable(session), false);
    assert.equal(modelChoiceRequired(session), false);
    assert.equal(await reconcileModel(session), undefined);
    requireModelChoice(session);
    assert.equal(modelChoiceRequired(session), true);
  }
});

test("the SDK can restore exact available IDs but cannot auto-pick candidates, and a failed creation releases the catalog", async () => {
  const session = sessionFor(expired);
  const runtime = session.modelRuntime;
  const otherRuntime = sessionFor(other).modelRuntime;
  const { getModel, getAvailableSnapshot } = runtime;
  await assert.rejects(withDefaultOnly(runtime, async () => {
    assert.equal(runtime.getModel(other.provider, other.id), other);
    assert.equal(runtime.getModel(sibling.provider, sibling.id), sibling);
    assert.equal(runtime.getModel(saved.provider, saved.id), undefined);
    assert.equal(runtime.getModel(expired.provider, expired.id), undefined);
    assert.deepEqual(runtime.getAvailableSnapshot(), []);
    assert.deepEqual(otherRuntime.getAvailableSnapshot(), [other, sibling]);
    throw new Error("creation failed");
  }), /creation failed/);
  assert.equal(runtime.getModel, getModel);
  assert.equal(runtime.getAvailableSnapshot, getAvailableSnapshot);
  assert.deepEqual(runtime.getAvailableSnapshot(), [other, sibling]);
});
