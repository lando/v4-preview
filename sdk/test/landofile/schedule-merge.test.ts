import { describe, expect, test } from "bun:test";
import { mergeLandofiles, override, reset } from "@lando/sdk/landofile";
import { ScheduleConfig } from "@lando/sdk/schema";
import { Schema } from "effect";

const job = (name: string, fields: Record<string, unknown> = {}) => ({
  name,
  every: "@hourly",
  run: "true",
  ...fields,
});
const web = (schedule: unknown) => ({ services: { web: { schedule } } });
const merged = (...layers: ReadonlyArray<unknown>): unknown => {
  const document: unknown = mergeLandofiles(layers.map(web));
  return Schema.decodeUnknownSync(
    Schema.Struct({ services: Schema.Struct({ web: Schema.Struct({ schedule: Schema.Unknown }) }) }),
  )(document).services.web.schedule;
};

describe("schedule layer merge", () => {
  test("merges same-name jobs in place and appends new names in the higher layer's order", () => {
    expect(
      merged([job("a"), job("b"), job("c")], [job("d"), { name: "b", every: "@daily" }, job("e")]),
    ).toEqual([job("a"), job("b", { every: "@daily" }), job("c"), job("d"), job("e")]);
  });

  test("a higher user moves the matched job and keeps its other fields", () => {
    expect(merged([job("a", { run: ["php", "cron.php"] })], [{ name: "a", user: "www-data" }])).toEqual([
      job("a", { run: ["php", "cron.php"], user: "www-data" }),
    ]);
  });

  test("a reset field removes it from the matched job only", () => {
    expect(
      merged([job("a", { user: "node" }), job("b", { user: "node" })], [{ name: "a", user: reset() }]),
    ).toEqual([job("a"), job("b", { user: "node" })]);
  });

  test("a higher argv run replaces the lower argv run instead of merging its items", () => {
    expect(merged([job("a", { run: ["php", "cron.php", "--all"] })], [{ name: "a", run: ["true"] }])).toEqual(
      [job("a", { run: ["true"] })],
    );
  });

  test.each([
    ["an override", override([job("c")]), [job("c")]],
    ["an empty list", [], []],
  ])("%s replaces the inherited jobs", (_label, higher, expected) => {
    expect(merged([job("a"), job("b")], higher)).toEqual(expected);
  });

  test("a reset removes the inherited list", () => {
    expect(mergeLandofiles([web([job("a")]), { services: { web: { schedule: reset() } } }])).toEqual({
      services: { web: {} },
    });
  });

  test("an empty middle layer drops jobs that only lower layers declared", () => {
    expect(merged([job("a")], [], [job("b")])).toEqual([job("b")]);
  });

  test.each([
    ["a missing name", { every: "@daily", run: "true" }],
    ["a template name", job("{{ recipe.job }}")],
  ])("%s in either layer makes the higher list replace the lower list", (_label, unkeyed) => {
    expect(merged([job("a"), unkeyed], [job("a", { every: "@daily" })])).toEqual([
      job("a", { every: "@daily" }),
    ]);
    expect(merged([job("a")], [unkeyed])).toEqual([unkeyed]);
  });

  test.each([
    ["the higher layer", [job("a")], [job("a", { run: "one" }), job("a", { run: "two" })]],
    ["a new name in the higher layer", [job("b")], [job("a", { run: "one" }), job("a", { run: "two" })]],
    [
      "the lower layer",
      [job("a", { run: "one" }), job("a", { run: "two" })],
      [job("a", { every: "@daily" })],
    ],
  ])("repeated names within %s survive the merge and fail validation", (_label, lower, higher) => {
    const schedule = merged(lower, higher);
    const names = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })))(schedule);
    expect(names.filter(({ name }) => name === "a")).toHaveLength(2);
    expect(() => Schema.decodeUnknownSync(ScheduleConfig)(schedule)).toThrow(
      'Schedule job name "a" is already used on this service.',
    );
  });
});
