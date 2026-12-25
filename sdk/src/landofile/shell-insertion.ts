/**
 * Shell position naming what a value inserted at the end of scanned text would
 * land in. `unquoted`, `single`, and `double` are the insertion-safe
 * positions; every other name describes a position where inserting generated
 * shell text would change the authored program.
 */
export type SafeShellInsertion = "unquoted" | "single" | "double";

export type ShellInsertion =
  | "unquoted"
  | "single"
  | "double"
  | "comment"
  | "heredoc"
  | "backtick"
  | "parameter"
  | "arithmetic"
  | "conditional"
  | "dollar-quote"
  | "case"
  | "escaped";

const INSERTION_REFUSALS: Readonly<
  Record<Exclude<ShellInsertion, "unquoted" | "single" | "double">, string>
> = {
  comment: "a shell comment",
  heredoc: "a here-document",
  backtick: "a backtick command substitution",
  parameter: "a `${...}` parameter expansion",
  arithmetic: "an arithmetic expansion (`$((...))`, `$[...]`, or `((...))`)",
  conditional: "a `[[ ... ]]` conditional expression",
  "dollar-quote": "a `$'...'` or `$\"...\"` quoted string",
  case: "a `case` statement",
  escaped: "an escaped reference",
};

export const shellInsertionRefusal = (insertion: Exclude<ShellInsertion, SafeShellInsertion>): string =>
  INSERTION_REFUSALS[insertion];

export const isSafeShellInsertion = (insertion: ShellInsertion): insertion is SafeShellInsertion =>
  insertion === "unquoted" || insertion === "single" || insertion === "double";
