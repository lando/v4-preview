import { expect, test } from "bun:test";
import { PortablePath } from "@lando/sdk/schema";
import { Result } from "effect";
import { resolveScratchIsolation } from "../../src/scratch-app/isolation-options.ts";

test.each(["https", "HTTPS", "git+https"])(
  "scratch admission rejects %s credentials without echoing them in the error",
  (scheme) => {
    const source = { kind: "recipe", ref: `${scheme}://private-canary@host/r.git` } as const;
    const result = resolveScratchIsolation(source, {});
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ScratchAppError", operation: "acquire" },
    });
    expect(JSON.stringify(result)).not.toContain("private-canary");
  },
);

test.each([
  { source: { kind: "fork" }, mode: "full" },
  { source: { kind: "recipe", ref: "lamp" }, mode: "baked" },
] as const)("$source.kind keeps its isolation default when a cwd target is added", ({ source, mode }) => {
  expect(resolveScratchIsolation(source, { cwdMountTarget: "/caller" })).toEqual(
    Result.succeed({ mode, cwdTarget: PortablePath.make("/caller"), excludes: [] }),
  );
});

test("explicit SDK cwd isolation does not add a named mount", () => {
  expect(resolveScratchIsolation({ kind: "fork" }, { isolate: "cwd" })).toEqual(
    Result.succeed({ mode: "cwd", cwdTarget: undefined, excludes: [] }),
  );
});

test.each([
  { source: { kind: "fork" }, isolate: "baked" },
  { source: { kind: "fork" }, isolate: "cwd" },
  { source: { kind: "recipe", ref: "lamp" }, isolate: "full" },
] as const)(
  "$source.kind with $isolate refuses caller exclusions unless it copies a fork",
  ({ source, isolate }) => {
    const excludes = resolveScratchIsolation(source, { isolate, excludes: ["build/"] });
    expect(excludes).toMatchObject({ _tag: "Failure", failure: { operation: "acquire" } });
    expect(resolveScratchIsolation(source, { isolate, excludes: [] })).toEqual(
      Result.succeed({ mode: isolate, cwdTarget: undefined, excludes: [] }),
    );
  },
);

test.each(["", "  ", "!keep/"])(
  "an invalid caller pattern %j names its one-based --exclude argument",
  (pattern) => {
    const result = resolveScratchIsolation({ kind: "fork" }, { excludes: ["build/", pattern] });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ScratchAppError", operation: "acquire" },
    });
    expect(Result.isFailure(result) ? result.failure.message : "").toStartWith(
      "Invalid --exclude argument 2: ",
    );
  },
);
