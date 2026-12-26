import type { ExpressionSegment } from "../expressions/ast.ts";
import type { ShellInsertion } from "./shell-insertion.ts";

export type ShellDialect = "posix" | "bun";

/** True when `text` starts with a character that ends a shell word. */
export const isShellWordBoundary = (text: string): boolean => /^[ \t\n;|&<>()]/u.test(text);

const isShellBlank = (char: string | undefined): boolean => char === " " || char === "\t" || char === "\n";

const isOperator = (char: string | undefined): boolean =>
  char === ";" || char === "|" || char === "&" || char === "(" || char === ")";

const COMMAND_PREFIX_WORDS: ReadonlySet<string> = new Set([
  "if",
  "for",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "}",
  "time",
]);

export const nextShellSegment = (
  segments: readonly ExpressionSegment[],
  index: number,
  trimRight: boolean,
): ExpressionSegment | undefined => {
  let trim = trimRight;
  for (const segment of segments.slice(index + 1)) {
    if (segment.kind === "CommentSegment") continue;
    if (segment.kind !== "LiteralSegment") return segment;
    const text = trim ? segment.text.replace(/^\s+/u, "") : segment.text;
    trim = false;
    if (text !== "") return { ...segment, text };
  }
  return undefined;
};

interface Frame {
  readonly kind:
    | "top"
    | "command"
    | "backtick"
    | "parameter"
    | "arithmetic"
    | "bracket-arithmetic"
    | "conditional";
  quote: "single" | "double" | undefined;
  depth: number;
  word: string;
  command: boolean;
  redirect: boolean;
}

