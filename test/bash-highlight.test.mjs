// Colours inside a bash call's first line: system commands, flags, arguments, strings, variables,
// keywords and operators. The tokens must always reassemble into the exact input so widths and
// truncation see the same cells as before.
import assert from "node:assert/strict";
import test from "node:test";

import { highlightBashCommand, tokenizeBashCommand } from "../dist/extensions/dispatch/bash-highlight.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";

const theme = createPacoTheme("dark");
const { stripTerminalSequences, visibleWidth } = piTui;

function roles(line) {
  return tokenizeBashCommand(line).filter(token => token.role !== "space").map(({ role, text }) => [role, text]);
}

test("system commands stand out from their flags and arguments in a chain", () => {
  assert.deepEqual(roles('ls -la && rg -n "BlenderListFiles|McpConnectionFailed" --hidden -g \'!node_modules\' -l | head -50'), [
    ["command", "ls"], ["flag", "-la"], ["operator", "&&"],
    ["command", "rg"], ["flag", "-n"], ["string", '"BlenderListFiles|McpConnectionFailed"'],
    ["flag", "--hidden"], ["flag", "-g"], ["string", "'!node_modules'"], ["flag", "-l"],
    ["operator", "|"], ["command", "head"], ["flag", "-50"],
  ]);
  assert.deepEqual(roles("cat ~/.agents/MEMORY.md 2>/dev/null | head -120"), [
    ["command", "cat"], ["arg", "~/.agents/MEMORY.md"], ["operator", "2>"], ["arg", "/dev/null"],
    ["operator", "|"], ["command", "head"], ["flag", "-120"],
  ]);
  assert.deepEqual(roles("cat AGENTS.md; echo ---; find src tests -type f | head -80; wc -l src/*.py"), [
    ["command", "cat"], ["arg", "AGENTS.md"], ["operator", ";"], ["command", "echo"], ["arg", "---"], ["operator", ";"],
    ["command", "find"], ["arg", "src"], ["arg", "tests"], ["flag", "-type"], ["arg", "f"], ["operator", "|"],
    ["command", "head"], ["flag", "-80"], ["operator", ";"], ["command", "wc"], ["flag", "-l"], ["arg", "src/*.py"],
  ]);
});

test("wrappers hand the command position to the word they wrap", () => {
  assert.deepEqual(roles("env A=b rg x"), [["command", "env"], ["assign", "A=b"], ["command", "rg"], ["arg", "x"]]);
  assert.deepEqual(roles('xargs -I "{}" rg foo'), [["command", "xargs"], ["flag", "-I"], ["string", '"{}"'], ["command", "rg"], ["arg", "foo"]]);
  assert.deepEqual(roles("timeout 10 sudo -u root grep -rn foo /etc 2>/dev/null | head"), [
    ["command", "timeout"], ["arg", "10"], ["command", "sudo"], ["flag", "-u"], ["arg", "root"],
    ["command", "grep"], ["flag", "-rn"], ["arg", "foo"], ["arg", "/etc"],
    ["operator", "2>"], ["arg", "/dev/null"], ["operator", "|"], ["command", "head"],
  ]);
});

test("keywords are only recognised at command positions", () => {
  assert.deepEqual(roles("echo in then ls"), [["command", "echo"], ["arg", "in"], ["arg", "then"], ["arg", "ls"]]);
  assert.deepEqual(roles('for u in a b; do echo "== $u"; curl -sS -m 6 -w \'\\nHTTP\\n\' "$u" 2>&1 | head -5; done; echo ---'), [
    ["keyword", "for"], ["variable", "u"], ["keyword", "in"], ["arg", "a"], ["arg", "b"], ["operator", ";"],
    ["keyword", "do"], ["command", "echo"], ["string", '"== $u"'], ["operator", ";"],
    ["command", "curl"], ["flag", "-sS"], ["flag", "-m"], ["arg", "6"], ["flag", "-w"], ["string", "'\\nHTTP\\n'"], ["string", '"$u"'],
    ["operator", "2>&1"], ["operator", "|"], ["command", "head"], ["flag", "-5"], ["operator", ";"],
    ["keyword", "done"], ["operator", ";"], ["command", "echo"], ["arg", "---"],
  ]);
});

test("fd duplications do not consume the next word and file redirects do", () => {
  assert.deepEqual(roles("2>&1 rg hi"), [["operator", "2>&1"], ["command", "rg"], ["arg", "hi"]]);
  assert.deepEqual(roles("cat x 2>&1 rg hi"), [["command", "cat"], ["arg", "x"], ["operator", "2>&1"], ["arg", "rg"], ["arg", "hi"]]);
  assert.deepEqual(roles("cat > out.txt"), [["command", "cat"], ["operator", ">"], ["arg", "out.txt"]]);
  assert.deepEqual(roles("cmd &> log.txt --flag"), [["command", "cmd"], ["operator", "&>"], ["arg", "log.txt"], ["flag", "--flag"]]);
});

test("quotes, substitutions and unclosed input never lose or mis-split text", () => {
  assert.deepEqual(roles('echo "$(printf "%s" x)"'), [["command", "echo"], ["string", '"$(printf "%s" x)"']]);
  assert.deepEqual(roles("echo 'a b'"), [["command", "echo"], ["string", "'a b'"]]);
  assert.deepEqual(roles('echo "abc'), [["command", "echo"], ["string", '"abc']]);
  assert.deepEqual(roles("echo $(date"), [["command", "echo"], ["variable", "$(date"]]);
  assert.deepEqual(roles("A=$(pwd) cmd"), [["assign", "A="], ["variable", "$(pwd)"], ["command", "cmd"]]);
  assert.deepEqual(roles("A=b cmd"), [["assign", "A=b"], ["command", "cmd"]]);
});

