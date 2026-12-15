// Syntax colours for the first line of a bash command in the transcript: command names, keywords,
// flags, arguments, quoted strings, variables, assignments, operators and comments. Display only:
// the tokens always concatenate back to the exact input, so wrapping and truncation see the same
// visible cells as before.
import type { Theme } from "@earendil-works/pi-coding-agent";

export type BashRole = "command" | "keyword" | "flag" | "arg" | "string" | "variable" | "assign" | "operator" | "comment";
export interface BashToken { role: BashRole | "space"; text: string }

const ROLE_COLOR = {
  command: "customMessageLabel",
  keyword: "accent",
  flag: "muted",
  arg: "toolOutput",
  string: "warning",
  variable: "mdLink",
  assign: "toolOutput",
  operator: "dim",
  comment: "dim",
} as const;

/** Paint one line of a bash command with the theme's palette. Spaces stay untouched. */
export function highlightBashCommand(line: string, theme: Pick<Theme, "fg">): string {
  return tokenizeBashCommand(line)
    .map((token) => token.role === "space" ? token.text : theme.fg(ROLE_COLOR[token.role], token.text))
    .join("");
}

type LexType = "space" | "operator" | "string" | "variable" | "word" | "comment";
interface LexToken { type: LexType; text: string }

const KEYWORDS = new Set(["for", "in", "do", "done", "if", "then", "elif", "else", "fi", "while", "until", "case", "esac", "function", "select", "!", "{", "}"]);
const WRAPPERS = new Set(["sudo", "env", "xargs", "nohup", "time", "command", "exec", "nice", "timeout"]);
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-p", "-U", "-r", "-t", "-D", "-R", "-h"]),
  env: new Set(["-u", "-C", "-S"]),
  xargs: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]),
  nice: new Set(["-n"]),
  timeout: new Set(["-s", "-k"]),
};
const OPERATORS = /^(?:\d*>>|\d*>&\d*-?|\d*<&|\d*<<<|\d*<<|\d*<>|\d*<|\d*>|&&|\|\||\|&|;;|\||;|&>>|&>|&|\(|\))/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FLAG = /^--?[A-Za-z0-9]/;
const DURATION = /^[0-9.]+[smhd]?$/;

function skipSingle(line: string, start: number): number {
  const end = line.indexOf("'", start + 1);
  return end < 0 ? line.length : end + 1;
}

function skipBacktick(line: string, start: number): number {
  for (let i = start + 1; i < line.length; i++) {
    if (line[i] === "\\") { i++; continue; }
    if (line[i] === "`") return i + 1;
  }
  return line.length;
}

/** Scans a double-quoted string, jumping over nested `$(...)`, `${...}` and backticks so an inner
 * quote never ends the outer string. Returns the index just past the closing quote (or the line). */
function skipDouble(line: string, start: number): number {
  let i = start + 1;
  while (i < line.length) {
    const c = line[i]!;
    if (c === "\\") { i += 2; continue; }
    if (c === '"') return i + 1;
    if (c === "`") { i = skipBacktick(line, i); continue; }
    if (c === "$" && line[i + 1] === "(") { i = readBalanced(line, i + 1, "(", ")"); continue; }
    if (c === "$" && line[i + 1] === "{") { i = readBalanced(line, i + 1, "{", "}"); continue; }
    i++;
  }
  return line.length;
}

/** End of a balanced `(...)`/`{...}` group starting at `openIndex`, skipping nested quotes and
 * substitutions; an unclosed group runs to the end of the line. */