/** Scan assembled text, including static macro expansions, without interpreting bound data. */
export const shellContext = (text: string, dialect: ShellDialect = "posix") => {
  const frameFor = (kind: Frame["kind"], depth = 0): Frame => ({
    kind,
    quote: undefined,
    depth,
    word: "",
    command: false,
    redirect: false,
  });
  const frames: Frame[] = [frameFor("top")];
  const finishWord = (frame: Frame) => {
    if (frame.word === "") return;
    if (frame.redirect) frame.redirect = false;
    else if (
      !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(frame.word) &&
      (frame.command || !COMMAND_PREFIX_WORDS.has(frame.word))
    )
      frame.command = true;
    frame.word = "";
  };
  const heredocs: { readonly delimiter: string; readonly tabs: boolean }[] = [];
  let inHeredoc = false;
  let comment = false;
  let escaped = false;
  let dollar = false;
  let scanRefusal: ShellInsertion | undefined;
  const insertion = (): ShellInsertion => {
    if (scanRefusal !== undefined) return scanRefusal;
    if (heredocs.length > 0) return "heredoc";
    if (comment) return "comment";
    const kinds = frames.map((frame) => frame.kind);
    if (kinds.includes("backtick")) return "backtick";
    if (kinds.includes("arithmetic") || kinds.includes("bracket-arithmetic")) return "arithmetic";
    if (kinds.includes("conditional")) return "conditional";
    if (kinds.includes("parameter")) return "parameter";
    if (escaped) return "escaped";
    switch (frames.at(-1)?.quote) {
      case "single":
        return "single";
      case "double":
        return "double";
      default:
        return "unquoted";
    }
  };
  // The shell removes a trailing backslash-newline before the next word, so a `$`
  // just before one still glues to whatever is inserted after it.
  let last = text.length - 1;
  while (last > 0 && text[last] === "\n" && text[last - 1] === "\\") last -= 2;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const frame = frames.at(-1);
    if (frame === undefined) break;
    if (i === last) dollar = char === "$" && !escaped && frame.quote !== "single";
    if (inHeredoc) {
      const end = text.indexOf("\n", i);
      if (end === -1)
        return { refused: true, quote: frame.quote, escaped: false, insertion: "heredoc" as const };
      const here = heredocs[0];
      const line = text.slice(i, end);
      if (here !== undefined && (here.tabs ? line.replace(/^\t+/u, "") : line) === here.delimiter) {
        heredocs.shift();
        inHeredoc = heredocs.length > 0;
      }
      i = end;
      continue;
    }
    if (comment) {
      if (char === "\n") {
        comment = false;
        // Bun Shell swallows the newline that ends a comment: it separates words like a space
        // and does not start a new command.
        if (dialect === "bun") {
          finishWord(frame);
          continue;
        }
      } else continue;
    }
    if (escaped) {
      escaped = false;
      // A POSIX line continuation contributes no character; Bun Shell splits an unquoted word
      // at a backslash-newline and keeps a double-quoted one joined.
      if (char !== "\n") frame.word += "x";
      else if (dialect === "bun" && frame.quote === undefined) finishWord(frame);
      continue;
    }
    // Bash closes a backtick substitution at the first unescaped backtick regardless of quotes;
    // a quote still open there desyncs the rest of the command, so refuse from that point.
    if (frame.kind === "backtick" && char === "`") {
      if (frame.quote !== undefined) scanRefusal ??= "backtick";
      frames.pop();
      continue;
    }
    if (frame.quote === "single") {
      if (char === "'") frame.quote = undefined;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (
      frame.quote === undefined &&
      ((char === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) ||
        (frame.kind === "command" &&
          (i === 0 || isShellBlank(text[i - 1]) || isOperator(text[i - 1])) &&
          /^case(?:[ \t\n]|$)/u.test(text.slice(i))))
    ) {
      const dollarQuote = char === "$";
      return {
        refused: true,
        quote: frame.quote,
        escaped: false,
        insertion: dollarQuote ? ("dollar-quote" as const) : ("case" as const),
      };
    }
    if (char === '"') {
      frame.word += "x";
      frame.quote = frame.quote === "double" ? undefined : "double";
      continue;
    }
    if (char === "'" && frame.quote === undefined) {
      frame.word += "x";
      frame.quote = "single";
      continue;
    }
    if (char === "`") {
      frame.word += "x";
      frames.push(frameFor("backtick"));
      continue;
    }
    if (char === "$" && text[i + 1] === "{") {
      frame.word += "x";
      frames.push(frameFor("parameter", 1));
      i += 1;
      continue;
    }
    if (char === "$" && text[i + 1] === "(") {
      const arithmetic = text[i + 2] === "(";
      frame.word += "x";
      frames.push(frameFor(arithmetic ? "arithmetic" : "command", arithmetic ? 2 : 0));
      i += arithmetic ? 2 : 1;
      continue;
    }
    if (char === "$" && text[i + 1] === "[") {
      frame.word += "x";
      frames.push(frameFor("bracket-arithmetic", 1));
      i += 1;
      continue;
    }
    if (frame.quote !== undefined) continue;
    if (frame.kind === "parameter" || frame.kind === "arithmetic" || frame.kind === "bracket-arithmetic") {
      const open = frame.kind === "parameter" ? "{" : frame.kind === "arithmetic" ? "(" : "[";
      const close = frame.kind === "parameter" ? "}" : frame.kind === "arithmetic" ? ")" : "]";
      if (char === open) frame.depth += 1;
      if (char === close) {
        frame.depth -= 1;
        if (frame.depth === 0) frames.pop();
      }
      continue;
    }
    if (frame.kind === "conditional" && frame.word === "" && char === "]" && text[i + 1] === "]") {
      frames.pop();
      i += 1;
      continue;
    }
    if (char === "#") {
      // POSIX starts a comment only at a token boundary; Bun Shell starts one after any
      // space, tab, CR, or newline byte, even one escaped inside a word.
      const startsComment =
        dialect === "bun"
          ? i === 0 ||
            text[i - 1] === " " ||
            text[i - 1] === "\t" ||
            text[i - 1] === "\r" ||
            text[i - 1] === "\n"
          : frame.word === "";
      if (startsComment) {
        comment = true;
        continue;
      }
    }
    if (char === "<" && text[i + 1] === "<") {
      if (text[i + 2] === "<") {
        if (!/^\d*$/u.test(frame.word)) finishWord(frame);
        frame.word = "";
        frame.redirect = true;
        i += 2;
        continue;
      }
      const tabs = text[i + 2] === "-";
      let end = i + (tabs ? 3 : 2);
      while (text[end] === " " || text[end] === "\t") end += 1;
      let delimiter = "";
      let quote: "'" | '"' | undefined;
      for (; end < text.length; end += 1) {
        const part = text[end];
        if (part === quote) {
          quote = undefined;
          continue;
        }
        if (quote === "'") {
          delimiter += part;
          continue;
        }
        if ((part === "'" || part === '"') && quote === undefined) {
          quote = part;
          continue;
        }
        if (part === "\\" && (quote === undefined || /[\\"$`\n]/u.test(text[end + 1] ?? ""))) {
          end += 1;
          delimiter += text[end] === "\n" ? "" : (text[end] ?? "");
          continue;
        }
        if (quote === undefined && (isShellBlank(part) || isOperator(part) || part === "<" || part === ">"))
          break;
        delimiter += part;
      }
      heredocs.push({ delimiter, tabs });
      i = end - 1;
      continue;
    }
    if (char === "\n" && heredocs.length > 0) inHeredoc = true;
    if (
      char === "(" &&
      text[i + 1] === "(" &&
      frame.word === "" &&
      !frame.command &&
      !frame.redirect &&
      frame.kind !== "conditional"
    ) {
      frames.push(frameFor("arithmetic", 2));
      i += 1;
      continue;
    }
    if (
      char === "[" &&
      text[i + 1] === "[" &&
      frame.word === "" &&
      !frame.command &&
      !frame.redirect &&
      frame.kind !== "conditional"
    ) {
      frames.push(frameFor("conditional"));
      i += 1;
      continue;
    }
    if (isShellBlank(char)) {
      finishWord(frame);
      if (char === "\n") frame.command = false;
    } else if (isOperator(char)) {
      finishWord(frame);
      frame.command = false;
    } else if (char === ">" || char === "<") {
      if (!/^\d*$/u.test(frame.word)) finishWord(frame);
      frame.word = "";
      frame.redirect = true;
    } else frame.word += char;
    if (frame.kind === "command") {
      if (char === "(") frame.depth += 1;
      if (char === ")") {
        if (frame.depth === 0) frames.pop();
        else frame.depth -= 1;
      }
    }
  }
  return {
    refused:
      scanRefusal !== undefined ||
      heredocs.length > 0 ||
      comment ||
      frames.some((frame) =>
        ["backtick", "parameter", "arithmetic", "bracket-arithmetic", "conditional"].includes(frame.kind),
      ),
    insertion: insertion(),
    quote: frames.at(-1)?.quote,
    escaped,
    dollar,
    word: frames.at(-1)?.word ?? "",
    command: frames.at(-1)?.command ?? false,
    redirect: frames.at(-1)?.redirect ?? false,
  };
};