test("nested substitutions end before the next argument, including when quotes are incomplete", () => {
  const expanded = '"${name:-"a b"}"';
  assert.deepEqual(roles(`echo ${expanded} \${dir:-./out} next`), [
    ["command", "echo"], ["string", expanded], ["variable", "${dir:-./out}"], ["arg", "next"],
  ]);
  assert.deepEqual(roles('echo "$(echo "$(pwd)")" end'), [["command", "echo"], ["string", '"$(echo "$(pwd)")"'], ["arg", "end"]]);
  assert.deepEqual(roles("echo `open string"), [["command", "echo"], ["variable", "`open string"]]);
  assert.deepEqual(roles("echo 'open string"), [["command", "echo"], ["string", "'open string"]]);
  assert.deepEqual(roles("echo `a\\`b` next"), [["command", "echo"], ["variable", "`a\\`b`"], ["arg", "next"]]);
});

test("flags stop at -- and compound flags keep their quoted value", () => {
  assert.deepEqual(roles("grep -- -n file"), [["command", "grep"], ["flag", "--"], ["arg", "-n"], ["arg", "file"]]);
  assert.deepEqual(roles('cmd --foo="bar"'), [["command", "cmd"], ["flag", "--foo="], ["string", '"bar"']]);
  assert.deepEqual(roles("git log --oneline -15"), [["command", "git"], ["arg", "log"], ["flag", "--oneline"], ["flag", "-15"]]);
  assert.deepEqual(roles("echo hi # note"), [["command", "echo"], ["arg", "hi"], ["comment", "# note"]]);
  assert.deepEqual(roles("echo a#b"), [["command", "echo"], ["arg", "a#b"]]);
});

test("redirects, wrappers and loop headers keep their own argument boundaries", () => {
  assert.deepEqual(roles('> "$log" env APP=dev sudo -u "$user" -- run -v | echo -- -v'), [
    ["operator", ">"], ["string", '"$log"'], ["command", "env"], ["assign", "APP=dev"],
    ["command", "sudo"], ["flag", "-u"], ["string", '"$user"'], ["flag", "--"],
    ["command", "run"], ["flag", "-v"], ["operator", "|"], ["command", "echo"], ["flag", "--"], ["arg", "-v"],
  ]);
  assert.deepEqual(roles("select name in a b; do echo $name; done"), [
    ["keyword", "select"], ["variable", "name"], ["keyword", "in"], ["arg", "a"], ["arg", "b"], ["operator", ";"],
    ["keyword", "do"], ["command", "echo"], ["variable", "$name"], ["operator", ";"], ["keyword", "done"],
  ]);
  assert.deepEqual(roles('case "$x" in'), [["keyword", "case"], ["string", '"$x"'], ["keyword", "in"]]);
  assert.deepEqual(roles("true&&command -v git"), [
    ["command", "true"], ["operator", "&&"], ["command", "command"], ["flag", "-v"], ["command", "git"],
  ]);
  assert.deepEqual(roles("X= echo `date` foo\\ bar $"), [
    ["assign", "X="], ["command", "echo"], ["variable", "`date`"], ["arg", "foo\\ bar"], ["arg", "$"],
  ]);
});

test("tokenizing and highlighting preserve every character and visible width", () => {
  const lines = [
    'ls -la && rg -n "BlenderListFiles|McpConnectionFailed" --hidden -g \'!node_modules\' -l | head -50',
    'for u in a b; do echo "== $u"; curl -sS -m 6 -w \'\\nHTTP %{http_code}\\n\' "$u" 2>&1 | head -5; done',
    "echo 你好 🚀 | wc -c",
    'echo "unclosed $(sub',
    "sudo -u root env A=$(pwd) grep -- -n 'ü' 2>&1",
  ];
  for (const line of lines) {
    assert.equal(tokenizeBashCommand(line).map(token => token.text).join(""), line, line);
    const painted = highlightBashCommand(line, theme);
    assert.equal(stripTerminalSequences(painted), line, line);
    assert.equal(visibleWidth(painted), visibleWidth(line), line);
  }
});

test("roles map to distinct theme tokens in both appearances", () => {
  for (const appearance of ["dark", "light"]) {
    const palette = createPacoTheme(appearance);
    const line = 'A=1 ls -la --hidden foo "str" $var | head # note';
    const painted = highlightBashCommand(line, palette);
    assert.ok(painted.includes(palette.fg("toolOutput", "A=1")), "assign uses the tool-output tone");
    assert.ok(painted.includes(palette.fg("customMessageLabel", "ls")), "command");
    assert.ok(painted.includes(palette.fg("muted", "-la")), "flag");
    assert.ok(painted.includes(palette.fg("toolOutput", "foo")), "arg");
    assert.ok(painted.includes(palette.fg("warning", '"str"')), "string");
    assert.ok(painted.includes(palette.fg("mdLink", "$var")), "variable");
    assert.ok(painted.includes(palette.fg("dim", "|")), "operator");
    assert.ok(painted.includes(palette.fg("customMessageLabel", "head")), "command after pipe");
    assert.ok(painted.includes(palette.fg("dim", "# note")), "comment");
    const loop = highlightBashCommand("for i in a; do echo $i; done", palette);
    assert.ok(loop.includes(palette.fg("accent", "for")) && loop.includes(palette.fg("accent", "done")), "keywords use the accent tone");
  }
});
