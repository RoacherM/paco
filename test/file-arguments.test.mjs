// @file arguments: src/file-arguments.ts mirrors Pi's own
// processFileArguments/buildInitialMessage (dist/cli/file-processor.js,
// dist/cli/initial-message.js -- neither exported), used by print and JSON.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PacoArgumentError } from "../dist/errors.js";
import { buildPrintMessages, processFileArguments } from "../dist/file-arguments.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "paco-file-args-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test("a text file is inlined verbatim in a <file> block", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "note.txt"), "hello from disk");
  const { text, imagePaths } = await processFileArguments(["note.txt"], dir);
  assert.match(text, /<file name="[^"]*note\.txt">\nhello from disk\n<\/file>/);
  assert.deepEqual(imagePaths, []);
});

test("an image file is noted by path, not inlined as text content", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "pic.png"), ONE_PIXEL_PNG);
  const { text, imagePaths } = await processFileArguments(["pic.png"], dir);
  assert.equal(imagePaths.length, 1);
  assert.match(imagePaths[0], /pic\.png$/);
  // Pi's own text for an attached image (cli/file-processor.js): an empty element.
  assert.match(text, /^<file name="[^"]*pic\.png"><\/file>\n$/);
  assert.doesNotMatch(text, new RegExp(ONE_PIXEL_PNG.toString("base64").slice(0, 10)));
});

test("an empty file is skipped, matching Pi", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "empty.txt"), "");
  const { text, imagePaths } = await processFileArguments(["empty.txt"], dir);
  assert.equal(text, "");
  assert.deepEqual(imagePaths, []);
});

test("a missing file throws PacoArgumentError instead of exiting the process", async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    () => processFileArguments(["nope.txt"], dir),
    (error) => error instanceof PacoArgumentError && /File not found/.test(error.message),
  );
});

test("~ and relative paths both resolve", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "sub.txt"), "nested");
  const { text } = await processFileArguments(["./sub.txt"], dir);
  assert.match(text, /nested/);

  // `~/` expands against os.homedir(), which follows $HOME: point it at a temp dir (never the real
  // home) and resolve from a different cwd, so only the expansion can find the file.
  const home = tempDir(t);
  const savedHome = process.env.HOME;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });
  process.env.HOME = home;
  assert.equal(homedir(), home);
  writeFileSync(join(home, "in-home.txt"), "from home");
  const fromHome = await processFileArguments(["~/in-home.txt"], dir);
  assert.match(fromHome.text, /<file name="[^"]*in-home\.txt">\nfrom home\n<\/file>/);
});

test("buildPrintMessages prepends stdin and @file text to only the first message", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "a.txt"), "FILE-A");
  const { initialMessage, initialImages, messages } = await buildPrintMessages(["a.txt"], ["first", "second"], dir, "stdin");
  assert.match(initialMessage, /^stdin<file .*FILE-A.*first$/s);
  assert.deepEqual(messages, ["second"]);
  assert.equal(initialImages, undefined);
});

test("a lone @file with no other message still becomes a usable prompt", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "solo.txt"), "SOLO-CONTENT");
  const { initialMessage, messages } = await buildPrintMessages(["solo.txt"], [], dir);
  assert.deepEqual(messages, []);
  assert.match(initialMessage, /SOLO-CONTENT/);
});

test("no @file arguments leaves messages untouched", async (t) => {
  const dir = tempDir(t);
  assert.deepEqual(await buildPrintMessages([], ["plain"], dir), { initialMessage: "plain", messages: [] });
  assert.deepEqual(await buildPrintMessages([], [], dir), { messages: [] });
});

test("an @image argument is attached as image data, paired with the first message", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "pic.png"), ONE_PIXEL_PNG);
  const { initialMessage, initialImages: images, messages } = await buildPrintMessages(["pic.png"], ["describe this"], dir);
  assert.deepEqual(messages, []);
  assert.match(initialMessage, /describe this$/);
  assert.equal(images.length, 1);
  assert.equal(images[0].type, "image");
  assert.equal(images[0].mimeType, "image/png");
  assert.equal(images[0].data, ONE_PIXEL_PNG.toString("base64"));
});
