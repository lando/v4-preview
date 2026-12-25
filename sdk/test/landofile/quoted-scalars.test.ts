import { describe, expect, test } from "bun:test";
import { override, parseLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";

describe("single-quoted YAML scalars", () => {
  test.each([
    { label: "escaped apostrophe", scalar: "'it''s west'", expected: "it's west" },
    { label: "empty string", scalar: "''", expected: "" },
    { label: "literal quote", scalar: "''''", expected: "'" },
    { label: "repeated escapes", scalar: "'a''''b''c'", expected: "a''b'c" },
    {
      label: "literal backslashes",
      scalar: String.raw`'C:\tmp\it''s\n'`,
      expected: String.raw`C:\tmp\it's\n`,
    },
    { label: "quoted hash", scalar: "'it''s # west'", expected: "it's # west" },
    { label: "trailing comment", scalar: "'it''s # west' # ignored", expected: "it's # west" },
  ])("decodes $label in a mapping scalar", async ({ scalar, expected }) => {
    // Given
    const content = `value: ${scalar}\n`;
    // When
    const parsed = await Effect.runPromise(parseLandofile({ file: ".lando.yml", cwd: "/app", content }));
    // Then
    expect(parsed).toEqual({ value: expected });
  });

  test("decodes single-quoted inline sequence items without splitting quoted punctuation", async () => {
    // Given
    const content = String.raw`values: ['it''s west', '', '''', 'a''''b''c', 'C:\tmp\it''s\n', 'it''s, # west'] # ignored`;
    // When
    const parsed = await Effect.runPromise(parseLandofile({ file: ".lando.yml", cwd: "/app", content }));
    // Then
    expect(parsed).toEqual({
      values: ["it's west", "", "'", "a''b'c", String.raw`C:\tmp\it's\n`, "it's, # west"],
    });
  });
});

test("decodes YAML escapes in both keys and values", () => {
  const content = String.raw`"\x41\u0042": "\U0001F600\a\N"`;
  expect(Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content }))).toEqual({
    AB: "😀\x07\u0085",
  });
});

test.each<{ content: string; column: number }>([
  { content: String.raw`x: "a\q"`, column: 6 },
  { content: String.raw`"a\q": 1`, column: 3 },
  { content: "x:nginx", column: 3 },
  { content: `x: ${"9".repeat(400)}`, column: 4 },
])("rejects invalid scalar with its source column", ({ content, column }) => {
  const result = Effect.runSync(Effect.result(parseLandofile({ file: ".lando.yml", cwd: "/app", content })));
  expect(result).toMatchObject({ _tag: "Failure", failure: { line: 1, column } });
});

test("accepts an empty mapping value immediately followed by a comment", () => {
  const content =
    "first:#comment\nitems:\n  -   key:#comment\n  - other: value\n    empty:#comment\n  - 8080:80";
  expect(Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content }))).toEqual({
    first: {},
    items: [{ key: {} }, { other: "value", empty: {} }, "8080:80"],
  });
});

test("does not decode mapping-like text in a block scalar body", () => {
  const content = 'x: |-\n  "a\\q": 1\n';
  expect(Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content }))).toEqual({
    x: '"a\\q": 1',
  });
});

test.each<{ content: string; column: number; message: string }>([
  { content: "x: b: c", column: 5, message: "nested mapping" },
  { content: "x: b:", column: 5, message: "nested mapping" },
  { content: "x: - b", column: 4, message: "sequence entry" },
  { content: "x: -", column: 4, message: "sequence entry" },
  { content: "x: ? b", column: 4, message: "mapping indicator" },
  { content: "x: :", column: 4, message: "mapping indicator" },
  { content: "x: @x", column: 4, message: "reserved by YAML" },
  { content: "x: `x", column: 4, message: "reserved by YAML" },
  { content: "x: %x", column: 4, message: "directive indicator" },
  { content: "x: ,a", column: 4, message: "flow punctuation" },
  { content: "x: [a}b]", column: 6, message: "flow punctuation" },
])("explains invalid plain scalar at source column", ({ content, column, message }) => {
  const result = Effect.runSync(Effect.result(parseLandofile({ file: ".lando.yml", cwd: "/app", content })));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { line: 1, column, message: expect.stringContaining(message) },
  });
});

test.each(["|2", ">-1", "|2-"])("explains unsupported block scalar header %s", (header) => {
  const result = Effect.runSync(
    Effect.result(parseLandofile({ file: ".lando.yml", cwd: "/app", content: `x: ${header}\n  text\n` })),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      line: 1,
      column: 4,
      message: expect.stringContaining("indentation indicators"),
      remediation: expect.stringContaining("Remove the indentation digit"),
    },
  });
});

test.each(["- 80", "-"])("rejects nested block sequences at the nested indicator %s", (item) => {
  const result = Effect.runSync(
    Effect.result(parseLandofile({ file: ".lando.yml", cwd: "/app", content: `x:\n  - ${item}\n` })),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      line: 2,
      column: 5,
      message: expect.stringContaining("Nested block sequences"),
      remediation: expect.stringContaining("flow list"),
    },
  });
});

test("accepts a flow list nested in a block sequence", () => {
  expect(
    Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content: "x:\n  - [80]\n" })),
  ).toEqual({ x: [[80]] });
});
test("projects a shared YAML scalar as octal only at permission mode fields", async () => {
  const content = `x-pin: &digits 0440
x-grants: &grants
  - mode: *digits
services:
  web:
    environment:
      PIN: *digits
    configs:
      - source: ini
        <<: *grants
    secrets:
      - source: key
        mode: *digits
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: !override *digits
`;
  const parsed = await Effect.runPromise(parseLandofile({ file: ".lando.yml", cwd: "/app", content }));
  expect(parsed).toMatchObject({
    "x-pin": 440,
    "x-grants": [{ mode: 440 }],
    services: {
      web: {
        environment: { PIN: 440 },
        configs: [{ source: "ini", mode: 288 }],
        secrets: [{ source: "key", mode: 288 }],
        volumes: [{ type: "tmpfs", target: "/scratch", tmpfs: { mode: override(288) } }],
      },
    },
  });
});
