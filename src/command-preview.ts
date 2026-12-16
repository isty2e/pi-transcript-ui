import { visibleWidth } from "@earendil-works/pi-tui";
import { captionJoinExtra, captionText, truncateAttached, truncateCaption, type CaptionPlacement } from "./caption-text.ts";

export type CommandPreviewMode = "compact" | "raw";
export const COMMAND_SOURCE_LIMIT = 16384;

interface PreviewSpan { start: number; end: number; origin: number | "marker"; separator?: true }
export interface CommandPreviewPlan {
  readonly text: string;
  readonly spans: readonly Readonly<PreviewSpan>[] | undefined;
}

type Operator = "|" | "&&" | "||" | ";";
type SourceSeparator = {
  operator: Operator; start: number; wholeToken: boolean;
  spacedBefore: boolean; spacedAfter: boolean;
};
type Before = { operator: "\n" } | SourceSeparator | undefined;
interface Word extends CommandPreviewPlan { readonly substitutions: number; readonly abbreviated: boolean }
type Stage = { kind: "command"; before: Before; words: Word[] }
  | { kind: "block"; before: Before; head: CommandPreviewPlan }
  | { kind: "tail"; before: Before; head: string | undefined };
const reserved = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "time", "coproc", "!", "[[", "]]"]);
const opaqueHeadsByShell = {
  bash: reserved,
  zsh: new Set([...reserved, "repeat", "foreach", "end", "always", "nocorrect", "noglob", "-"]),
};
const subcommands = new Set(["git", "npm", "pnpm", "yarn", "bun", "uv", "pip", "cargo", "go", "docker", "kubectl", "kata"]);

// Keep these commands in the sequence, but do not reserve their arguments ahead of names.
const contextHeads = new Set(["cd", "pushd", "popd", "source", ".", "trap", "unset", "export", "setopt", "unsetopt", "umask"]);

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
const opaqueHead = /^([A-Za-z_][A-Za-z0-9_.-]*)(?=[ \t\n]|$)/;
const boundedOpaqueHead = /^([A-Za-z_][A-Za-z0-9_.-]*)(?=[ \t\n])/;
const MAX_STAGES = 64, MAX_WORDS = 256, MAX_NESTING = 8;
const canScan = (source: string) => source.length <= COMMAND_SOURCE_LIMIT && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(source);
const plain = (text: string): CommandPreviewPlan => ({ text, spans: undefined });

function appendSpan(spans: PreviewSpan[], start: number, end: number, origin: number | "marker", separator = false): void {
  if (start === end) return;
  const last = spans.at(-1);
  if (separator) spans.push({ start, end, origin, separator: true });
  else if (last && !last.separator && last.end === start && (origin === "marker" ? last.origin === "marker"
    : typeof last.origin === "number" && last.origin + last.end - last.start === origin)) last.end = end;
  else spans.push({ start, end, origin });
}

function literal(text: string, tracing: boolean, origin?: number | "marker"): CommandPreviewPlan {
  return { text, spans: tracing ? origin === undefined || !text ? [] : [{ start: 0, end: text.length, origin }] : undefined };
}

function concat(...values: CommandPreviewPlan[]): CommandPreviewPlan {
  const spans: PreviewSpan[] | undefined = values.every(value => value.spans !== undefined) ? [] : undefined;
  let text = "";
  for (const value of values) {
    if (spans) for (const span of value.spans!) {
      appendSpan(spans, text.length + span.start, text.length + span.end, span.origin, span.separator);
    }
    text += value.text;
  }
  return { text, spans };
}

function slice(value: CommandPreviewPlan, start: number, end = value.text.length): CommandPreviewPlan {
  const spans = value.spans?.flatMap(span => {
    const left = Math.max(start, span.start), right = Math.min(end, span.end);
    return left < right ? [{ ...span, start: left - start, end: right - start,
      origin: typeof span.origin === "number" ? span.origin + left - span.start : span.origin }] : [];
  });
  return { text: value.text.slice(start, end), spans };
}

function afterContinuations(source: string, start: number): number {
  let index = start;
  while (source[index] === "\\" && source[index + 1] === "\n") index += 2;
  return index;
}

function unsupportedDollarForm(next: string | undefined, quoted: boolean): boolean {
  return next === "[" || !quoted && (next === "'" || next === '"');
}

