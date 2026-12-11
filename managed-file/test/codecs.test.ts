import { describe, expect, test } from "bun:test";
import { ManagedFileError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option } from "effect";

import { encode } from "../src/codecs.ts";

const run = <A>(effect: Effect.Effect<A, ManagedFileError>): Promise<A> => Effect.runPromise(effect);

const failure = async <A>(effect: Effect.Effect<A, ManagedFileError>): Promise<ManagedFileError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    if (error instanceof ManagedFileError) return error;
  }
  throw new Error("expected a ManagedFileError failure");
};

describe("managed-file codecs", () => {
  test("encodes every declared format with unsupported errors for toml/ini", async () => {
    const verbatim = "export const value = 1;\n";

    expect(await run(encode("text", verbatim))).toBe(verbatim);
    expect(await run(encode("javascript", verbatim))).toBe(verbatim);
    expect(await run(encode("typescript", verbatim))).toBe(verbatim);
    expect(await run(encode("json", { value: 1 }))).toBe('{\n  "value": 1\n}\n');
    expect(await run(encode("env", { VALUE: "one" }))).toBe("VALUE=one\n");
    expect(await run(encode("yaml", { name: "app", runtime: 4 }))).toBe("name: app\nruntime: 4\n");
    expect(await run(encode("landofile", { name: "app", services: { web: { type: "php:8.3" } } }))).toBe(
      "name: app\nservices:\n  web:\n    type: php:8.3\n",
    );
    for (const format of ["toml", "ini"] as const) {
      const error = await failure(encode(format, { value: 1 }));
      expect(error.reason).toBe("format");
      expect(error.remediation).toContain("not supported");
    }
  });

  test("quotes env values with escapes and rejects non-POSIX keys", async () => {
    const env = { MESSAGE: 'hello "world"', PATH_VALUE: "one\\two", MULTILINE: "one\ntwo", EMPTY: "" };
    expect(await run(encode("env", env))).toBe(
      'MESSAGE=\'hello "world"\'\nPATH_VALUE=\'one\\two\'\nMULTILINE="one\\ntwo"\nEMPTY=""\n',
    );

    const invalid = await failure(encode("env", { "MY-KEY": "1" }, { operation: "plan" }));
    expect(invalid.reason).toBe("format");
    expect(invalid.operation).toBe("plan");
  });
});
