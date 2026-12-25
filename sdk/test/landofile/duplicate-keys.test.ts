import { describe, expect, test } from "bun:test";
import { LandofileParseError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";

const parse = (content: string) => parseLandofile({ file: ".lando.yml", cwd: "/app", content });

const parseFailure = (content: string) => Effect.runPromise(Effect.flip(parse(content)));

describe("duplicate mapping keys", () => {
  test.each([
    {
      label: "a top-level key",
      content: "name: first\nname: second\n",
      key: '"name"',
      first: 1,
      firstColumn: 1,
      line: 2,
      column: 1,
    },
    {
      label: "a nested key",
      content: "services:\n  web:\n    type: nginx\n  web:\n    type: apache\n",
      key: '"web"',
      first: 2,
      firstColumn: 3,
      line: 4,
      column: 3,
    },
    {
      label: "a key of a sequence-item mapping",
      content: "routes:\n  -   hostname:\n      hostname: b.test\n",
      key: '"hostname"',
      first: 2,
      firstColumn: 7,
      line: 3,
      column: 7,
    },
    {
      label: "a key whose quoted spelling decodes to an earlier plain key",
      content: 'env:\n  A: one\n  "\\u0041": two\n',
      key: '"A"',
      first: 2,
      firstColumn: 3,
      line: 3,
      column: 3,
    },
    {
      label: "a repeated literal quoted merge key",
      content: 'labels:\n  "<<": one\n  "<<": two\n',
      key: '"<<"',
      first: 2,
      firstColumn: 3,
      line: 3,
      column: 3,
    },
  ])("rejects $label at the repeated key", async ({ content, key, first, firstColumn, line, column }) => {
    const error = await parseFailure(content);
    expect(error).toBeInstanceOf(LandofileParseError);
    expect(error).toMatchObject({
      line,
      column,
      duplicateKey: {
        coordinateSpace: "authored",
        first: { line: first, column: firstColumn },
        repeated: { line, column },
      },
    });
    expect(error.message).toContain(key);
    expect(error.message).toContain(`line ${first}`);
    expect(error.message).toContain(`line ${line}`);
  });

  test("escapes a control character in the reported key", async () => {
    const error = await parseFailure('env:\n  "a\\nb": one\n  "a\\nb": two\n');
    expect(error.message).toContain(String.raw`"a\nb"`);
    expect(error.message).not.toContain("a\nb");
  });

  test("reports explicit duplicate keys on the key lines, not the value lines", async () => {
    const key = "k".repeat(1025);
    const error = await parseFailure(`items:\n  - ? ${key}\n    : one\n    ? ${key}\n    : two\n`);
    expect(error.duplicateKey).toMatchObject({
      first: { line: 2, column: 7 },
      repeated: { line: 4, column: 7 },
    });
  });

  test("reports the repeated key before parsing its value", async () => {
    const error = await parseFailure("key: &shared one\nkey: &shared two\n");
    expect(error).toBeInstanceOf(LandofileParseError);
    expect(error).toMatchObject({ line: 2, column: 1, message: expect.stringContaining('"key"') });
  });

  test("allows a same-named child indented past the first sequence-item key", async () => {
    const parsed = await Effect.runPromise(
      parse("x-items:\n  -   key:\n        key: nested\n      sibling: next\n"),
    );
    expect(parsed).toEqual({ "x-items": [{ key: { key: "nested" }, sibling: "next" }] });
  });

  test("accepts repeated bare merge keys, a literal quoted merge key, and explicit overrides", async () => {
    const content = `base: &base
  image: base
  user: root
extra: &extra
  user: www-data
service:
  <<: *base
  <<: *extra
  "<<": literal
  image: custom
`;
    const parsed = await Effect.runPromise(parse(content));
    expect(parsed).toEqual({
      base: { image: "base", user: "root" },
      extra: { user: "www-data" },
      service: { image: "custom", user: "root", "<<": "literal" },
    });
  });

  test("scopes keys to their own mapping", async () => {
    const content = `name: app
services:
  web:
    name: web
  db:
    name: db
routes:
  - name: a
    service: web
  - name: b
    service: web
`;
    const parsed = await Effect.runPromise(parse(content));
    expect(parsed).toEqual({
      name: "app",
      services: { web: { name: "web" }, db: { name: "db" } },
      routes: [
        { name: "a", service: "web" },
        { name: "b", service: "web" },
      ],
    });
  });
});