/** Named parameters and literal defaults; other expansion grammars stay opaque. */
function parameterEnd(source: string, start: number): number | undefined {
  let i = start + 2;
  if (!/[A-Za-z_]/.test(source[i] ?? "")) return undefined;
  while (/[A-Za-z0-9_]/.test(source[i] ?? "")) i++;
  if (source[i] === "}") return i;
  if (source[i] === ":") i++;
  if (!/[-=+?]/.test(source[i] ?? "")) return undefined;

  for (i++; i < source.length; i++) {
    if (source[i] === "}") return i;
    if (/[$"'`\\\n{}()[\]<>]/.test(source[i]!)) return undefined;
  }
  return undefined;
}

/** Find only simple substitution boundaries; contents never become outer command stages. */
function substitutionEnd(source: string, start: number, opaqueHeads: ReadonlySet<string>, depth = 1): number | undefined {
  if (depth > MAX_NESTING) return undefined;
  let quote: "'" | '"' | undefined, word = "";
  let commandHead = true;
  // Preserve Bash preview parity while distinguishing dialect-only words from arguments.
  const refused = () => reserved.has(word) || (commandHead && opaqueHeads.has(word));

  for (let i = start + 2; i < source.length; i++) {
    const char = source[i]!;
    if (char === "\n") return undefined;
    if (char === "\\" && quote !== "'") {
      if (i + 1 === source.length || source[i + 1] === "\n") return undefined;
      word += source.slice(i, i + 2); i++; continue;
    }
    if (quote === "'") { word += char; if (char === quote) quote = undefined; continue; }
    if (char === "`") return undefined;
    if (char === "$" && source[i + 1] === "(") {
      const end = substitutionEnd(source, i, opaqueHeads, depth + 1);
      if (end === undefined) return undefined;
      word += source.slice(i, end + 1); i = end; continue;
    }
    if (char === "$" && source[i + 1] === "{") {
      const end = parameterEnd(source, i);
      if (end === undefined) return undefined;
      word += source.slice(i, end + 1); i = end; continue;
    }
    if (char === "$" && unsupportedDollarForm(source[i + 1], quote !== undefined)) return undefined;
    if (quote) { word += char; if (char === quote) quote = undefined; continue; }
    if (char === "'" || char === '"') { quote = char; word += char; continue; }
    if ("(<>{}#".includes(char)) return undefined;
    if (char === ")") return refused() ? undefined : i;
    if (/[ \t|&;]/.test(char)) {
      if (refused()) return undefined;
      if (word && !assignment.test(word)) commandHead = false;
      if ("|&;".includes(char)) commandHead = true;
      word = "";
    } else word += char;
  }
  return undefined;
}

interface Heredoc { delimiter: string; quoted: boolean; stripTabs: boolean }

function heredocAt(source: string, start: number): { document: Heredoc; end: number } | undefined {
  let i = start + 2;
  const stripTabs = source[i] === "-";
  if (stripTabs) i++;
  while (source[i] === " " || source[i] === "\t") i++;

  const quote = source[i] === "'" || source[i] === '"' ? source[i] : undefined;
  if (quote) i++;
  const wordStart = i;
  while (i < source.length && /[A-Za-z0-9_.+-]/.test(source[i]!)) i++;
  const delimiter = source.slice(wordStart, i);
  if (!delimiter) return undefined;
  if (quote) {
    if (source[i] !== quote) return undefined;
    i++;
  }
  if (i < source.length && !/[ \t\n;&|<>()]/.test(source[i]!)) return undefined;

  return { document: { delimiter, quoted: quote !== undefined, stripTabs }, end: i };
}

function heredocEnd(source: string, start: number, document: Heredoc, shell: CompactShell, truncated: boolean): number | undefined {
  let line = "";
  let continued = false;
  for (let i = start; i < source.length;) {
    const newline = source.indexOf("\n", i);
    if (newline < 0 && truncated) return undefined;
    const end = newline < 0 ? source.length : newline;
    let part = source.slice(i, end);
    i = newline < 0 ? end : end + 1;

    // zsh strips indentation before joining, Bash afterwards. Even an empty prefix can be continued.
    if (document.stripTabs && shell === "zsh" && !continued) part = part.replace(/^\t+/, "");
    let backslashes = 0;
    if (!document.quoted && newline >= 0) {
      for (let j = part.length - 1; j >= 0 && part[j] === "\\"; j--) backslashes++;
    }
    continued = backslashes % 2 === 1;
    line += continued ? part.slice(0, -1) : part;
    if (continued) continue;

    if (document.stripTabs && shell === "bash") line = line.replace(/^\t+/, "");
    if (line === document.delimiter) return i;
    line = "";
  }
  return undefined;
}

type Clause = { section: "condition" | "then" | "else" | "test" | "body" | "brace"; hasList: boolean }
  | { section: "for"; phase: "name" | "named" | "linebreak" | "values" | "awaitDo"; count: number };

function openingClause(word: string): Clause | undefined {
  switch (word) {
    case "{": return {section: "brace", hasList: false};
    case "if": return {section: "condition", hasList: false};
    case "while": case "until": return {section: "test", hasList: false};
    case "for": return {section: "for", phase: "name", count: 0};
  }
}

function joinsOperands(edge: Before): boolean {
  return edge?.operator === "|" || edge?.operator === "&&" || edge?.operator === "||";
}

/** Bounded Bash/zsh preview with a known prefix and, at most, one unparsed remainder. */
function stages(source: string, shell: CompactShell, tracing: boolean, intact?: SourceSeparator[]): Stage[] | undefined {
  const command = source.slice(0, COMMAND_SOURCE_LIMIT);
  if (!canScan(command)) return undefined;
  const opaqueHeads = opaqueHeadsByShell[shell];
  const truncated = command.length < source.length;
  type Checkpoint = { count: number; before: Before; start: number };
  const clauses: Clause[] = [];
  const result: Stage[] = [];
  let words: Word[] = [], word = "", substitutions = 0, before: Before, start = 0;
  let abbreviated = false;
  let wordSpans: PreviewSpan[] | undefined = tracing ? [] : undefined;
  let quote: {delimiter: "'" | '"'; offset: number; opaque: boolean} | undefined;
  let executable: string | undefined;
  let pending: { documents: Heredoc[]; checkpoint: Checkpoint } | undefined;
  let block: { checkpoint: Checkpoint; head: CommandPreviewPlan } | undefined;
  let closedBlock = false, needsOperand = false;
  let wordBraces = 0;
  let redirectArgumentAt: number | undefined;
  let afterBlank = -1;
  const literalRun = /[\w./-]+/y;

  const checkpoint = (): Checkpoint => block?.checkpoint ?? {count: result.length, before, start};
  const append = (text: string, origin?: number | "marker") => {
    if (quote?.opaque) return;
    if (origin === "marker") abbreviated = true;
    if (wordSpans && origin !== undefined) appendSpan(wordSpans, word.length, word.length + text.length, origin);
    word += text;
  };
  const appendLiteral = (char: string, origin: number) => {
    // Tabs inside a word are projected as spaces, not as original source spans.
    if (char === "\t") append(" ");
    else append(char, origin);
  };
  const flush = (): boolean => {
    if (wordBraces) return false;
    if (!word) return true;
    const redirect = redirectArgumentAt !== undefined;
    if (redirectArgumentAt !== undefined) redirectArgumentAt = word.length > redirectArgumentAt ? undefined : 0;
    const token = {text: word, spans: wordSpans, substitutions, abbreviated};
    word = ""; substitutions = 0; abbreviated = false; wordSpans = tracing ? [] : undefined;
    if (closedBlock) return redirect;

    if (words.length === 0) {
      const clause = clauses.at(-1);
      // Even reserved words are data between "in" and the list terminator.
      if (clause?.section === "for") {
        if (++clause.count > MAX_WORDS) return false;
        if (clause.phase === "name") {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.text)) return false;
          clause.phase = "named";
        } else if (clause.phase === "values") return true;
        else if (token.text === "do") clauses[clauses.length - 1] = {section: "body", hasList: false};
        else if (token.text === "in" && clause.phase !== "awaitDo") clause.phase = "values";
        else return false;
        return true;
      }

      const opening = openingClause(token.text);
      if (opening) {
        if (clauses.length >= MAX_NESTING) return false;
        block ??= {checkpoint: checkpoint(), head: token};
        clauses.push(opening);
        needsOperand = false;
        return true;
      }
      if (/^(then|elif|else|fi|do|done|})$/.test(token.text)) {
        if (!clause?.hasList || needsOperand) return false;
        const section = clause.section;
        if (token.text === "then" && section === "condition") clause.section = "then";
        else if (token.text === "elif" && section === "then") clause.section = "condition";
        else if (token.text === "else" && section === "then") clause.section = "else";
        else if (token.text === "do" && section === "test") clause.section = "body";
        else if (token.text === "fi" && (section === "then" || section === "else") ||
          token.text === "done" && section === "body" || token.text === "}" && section === "brace") {
          clauses.pop();
          closedBlock = true;
        } else return false;
        clause.hasList = false;
        return true;
      }
    }
    words.push(token);
    if (!executable && !assignment.test(token.text)) executable = token.text;
    return words.length <= MAX_WORDS && !opaqueHeads.has(executable ?? "");
  };
  const finish = (next: Before): boolean => {
    if (redirectArgumentAt !== undefined) return false;
    const clause = clauses.at(-1);
    if (clause?.section === "for") {
      if (next?.operator !== ";" && next?.operator !== "\n") return false;
      if (clause.phase === "values" || clause.phase === "named" && next.operator === ";") clause.phase = "awaitDo";
      else if (next.operator === ";" || clause.phase === "name") return false;
      else if (clause.phase === "named") clause.phase = "linebreak";
      return true;
    }
    if (!words.length && !closedBlock) return next?.operator === "\n";
    if (clause) {
      if (next?.operator === ";" || next?.operator === "\n") clause.hasList = true;
    } else {
      if (result.length >= MAX_STAGES) return false;
      // An intact line also shows a final semicolon, which has no following stage.
      if (!pending && next && next.operator !== "\n" && next.wholeToken) intact?.push(next);
      result.push(block ? {kind: "block", before: block.checkpoint.before, head: block.head}
        : {kind: "command", before, words});
      block = undefined;
    }
    words = []; executable = undefined; closedBlock = false;
    before = next;
    needsOperand = joinsOperands(next);
    return true;
  };
  const tail = (): Stage[] | undefined => {
    const known = pending?.checkpoint ?? checkpoint();
    if (!known.count && !command.includes("\n")) return undefined;
    const remainder = command.slice(known.start).replace(/^[ \t]+/, "");
    const head = (truncated ? boundedOpaqueHead : opaqueHead).exec(remainder)?.[1];
    return [...result.slice(0, known.count), {kind: "tail", before: known.before, head}];
  };
  for (let i = 0; i < command.length; i++) {
    literalRun.lastIndex = i;
    if (literalRun.test(command)) {
      append(command.slice(i, literalRun.lastIndex), i);
      i = literalRun.lastIndex - 1;
      continue;
    }

    const char = command[i]!;
    if (char === "\\" && quote?.delimiter !== "'") {
      if (i + 1 === command.length) return tail();
      if (command[i + 1] === "\n") { i++; continue; }
      append(char, i);
      i++;
      appendLiteral(command[i]!, i);
      continue;
    }
    if (char === "\n") {
      if (quote) {
        if (!quote.opaque) {
          const prefix = slice({text: word, spans: wordSpans}, 0, quote.offset);
          word = prefix.text; wordSpans = prefix.spans && [...prefix.spans];
          append("…", "marker");
          quote.opaque = true;
        }
        continue;
      }
      if (!flush() || !finish({operator: "\n"})) return tail();
      if (pending) {
        let bodyStart = i + 1;
        for (const document of pending.documents) {
          const end = heredocEnd(command, bodyStart, document, shell, truncated);
          if (end === undefined) return tail();
          bodyStart = end;
        }
        i = bodyStart - 1;
        pending = undefined;
      }
      start = i + 1;
      continue;
    }
    if (quote?.delimiter === "'") { if (char === quote.delimiter) quote = undefined; appendLiteral(char, i); continue; }
    if (char === "`") return tail();
    if (char === "$" && command[i + 1] === "(") {
      const end = substitutionEnd(command, i, opaqueHeads);
      if (end === undefined) return tail();
      substitutions++;
      append("$(…)", "marker"); i = end; continue;
    }
    if (char === "$" && command[i + 1] === "{") {
      const end = parameterEnd(command, i);
      if (end === undefined) return tail();
      append("${…}", "marker"); i = end; continue;
    }
    if (char === "$") {
      const next = afterContinuations(command, i + 1), form = command[next];
      if (unsupportedDollarForm(form, quote !== undefined) ||
          next !== i + 1 && (form === "(" || form === "{")) return tail();
    }
    if (quote) { if (char === quote.delimiter) quote = undefined; appendLiteral(char, i); continue; }
    if (char === "'" || char === '"') {
      append(char, i);
      quote = {delimiter: char, offset: word.length, opaque: false};
      continue;
    }
    if (char === "#" && (!word || word.length === redirectArgumentAt)) {
      const newline = command.indexOf("\n", i);
      i = (newline < 0 ? command.length : newline) - 1;
      continue;
    }
    if (char === "(" || char === ")") return tail();
    if (char === "{" || char === "}") {
      const clause = clauses.at(-1);
      const inArgument = executable !== undefined && redirectArgumentAt === undefined;
      if (inArgument || clause?.section === "for" && clause.phase === "values") {
        // Keep brace expressions literal only when they balance within one word.
        wordBraces += char === "{" ? 1 : -1;
        if (wordBraces < 0 || wordBraces > MAX_NESTING) return tail();
      } else {
        const following = command[afterContinuations(command, i + 1)];
        if (word || words.length || closedBlock || clause?.section === "for" ||
          following !== undefined && !/[ \t\n;&|<>]/.test(following)) return tail();
      }
    }
    if (char === "<" || char === ">") {
      // A word like {fd} immediately before a redirect can name its descriptor.
      if (word.startsWith("{") && word.endsWith("}")) return tail();
      if (!/^\d+$/.test(word) && !flush()) return tail();
      if ((!executable && !closedBlock) || redirectArgumentAt !== undefined) return tail();
      const next = command[i + 1];
      if (char === "<" && next === "<" && command[i + 2] !== "<") {
        const header = heredocAt(command, i);
        if (!header) return tail();
        pending ??= { documents: [], checkpoint: checkpoint() };
        pending.documents.push(header.document);
        word = ""; wordSpans = tracing ? [] : undefined;
        words.push({...literal("[…]", tracing, "marker"), substitutions: 0, abbreviated: true});
        if (words.length > MAX_WORDS) return tail();
        i = header.end - 1;
        continue;
      }
      const nextIndex = afterContinuations(command, i + 1);
      const appendIndex = char === ">" && command[nextIndex] === ">" ? nextIndex : undefined;
      const followingIndex = appendIndex === undefined ? nextIndex : afterContinuations(command, appendIndex + 1);
      const following = command[followingIndex];
      if (following === "&" && followingIndex === i + 1) {
        let end = i + 2;
        if (command[end] === "-") end++;
        else while (/\d/.test(command[end] ?? "")) end++;
        if (end === i + 2 || !/^[ \t\n;|&<>]?$/.test(command[end] ?? "")) return tail();
        append(command.slice(i, end), i);
        if (closedBlock) redirectArgumentAt = 0;
        i = end - 1;
        continue;
      }
      if (following === "(" || following === "&" || following === "|" || following === ">" || (char === "<" && following === "<")) return tail();
      append(char, i);
      if (appendIndex !== undefined) { append(">", appendIndex); i = appendIndex; }
      redirectArgumentAt = word.length;
      continue;
    }
    if (char === " " || char === "\t") {
      if (!flush()) return tail();
      afterBlank = afterContinuations(command, i + 1);
      continue;
    }
    if (char === "|" || char === "&" || char === ";") {
      if (!flush()) return tail();
      let operator: Operator;
      const operatorStart = i;
      if (char === "&") { if (command[i + 1] !== "&") return tail(); operator = "&&"; i++; }
      else if (char === "|") {
        const next = afterContinuations(command, i + 1);
        if (command[next] === "&" || command[next] === "|" && next !== i + 1) return tail();
        if (command[next] === "|") { operator = "||"; i++; }
        else operator = "|";
      }
      else operator = ";";

      const following = command[afterContinuations(command, i + 1)] ?? "";
      // Layout can retain a semicolon before an opaque tail. Do not highlight half of ;;, ;& or ;|.
      const wholeToken = operator !== ";" || !/[;&|]/.test(following);
      const spacedBefore = afterBlank === operatorStart;
      const spacedAfter = /[ \t\n]/.test(following);
      if (!finish({operator, start: operatorStart, spacedBefore, spacedAfter, wholeToken})) return tail();
      start = i + 1;
    } else appendLiteral(char, i);
  }
  if (truncated || quote || pending || !flush() || clauses.length) return tail();
  if (!words.length && !closedBlock) return needsOperand ? undefined : result;
  if (!finish(undefined)) return tail();
  return result;
}

