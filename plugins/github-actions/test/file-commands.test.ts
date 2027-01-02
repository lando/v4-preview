import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { protocolError } from "../src/protocol/error.ts";
import { parseFileCommand } from "../src/protocol/file-commands.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const read = (effect: ReturnType<typeof parseFileCommand>) => Redacted.value(Effect.runSync(effect));
test("keeps file values private until explicitly consumed", () => {
  const result = Effect.runSync(parseFileCommand({ kind: "env", bytes: bytes("KEY=private=fixture\n") }));
  expect(JSON.stringify(result)).not.toContain("private");
  expect(Redacted.value(result)).toEqual({ kind: "env", values: new Map([["KEY", "private=fixture"]]) });
});

test("reads multiline outputs with exact embedded line endings and last value wins", () => {
  const parsed = read(
    parseFileCommand({
      kind: "output",
      bytes: bytes("release.tag=old\r\nrelease.tag<<END\r\nfirst\r\nsecond\nEND\r\nempty="),
    }),
  );
  expect(parsed).toEqual({
    kind: "output",
    values: new Map([
      ["release.tag", "first\r\nsecond"],
      ["empty", ""],
    ]),
  });
});

test("keeps summaries verbatim and resolves state only for its action post", () => {
  expect(read(parseFileCommand({ kind: "summary", bytes: bytes("## Result\r\n  text\n") }))).toEqual({
    kind: "summary",
    text: "## Result\r\n  text\n",
  });
  const owner = Symbol();
  const state = read(parseFileCommand({ kind: "state", owner, bytes: bytes("saved=result\n") }));
  if (state.kind !== "state") throw new Error("Expected state");
  expect(state.forPost(Symbol())).toBeUndefined();
  expect(state.forPost(owner)).toEqual(new Map([["saved", "result"]]));
});

test("reads absolute PATH entries in file order", () => {
  expect(read(parseFileCommand({ kind: "path", bytes: bytes("/opt/tool/bin\r\n/tmp/with space") }))).toEqual({
    kind: "path",
    paths: ["/opt/tool/bin", "/tmp/with space"],
  });
});

test.each([
  ["env", "NODE_OPTIONS=private"],
  ["env", "runner_home=private"],
  ["env", "LD_PRELOAD=private"],
  ["env", "BAD NAME=private"],
  ["output", "name<<EOF\nprivate\n"],
  ["output", "name<<EOF\nEOF\nprivate\n"],
  ["path", "/opt/bin/../private"],
  ["path", "../private"],
  ["path", "//server/private"],
  ["path", "/opt/bin:../private"],
  ["path", "/opt/bin:"],
  ["env", "PATH=../private"],
] as const)("rejects malformed %s data with a fixed diagnostic (%s)", (kind, text) => {
  expect(Effect.runSync(Effect.flip(parseFileCommand({ kind, bytes: bytes(text) })))).toEqual(
    protocolError("invalid-file"),
  );
});

test("rejects invalid UTF-8 and excess bytes or records", () => {
  expect(
    Effect.runSync(Effect.flip(parseFileCommand({ kind: "output", bytes: Uint8Array.of(255) }))),
  ).toEqual(protocolError("invalid-file"));
  for (const input of [new Uint8Array(1024 * 1024 + 1), bytes("key=value\n".repeat(4097))]) {
    expect(Effect.runSync(Effect.flip(parseFileCommand({ kind: "output", bytes: input })))).toEqual(
      protocolError("limit"),
    );
  }
});

test("measures the PATH entry limit in UTF-8 bytes", () => {
  const longPath = `/${"é".repeat(100)}`.repeat(21);
  expect(Effect.runSync(Effect.flip(parseFileCommand({ kind: "path", bytes: bytes(longPath) }))).reason).toBe(
    "invalid-file",
  );
});
