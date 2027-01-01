import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBashTool, createEditTool, createReadTool } from "@earendil-works/pi-coding-agent";
import { toolFeedback } from "../dist/extensions/tool-feedback.js";
import { REPEAT_NOTE } from "../dist/repeat-guard.js";

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "paco-feedback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function event(toolName, result, input = {}) {
  return { type: "tool_result", toolCallId: "a", isError: false, toolName, input, ...result };
}

test("Pi bash keeps the first error, tail, full log and failure status even beyond its structured limit", async t => {
  const dir = temporary(t);
  const result = await createBashTool(dir).execute("a", {
    command: "printf 'first error\\n'; awk 'BEGIN {for(i=0;i<120000;i++) print \"chunk \" i}'; printf 'last error\\n'; exit 7",
  });
  const path = result.details.fullOutputPath;
  t.after(() => rmSync(path, { force: true }));
  assert.equal(result.structuredContent.truncated, true);
  assert.doesNotMatch(result.content[0].text, /first error/);
  const patch = toolFeedback(event("bash", result));
  const text = patch.content[0].text;
  assert.ok(text.length < 12_500);
  assert.match(text, /^first error/);
  assert.ok(text.includes(path));
  assert.doesNotMatch(text, /chunk 60000/);
  assert.match(text, /last error\s+Command exited with code 7$/);
  assert.equal(patch.structuredContent, result.structuredContent);
  assert.equal(({ ...result, ...patch }).isError, true);
  assert.match(readFileSync(path, "utf8"), /chunk 60000/);
});

test("medium bash output gets a private original log, with Unicode and repeat notes intact", async t => {
  const result = await createBashTool(temporary(t)).execute("a", { command: "printf 'a'; printf '🧭%.0s' {1..9500}; printf 'tail'" });
  result.content[0].text += "\n" + REPEAT_NOTE;
  const patch = toolFeedback(event("bash", result));
  const text = patch.content[0].text;
  const path = text.match(/Full output: (.*) \(grep or sed\)/)?.[1];
  assert.ok(path);
  t.after(() => rmSync(path, { force: true }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8"), result.structuredContent.output);
  assert.ok(text.isWellFormed());
  assert.ok(text.startsWith("a🧭"));
  assert.ok(text.endsWith("tail\n" + REPEAT_NOTE));
  assert.equal(patch.structuredContent, result.structuredContent);
});

test("bash collapses CR progress only, preserves CRLF lines and leaves unknown or managed results alone", async t => {
  const result = await createBashTool(temporary(t)).execute("a", { command: "printf 'init\\r\\n10%%\\r40%%\\r100%%\\r\\rend\\nA\\rB\\r'" });
  const raw = event("bash", result);
  assert.equal(toolFeedback(raw).content[0].text, "init\nend\nB");
  assert.equal(toolFeedback({ ...raw, details: { dispatch: {} } }), undefined);
  assert.equal(toolFeedback({ ...raw, details: { fullOutputError: "disk full" } }), undefined);
  assert.equal(toolFeedback({ ...raw, content: [{ type: "text", text: "redacted" }] }), undefined);
  assert.equal(toolFeedback({ ...raw, structuredContent: undefined }), undefined);
  const output = "first\r\n20%\r90%\r100%\r\nlast";
  assert.equal(toolFeedback({ ...raw, content: [{ type: "text", text: output }],
    structuredContent: { output, exit_code: 0 } }).content[0].text, "first\n100%\nlast");
});

test("Pi edit returns numbered changes and neighbors, keeping the complete diff for the TUI", async t => {
  const dir = temporary(t);
  writeFileSync(join(dir, "example"), "alpha\nbeta\ngamma\n");
  const input = { path: "example", edits: [{ oldText: "beta", newText: "changed" }] };
  const result = await createEditTool(dir).execute("a", input);
  const raw = event("edit", result, input);
  const patch = toolFeedback(raw);
  assert.ok(patch.content[0].text.startsWith(result.content[0].text));
  assert.match(patch.content[0].text, /1 alpha\n\+\s*2 changed\n\s*3 gamma/);
  assert.doesNotMatch(patch.content[0].text, /beta/);
  assert.match(({ ...raw, ...patch }).details.diff, /-\s*2 beta/);
  assert.equal(toolFeedback({ ...raw, isError: true }), undefined);
  const deletion = toolFeedback({ ...raw, details: { diff: "-2 deleted" } });
  assert.match(deletion.content[0].text, /-2 deleted$/);
  const large = toolFeedback({ ...raw, details: { diff: "+1 " + "长".repeat(2_000) } });
  assert.equal(large.content[0].text.length, result.content[0].text.length + 801);
  assert.ok(large.content[0].text.endsWith("…"));
  const neighbor = toolFeedback({ ...raw, details: { diff: " 1 " + "n".repeat(2_000) + "\n+2 change" } });
  assert.match(neighbor.content[0].text, /\n\+2 change$/);
});

test("Pi names image files once and Paco preserves the native receipt and image data", async t => {
  const dir = temporary(t);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const input = { path: "ui $&.png" };
  writeFileSync(join(dir, input.path), png);
  const result = await createReadTool(dir).execute("a", input);
  const note = "Read image file ui $&.png [image/png]";
  assert.equal(result.content[0].text, note);
  assert.equal(result.structuredContent.note, note);
  assert.equal(result.content[1].type, "image");
  assert.equal(result.content[1].data, png.toString("base64"));
  result.content[0].text += "\nimage note";
  const raw = event("read", result, input);
  const before = structuredClone(raw);
  assert.equal(toolFeedback(raw), undefined);
  assert.deepEqual(raw, before);
  assert.equal(toolFeedback({ ...raw, content: result.content.slice(0, 1) }), undefined);
});
