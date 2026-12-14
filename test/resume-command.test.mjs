import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionExitText } from "../dist/tui/resume-command.js";

function fixture(t, id = "demo") {
  const dir = mkdtempSync(join(tmpdir(), "paco-resume-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const manager = SessionManager.create(process.cwd(), dir, { id });
  const file = manager.getSessionFile();
  return { manager, dir, file };
}

function saved(t, id) {
  const item = fixture(t, id);
  item.manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  return item;
}

test("a reserved filename is not a saved session, and deleting the file removes the exit hint", (t) => {
  assert.equal(sessionExitText(SessionManager.inMemory(process.cwd())), "");
  const { manager, file } = fixture(t);
  assert.ok(file);
  assert.equal(sessionExitText(manager), "");
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  const memory = SessionManager.inMemory(process.cwd());
  memory.setSessionFile(file);
  assert.equal(sessionExitText(memory), "");
  assert.match(sessionExitText(manager), /^Session ID  demo\npaco --session-dir .* --session demo\n$/);
  rmSync(file);
  assert.equal(sessionExitText(manager), "");
});

test("an external session is opened by its quoted path, even with shell metacharacters and an untrusted ID", (t) => {
  const { dir } = fixture(t);
  const file = join(dir, "Sam's $HOME $(echo test).jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "from\u001b[2J\nfile", cwd: process.cwd(), timestamp: new Date().toISOString() }) + "\n");
  const manager = SessionManager.open(file, join(dir, "elsewhere"));
  const text = sessionExitText(manager);
  assert.equal(text.split("\n")[0], "Session ID  from file");
  assert.equal(text.includes("\u001b"), false);
  assert.doesNotMatch(text, /--session-dir/);
  const command = text.split("\n")[1];
  const args = execFileSync("/bin/sh", ["-c", `paco() { printf '%s\\n' "$@"; }\n${command}`], { encoding: "utf8" });
  assert.equal(args, `--session\n${file}\n`);
});

test("a file outside the search directory or saved from a different cwd must use its exact path", (t) => {
  const { file, dir } = saved(t, "other-file");
  const external = SessionManager.open(file, join(dir, "elsewhere"));
  assert.equal(sessionExitText(external), `Session ID  other-file\npaco --session ${file}\n`);
  const subfolder = SessionManager.create(dir, dir, { id: "subfolder" });
  subfolder.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
  assert.equal(sessionExitText(subfolder), `Session ID  subfolder\npaco --session ${subfolder.getSessionFile()}\n`);
});

test("a renamed session in the search directory can still be reopened by its exact file", (t) => {
  const { dir } = fixture(t);
  const file = join(dir, "archived.session");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "archived", cwd: process.cwd(), timestamp: new Date().toISOString() }) + "\n");
  const manager = SessionManager.open(file, dir);
  assert.equal(SessionManager.findById(process.cwd(), "archived", dir), undefined);
  assert.equal(sessionExitText(manager), `Session ID  archived\npaco --session ${file}\n`);
});

test("an ID ending in .jsonl would be interpreted as a file, so use the actual path", (t) => {
  const { manager, file } = saved(t, "work.jsonl");
  assert.equal(sessionExitText(manager), `Session ID  work.jsonl\npaco --session ${file}\n`);
});

test("a custom path with a line break cannot print a second command or an altered path", (t) => {
  const { dir } = fixture(t);
  const manager = SessionManager.create(process.cwd(), join(dir, "one\ntwo"), { id: "example" });
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  assert.equal(sessionExitText(manager), "Session ID  example\n");
});
