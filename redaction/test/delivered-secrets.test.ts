import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { type BoundText, SECRET_FILE_MAX_BYTES, type SecretFileSource } from "@lando/sdk/schema";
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
    ["the rest of the URL", composed("postgres://", reference("REST"))],
    ["the user and password", composed("postgres://", reference("LOGIN"), "@db/app")],
  ])("masks a URL's password alone when a reference supplies %s", async (_label, source) => {
    expect(await printed(source, "postgres://app:hazel-dune@db/app", "password hazel-dune, host db")).toBe(
      "password [redacted], host db",
    );
  });

  test.each([
    ["the URL up to it", composed(reference("START"), "@git.example/app")],
    ["the URL after its scheme", composed("https:", reference("REST"))],
  ])("masks a token used as a URL's user name when a reference supplies %s", async (_label, source) => {
    expect(await printed(source, "https://glpat-canary-77@git.example/app", "token glpat-canary-77")).toBe(
      "token [redacted]",
    );
  });

  test("shows a password that the Landofile itself holds, next to a secret host", async () => {
    const source = composed("postgres://app:drupal11@", reference("HOST"), "/app");
    const output = await printed(
      source,
      "postgres://app:drupal11@my-drupal11/app",
      "drupal11 at my-drupal11",
    );
    expect(output).toBe("drupal11 at [redacted]");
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

  const lines = (count: number, width: number) =>
    Array.from({ length: count }, (_, index) => `${index}-${"x".repeat(width)}`.slice(0, width - 1));
  /** Text without a repeating pattern, as a key has. */
  const keyText = (length: number) =>
    Array.from({ length: Math.ceil(length / 64) }, (_, index) => sha256Hex(`${index}`))
      .join("")
      .slice(0, length);
  const store: SecretFileSource = { kind: "value", value: { _tag: "SecretRef", reference: "KEY" } };

  test.each([
    ["one line", file, keyText(SECRET_FILE_MAX_BYTES)],
    ["one line from a store", store, keyText(SECRET_FILE_MAX_BYTES)],
    ["1,024 lines", file, lines(SECRET_FILE_MAX_BYTES / 64, 64).join("\n")],
    ["4,096 lines", file, lines(SECRET_FILE_MAX_BYTES / 16, 16).join("\n")],
    ["a long line before short ones", file, [keyText(40_000), ...lines(300, 64)].join("\n")],
  ])("masks all of the largest file Lando delivers: %s", async (_label, source, content) => {
    expect(new TextEncoder().encode(content).byteLength).toBeLessThanOrEqual(SECRET_FILE_MAX_BYTES);
    const output = await printed(source, content, content);
    expect(new Set(output.split("\n"))).toEqual(new Set(["[redacted]"]));
  });

  test("registers a repeated line once", () => {
    const content = new TextEncoder().encode("a-line-long-enough\nshort-8c\n".repeat(50));
    expect(secretFileRedaction(file, content)).toEqual({
      substring: ["a-line-long-enough"],
      wholeToken: ["short-8c"],
    });
  });

  test.each(["é", "€", "😀"])("masks a file that the read limit cut inside %s", async (character) => {
    const bytes = new TextEncoder().encode(`first-line-long-enough\nsecond-line-long-enough-${character}`);
    const width = new TextEncoder().encode(character).byteLength;
    for (let missing = 1; missing < width; missing += 1)
      expect(
        await printed(
          file,
          bytes.slice(0, -missing),
          `first-line-long-enough second-line-long-enough-${character}`,
        ),
      ).toBe(`[redacted] [redacted]${character}`);
  });

  test.each([
    ["inside the text", [0x61, 0xe2, 0x82, 0x61]],
    ["at its end", [0x61, 0x62, 0x63, 0xff]],
  ])("registers nothing for text with bytes that are not UTF-8 %s", (_label, bytes) => {
    expect(secretFileRedaction(file, new Uint8Array(bytes))).toEqual({ substring: [], wholeToken: [] });
  });

  test("registers nothing for bytes that are not text", () => {
    expect(secretFileRedaction(file, new Uint8Array([0xff, 0xfe, 0x00, 0x80]))).toEqual({
      substring: [],
      wholeToken: [],
    });
  });
});
