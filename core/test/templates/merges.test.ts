import { expect, test } from "bun:test";
import type { TemplateScopes } from "@lando/scaffold/template";
import { Effect } from "effect";
import { mergeContent as mergeFile, renderMerge } from "../../src/cli/templates/merges.ts";

type MergeInput = Parameters<typeof mergeFile>;

const mergeContent = (
  merge: MergeInput[0],
  text: MergeInput[1],
  marker: string,
  owner: MergeInput[3] = "project",
) => mergeFile(merge, text, marker, owner).pipe(Effect.map(({ content }) => content));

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

test.each([
  ["a value that is not a single one", "env", { VALUE: null }, "VALUE must render to text"],
  ["a nested value", "env", { VALUE: { nested: true } }, "VALUE must render to text"],
  ["an invalid variable name", "env", { "MY SITE_TOKEN": "x" }, '"MY SITE_TOKEN" is not a valid environment'],
] as const)("blames the template for %s in an env merge", async (_reason, format, set, message) => {
  const scopes: TemplateScopes = {
    host: { os: "linux", arch: "x64" },
    template: { id: "demo", version: "1.0.0" },
    destination: { name: "demo", path: "/demo" },
    instance: "demo",
    mode: "new",
    project: {},
    answers: {},
    values: {},
  };
  const at = { location: "Step 1", marker: "demo:demo" };
  const error = await Effect.runPromise(
    Effect.flip(renderMerge({ format, path: ".env", set }, ".env", scopes, at)),
  );
  expect(error).toMatchObject({
    _tag: "TemplateManifestError",
    message: expect.stringContaining(`Step 1, merge .env: ${message}`),
  });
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
test("keeps an identical text block and refuses a changed one", async () => {
  const merge = { format: "text" as const, path: "site.txt", block: "body" };
  const text = await Effect.runPromise(mergeContent(merge, "existing", "demo:one"));
  expect(text).toContain("existing\n# >>> lando:demo:one >>>");
  expect(await Effect.runPromise(mergeContent(merge, text, "demo:one"))).toBe(text);
  const windows = text.replaceAll("\n", "\r\n");
  expect(await Effect.runPromise(mergeContent(merge, windows, "demo:one"))).toBe(windows);
  for (const edited of [text.replace("body", "mine"), text.replace("# <<< lando:demo:one <<<\n", "")])
    expect(await Effect.runPromise(Effect.flip(mergeContent(merge, edited, "demo:one")))).toMatchObject({
      _tag: "TemplateConflictError",
      path: "site.txt",
    });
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

const secret = "user-sentinel";
const differs = (key: string) => `already sets ${key} to a different value.`;
test.each([
  ["json", `{"scripts":{"dev":"${secret}"}}`, { scripts: { dev: "x" } }, differs("scripts.dev")],
  ["json", `{"a.b":{"c d":"${secret}"}}`, { "a.b": { "c d": "x" } }, differs('["a.b"]["c d"]')],
  [
    "json",
    `{"files":["${secret}"]}`,
    { files: "x" },
    "already sets files to a list, but this template sets text.",
  ],
  ["json", `{"a":"${secret}"}`, { a: { b: 1 } }, "already sets a to text, but this template sets a mapping."],
  ["json", `["${secret}"]`, { a: 1 }, "holds a list, but this template adds a mapping."],
  ["json", `{\n  "a": "${secret}",\n  "a": 1\n}`, { b: 1 }, "sets a more than once, again on line 3."],
  [
    "json",
    `{\n  "a": "${secret}",\n  "id": 9007199254740993\n}`,
    { b: 1 },
    "has a number on line 3 that Lando can't keep exactly.",
  ],
  ["json", `{\n  // ${secret}\n}`, { b: 1 }, "isn't JSON that Lando can read. The problem is on line 2."],
  [
    "yaml",
    `app:\n  - ${secret}\n`,
    { app: { b: 1 } },
    "already sets app to a list, but this template sets a mapping.",
  ],
  [
    "yaml",
    `x: ${secret}\nid: 9007199254740993\n`,
    { b: 1 },
    "has a number on line 2 that Lando can't keep exactly.",
  ],
  [
    "yaml",
    `x: 1\napp:\n  tags: [${secret}]\n`,
    { app: { tags: ["b"] } },
    "writes app.tags on line 3 in flow style ([...] or {...}), which Lando can't add to.",
  ],
  [
    "yaml",
    `base: &base\n  key: ${secret}\napp: *base\n`,
    { app: { b: 1 } },
    "sets app through a YAML alias, merge key or tag on line 3, which Lando can't add to.",
  ],
  [
    "yaml",
    `base: &base\n  sub:\n    key: ${secret}\napp:\n  <<: *base\n`,
    { app: { sub: { b: 1 } } },
    "sets app.sub through a YAML alias, merge key or tag on line 5, which Lando can't add to.",
  ],
  ["yaml", `x: 1\n${secret}\n`, { b: 1 }, "isn't YAML that Lando can read. The problem is on line 2."],
  ["env", `# hi\nTOKEN=${secret}\n`, { TOKEN: "x" }, differs("TOKEN")],
  [
    "env",
    `A=1\nexport TOKEN=${secret}\n`,
    { B: "x" },
    "has something other than NAME=value, a comment or a blank on line 2, so Lando can't edit it safely.",
  ],
] as const)(
  "says why a %s merge into %j is refused without repeating the user's value",
  async (format, text, set, reason) => {
    const refusal = (owner: "project" | "run") =>
      Effect.runPromise(Effect.flip(mergeContent({ format, path: "config", set }, text, "demo", owner)));
    const error = await refusal("project");
    expect(error).toMatchObject({
      _tag: "TemplateConflictError",
      path: "config",
      message: `config ${reason}`,
    });
    expect(error.remediation).toContain("leave this template out");
    expect(JSON.stringify([error.message, error.remediation, error])).not.toContain(secret);
    // Against a file from the same run, the author has to fix it.
    const own = await refusal("run");
    expect(own.message).toBe(`This template's own config ${reason}`);
    expect(own.remediation).toStartWith("This is a mistake in the template.");
  },
);

test("an empty flow collection is removed rather than rewritten", async () => {
  const error = await Effect.runPromise(
    Effect.flip(
      mergeContent({ format: "yaml", path: "site.yml", set: { tags: ["a"] } }, "tags: []\n", "demo"),
    ),
  );
  expect(error.remediation).toContain("Remove tags so Lando can write it.");
  expect(
    await Effect.runPromise(
      mergeContent({ format: "yaml", path: "site.yml", set: { tags: ["a"] } }, "", "demo"),
    ),
  ).toBe("tags:\n  - a\n");
});
