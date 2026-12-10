import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { prepareLocalInclude } from "../../src/config-write/include-edit.ts";

const prepare = (source: string, includePath = ".lando/new.yml", file = "/app/.lando.yml") =>
  Effect.runPromise(Effect.result(prepareLocalInclude({ file, source, includePath })));

test("appends after a commented block list, keeping indentation, CRLF, and final newline style", async () => {
  const source = [
    "# root",
    "name: demo",
    "includes: # list",
    "    - '.lando/first.yml' # first",
    "    # conditional entry",
    "    - source: .lando/conditional.yml",
    "      when: false # disabled",
    "# router settings",
    "router: false",
  ].join("\r\n");
  const expected = source.replace(
    "      when: false # disabled",
    "      when: false # disabled\r\n    - .lando/new.yml",
  );
  expect(await prepare(source)).toEqual(Result.succeed({ kind: "inserted", content: expected }));
  expect(await prepare(expected)).toEqual(Result.succeed({ kind: "duplicate" }));
  expect(await prepare("name: demo\nincludes:\n  - .lando/first.yml")).toEqual(
    Result.succeed({
      kind: "inserted",
      content: "name: demo\nincludes:\n  - .lando/first.yml\n  - .lando/new.yml",
    }),
  );
});

test.each([
  ["name: demo # root\n", "name: demo # root\nincludes:\n  - .lando/new.yml\n"],
  [
    "name: demo\nx-notes: |\n  notes\n  # note\n# outside\n",
    "name: demo\nx-notes: |\n  notes\n  # note\nincludes:\n  - .lando/new.yml\n# outside\n",
  ],
  ["includes: [] # list\n", "includes: # list\n  - .lando/new.yml\n"],
  [
    "includes: [] # list\nservices: !override {} # authored directive\n",
    "includes: # list\n  - .lando/new.yml\nservices: !override {} # authored directive\n",
  ],
  [
    'includes: [".lando/one # two.yml", ] # list\n',
    'includes: [".lando/one # two.yml", .lando/new.yml, ] # list\n',
  ],
  [
    "includes:\n  - source: .lando/compose.yml\n    kind: compose\n",
    "includes:\n  - source: .lando/compose.yml\n    kind: compose\n  - .lando/new.yml\n",
  ],
])("inserts one include while retaining authored bytes in %s", async (source, content) => {
  expect(await prepare(source)).toEqual(Result.succeed({ kind: "inserted", content }));
});

test.each([
  "includes: [./.lando/new.yml] # existing\n",
  "includes:\n  - source: .lando/new.yml\n    kind: landofile\n    when: true\n",
  "includes: [sub/../.lando/new.yml] # lexical alias\n",
  "includes: [/app/.lando/new.yml] # absolute\n",
  "includes: [../app/.lando/new.yml] # parent-relative\n",
])("recognizes the same unconditional native include in %s", async (source) => {
  expect(await prepare(source)).toEqual(Result.succeed({ kind: "duplicate" }));
});

test.skipIf(process.platform !== "win32")("recognizes a native Windows absolute include", async () => {
  expect(
    await prepare("includes: ['C:\\app\\.lando\\new.yml']\n", ".lando/new.yml", "C:\\app\\.lando.yml"),
  ).toEqual(Result.succeed({ kind: "duplicate" }));
});

test.each([
  "/tmp/fragment.yml",
  "//server/share/fragment.yml",
  "C:fragment.yml",
  ".lando/NUL.yml",
  "COM1/fragment.yml",
  "..\\fragment.yml",
  "../fragment.yml",
  ".lando/../fragment.yml",
  ".. /fragment.yml",
  "github:org/repo/fragment.yml",
  "git@host/fragment.yml",
  "fragment.json",
  "fragment\n.yml",
  "{{ env.PATH }}.yml",
  "./.lando.yml",
  ".LANDO.YML",
])("refuses unsafe include path %j", async (includePath) => {
  expect(await prepare("name: demo\n", includePath)).toMatchObject({
    failure: { _tag: "LandofileWriteValidationError", path: "includes" },
  });
});

test.each([
  ["includes: null\n", ["includes"]],
  ["includes: .lando/new.yml\n", ["includes"]],
  ["includes: [.lando/new.yml, false]\n", ["includes", 1]],
  ["includes:\n  - source: .lando/other.yml\n    when: 5\n", ["includes", 0, "when"]],
] as const)("rejects malformed includes before checking for a duplicate in %s", async (source, path) => {
  expect(await prepare(source)).toMatchObject({
    failure: {
      _tag: "LandofileWriteValidationError",
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    },
  });
});

test.each([
  ["includes:\n  - source: .lando/new.yml\n    when: false\n", ["includes", 0, "when"]],
  ["includes:\n  - source: .lando/new.yml\n    when: '{{ true }}'\n", ["includes", 0, "when"]],
  [
    "includes:\n  - .lando/new.yml\n  - source: ./.lando/new.yml\n    kind: tooling\n",
    ["includes", 1, "kind"],
  ],
  ["includes:\n  - source: .lando/new.yml\n    kind: compose\n  - .lando/new.yml\n", ["includes", 0, "kind"]],
  ["includes:\n  - source: .lando/new.yml\n    optional: true\n", ["includes", 0]],
  ["include: [./.lando/new.yml]\nincludes: [.lando/new.yml]\n", ["include", 0]],
  ["include: [/app/.lando/new.yml]\n", ["include", 0]],
  ["include: [../app/.lando/new.yml]\n", ["include", 0]],
  ["toolingIncludes:\n  example:\n    file: /app/.lando/new.yml\n", ["toolingIncludes", "example", "file"]],
  ["toolingIncludes:\n  example:\n    file: .lando/new.yml\n", ["toolingIncludes", "example", "file"]],
  [
    "toolingIncludes:\n  example:\n    file: !override .lando/new.yml\n",
    ["toolingIncludes", "example", "file"],
  ],
] as const)("refuses same-path conflicts in %s", async (source, path) => {
  expect(await prepare(source)).toMatchObject({
    failure: {
      _tag: "LandofileWriteValidationError",
      issues: [expect.objectContaining({ path })],
      remediation: expect.stringContaining("lando app:config edit"),
    },
  });
});

test.each([
  ["includes: !override [.lando/new.yml]\n", "directive"],
  ["includes: !reset\n", "directive"],
  ["other: &list [.lando/first.yml]\nincludes: *list # list\n", "aliases"],
  ["other: &list [.lando/new.yml]\nincludes: *list # list\n", "aliases"],
  ["includes: &list [.lando/first.yml]\nother: *list\n", "Anchors"],
  ["includes: &list [.lando/new.yml]\nother: *list\n", "Anchors"],
  ["defaults: &defaults\n  includes: [.lando/new.yml]\n<<: *defaults\n", "merge keys"],
])("fails closed on unsupported authored syntax in %s", async (source, reason) => {
  expect(await prepare(source)).toMatchObject({
    failure: {
      _tag: "LandofileWriteValidationError",
      issues: [expect.objectContaining({ message: expect.stringContaining(reason) })],
      remediation: expect.stringContaining("lando app:config edit"),
    },
  });
});

test.each([
  ["/app/.lando.ts", "throw new Error('must not evaluate')", "typescript"],
  ["/app/.lando.yml", "# template root\r\ntemplate: lando\r\n{{ invalid YAML", "template"],
])("returns structured manual edit details for %s", async (file, source, rootForm) => {
  expect(await prepare(source, ".lando/new.yml", file)).toEqual(
    Result.succeed({ kind: "manual", rootForm, rootPath: file, includePath: ".lando/new.yml" }),
  );
});
