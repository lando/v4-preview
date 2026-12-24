import { describe, expect, test } from "bun:test";
import type { BoundText, SecretFileSource } from "@lando/sdk/schema";
import { Effect } from "effect";
import { alignBoundText, secretFileRedaction } from "../src/delivered-secrets.ts";
import { makeRedactionService } from "../src/service.ts";

const reference = (name: string) => ({ reference: name, encoding: "raw" }) as const;
const file = { kind: "file", path: "/app/secret" } as SecretFileSource;
const composed = (...parts: BoundText["parts"]): SecretFileSource => ({
  kind: "value",
  value: { _tag: "BoundText", parts },
});

/** What a process prints, as Lando shows it after the file's text was registered. */
const printed = (source: SecretFileSource, content: string | Uint8Array, output: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const redaction = makeRedactionService();
      const values = secretFileRedaction(
        source,
        typeof content === "string" ? new TextEncoder().encode(content) : content,
      );
      yield* redaction.registerValues(values.substring);
      yield* redaction.registerValues(values.wholeToken, { match: "whole-token" });
      return (yield* redaction.forProfile("secrets")).redactString(output);
    }),
  );

describe("alignBoundText", () => {
  test.each([
    [
      "one secret between literals",
      ["postgres://app:", reference("A"), "@db/app"],
      "postgres://app:pw@db/app",
      ["pw"],
    ],
    ["several secrets", [reference("A"), ":", reference("B")], "user:pw", ["user", "pw"]],
    [
      "adjacent secrets, which cannot be told apart",
      ["[", reference("A"), reference("B"), "]"],
      "[abcd]",
      ["abcd"],
    ],
    [
      "an encoded secret in both forms",
      ["postgres://app:", { reference: "A", encoding: "uri-component" }, "@db/app"],
      "postgres://app:p%40ss%2Fword@db/app",
      ["p%40ss%2Fword", "p@ss/word"],
    ],
    [
      "an encoded secret beside a raw one that holds a percent sign",
      [{ reference: "A", encoding: "uri-component" }, reference("B")],
      "a%40b50%",
      ["a%40b50%"],
    ],
    [
      "three secrets that align one way",
      [reference("A"), ":", reference("B"), "@", reference("C")],
      "user:pw@host",
      ["user", "pw", "host"],
    ],
    [
      "both readings of a secret that holds the literal",
      [reference("A"), ":", reference("B")],
      "a:b:c",
      ["a", "b:c", "c", "a:b"],
    ],
  ] satisfies ReadonlyArray<readonly [string, BoundText["parts"], string, string[]]>)(
    "finds %s",
    (_label, parts, text, expected) => {
      expect([...(alignBoundText(parts, text) ?? [])].sort()).toEqual([...expected].sort());
    },
  );

  test.each(["mysql://app:pw@db/app", "postgres://app:pw@db", "postgres://app:"])(
    "does not match other text: %s",
    (text) => {
      expect(alignBoundText(["postgres://app:", reference("A"), "@db/app"], text)).toBeUndefined();
    },
  );
});

test.each([
  [
    "three references",
    composed(reference("A"), ":", reference("B"), ":", reference("C")),
    "one:tw:o-secret:three-of-them",
  ],
  ["two references with three readings", composed(reference("A"), ":", reference("B")), "on:e-:secret:two"],
])("text that aligns more than one way is masked whole: %s", async (_label, source, text) => {
  expect(
    alignBoundText(
      source.kind === "value" && source.value._tag === "BoundText" ? source.value.parts : [],
      text,
    ),
  ).toBeUndefined();
  expect(await printed(source, text, `got ${text}.`)).toBe("got [redacted].");
});

describe("secret file output", () => {
  test("masks an encoded reference as a program prints it after decoding", async () => {
    const source = composed("postgres://app:", { reference: "PW", encoding: "uri-component" }, "@db/app");
    const output = await printed(source, "postgres://app:p%40s%2Fw@db/app", "decoded p@s/w raw p%40s%2Fw");
    expect(output).toBe("decoded [redacted] raw [redacted]");
  });

  test("masks a composed file's secret when a program prints it alone, not the public text", async () => {
    const source = composed("//registry.npmjs.org/:_authToken=", reference("NPM"), "\n");
    const content = "//registry.npmjs.org/:_authToken=npm_canary\n";
    expect(await printed(source, content, "token npm_canary from //registry.npmjs.org/")).toBe(
      "token [redacted] from //registry.npmjs.org/",
    );
  });

  test.each([
    ["alone", (value: string) => value],
    ["as a shell assignment", (value: string) => `DB_PASSWORD='${value}'`],
    ["as JSON", (value: string) => JSON.stringify({ password: value, user: "app" })],
    ["as text encoded in JSON", (value: string) => JSON.stringify({ line: `password="${value}"` })],
  ])("masks all of a secret that contains quotes when printed %s", async (_label, print) => {
    const output = await printed(file, 'long-quoted"tail-of-it\n', print('long-quoted"tail-of-it'));
    expect(output).toContain("[redacted]");
    expect(output).not.toMatch(/long-quoted|tail-of-it/u);
  });

  test("masks a short host secret as a word and leaves words that contain it", async () => {
    expect(await printed(file, "pass\n", "pass passwords")).toBe("[redacted] passwords");
  });

  test("masks a long host secret inside other text", async () => {
    expect(await printed(file, "0123456789abcdef\n", "x0123456789abcdefx")).toBe("x[redacted]x");
  });

  test("masks the body lines of a key and leaves its boundaries and short lines", async () => {
    const key = "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\nshort8ch\nab==\n-----END KEY-----\n";
    expect(await printed(file, key, key)).toBe(
      "-----BEGIN KEY-----\n[redacted]\n[redacted]\nab==\n-----END KEY-----\n",
    );
  });

  test("registers at most 16 KiB of a file", () => {
    const line = "x".repeat(1023);
    const content = new TextEncoder().encode(Array.from({ length: 64 }, (_, i) => `${line}${i}`).join("\n"));
    const { substring, wholeToken } = secretFileRedaction(file, content);
    expect([...substring, ...wholeToken].join("").length).toBeLessThanOrEqual(16 * 1024);
    expect(substring.length).toBeGreaterThan(0);
  });

  test("registers nothing for bytes that are not text", () => {
    expect(secretFileRedaction(file, new Uint8Array([0xff, 0xfe, 0x00, 0x80]))).toEqual({
      substring: [],
      wholeToken: [],
    });
  });
});
