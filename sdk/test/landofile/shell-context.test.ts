import { expect, test } from "bun:test";
import {
  bindingInsertionAt,
  isShellWordBoundary,
  shellContext,
  toolingShellDialect,
} from "@lando/sdk/landofile/execution-sites";

test.each([
  ["", "unquoted"],
  ["printf '%s' ", "unquoted"],
  ["printf '%s' '", "single"],
  ['printf "%s" "', "double"],
  ["printf '%s' ", "unquoted"],
] as const)("reports the insertion position at %j as %s", (text, insertion) => {
  // When
  const context = shellContext(text);
  // Then
  expect(context.insertion).toBe(insertion);
  expect(bindingInsertionAt(text)).toEqual({ _tag: "Safe", insertion });
});

test.each([
  ["echo hi # ", "comment"],
  ["cat <<EOF\n", "heredoc"],
  ["echo `", "backtick"],
  ["echo ${X:-", "parameter"],
  ["echo $((", "arithmetic"],
  ["echo $[1 + ", "arithmetic"],
  ["((1 + ", "arithmetic"],
  ["[[ $x == ", "conditional"],
  ["echo $'", "dollar-quote"],
  ["echo $(case x in x) ", "case"],
  ["echo \\", "escaped"],
] as const)("names the refusing insertion position at %j as %s", (text, insertion) => {
  // When
  const context = shellContext(text);
  // Then
  expect(context.insertion).toBe(insertion);
  expect(bindingInsertionAt(text)).toMatchObject({ _tag: "Refused", context: expect.any(String) });
});

test("keeps the scanner results existing callers depend on", () => {
  // Given
  const command = shellContext("printf '%s' ");
  const argument = shellContext("printf '%s' value");
  const redirect = shellContext("printf %s value > ");
  const nearDollar = shellContext("printf %s $");
  // Then
  expect(command).toMatchObject({ refused: false, quote: undefined, command: true, redirect: false });
  expect(command.word).toBe("");
  expect(argument).toMatchObject({ refused: false, quote: undefined, command: true });
  expect(argument.word).toBe("value");
  expect(redirect.redirect).toBe(true);
  expect(nearDollar.dollar).toBe(true);
});

test("refuses an unterminated here-document body", () => {
  // When
  const context = shellContext("cat <<EOF\nbody");
  // Then
  expect(context.refused).toBe(true);
  expect(context.insertion).toBe("heredoc");
});

test("an escaped dollar is not a dollar refusal", () => {
  // When / Then
  expect(shellContext("echo \\$")).toMatchObject({ dollar: false, escaped: false });
});

test.each([" ", "\t", "\n"])("treats %j as a shell blank", (char) => {
  // When
  const context = shellContext(`echo a${char}`);
  // Then
  expect(context.word).toBe("");
});

test.each(["\u00a0", "\u000b", "\u000c", "\r"])("keeps %j as a word character", (char) => {
  // When
  const context = shellContext(`echo${char}#`);
  // Then
  expect(context.refused).toBe(false);
  expect(context.word).toContain("#");
  expect(isShellWordBoundary(`${char}`)).toBe(false);
});

test("starts a POSIX comment only at a token boundary", () => {
  expect(shellContext("echo v$(echo 1)#rc").insertion).toBe("unquoted");
  expect(shellContext("echo a\\ #rc").insertion).toBe("unquoted");
  expect(shellContext("echo a;#rc").insertion).toBe("comment");
  expect(shellContext("echo a #rc").insertion).toBe("comment");
});

test("an escaped newline contributes nothing in POSIX", () => {
  // Given / When
  const context = shellContext("echo a\\\n");
  // Then
  expect(context.word).toBe("a");
  expect(context.insertion).toBe("unquoted");
});

test("Bun starts a comment after whitespace and swallows the newline", () => {
  // When
  const hash = shellContext("echo a\\ #", "bun");
  const posixHash = shellContext("echo a\\ #", "posix");
  const newline = shellContext("echo a # note\n", "bun");
  const posixNewline = shellContext("echo a # note\n", "posix");
  const afterSeparator = shellContext("echo a;#", "bun");
  // Then
  expect(hash.insertion).toBe("comment");
  expect(posixHash.insertion).toBe("unquoted");
  expect(newline.insertion).toBe("unquoted");
  expect(newline.command).toBe(true);
  expect(posixNewline.command).toBe(false);
  expect(afterSeparator.refused).toBe(false);
  expect(afterSeparator.insertion).toBe("unquoted");
});

test("Bun splits an unquoted escaped newline but keeps a double-quoted one joined", () => {
  // When
  const unquoted = shellContext("echo a\\\n", "bun");
  const quoted = shellContext('echo "a\\\n', "bun");
  // Then
  expect(unquoted.word).toBe("");
  expect(quoted.quote).toBe("double");
});

test("reads a here-string as a redirection, never a here-document", () => {
  // When
  const context = shellContext("cat <<< E\n");
  // Then
  expect(context.refused).toBe(false);
  expect(context.insertion).toBe("unquoted");
  expect(shellContext("cat <<< ").redirect).toBe(true);
});

test("refuses data inside bash arithmetic and conditional commands only", () => {
  // Then
  expect(shellContext("((1 + ").insertion).toBe("arithmetic");
  expect(shellContext("((1)) ").refused).toBe(false);
  expect(shellContext("echo $[1 + ").insertion).toBe("arithmetic");
  expect(shellContext("echo $[1] ").refused).toBe(false);
  expect(shellContext("[[ $x == ").insertion).toBe("conditional");
  expect(shellContext('[[ "a ').insertion).toBe("conditional");
  expect(shellContext("[[ $x == y ]] ").refused).toBe(false);
  expect(shellContext("if [[ $x == ").insertion).toBe("conditional");
});

test("a backtick closes at the first unescaped backtick and refuses an open quote", () => {
  // When
  const mismatch = shellContext("echo `echo 'a`b");
  const balanced = shellContext("echo `echo 'a'`");
  // Then
  expect(mismatch.refused).toBe(true);
  expect(mismatch.insertion).toBe("backtick");
  expect(balanced.refused).toBe(false);
  expect(balanced.insertion).toBe("unquoted");
});

test("a here-document delimiter ends at parentheses", () => {
  // When
  const context = shellContext("cat <<EOF(\nEOF(\n");
  // Then
  expect(context.refused).toBe(true);
  expect(context.insertion).toBe("heredoc");
});

test("the shared word-boundary predicate matches shell delimiters only", () => {
  for (const boundary of [" ", "\t", "\n", ";", "|", "&", "<", ">", "(", ")"])
    expect(isShellWordBoundary(boundary)).toBe(true);
  for (const wordChar of ["a", "\u00a0", "\u000b", "\u000c", "\r", '"', "'"])
    expect(isShellWordBoundary(wordChar)).toBe(false);
});

test("selects the tooling shell dialect from the site target", () => {
  expect(toolingShellDialect({ service: ":host" }, ["cmd"])).toBe("bun");
  expect(toolingShellDialect({ service: "web" }, ["cmd"])).toBe("posix");
  expect(
    toolingShellDialect({ service: "web", cmds: ["a", { cmd: "b", service: ":host" }] }, ["cmds", 1, "cmd"]),
  ).toBe("bun");
  expect(
    toolingShellDialect({ service: "web", vars: { V: { sh: "x", service: ":host" } } }, ["vars", "V", "sh"]),
  ).toBe("bun");
});
