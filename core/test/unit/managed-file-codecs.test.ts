import { describe, expect, test } from "bun:test";
import { encode } from "@lando/managed-file/codecs";
import { ManagedFileError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";

const run = <A>(effect: Effect.Effect<A, ManagedFileError>): Promise<A> => Effect.runPromise(effect);

const failure = async <A>(effect: Effect.Effect<A, ManagedFileError>): Promise<ManagedFileError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    if (error instanceof ManagedFileError) return error;
  }
  throw new Error("expected a ManagedFileError failure");
};

describe("managed-file codecs — encode", () => {
  test("text is written verbatim", async () => {
    expect(await run(encode("text", "hello\nworld\n"))).toBe("hello\nworld\n");
  });

  test("javascript and typescript are written verbatim", async () => {
    expect(await run(encode("javascript", "export const x = 1;\n"))).toBe("export const x = 1;\n");
    expect(await run(encode("typescript", "export const x: number = 1;\n"))).toBe(
      "export const x: number = 1;\n",
    );
  });

  test("json pretty-prints with a trailing newline", async () => {
    expect(await run(encode("json", { a: 1, b: ["x"] }))).toBe('{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}\n');
  });

  test("env emits KEY=value lines with a trailing newline", async () => {
    expect(await run(encode("env", { FOO: "bar", NUM: 42 }))).toBe("FOO=bar\nNUM=42\n");
  });

  test.each([
    ["two words", "A='two words'"],
    ["a#b", "A='a#b'"],
    ['a"b', "A='a\"b'"],
    ["a'b", 'A="a\'b"'],
    ["$HOME", "A='$HOME'"],
    ["${NAME}", "A='${NAME}'"],
    ["a\\b", "A='a\\b'"],
    ["a=b", "A=a=b"],
    ["a\nb", 'A="a\\nb"'],
    ["a\tb", "A='a\tb'"],
    ["a'b\"c$d", 'A="a\'b\\"c\\$d"'],
    ["", 'A=""'],
  ])("env quotes %p as %p", async (value, expected) => {
    const text = await run(encode("env", { A: value }));
    expect(text).toBe(`${expected}\n`);
  });

  test.each(["MY-KEY", "my.key", "1KEY", "has space"])("env rejects non-POSIX key %p", async (key) => {
    const error = await failure(encode("env", { [key]: "value" }));
    expect(error.reason).toBe("format");
    expect(error.remediation).toContain("POSIX environment-variable name");
  });

  test("yaml and landofile delegate to the @lando/sdk/landofile serializer", async () => {
    expect(await run(encode("yaml", { name: "app", runtime: 4 }))).toBe("name: app\nruntime: 4\n");
    expect(await run(encode("landofile", { name: "app", services: { web: { type: "php:8.3" } } }))).toBe(
      "name: app\nservices:\n  web:\n    type: php:8.3\n",
    );
  });

  test("toml and ini fail with reason format", async () => {
    for (const format of ["toml", "ini"] as const) {
      const error = await failure(encode(format, { a: 1 }));
      expect(error.reason).toBe("format");
      expect(error.remediation).toContain("not supported");
    }
  });

  test("a non-emittable structured value or non-string text fails with reason format", async () => {
    expect((await failure(encode("yaml", { bad: Number.POSITIVE_INFINITY }))).reason).toBe("format");
    expect((await failure(encode("text", { not: "a string" }))).reason).toBe("format");
    expect((await failure(encode("toml", { a: 1 }, { operation: "apply" }))).operation).toBe("apply");
  });
});
