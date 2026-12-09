import { describe, expect, test } from "bun:test";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import type { ValidationIssue } from "@lando/sdk/schema";
import { Effect, Predicate, Result } from "effect";
import { runSetVerb, runUnsetVerb } from "../../src/config-write/verbs.ts";

const source = `services:
  web:
    schedule:
      - name: report # nightly report
        every: 1h
        overlap: skip
      - name: cleanup
        every: 1d
      - name: twin
        every: 1m
      - name: twin
        every: 2m
`;

const document = () => {
  const writes: string[] = [];
  return {
    writes,
    io: {
      file: "/app/.lando.yml",
      readText: Effect.succeed(source),
      parse: (content: string) =>
        parseLandofile({ content, file: "/app/.lando.yml", cwd: "/app" }).pipe(
          Effect.map((tree) => (Predicate.isObject(tree) && !Array.isArray(tree) ? tree : {})),
        ),
      configCommand: "lando app:config",
      decode: (): Result.Result<undefined, readonly ValidationIssue[]> => Result.succeed(undefined),
      writeText: (_file: string, text: string) => Effect.sync(() => void writes.push(text)),
    },
  };
};

const set = (key: string, raw: string) => {
  const { io, writes } = document();
  return Effect.runPromise(Effect.result(runSetVerb({ ...io, key, raw, dryRun: false }))).then((result) => ({
    result,
    writes,
  }));
};

const unset = (key: string) => {
  const { io, writes } = document();
  return Effect.runPromise(Effect.result(runUnsetVerb({ ...io, key, dryRun: false }))).then((result) => ({
    result,
    writes,
  }));
};

const issuesOf = (result: Result.Result<unknown, unknown>): readonly ValidationIssue[] =>
  Result.isFailure(result) && result.failure instanceof LandofileWriteValidationError
    ? result.failure.issues
    : [];
const reasonOf = (result: Result.Result<unknown, unknown>) => issuesOf(result).map((issue) => issue.reason);

describe("selecting a list entry by a field", () => {
  test("set changes only the selected entry's field", async () => {
    const { result, writes } = await set("services.web.schedule[name=cleanup].every", "6h");
    expect(Result.isSuccess(result) && result.success.changed).toBe(true);
    expect(writes).toEqual([source.replace("every: 1d", "every: 6h")]);
  });

  test("set replaces a whole entry that keeps its name", async () => {
    const { result, writes } = await set("services.web.schedule[name=cleanup]", "{name: cleanup, every: 6h}");
    expect(Result.isSuccess(result) && result.success.value).toEqual({ name: "cleanup", every: "6h" });
    expect(writes).toEqual([source.replace("every: 1d", "every: 6h")]);
  });

  test("set of the selected field to its own value changes nothing", async () => {
    const { result, writes } = await set("services.web.schedule[name=report].name", "report");
    expect(Result.isSuccess(result) && result.success.changed).toBe(false);
    expect(writes).toEqual([]);
  });

  test.each([
    ["services.web.schedule[name=report].name", "renamed"],
    ["services.web.schedule[name=report]", "{name: renamed, every: 1h}"],
    ["services.web.schedule[name=report]", "{every: 1h}"],
    ["services.web.schedule[name=report]", "renamed"],
  ])("set %s to %s refuses to change the field that selected the entry", async (key, raw) => {
    const { result, writes } = await set(key, raw);
    expect(reasonOf(result)).toEqual(["selected-field-change"]);
    expect(issuesOf(result)[0]).toMatchObject({
      path: ["services", "web", "schedule", 0, "name"],
      suggestion:
        "Address the entry by index to change its `name`, for example `services.web.schedule[0].name`.",
    });
    expect(writes).toEqual([]);
  });

  test("set refuses an entry no name selects instead of creating it", async () => {
    const { result, writes } = await set("services.web.schedule[name=nightly].every", "1d");
    expect(reasonOf(result)).toEqual(["no-match"]);
    expect(issuesOf(result)[0]?.suggestion).toBe(
      'Append one with `services.web.schedule[+]` whose `name` is "nightly".',
    );
    expect(writes).toEqual([]);
  });

  test.each([
    ["set", () => set("services.web.schedule[name=twin].every", "5m")],
    ["unset", () => unset("services.web.schedule[name=twin].every")],
    ["unset entry", () => unset("services.web.schedule[name=twin]")],
  ])("%s refuses a name two entries share", async (_verb, run) => {
    const { result, writes } = await run();
    expect(reasonOf(result)).toEqual(["ambiguous-selector"]);
    expect(issuesOf(result)[0]?.message).toBe("Entries 2, 3 all have this `name`.");
    expect(writes).toEqual([]);
  });

  test("unset removes a field of the selected entry", async () => {
    const { result, writes } = await unset("services.web.schedule[name=report].overlap");
    expect(Result.isSuccess(result) && result.success.changed).toBe(true);
    expect(writes).toEqual([source.replace("        overlap: skip\n", "")]);
  });

  test("unset removes the selected entry", async () => {
    const { result, writes } = await unset("services.web.schedule[name=cleanup]");
    expect(Result.isSuccess(result) && result.success.changed).toBe(true);
    expect(writes).toEqual([source.replace("      - name: cleanup\n        every: 1d\n", "")]);
  });

  test("unset of an entry no name selects is a no-op", async () => {
    const { result, writes } = await unset("services.web.schedule[name=nightly]");
    expect(Result.isSuccess(result) && result.success.changed).toBe(false);
    expect(writes).toEqual([]);
  });

  test("unset refuses to remove the field that selected the entry", async () => {
    const { result, writes } = await unset("services.web.schedule[name=report].name");
    expect(reasonOf(result)).toEqual(["selected-field-change"]);
    expect(writes).toEqual([]);
  });
});
