import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mergeContent } from "../../src/cli/templates/merges.ts";

test("preserves existing YAML comments when adding nested keys and array members", async () => {
  const merged = await Effect.runPromise(
    mergeContent(
      {
        format: "yaml",
        path: "site.yml",
        set: { app: { enabled: true, items: ["one", "two"] }, name: "demo" },
      },
      "# site\napp:\n  items:\n    - one # keep\n",
      "demo",
    ),
  );
  expect(merged).toEqual(
    "# site\napp:\n  items:\n    - one # keep\n    - two\n  enabled: true\nname: demo\n",
  );
});
test("adds JSON keys without duplicating array elements", async () => {
  const merged = await Effect.runPromise(
    mergeContent(
      { format: "json", path: "site.json", set: { app: { items: ["one", "two"] } } },
      '{"app":{"items":["one"],"keep":true}}',
      "demo",
    ),
  );
  expect(JSON.parse(merged)).toEqual({ app: { items: ["one", "two"], keep: true } });
});
test("appends env keys without re-encoding existing lines", async () => {
  const merged = await Effect.runPromise(
    mergeContent(
      { format: "env", path: ".env", set: { NAME: "site", PORT: 80 } },
      "# comment\nNAME='site'",
      "demo",
    ),
  );
  expect(merged).toEqual("# comment\nNAME='site'\nPORT=80\n");
});
test("writes plain-decimal env numbers and accepts the same value on a later merge", async () => {
  const merge = { format: "env" as const, path: ".env", set: { SMALL: 0.0000001, LARGE: 1e21 } };
  const written = "SMALL=0.0000001\nLARGE=1000000000000000000000\n";
  expect(await Effect.runPromise(mergeContent(merge, undefined, "demo"))).toBe(written);
  expect(await Effect.runPromise(mergeContent(merge, "SMALL=0.0000001\n", "demo"))).toBe(written);
  expect(await Effect.runPromise(mergeContent(merge, written, "demo"))).toBe(written);
  const older = "SMALL=1e-7\nLARGE=1e+21\n";
  expect(await Effect.runPromise(mergeContent(merge, older, "demo"))).toBe(older);
  expect(
    await Effect.runPromise(Effect.flip(mergeContent(merge, "SMALL=0.0000002\n", "demo"))),
  ).toMatchObject({ _tag: "TemplateConflictError", path: ".env" });
});

test.each([null, { nested: true }])("refuses non-scalar env values (%j)", async (value) => {
  const merge = { format: "env" as const, path: ".env", set: { VALUE: value } };
  const result = await Effect.runPromise(Effect.flip(mergeContent(merge, undefined, "demo")));
  expect(result).toMatchObject({ _tag: "TemplateConflictError", path: ".env" });
});

test("preserves JSON numbers through creation and a later additive merge", async () => {
  const merge = { format: "json" as const, path: "site.json", set: { small: 0.0000001, large: 1e21 } };
  const written = await Effect.runPromise(mergeContent(merge, undefined, "demo"));
  expect(JSON.parse(written)).toEqual(merge.set);
  expect(await Effect.runPromise(mergeContent(merge, written, "demo"))).toBe(written);
  const appended = await Effect.runPromise(
    mergeContent({ ...merge, set: { enabled: true } }, written, "demo"),
  );
  expect(JSON.parse(appended)).toEqual({ ...merge.set, enabled: true });
});

test("refuses changes to existing scalar values", async () => {
  const result = await Effect.runPromise(
    Effect.flip(
      mergeContent({ format: "json", path: "site.json", set: { name: "new" } }, '{"name":"old"}', "demo"),
    ),
  );
  expect(result._tag).toBe("TemplateConflictError");
});
test("refuses a second text block for the same instance", async () => {
  const merge = { format: "text" as const, path: "site.txt", block: "body" };
  const text = await Effect.runPromise(mergeContent(merge, "existing", "demo:one"));
  expect(text).toContain("existing\n# >>> lando:demo:one >>>");
  expect((await Effect.runPromise(Effect.flip(mergeContent(merge, text, "demo:one"))))._tag).toBe(
    "TemplateConflictError",
  );
});

test("rejects mapping additions to an existing array", async () => {
  const result = await Effect.runPromise(
    Effect.flip(
      mergeContent(
        { format: "json", path: "site.json", set: { pages: { extra: true } } },
        '{"pages":[]}',
        "demo",
      ),
    ),
  );
  expect(result._tag).toBe("TemplateConflictError");
});

test.each([
  ["externalId: 9007199254740993 # keep\n", { externalId: 9007199254740992, enabled: true }],
  ["externalId: &id 9007199254740993 # keep\nalias: *id\n", { alias: 9007199254740992, enabled: true }],
  ["amount: 0.1234567890123456789\n", { enabled: true }],
  ["counts: [-0, 1]\n", { enabled: true }],
] as const)("refuses prior YAML with lossy numeric literals (%s)", async (prior, set) => {
  const result = await Effect.runPromise(
    Effect.flip(mergeContent({ format: "yaml", path: "site.yml", set }, prior, "demo")),
  );
  expect(result).toMatchObject({ _tag: "TemplateConflictError", path: "site.yml" });
});

test("preserves comments, exact numeric spellings and aliases in prior YAML", async () => {
  const prior = "# keep\namount: &amount 0001.2500 # keep too\nalias: *amount\nordinary: 0.1\n";
  const result = await Effect.runPromise(
    mergeContent(
      { format: "yaml", path: "site.yml", set: { alias: 1.25, ordinary: 0.1, enabled: true } },
      prior,
      "demo",
    ),
  );
  expect(result).toEqual(`${prior}enabled: true\n`);
});