/** Lossy token-local heuristic, not filesystem identity or command-argument validation. */
function compactPath(token: CommandPreviewPlan, tracing: boolean): CommandPreviewPlan {
  if (!token.text.includes("/")) return token;
  const option = /^(--?[A-Za-z][A-Za-z0-9_-]*=)(.+)$/.exec(token.text);
  const prefix = option?.[1] ?? "", value = option?.[2] ?? token.text;
  const quote = value[0] === "'" || value[0] === '"' ? value[0] : "";
  const path = quote && value.at(-1) === quote ? value.slice(1, -1) : value;
  if (/[\\'"$`*?\[\]:]/.test(path)) return token;
  const explicit = /^(?:\/|~\/|\.\.?\/)/.test(path);
  const relative = /^(?:[\p{L}\p{N}_.-]+\/){3,}[\p{L}\p{N}_.-]+$/u.test(path);
  if (!explicit && !relative) return token;
  const pieces = path.split("/");
  if (pieces.length < 4 || !pieces.at(-1) || pieces.includes("..")) return token;
  if (visibleWidth(`…/${pieces.at(-1)}`) >= visibleWidth(path)) return token;
  const slash = prefix.length + quote.length + path.lastIndexOf("/");
  return concat(slice(token, 0, prefix.length + quote.length), literal("…", tracing, "marker"), slice(token, slash));
}

function setupRole(stage: Stage, after: Before): "binding" | "setup" | undefined {
  if (stage.kind !== "command") return undefined;
  const {words} = stage;
  const name = words[0]!.text;
  if (name === "set" && words.length > 1) {
    for (let i = 1; i < words.length; i++) {
      const option = words[i]!.text;
      if (!/^[-+][a-zA-Z]+$/.test(option)) return undefined;
      if (option.endsWith("o") && !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(words[++i]?.text ?? "")) return undefined;
    }
    return "setup";
  }

  const start = name === "export" ? 1 : 0;
  if (start === words.length) return undefined;
  let computed = false;
  for (let i = start; i < words.length; i++) {
    const word = words[i]!;
    if (!assignment.test(word.text)) return undefined;
    if (word.substitutions) computed = true;
  }
  return computed || joinsOperands(stage.before) || joinsOperands(after) ? "setup" : "binding";
}

function joinWords(words: readonly CommandPreviewPlan[], tracing: boolean): CommandPreviewPlan {
  return concat(...words.flatMap((word, i) => i ? [literal(" ", tracing), word] : [word]));
}

function compactAssignments(words: readonly Word[], tracing: boolean): CommandPreviewPlan {
  const marker = "[env]";
  let width = words.length - 1;
  for (const word of words) {
    width += visibleWidth(word.text);
    if (word.abbreviated || width > marker.length) return literal(marker, tracing, "marker");
  }
  return joinWords(words, tracing);
}

function bindingText(words: readonly Word[], tracing: boolean): CommandPreviewPlan {
  const pieces: CommandPreviewPlan[] = [];
  for (let i = 0; i < words.length;) {
    if (i) pieces.push(literal(" ", tracing));
    const word = words[i]!;
    if (!word.substitutions) {
      const start = i++;
      while (i < words.length && !words[i]!.substitutions) i++;
      pieces.push(compactAssignments(words.slice(start, i), tracing));
      continue;
    }
    i++;

    // Keep substitution markers without restoring the literal parts of a mixed value.
    const end = word.text.indexOf("=") + 1, value = word.text.slice(end);
    if (value === "$(…)" || value === '"$(…)"') pieces.push(word);
    else pieces.push(slice(word, 0, end), literal("…" + "$(…)…".repeat(word.substitutions), tracing, "marker"));
  }
  return concat(...pieces);
}

const SHORT_HEAD = 24;

function stageText(stage: Stage, tracing: boolean, opaqueHeads: ReadonlySet<string>, identify: boolean):
  { full: CommandPreviewPlan; headLength: number; intro?: number; context?: boolean } | undefined {
  if (stage.kind === "block") {
    const marker = stage.head.text === "{" ? "[…] }" : "[…]";
    const full = concat(stage.head, literal(" ", tracing), literal(marker, tracing, "marker"));
    return {full, headLength: full.text.length};
  }
  if (stage.kind === "tail") {
    const head = stage.head ? truncateCaption(stage.head, 20) + " " : "";
    const full = concat(literal(head, tracing), literal("[…]", tracing, "marker"));
    return {full, headLength: full.text.length};
  }

  let index = 0;
  while (assignment.test(stage.words[index]?.text ?? "")) index++;
  const executable = stage.words[index]?.text;
  if (index > 0 && !executable) {
    const full = bindingText(stage.words, tracing);
    return {full, headLength: full.text.length};
  }
  if (!executable || opaqueHeads.has(executable)) return undefined;
  const tokens = stage.words.slice(index).map(token => compactPath(token, tracing));
  const prefix = index ? compactAssignments(stage.words.slice(0, index), tracing) : undefined;
  const full = joinWords(prefix ? [prefix, ...tokens] : tokens, tracing);
  const nameEnd = (prefix ? prefix.text.length + 1 : 0) + tokens[0]!.text.length;
  let headLength = nameEnd;
  if (subcommands.has(executable) && /^[A-Za-z][A-Za-z0-9_-]*$/.test(tokens[1]?.text ?? "")) headLength += 1 + tokens[1]!.text.length;

  // Short opening words can identify the work. Abbreviated paths compete as detail.
  const context = contextHeads.has(executable);
  let intro = 0;
  if (identify && !context && tokens.length > 1) {
    const nameWidth = visibleWidth(full.text.slice(0, headLength));
    let end = nameEnd;
    for (let i = 1; i <= 2 && i < tokens.length; i++) {
      if (tokens[i]!.text !== stage.words[index + i]!.text) break;
      end += 1 + tokens[i]!.text.length;
      if (end <= headLength) continue;
      const width = visibleWidth(full.text.slice(headLength, end)) + (end < full.text.length ? 1 : 0);
      if (nameWidth + width > SHORT_HEAD) break;
      intro = width;
    }
  }
  return {full, headLength, intro, context};
}

export type CompactShell = "bash" | "zsh";
interface MeasuredStage {
  readonly ordinal: number;
  readonly separatorLength: number;
  readonly head: string;
  readonly detail: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly headWidth: number;
  readonly fullWidth: number;
  readonly minimum: number;
}
interface MeasuredPreview {
  readonly parts: readonly MeasuredStage[];
  readonly lead: number;
  readonly detailLead: number;
  readonly stageCount: number;
  readonly leadingExtra: number;
  readonly unknownTail: boolean;
  readonly positions: Int32Array | undefined;
}

// Each triple stores start and end in the stage (including its separator), then the original UTF-16 offset or MARKER.
const MARKER = -1;

function measure(command: string, shell: CompactShell, intact?: SourceSeparator[]): MeasuredPreview | undefined {
  const tracing = canScan(command);
  const parsed = stages(command, shell, tracing, intact);
  if (!parsed?.length) return undefined;

  const parts: MeasuredStage[] = [];
  const positions: number[] | undefined = tracing ? [] : undefined;
  let lead: number | undefined, detailLead: number | undefined;
  for (let ordinal = 0; ordinal < parsed.length;) {
    const stage = parsed[ordinal]!;
    const role = setupRole(stage, parsed[ordinal + 1]?.before);

    let end = ordinal + 1;
    if (role === "binding") {
      while (end < parsed.length && setupRole(parsed[end]!, parsed[end + 1]?.before) === "binding") end++;
    }
    const fold = end - ordinal > 1 ? literal(`[env×${end - ordinal}]`, tracing, "marker") : undefined;
    const description = fold ? {full: fold, headLength: fold.text.length}
      : stageText(stage, tracing, opaqueHeadsByShell[shell], !role && lead === undefined);
    if (!description) return undefined;
    if (!role && stage.kind !== "tail") {
      lead ??= parts.length;
      if (!description.context) detailLead ??= parts.length;
    }

    const {full, headLength} = description;
    const before = parts.length ? stage.before : undefined;
    const spanStart = positions?.length ?? 0;
    let separator = "";
    if (before?.operator === "\n") {
      separator = " ↵ ";
      positions?.push(1, 2, MARKER);
    } else if (before) {
      const left = before.spacedBefore && before.operator !== ";" ? " " : "";
      separator = left + before.operator + (before.spacedAfter ? " " : "");
      if (before.wholeToken) positions?.push(left.length, left.length + before.operator.length, before.start);
    }

    const name = full.text.slice(0, headLength), detail = full.text.slice(headLength);
    const head = separator + name;
    const separatorWidth = visibleWidth(separator);
    const headWidth = name.charCodeAt(0) < 128 ? separatorWidth + visibleWidth(name) : visibleWidth(head);
    const minimum = Math.min(separatorWidth + SHORT_HEAD, headWidth) + (description.intro ?? 0);

    if (positions && full.spans) {
      for (const {start, end, origin} of full.spans) {
        positions.push(separator.length + start, separator.length + end, origin === "marker" ? MARKER : origin);
      }
    }

    parts.push({ordinal, separatorLength: separator.length, head, detail, spanStart, spanEnd: positions?.length ?? 0,
      headWidth, fullWidth: headWidth + visibleWidth(detail), minimum});
    ordinal = end;
  }
  return {parts, lead: lead ?? 0, detailLead: detailLead ?? lead ?? 0, stageCount: parsed.length,
    leadingExtra: captionJoinExtra(parts[0]!.head), unknownTail: parsed.at(-1)?.kind === "tail",
    positions: positions && Int32Array.from(positions)};
}

function fitStage(part: MeasuredStage, positions: Int32Array | undefined, budget: number): CommandPreviewPlan {
  const {head, detail, headWidth} = part;
  const clipHead = budget < headWidth;
  const room = clipHead ? budget : budget - headWidth;
  const fragment = clipHead ? head : detail;
  const omit = !clipHead && room <= 2 && part.fullWidth > budget;
  const fitted = truncateCaption(omit ? " …" : fragment, room);
  const text = clipHead ? fitted : head + fitted;
  if (!positions) return plain(text);

  // Only the retained prefix has a source map. A synthetic suffix gets its own marker color.
  let kept = text.length;
  if (omit) kept -= fitted.length;
  else if (fitted && fitted !== fragment) {
    if (!fitted.endsWith("…") || !fragment.startsWith(fitted.slice(0, -1))) return plain(text);
    kept--;
  }
  return project(part, positions, text, kept);
}

function project(part: MeasuredStage, positions: Int32Array | undefined, text: string, kept: number): CommandPreviewPlan {
  if (!positions) return plain(text);

  const spans: PreviewSpan[] = [];
  for (let i = part.spanStart; i < part.spanEnd && positions[i]! < kept; i += 3) {
    const origin = positions[i + 2]!;
    const start = positions[i]!;
    appendSpan(spans, start, Math.min(positions[i + 1]!, kept), origin === MARKER ? "marker" : origin, start < part.separatorLength);
  }
  appendSpan(spans, kept, text.length, "marker");
  return {text, spans};
}

function fitMeasured({parts, lead, detailLead, stageCount, unknownTail, positions}: MeasuredPreview, width: number): CommandPreviewPlan {
  const tracing = positions !== undefined;
  const first = parts[lead]!, last = parts.length - 1;
  const marker = (text: string) => literal(text, tracing, "marker");
  if (width <= 0) {
    if (width === 0 && parts[0]!.headWidth === 0) return fitStage(parts[0]!, positions, 0);
    return marker("…");
  }

  const budgets = parts.map(part => part.minimum);
  let start = lead;
  let prefix = start ? `[+${first.ordinal}]` : "";
  // A lone assignment like A=1 can cost less than the omission marker [+1].
  const shortSetup = lead === 1 && parts[0]!.fullWidth <= prefix.length ? parts[0] : undefined;
  const prefixWidth = shortSetup?.fullWidth ?? prefix.length;
  const opening = () => shortSetup ? fitStage(shortSetup, positions, prefixWidth) : marker(prefix);

  let spare = width - prefixWidth;
  for (let i = lead; i <= last; i++) spare -= budgets[i]!;

  // Try all names first: a short command can cost less than its gap marker.
  // Keep the known end. With an opaque remainder only the contiguous prefix is reliable.
  const right = unknownTail ? parts.length : last;
  let end = right, gap = "";
  while (spare < 0 && end > lead + 1) {
    const omitted = parts[--end]!;
    spare += omitted.minimum + gap.length;
    gap = unknownTail ? " [more]" : omitted.head.slice(0, omitted.separatorLength) + `[+${parts[last]!.ordinal - omitted.ordinal}]`;
    spare -= gap.length;
  }

  if (spare < 0) {
    const room = width - prefixWidth;
    if (room <= first.separatorLength) return marker("…");
    const suffix = lead === last ? "" : unknownTail ? " [more]" : ` [+${stageCount - parts[lead + 1]!.ordinal}]`;
    const clippedHead = suffix && first.headWidth > first.minimum;
    if (suffix && room < Math.min(first.headWidth, first.minimum) + suffix.length) {
      const text = truncateCaption(first.head + "…", clippedHead ? Math.min(room, first.minimum) : room);
      return concat(opening(), project(first, positions, text, text.length - 1));
    }
    const budget = clippedHead ? first.minimum : room - suffix.length;
    return concat(opening(), fitStage(first, positions, budget), marker(suffix));
  }

  const extend = (i: number, limit: number) => {
    if (i >= end && i < right) return;
    if (gap && budgets[i]! < parts[i]!.headWidth) return;
    const added = Math.min(spare, limit, parts[i]!.fullWidth - budgets[i]!);
    budgets[i] = budgets[i]! + added;
    spare -= added;
  };

  // Only finish a long name once later additions cannot take those columns back.
  if (!gap) {
    for (let i = lead; i <= last; i++) {
      const needed = parts[i]!.headWidth - budgets[i]!;
      if (needed > 0) extend(i, needed);
    }
  }

  // A spare column can signal omitted arguments without displacing a name.
  for (let i = lead; i <= last; i++) {
    if (budgets[i] === parts[i]!.headWidth) extend(i, 1);
  }
  extend(detailLead, SHORT_HEAD);
  if (last !== detailLead && !unknownTail) extend(last, SHORT_HEAD);
  for (let i = detailLead; i <= last && spare > 0; i++) extend(i, spare);
  for (let i = lead; i < detailLead && spare > 0; i++) extend(i, spare);

  // Restoring setup must not reclaim work arguments. A free swap like “[+1]” → “set…” is fine.
  while (start > 0 && !shortSetup) {
    const next = start === 1 ? "" : `[+${parts[start - 1]!.ordinal}]`;
    const setup = parts[start - 1]!;
    const needed = setup.headWidth + (setup.detail ? 1 : 0);
    const cost = needed + next.length - prefix.length;
    if (cost > spare || gap && cost > 0) break;
    spare -= cost;
    prefix = next;
    budgets[--start] = needed;
  }

  const result = [opening()];
  for (let i = start; i <= last; i++) {
    const part = parts[i]!;
    if (i === end && gap) {
      result.push(unknownTail ? marker(gap) : project(part, positions, gap, part.separatorLength));
      i = right - 1;
      continue;
    }
    if (i < lead) extend(i, spare);
    result.push(fitStage(part, positions, budgets[i]!));
  }
  return concat(...result);
}

interface MeasuredLine {
  readonly text: string | undefined;
  readonly width: number;
  readonly leadingExtra: number;
  readonly spans: CommandPreviewPlan["spans"];
}

// Intact lines keep every binding and space. Tabs become spaces, so they have no source color.
function originalSpans(source: string, separators: readonly SourceSeparator[]): PreviewSpan[] {
  const spans: PreviewSpan[] = [];
  let start = 0, tab = source.indexOf("\t");
  const copyUntil = (end: number) => {
    while (tab !== -1 && tab < end) {
      appendSpan(spans, start, tab, start);
      start = tab + 1;
      tab = source.indexOf("\t", start);
    }
    appendSpan(spans, start, end, start);
  };
  for (const edge of separators) {
    copyUntil(edge.start);
    start = edge.start + edge.operator.length;
    appendSpan(spans, edge.start, start, edge.start, true);
  }
  copyUntil(source.length);
  return spans;
}

/** One row owns the current source and shell. Only fitting depends on the viewport. */
export class CommandTarget {
  readonly kind = "command";
  readonly command: string;
  readonly shell?: "powershell" | "zsh";
  #single: MeasuredLine | null | undefined;
  #measured: MeasuredPreview | null | undefined;

  constructor(command: string, shell: CompactShell | "powershell" = "bash") {
    this.command = command;
    if (shell !== "bash") this.shell = shell;
  }

  matches(other: CommandTarget): boolean {
    return this.command === other.command && this.shell === other.shell;
  }

  compactSyntax(mode: CommandPreviewMode = "compact"): CompactShell | undefined {
    if (mode !== "compact" || this.shell === "powershell") return undefined;
    return this.shell ?? "bash";
  }

  #measureLine(shell: CompactShell): MeasuredLine | null {
    const {command} = this;
    if (command.includes("\n")) return null;
    const text = captionText(command);
    const tracing = canScan(command);
    const separators: SourceSeparator[] = [];
    if (tracing && /[;&|]/.test(command)) this.#measured = measure(command, shell, separators) ?? null;

    // A rejected scan may already have seen operators that never got a right operand.
    const spans = tracing ? originalSpans(command, this.#measured === null ? [] : separators) : undefined;
    return {text, width: visibleWidth(text), leadingExtra: captionJoinExtra(text), spans};
  }

  fit(width: number, mode: CommandPreviewMode = "compact", placement: CaptionPlacement = "standalone"): CommandPreviewPlan {
    if (width <= 0) return plain("");
    const attached = placement === "attached";
    const {command} = this;
    const shell = this.compactSyntax(mode);
    let single = this.#single;
    if (shell) {
      if (single === undefined) {
        single = this.#measureLine(shell);
        // Retain the width without keeping a second oversized string.
        this.#single = single?.text && single.text.length > COMMAND_SOURCE_LIMIT && single.text !== command
          ? {...single, text: undefined} : single;
      }
      if (single && single.width + (attached ? single.leadingExtra : 0) <= width) {
        return {text: single.text ?? captionText(command), spans: single.spans};
      }

      // null records an attempted scan that can only use the plain fallback.
      if (this.#measured === undefined) this.#measured = measure(command, shell) ?? null;
      if (this.#measured) {
        return fitMeasured(this.#measured, width - (attached ? this.#measured.leadingExtra : 0));
      }
    }

    const newline = command.indexOf("\n");
    const marker = newline >= 0 && /\S/.test(command.slice(newline + 1)) ? " […]" : "";
    const available = width - visibleWidth(marker);
    if (available <= 0) return plain(truncateCaption(marker.trimStart(), width));

    const first = newline < 0 ? single?.text ?? captionText(command) : captionText(command.slice(0, newline).replace(/\r$/, ""));
    if (!first.trim()) return plain(marker.trimStart());
    const text = attached ? truncateAttached(first, available, single?.leadingExtra) : truncateCaption(first, available);
    return plain(text + marker);
  }
}

/** Compact prioritizes command heads; Raw retains the width-bounded first-line fallback. */
export function commandPreview(command: string, width: number, shell: CompactShell | "powershell" = "bash", mode: CommandPreviewMode = "compact"): string {
  return new CommandTarget(command, shell).fit(width, mode).text;
}

export function commandPreviewPlan(command: string, width: number): CommandPreviewPlan {
  return new CommandTarget(command).fit(width);
}