function readBalanced(line: string, openIndex: number, open: "(" | "{", close: ")" | "}"): number {
  let depth = 0;
  let i = openIndex;
  while (i < line.length) {
    const c = line[i]!;
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { i = skipSingle(line, i); continue; }
    if (c === '"') { i = skipDouble(line, i); continue; }
    if (c === "`") { i = skipBacktick(line, i); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return line.length;
}

function variableEnd(line: string, start: number): number | undefined {
  if (line[start + 1] === "(") return readBalanced(line, start + 1, "(", ")");
  if (line[start + 1] === "{") return readBalanced(line, start + 1, "{", "}");
  const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9?@*$!#-])/.exec(line.slice(start));
  return match === null ? undefined : start + match[0].length;
}

function wordEnd(line: string, start: number): number {
  let i = start;
  while (i < line.length) {
    const c = line[i]!;
    if (/[\s|&;()<>'"`]/.test(c)) break;
    if (c === "$" && variableEnd(line, i) !== undefined) break;
    i += c === "\\" ? 2 : 1;
  }
  return i;
}

/** Read one non-empty token, preserving whitespace and any incomplete shell input. */
function nextToken(line: string, start: number): LexToken {
  const c = line[start]!;
  if (c === "#") return { type: "comment", text: line.slice(start) };
  if (c === "'") return { type: "string", text: line.slice(start, skipSingle(line, start)) };
  if (c === '"') return { type: "string", text: line.slice(start, skipDouble(line, start)) };
  if (c === "`") return { type: "variable", text: line.slice(start, skipBacktick(line, start)) };
  if (c === "$") {
    const end = variableEnd(line, start);
    if (end !== undefined) return { type: "variable", text: line.slice(start, end) };
  }
  const rest = line.slice(start);
  const space = /^\s+/.exec(rest);
  if (space) return { type: "space", text: space[0] };
  const op = OPERATORS.exec(rest);
  if (op) return { type: "operator", text: op[0] };
  return { type: "word", text: line.slice(start, wordEnd(line, start)) };
}

/** A redirection that consumes a following word (a file, heredoc delimiter or here-string) rather
 * than a file-descriptor duplication such as `2>&1`. */
function takesTarget(op: string): boolean {
  if (/^\d*>&(?:\d+|-)$/.test(op) || /^\d*<&(?:\d+|-)$/.test(op)) return false;
  return /[<>]/.test(op);
}

/** Track where a command may start. For example, `in` is a keyword in a loop header but an
 * argument in `echo in`, and `sudo -u root` still expects a command. */
class CommandContext {
  private atCommand = true;
  private wrapper: string | undefined;
  private wrapperValue = false;
  private redirectTarget = false;
  private flagsEnded = false;
  private header: "name" | "in" | undefined;
  private pendingAssign = false;

  role({ type, text }: LexToken): BashToken["role"] {
    if (type === "space") {
      this.pendingAssign = false;
      return type;
    }
    if (type === "comment") return type;
    if (type === "operator") return this.operator(text);
    const value = type === "word" ? "arg" : type;
    if (this.redirectTarget || this.pendingAssign) {
      this.redirectTarget = this.pendingAssign = false;
      return value;
    }
    if (type === "word" && (this.atCommand || this.wrapper) && ASSIGNMENT.test(text)) {
      this.pendingAssign = text.indexOf("=") === text.length - 1;
      return "assign";
    }
    if (this.wrapper) return this.wrapped(this.wrapper, text, value);
    if (type === "word") return this.word(text);
    this.atCommand = false;
    return type;
  }

  private operator(op: string): BashRole {
    this.pendingAssign = false;
    if (takesTarget(op)) this.redirectTarget = true;
    else if (["|", "||", "&&", ";", ";;", "&", "(", ")"].includes(op)) {
      this.redirectTarget = this.wrapperValue = this.flagsEnded = false;
      this.wrapper = this.header = undefined;
      this.atCommand = op !== ")";
    }
    return "operator";
  }

  private flag(text: string): boolean {
    if (this.flagsEnded) return false;
    if (text !== "--") return FLAG.test(text);
    this.flagsEnded = true;
    return true;
  }

  private command(text: string): BashRole {
    this.wrapper = WRAPPERS.has(text) ? text : undefined;
    this.atCommand = this.flagsEnded = false;
    return "command";
  }

  private wrapped(wrapper: string, text: string, value: "arg" | "string" | "variable"): BashRole {
    if (this.wrapperValue) {
      this.wrapperValue = false;
      return value;
    }
    if (value === "arg" && this.flag(text)) {
      this.wrapperValue = WRAPPER_VALUE_FLAGS[wrapper]?.has(text) === true;
      return "flag";
    }
    if (wrapper === "timeout" && DURATION.test(text)) return "arg";
    return this.command(text);
  }

  private word(text: string): BashRole {
    if (this.atCommand) {
      if (!KEYWORDS.has(text)) return this.command(text);
      if (text === "for" || text === "select") this.header = "name";
      if (text === "case") this.header = "in";
      this.atCommand = ["if", "while", "until", "elif", "then", "do", "else", "{", "!"].includes(text);
      return "keyword";
    }
    if (this.header === "name") {
      this.header = "in";
      return "variable";
    }
    if (this.header === "in" && text === "in") {
      this.header = undefined;
      return "keyword";
    }
    return this.flag(text) ? "flag" : "arg";
  }
}

export function tokenizeBashCommand(line: string): BashToken[] {
  const context = new CommandContext();
  const out: BashToken[] = [];
  for (let i = 0; i < line.length;) {
    const token = nextToken(line, i);
    out.push({ role: context.role(token), text: token.text });
    i += token.text.length;
  }
  return out;
}
