import { type ShellDialect, shellContext } from "@lando/sdk/landofile/execution-sites";
import { Result } from "effect";

const TRAILING_LINES = /\n[ \t\n]*$/u;
const TRAILING_BLANKS = /(?<!\\)[ \t]+$/u;
const ESCAPED_END = /(?<!\\)(?:\\\\)*\\$/u;
const COMPOUND_END = /^(?:fi|done|esac|\})$/u;

const withoutTrailingComments = (command: string, dialect: ShellDialect): string => {
  let text = command.replace(TRAILING_LINES, "");
  while (shellContext(text, dialect).insertion === "comment") {
    let start = text.indexOf("#", text.lastIndexOf("\n") + 1);
    while (shellContext(text.slice(0, start + 1), dialect).insertion !== "comment")
      start = text.indexOf("#", start + 1);
    text = text.slice(0, start).replace(TRAILING_LINES, "");
  }
  return text;
};

/**
 * Command text that words joined with a space reach as arguments of its last command. Fails with
 * what the text ends in when no word can follow it. Call it only when there are words to add: the
 * trailing newline it drops is what closes a here-document.
 */
export const commandTakingArguments = (
  command: string,
  dialect: ShellDialect,
): Result.Result<string, string> => {
  const text = withoutTrailingComments(command, dialect).replace(TRAILING_BLANKS, "");
  if (text.trim() === "") return Result.succeed(command);
  const end = shellContext(text, dialect);
  // Bun Shell has no here-documents; the host dialect check refuses them with its own fix.
  if (end.insertion === "heredoc" && dialect === "posix") return Result.fail("a here-document");
  if (
    "word" in end &&
    end.insertion === "unquoted" &&
    !end.command &&
    !end.redirect &&
    (COMPOUND_END.test(end.word) || (end.word === "" && text.endsWith(")") && !/[<>]\(/u.test(text)))
  )
    return Result.fail(`\`${end.word || ")"}\``);
  // A final backslash continues the line, so the words need the newline it escapes.
  return Result.succeed(ESCAPED_END.test(text) ? `${text}\n` : text);
};
