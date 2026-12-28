import { describe, expect, test } from "bun:test";
import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { emitLandofileYamlEither, parseLandofile, reset } from "@lando/sdk/landofile";
import { Effect, Predicate, Result } from "effect";
import { configYamlSyntax, landofileSyntax } from "../../src/config-write/document.ts";
import { resolveSelector, setAtPath, unsetAtPath } from "../../src/config-write/dot-path";
import { prepareConfigEdit } from "../../src/config-write/prepare-edit";
import { authoredTreesEqual } from "../../src/config-write/yaml-verify";

const resolvedPath = (tree: unknown, key: string) => {
  const resolution = resolveSelector(tree, key);
  if (resolution._tag !== "Resolved") throw new Error(`Invalid test selector: ${key}`);
  return resolution.path;
};

const fixtures = [
  {
    source: "# leading\na: 1 # trailing\n# standalone\nb: 2\n",
    key: "a",
    value: 3,
    expected: "# leading\na: 3 # trailing\n# standalone\nb: 2\n",
  },
  { source: "# lead\r\na: 1\r\nb: 2\n", key: "a", value: 3, expected: "# lead\r\na: 3\r\nb: 2\n" },
  { source: "a: 1", key: "a", value: 3, expected: "a: 3" },
  { source: "a: word\u00a0#42 # keep\n", key: "a", value: "next", expected: "a: next # keep\n" },
  {
    source: "a: 'old # value' # keep\n",
    key: "a",
    value: "new # value",
    expected: 'a: "new # value" # keep\n',
  },
  {
    source: "a: # inline\n  # child\n\n  b: 1\n",
    key: "a.b",
    value: 3,
    expected: "a: # inline\n  # child\n\n  b: 3\n",
  },
  { source: "a: 1\n# tail\n", key: "b", value: 2, expected: "a: 1\nb: 2\n# tail\n" },
  // A comment indented under `a` belongs to it; one at the root's column belongs to what follows.
  {
    source: "a:\n  b: 1\n  # about a\n# tail\n",
    key: "c",
    value: 2,
    expected: "a:\n  b: 1\n  # about a\nc: 2\n# tail\n",
  },
  { source: "a: 1", key: "b.c.d", value: 2, expected: "a: 1\nb:\n  c:\n    d: 2" },
  { source: "", key: "a", value: 2, expected: "a: 2\n" },
  {
    source: "# leading\r\n{}\t# keep\r\n# trailing",
    key: "a.b",
    value: 3,
    expected: "# leading\r\na:\t# keep\r\n  b: 3\r\n# trailing",
  },
  { source: "{}", key: "a", value: 2, expected: "a: 2" },
  // An empty `{}` left by unsetting the last child becomes a block mapping again.
  { source: "# c\na: {} # keep\nc: 2\n", key: "a.b", value: 3, expected: "# c\na: # keep\n  b: 3\nc: 2\n" },
  { source: "a: {}", key: "a.b.c", value: 3, expected: "a:\n  b:\n    c: 3" },
  {
    source: "a: null  # mapping\r\n  # keep these notes\r\nb: [ one,  two, ]\r\n",
    key: "a.child",
    value: 2,
    expected: "a:  # mapping\r\n  child: 2\r\n  # keep these notes\r\nb: [ one,  two, ]\r\n",
  },
  { source: "a: # implicit\n", key: "a.child", value: 2, expected: "a: # implicit\n  child: 2\n" },
  {
    source: "a:\n  - null  # item\n  - next",
    key: "a[0].child",
    value: 2,
    expected: "a:\n  - child: 2  # item\n  - next",
  },
  {
    source: "a: null  # list\n",
    key: "a[+]",
    value: 2,
    expected: "a:  # list\n  - 2\n",
  },
  { source: "# only\n", key: "a", value: 2, expected: "# only\na: 2\n" },
  {
    source: "a:\n  - one # keep\n  - two\n",
    key: "a[0]",
    value: "three",
    expected: "a:\n  - three # keep\n  - two\n",
  },
  { source: "a:\n  b: 1\n  c: 2\n# tail\nd: 4\n", key: "a", value: 3, expected: "a: 3\n# tail\nd: 4\n" },
  { source: "a:\n  b: 1 # deleted\n  c: 2\n", key: "a", value: 3, expected: "a: 3\n" },
  { source: "a:\n  - one # deleted\n  - two\n", key: "a", value: 3, expected: "a: 3\n" },
  { source: "a: old # keep\n", key: "a", value: "${secret:x}", expected: 'a: "${secret:x}" # keep\n' },
  { source: '# c\na: ["x", "y"] # keep\nb: 1\n', key: "a", value: "z", expected: "# c\na: z # keep\nb: 1\n" },
  {
    source: '# c\na: ["x"] # keep\nb: 1\n',
    key: "a",
    value: ["y", "z"],
    expected: '# c\na: # keep\n  - "y"\n  - z\nb: 1\n',
  },
  { source: "a: 1\nb: 2\n", key: "a", value: { c: 3 }, expected: "a:\n  c: 3\nb: 2\n" },
  {
    source: "env:\n  APP_ENV: dev # keep\n# tail\n",
    key: 'env["x.dotted"]',
    value: 1,
    expected: "env:\n  APP_ENV: dev # keep\n  x.dotted: 1\n# tail\n",
  },
  {
    source: 'env:\n  "x.dotted": old # keep\n  APP_ENV: dev\n',
    key: 'env["x.dotted"]',
    value: "new",
    expected: 'env:\n  "x.dotted": new # keep\n  APP_ENV: dev\n',
  },
  {
    source: 'env:\n  "x.dotted: # key": old # keep\n  APP_ENV: dev\n',
    key: 'env["x.dotted: # key"]',
    value: { child: 1 },
    expected: 'env:\n  "x.dotted: # key": # keep\n    child: 1\n  APP_ENV: dev\n',
  },
  {
    source: 'env:\n  "x.dotted": old # keep\n  APP_ENV: dev # sibling\n',
    key: "env.APP_ENV",
    value: "prod",
    expected: 'env:\n  "x.dotted": old # keep\n  APP_ENV: prod # sibling\n',
  },
];

const jobs =
  "jobs:\n  - name: one # first\n    # between\n\n    overlap: skip # second\n    # trailing\n  - name: two\n";
const nestedJobs =
  "jobs:\n  - name: one # first\n    overlap: skip\n    env:\n      X: 1\n    # trailing\n  - name: two\n";

// Fields of a compact `- key: value` list item, edited through the same source splices as mappings.
const listItemEdits: ReadonlyArray<{
  readonly source: string;
  readonly key: string;
  readonly value?: unknown;
  readonly expected: string;
}> = [
  {
    source: jobs,
    key: "jobs[0].name",
    value: "uno",
    expected:
      "jobs:\n  - name: uno # first\n    # between\n\n    overlap: skip # second\n    # trailing\n  - name: two\n",
  },
  {
    source: jobs,
    key: "jobs[0].overlap",
    value: "allow",
    expected:
      "jobs:\n  - name: one # first\n    # between\n\n    overlap: allow # second\n    # trailing\n  - name: two\n",
  },
  {
    source: jobs,
    key: "jobs[0].when",
    value: "daily",
    expected:
      "jobs:\n  - name: one # first\n    # between\n\n    overlap: skip # second\n    when: daily\n    # trailing\n  - name: two\n",
  },
  {
    source: jobs,
    key: "jobs[0].name",
    expected: "jobs:\n  # between\n\n  - overlap: skip # second\n    # trailing\n  - name: two\n",
  },
  {
    source: jobs,
    key: "jobs[0].overlap",
    expected: "jobs:\n  - name: one # first\n    # between\n\n    # trailing\n  - name: two\n",
  },
  {
    source: jobs,
    key: "jobs[1].name",
    expected:
      "jobs:\n  - name: one # first\n    # between\n\n    overlap: skip # second\n    # trailing\n  - {}\n",
  },
  {
    source: "jobs:\n  - {} # keep\n  - b\n",
    key: "jobs[0].name",
    value: "x",
    expected: "jobs:\n  - name: x # keep\n  - b\n",
  },
  {
    source: "jobs:\n  -   name: one\n      overlap: skip\n",
    key: "jobs[0].name",
    expected: "jobs:\n  -   overlap: skip\n",
  },
  {
    source: "jobs:\n  -   name: one\n      overlap: skip\n",
    key: "jobs[0].overlap",
    value: "allow",
    expected: "jobs:\n  -   name: one\n      overlap: allow\n",
  },
  {
    source: 'jobs:\n  - name: "a # b" # c\n    overlap: skip\n',
    key: "jobs[0].overlap",
    value: "allow",
    expected: 'jobs:\n  - name: "a # b" # c\n    overlap: allow\n',
  },
  {
    source: 'jobs:\n  - name: "a # b" # c\n    overlap: skip\n',
    key: "jobs[0].name",
    value: "c # d",
    expected: 'jobs:\n  - name: "c # d" # c\n    overlap: skip\n',
  },
  {
    source: "jobs:\r\n  - name: one\r\n    overlap: skip\r\n  - two\r\n",
    key: "jobs[0].name",
    expected: "jobs:\r\n  - overlap: skip\r\n  - two\r\n",
  },
  {
    source: "jobs:\r\n  - name: one\r\n    overlap: skip\r\n  - two\r\n",
    key: "jobs[0].when",
    value: "daily",
    expected: "jobs:\r\n  - name: one\r\n    overlap: skip\r\n    when: daily\r\n  - two\r\n",
  },
  {
    source: "jobs:\n  - name: one\n    overlap: skip",
    key: "jobs[0].when",
    value: "daily",
    expected: "jobs:\n  - name: one\n    overlap: skip\n    when: daily",
  },
  {
    source: "jobs:\n  - name: one\n    overlap: skip",
    key: "jobs[0].overlap",
    expected: "jobs:\n  - name: one",
  },
  {
    source: "jobs:\n  - one # keep\n  - two\n",
    key: "jobs[0]",
    value: { name: "x", overlap: "skip" },
    expected: "jobs:\n  - name: x # keep\n    overlap: skip\n  - two\n",
  },
  {
    source: "jobs:\n  - name: one # keep\n    # gone\n    overlap: skip\n  - two\n",
    key: "jobs[0]",
    value: { name: "x" },
    expected: "jobs:\n  - name: x # keep\n  - two\n",
  },
  {
    source: "jobs:\n  - name: one\n    overlap: skip\n  - two\n",
    key: "jobs[0]",
    value: "solo",
    expected: "jobs:\n  - solo\n  - two\n",
  },
  {
    source: "jobs:\n  - name: one\n    overlap: skip\n# tail\n  - two\n",
    key: "jobs[0]",
    expected: "jobs:\n# tail\n  - two\n",
  },
  { source: "jobs:\n  - name: one\n    overlap: skip\n", key: "jobs[0]", expected: "jobs: []\n" },
  { source: jobs, key: "jobs[0].name", value: "one", expected: jobs },
  { source: jobs, key: "jobs[0].missing", expected: jobs },
  // Unsetting a field removes the comments indented under it, not the ones at its column.
  {
    source: "jobs:\n  - name: one\n    env:\n      X: 1\n      # about X\n    # trailing\n",
    key: "jobs[0].env",
    expected: "jobs:\n  - name: one\n    # trailing\n",
  },
  {
    source: nestedJobs,
    key: "jobs[0].env.X",
    value: 2,
    expected:
      "jobs:\n  - name: one # first\n    overlap: skip\n    env:\n      X: 2\n    # trailing\n  - name: two\n",
  },
  {
    source: nestedJobs,
    key: "jobs[0].env",
    expected: "jobs:\n  - name: one # first\n    overlap: skip\n    # trailing\n  - name: two\n",
  },
  {
    source: "jobs:\n  - env:\n      X: 1\n    # c\n    name: one\n",
    key: "jobs[0].env",
    expected: "jobs:\n  # c\n  - name: one\n",
  },
  {
    source: "jobs:\n  - env:\n      X: 1\n    name: one\n",
    key: "jobs[0].env.X",
    value: 2,
    expected: "jobs:\n  - env:\n      X: 2\n    name: one\n",
  },
  {
    source: "jobs:\n  - {} # keep\n",
    key: "jobs[0].env.X",
    value: 1,
    expected: "jobs:\n  - env: # keep\n      X: 1\n",
  },
  {
    source: "jobs:\n  - {} # keep\n    # about item\n\n  # about next\n  - name: two\n",
    key: "jobs[0].env.X",
    value: 1,
    expected: "jobs:\n  - env: # keep\n      X: 1\n    # about item\n\n  # about next\n  - name: two\n",
  },
  {
    source: "jobs:\n  -   {}\n",
    key: "jobs[0].env.X",
    value: 1,
    expected: "jobs:\n  -   env:\n        X: 1\n",
  },
  {
    source: "jobs:\n  - name: one\n    env:\n      X: 1\n  - two\n",
    key: "jobs[0]",
    value: { name: "x", env: { Y: 2 } },
    expected: 'jobs:\n  - name: x\n    env:\n      "Y": 2\n  - two\n',
  },
];

// One new entry after a list's existing entries, in the list's own style.
const nestedListItemEdits: typeof listItemEdits = [
  {
    source: "jobs:\n  - |\n    echo one\n  - name: two\n    # runs nightly\n    run: x\n",
    key: "jobs[1].name",
    expected: "jobs:\n  - |\n    echo one\n  # runs nightly\n  - run: x\n",
  },
  {
    source: "jobs:\n  - run: |+\n      echo\n\n    name: one\n",
    key: "jobs[0].run",
    expected: "jobs:\n\n  - name: one\n",
  },
  {
    source: "jobs:\n  - run: |+\n      echo\n\n    name: one\n",
    key: "jobs[0].name",
    value: "two",
    expected: "jobs:\n  - run: |+\n      echo\n\n    name: two\n",
  },
];

const appends: typeof listItemEdits = [
  {
    source: "jobs:\n  - name: one\n    # about one\n  # after the list\n",
    key: "jobs[+]",
    value: { name: "two" },
    expected: "jobs:\n  - name: one\n    # about one\n  - name: two\n  # after the list\n",
  },
  {
    source: "a:\n  - one\n  - two\n",
    key: "a[+]",
    value: "three",
    expected: "a:\n  - one\n  - two\n  - three\n",
  },
  {
    source: "jobs:\n  - name: one\n    run: echo one\n",
    key: "jobs[+]",
    value: { name: "two", run: "echo two" },
    expected: 'jobs:\n  - name: one\n    run: echo one\n  - name: two\n    run: "echo two"\n',
  },
  { source: "a:\n  - one # last\n", key: "a[+]", value: "two", expected: "a:\n  - one # last\n  - two\n" },
  {
    source: "a:\n  - one\n  # after the list\nb: 1\n",
    key: "a[+]",
    value: "two",
    expected: "a:\n  - one\n  - two\n  # after the list\nb: 1\n",
  },
  {
    source: "jobs:\n  - name: one\n    run: |\n      echo one\n      # script comment\n# tail\n",
    key: "jobs[+]",
    value: { name: "two" },
    expected:
      "jobs:\n  - name: one\n    run: |\n      echo one\n      # script comment\n  - name: two\n# tail\n",
  },
  { source: "a:\n    -   one\n", key: "a[+]", value: "two", expected: "a:\n    -   one\n    -   two\n" },
  {
    source: "jobs:\n  -   name: one\n      every: daily\n",
    key: "jobs[+]",
    value: { name: "two", every: "hourly" },
    expected: "jobs:\n  -   name: one\n      every: daily\n  -   name: two\n      every: hourly\n",
  },
  { source: "a:\r\n  - one\r\n", key: "a[+]", value: "two", expected: "a:\r\n  - one\r\n  - two\r\n" },
  { source: "a:\n  - one", key: "a[+]", value: "two", expected: "a:\n  - one\n  - two" },
  { source: "a: [one] # keep\n", key: "a[+]", value: "two", expected: "a: [one, two] # keep\n" },
  { source: "a: [one,]\n", key: "a[+]", value: "two", expected: "a: [one, two,]\n" },
  { source: "a: [one]\n", key: "a[+]", value: "a\\b", expected: 'a: [one, "a\\\\b"]\n' },
  { source: "a: []\n", key: "a[+]", value: "two", expected: "a:\n  - two\n" },
  { source: "b: 1\n", key: "a[+]", value: "two", expected: "b: 1\na:\n  - two\n" },
  {
    source: "jobs: [] # none\nb: 1\n",
    key: "jobs[+]",
    value: { name: "x" },
    expected: "jobs: # none\n  - name: x\nb: 1\n",
  },
  { source: "a: [one]\n", key: "a[+]", value: { name: "x" }, expected: "a:\n  - one\n  - name: x\n" },
  {
    source: "jobs: # key\n  []  # jobs\n",
    key: "jobs[+]",
    value: { script: { run: "first\nlast" } },
    expected: 'jobs: # key\n  - script:  # jobs\n      run: "first\\nlast"\n',
  },
  {
    source: "jobs:\n  - name: one\n",
    key: "jobs[1].name",
    value: "two",
    expected: "jobs:\n  - name: one\n  - name: two\n",
  },
  {
    source: "jobs:\n  - name: one\n    tags:\n      - a\n",
    key: "jobs[0].tags[+]",
    value: "b",
    expected: "jobs:\n  - name: one\n    tags:\n      - a\n      - b\n",
  },
];

for (const mode of ["landofile", "config"] as const) {
  const parse = (content: string) =>
    mode === "config"
      ? Effect.sync(() => parseMinimalYaml(content))
      : parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
          Effect.map((tree) => (Predicate.isObject(tree) ? tree : {})),
        );
  const prepare = async (
    source: string,
    key: string,
    operation: "set" | "unset",
    value?: unknown,
    suppliedTree?: Record<string, unknown>,
  ) => {
    const tree = suppliedTree ?? (await Effect.runPromise(parse(source)));
    const path = resolvedPath(tree, key);
    const next = operation === "set" ? setAtPath(tree, path, value) : unsetAtPath(tree, path).next;
    return Effect.runPromise(
      Effect.result(
        prepareConfigEdit({
          source,
          key,
          path,
          operation,
          next,
          tree,
          syntax: mode === "config" ? configYamlSyntax : landofileSyntax("/fixture.yml"),
          file: "/fixture.yml",
          configCommand: "lando config",
        }),
      ),
    );
  };

  test("unsets a quoted dotted key without touching sibling bytes", async () => {
    const result = await prepare(
      'env:\n  "x.dotted": old\n  APP_ENV: dev # keep\n',
      'env["x.dotted"]',
      "unset",
    );
    expect(result).toEqual(Result.succeed("env:\n  APP_ENV: dev # keep\n"));
  });
  test.each([
    ["a: []\n", "a[+]", "a:\n  - two\n"],
    ["a: [ ] # none\nb: 1\n", "a[+]", "a: # none\n  - two\nb: 1\n"],
    ["x:\r\n  a: []\r\n  b: 1\r\n", "x.a[+]", "x:\r\n  a:\r\n    - two\r\n  b: 1\r\n"],
    ["a: []", "a[0]", "a:\n  - two"],
  ])(`appends to the empty flow list in %j as a block list (${mode})`, async (source, key, expected) => {
    expect(await prepare(source, key, "set", "two")).toEqual(Result.succeed(expected));
  });
  test(`spells a verified suggestion with the document's own command (${mode})`, async () => {
    const result = await prepare('a: "x" # c\n', "a.b", "set", 1, { a: "x" });
    expect(Result.isFailure(result) && result.failure.issues[0]).toMatchObject({
      reason: "scalar-parent",
      path: ["a"],
      suggestion: expect.stringContaining(`\`lando config set 'a' "<value>" --type yaml\``),
    });
    expect(Result.isFailure(result) && result.failure.remediation).toContain("`lando config edit`");
  });
  test.each([
    ["a: [  'a,b',  two, three, ] # list\n", "a[0]", "it's", "a: [  'it''s',  two, three, ] # list\n"],
    [
      'a: # key\r\n  [one, "a,b",  three] # list\r\n',
      "a[1]",
      "x,y",
      'a: # key\r\n  [one, "x,y",  three] # list\r\n',
    ],
    ["a: [one, 'two']", "a[1]", "new", "a: [one, 'new']"],
    ['a: ["one"]', "a[0]", 'a"b', 'a: ["a\\"b"]'],
    ["a: [one]", "a[0]", ["a\\b"], 'a:\n  - ["a\\\\b"]'],
    ["a: [ one, ]", "a[0]", "two", "a: [ two, ]"],
    ["a: [  one,  two, three, ]", "a[0]", undefined, "a: [  two, three, ]"],
    ['a: [one,  "a,b", three, ]', "a[1]", undefined, "a: [one,  three, ]"],
    ["a: [one,  two, three, ]", "a[2]", undefined, "a: [one,  two, ]"],
    ["a: # key\n  [one] # list\n", "a[0]", undefined, "a: # key\n  [] # list\n"],
    ["a: [one, ]", "a[0]", undefined, "a: [ ]"],
    [
      "a: # key\n  [one, two]  # list\n",
      "a[0]",
      { name: "three" },
      "a: # key\n  - name: three  # list\n  - two\n",
    ],
    ['a: ["one", two] # key\n', "a[1]", ["a,b", 3], 'a: # key\n  - "one"\n  - ["a,b", 3]\n'],
  ] as const)("edits flow item %s at %s", async (source, key, value, expected) => {
    expect(await prepare(source, key, value === undefined ? "unset" : "set", value)).toEqual(
      Result.succeed(expected),
    );
  });
  const maps = "a: [{b: 1}, {c: 2}] # keep\n";
  test.each([
    [maps, "a[0].b", 9, "a: # keep\n  - b: 9\n  - {c: 2}\n"],
    [maps, "a[0].b", undefined, "a: # keep\n  - {}\n  - {c: 2}\n"],
    [maps, "a[1]", undefined, "a: [{b: 1}] # keep\n"],
    [maps, "a[1]", "x", "a: [{b: 1}, x] # keep\n"],
    [maps, "a[1]", { d: 3 }, "a: # keep\n  - {b: 1}\n  - d: 3\n"],
    [maps, "a[+]", { d: 3, e: 4 }, "a: # keep\n  - {b: 1}\n  - {c: 2}\n  - d: 3\n    e: 4\n"],
    [maps, "a[+]", "x", "a: [{b: 1}, {c: 2}, x] # keep\n"],
    [maps, "a[+]", [1, { d: [3] }], "a: # keep\n  - {b: 1}\n  - {c: 2}\n  - [1, {d: [3]}]\n"],
    ["a: # key\r\n  [{b: 1, c: 2}] # v\r\n", "a[0].b", undefined, "a: # key\r\n  - c: 2 # v\r\n"],
    ["a: {b: [{c: 1}], d: [x]}", "a.b[0].c", 9, "a:\n  b:\n    - c: 9\n  d: [x]"],
    ["a: [{b: [1, 2]}, 3]\n", "a[0].b[1]", 9, "a:\n  - b: [1, 9]\n  - 3\n"],
    ["a: [[p, q], b] # keep\n", "a[0][1]", "x", "a: [[p, x], b] # keep\n"],
    ["a: [[p, q], b] # keep\n", "a[0]", "x", "a: [x, b] # keep\n"],
    ["a:\n  - [p, {b: 1}]\n", "a[0][0]", "x", "a:\n  - [x, {b: 1}]\n"],
    ["a: &a one\nb: [*a, two]\n", "b[1]", { k: 1 }, "a: &a one\nb:\n  - *a\n  - k: 1\n"],
    ["b: [&a one, {c: *a}]\n", "b[+]", { k: 1 }, "b:\n  - &a one\n  - {c: *a}\n  - k: 1\n"],
  ] as const)(`edits below the flow list in %j at %s (${mode})`, async (source, key, value, expected) => {
    expect(await prepare(source, key, value === undefined ? "unset" : "set", value)).toEqual(
      Result.succeed(expected),
    );
  });
  const x = "# top\ntls: {  cert: false,  'k y':  \"x # y\", p: [1, two] } # tail\nz: 1\n";
  test.each([
    [x, "tls.cert", true, `# top\ntls: # tail\n  cert: true\n  'k y': "x # y"\n  p: [1, two]\nz: 1\n`],
    [x, "tls.p[1]", 2, `# top\ntls: # tail\n  cert: false\n  'k y': "x # y"\n  p: [1, 2]\nz: 1\n`],
    [x, "tls.p[+]", 2, `# top\ntls: # tail\n  cert: false\n  'k y': "x # y"\n  p: [1, two, 2]\nz: 1\n`],
    [x, "tls.cert", undefined, `# top\ntls: # tail\n  'k y': "x # y"\n  p: [1, two]\nz: 1\n`],
    [x, "tls", undefined, "# top\nz: 1\n"],
    [x, "tls", { a: 1 }, "# top\ntls: # tail\n  a: 1\nz: 1\n"],
    ["a: {b: 1}", "a.c.d", 2, "a:\n  b: 1\n  c:\n    d: 2"],
    ["a: {b: 1} # c\n", "a.b", undefined, "a: {} # c\n"],
    ['a: {"b":{"c":1,"d":2}}\r\n', "a.b.c", 3, 'a:\r\n  "b":\r\n    "c": 3\r\n    "d": 2\r\n'],
    ["a: # key\n  {b: 1, c: 2} # value\n", "a.b", 3, "a: # key\n  b: 3 # value\n  c: 2\n"],
    [
      "a:\n  - {b: 1, c: {d: 2}} # i\n  - e\n",
      "a[0].c.d",
      3,
      "a:\n  - b: 1 # i\n    c:\n      d: 3\n  - e\n",
    ],
    ["a:\n  - {b: 1, c: 2}\n", "a[0].b", undefined, "a:\n  - c: 2\n"],
    [
      "x: &x {k: 1}\na: {<<: *x, b: &b v, c: *b}\n",
      "a.d",
      2,
      "x: &x {k: 1}\na:\n  <<: *x\n  b: &b v\n  c: *b\n  d: 2\n",
    ],
    ["a: {b: null}\n", "a.b.c", 1, "a:\n  b:\n    c: 1\n"],
    ["a:\n  {b: 1, c: 2} # v\n", "a.b", undefined, "a:\n  c: 2 # v\n"],
    ["a:\n  {b: 1} # v\n", "a.b", undefined, "a:\n  {} # v\n"],
    ["a:\n  - {b: 1, c: 2} # i\n", "a[0].b", undefined, "a:\n  - c: 2 # i\n"],
    ["a:\n  - {b: 1} # i\n", "a[0].b", undefined, "a:\n  - {} # i\n"],
    ["a: {b: 1} # keep\n", "a.c", undefined, "a: {b: 1} # keep\n"],
    ["a: { } # none\n", "a.b", 1, "a: # none\n  b: 1\n"],
  ] as const)(`edits below the flow mapping in %j at %s (${mode})`, async (source, key, value, expected) => {
    expect(await prepare(source, key, value === undefined ? "unset" : "set", value)).toEqual(
      Result.succeed(expected),
    );
  });
  test.each([
    ["x: &x 1\na: {b: *x}\n", "a.b", "anchor-or-alias"],
    ["a: &a {b: 1}\n", "a.b", "anchor-or-alias"],
    ["a: {b: {c: &c 1}} # keep\n", "a.b", "anchor-in-subtree"],
    ["a: {b: 1} # keep\n", "a.b.c", "scalar-parent"],
    ["x: &x {k: 1}\na: {<<: *x}\n", "a.k", "merged-key"],
    ["a: [[{b: 1}], c] # keep\n", "a[0][0].b", "flow-collection"],
    ["a:\n  - [b, {c: 1}] # keep\n", "a[0][1].c", "flow-collection"],
    ["a:\n  - [] # keep\n", "a[0][+]", "flow-collection"],
    ["a: [{b: &b 1}, *b] # keep\n", "a[0]", "anchor-in-subtree"],
    ["a: [&b {c: 1}, d] # keep\n", "a[0].c", "anchor-or-alias"],
    ["a: &a {c: 1}\nb: [*a]\n", "b[0].c", "anchor-or-alias"],
  ])(`refuses an unsafe edit in the flow collection of %j at %s (${mode})`, async (source, key, reason) => {
    const result = await prepare(source, key, reason === "merged-key" ? "unset" : "set", 9);
    expect(Result.isFailure(result) && result.failure.issues[0]?.reason).toBe(reason);
  });
  const merged = "a: &base\n  image: ubuntu\n  env:\n    X: one\n    Y: two\nweb:\n  <<: *base # defaults\n";
  test.each([
    [merged, "web.image", "debian", `${merged}  image: debian\n`],
    [`${merged}  image: alpine # own\n`, "web.image", "debian", `${merged}  image: debian # own\n`],
  ])("sets an own override without changing its merge source", async (source, key, value, expected) => {
    expect(await prepare(source, key, "set", value)).toEqual(Result.succeed(expected));
  });
  test.each([
    [merged, "web.image", "unset", "*base"],
    [`${merged}  image: alpine\n`, "web.image", "unset", "*base"],
    [merged, "web.env.X", "set", "*base"],
    ["web:\n  <<:\n    image: alpine\n", "web.image", "unset", 'web["<<"]'],
    ["a: &a\n  env: test\nb: &b\n  image: alpine\nweb:\n  <<: [*a, *b]\n", "web.image", "unset", "*b"],
  ] as const)("refuses a shallow merge edit at %s %s", async (source, key, op, origin) => {
    const result = await prepare(source, key, op, "new");
    expect(Result.isFailure(result) && result.failure.issues[0]).toMatchObject({
      reason: "merged-key",
      message: expect.stringContaining(origin),
      suggestion: expect.stringContaining("lando config edit"),
    });
  });
  describe(`${mode} verified offset edits`, () => {
    if (mode === "config") {
      test("expanding an empty mapping preserves its comment separator", async () => {
        expect(await prepare("router: {}\t# comment\n", "router.port", "set", 80)).toEqual(
          Result.succeed("router:\t# comment\n  port: 80\n"),
        );
      });
      test("moving a list marker onto the next field preserves its comment separator", async () => {
        expect(
          await prepare("jobs:\n  - name: one\n    port: 80\t# keep\n", "jobs[0].name", "unset"),
        ).toEqual(Result.succeed("jobs:\n  - port: 80\t# keep\n"));
      });
    }
    if (mode === "landofile") {
      test("does not use canonical re-emission to change an explicit key, but can edit its sibling", async () => {
        const key = "k".repeat(1025);
        const emitted = emitLandofileYamlEither({ [key]: 1, sibling: 2 });
        if (Result.isFailure(emitted)) throw emitted.failure;
        const refused = await prepare(emitted.success, key, "set", 3);
        expect(Result.isFailure(refused) && refused.failure.issues[0]).toMatchObject({
          reason: "uncertain-syntax",
          path: [key],
        });
        expect(await prepare(emitted.success, "sibling", "set", 3)).toEqual(
          Result.succeed(emitted.success.replace("sibling: 2", "sibling: 3")),
        );
      });
      test("expanding next-line flow preserves the key and value comments", async () => {
        expect(await prepare("a: # key\n  [] # value\n", "a[+]", "set", "one")).toEqual(
          Result.succeed("a: # key\n  - one # value\n"),
        );
      });
      test.each([
        [
          "x-notes: |\n  notes\nx-script: |\n  echo hello\n  # script comment\n",
          "x-script",
          "x-notes: |\n  notes\n",
        ],
        [
          "x-notes: |\n  notes\nx-script: >- # header\n  # script comment\n# outside\n",
          "x-script",
          "x-notes: |\n  notes\n# outside\n",
        ],
        [
          "x-notes: |\n  notes\nx-script: |\n  echo hello\n# outside\n",
          "x-script",
          "x-notes: |\n  notes\n# outside\n",
        ],
        [
          "x-scripts:\n  - |\n    echo hello\n    # script comment\n  # outside\n  - echo bye\n",
          "x-scripts[0]",
          "x-scripts:\n  # outside\n  - echo bye\n",
        ],
      ])(
        "unsets a block scalar in %s at %s without removing outside comments",
        async (source, key, expected) => {
          expect(await prepare(source, key, "unset")).toEqual(Result.succeed(expected));
        },
      );
      test("replaces a comment-only block scalar", async () => {
        expect(
          await prepare("x-script: |\n  # script comment\n# outside\n", "x-script", "set", "new"),
        ).toEqual(Result.succeed("x-script: new\n# outside\n"));
      });
      test.each(nestedListItemEdits)(
        "edits $key inside a list item of $source byte for byte",
        async ({ source, key, value, expected }) => {
          const result = await prepare(source, key, value === undefined ? "unset" : "set", value);
          expect(result).toEqual(Result.succeed(expected));
        },
      );
      test.each(appends)(
        "appends $key to $source byte for byte",
        async ({ source, key, value, expected }) => {
          expect(await prepare(source, key, "set", value)).toEqual(Result.succeed(expected));
        },
      );
      test("appends the same bytes through [+] and the index one past the end", async () => {
        const source = "jobs:\n  - name: one # first\n# tail\n";
        const value = { name: "two", every: "daily" };
        expect(await prepare(source, "jobs[1]", "set", value)).toEqual(
          await prepare(source, "jobs[+]", "set", value),
        );
      });
      test("sets a field after unsetting an item's only field", async () => {
        const emptied = await prepare("jobs:\n  - name: one # c\n  - two\n", "jobs[0].name", "unset");
        expect(emptied).toEqual(Result.succeed("jobs:\n  - {}\n  - two\n"));
        if (Result.isFailure(emptied)) return;
        expect(await prepare(emptied.success, "jobs[0].overlap", "set", "allow")).toEqual(
          Result.succeed("jobs:\n  - overlap: allow\n  - two\n"),
        );
      });
      test("inserts a sibling after a block scalar's final content line", async () => {
        expect(await prepare("x-notes: |\n  notes\n  # note\n# outside\n", "x-new", "set", "new")).toEqual(
          Result.succeed("x-notes: |\n  notes\n  # note\nx-new: new\n# outside\n"),
        );
      });
    }
    test.each(fixtures)("keeps exact bytes for $key in $source", async ({ source, key, value, expected }) => {
      // Given: authored YAML and its intended mutation.
      // When
      const result = await prepare(source, key, "set", value);
      // Then
      expect(result).toEqual(Result.succeed(expected));
    });
    test("expands an empty mapping around comments and stays stable on repeat", async () => {
      const source = "a: {} # keep\n  # inside a\n\n# about c\nc: 2\n";
      const expected = "a: # keep\n  b: 3\n  # inside a\n\n# about c\nc: 2\n";
      const result = await prepare(source, "a.b", "set", 3);
      expect(result).toEqual(Result.succeed(expected));
      if (Result.isFailure(result)) return;
      expect(await prepare(result.success, "a.b", "set", 3)).toEqual(Result.succeed(expected));
      expect(await prepare(result.success, "a.b", "unset")).toEqual(Result.succeed(source));
    });
    test.each(listItemEdits)(
      "edits $key inside a list item of $source byte for byte",
      async ({ source, key, value, expected }) => {
        const result = await prepare(source, key, value === undefined ? "unset" : "set", value);
        expect(result).toEqual(Result.succeed(expected));
      },
    );
    test.each([
      ["a:\n  - one # remove\n  - two\n# tail\n", "a[0]", "a:\n  - two\n# tail\n"],
      ["a: # keep\n  - one\n# tail\n", "a[0]", "a: [] # keep\n# tail\n"],
      ["a:\n  b: 1\n# tail\nc: 2\n", "a", "# tail\nc: 2\n"],
      ["a: 1", "a", ""],
      ["a: 1\nb: 2", "b", "a: 1"],
      ["a:\n  - one\n  - two", "a[1]", "a:\n  - one"],
      ["a:\n  - one", "a[0]", "a: []"],
      ["# c\na: # keep\n  b: 1\nc: 2\n", "a.b", "# c\na: {} # keep\nc: 2\n"],
      ["a:\n  b: 1\n  # about a\n# tail\nc: 2\n", "a", "# tail\nc: 2\n"],
      ["a:\n  - one\n    # about one\n  # after the list\n", "a[0]", "a: []\n  # after the list\n"],
    ])("removes %s at %s without rewriting untouched text", async (source, key, expected) => {
      // Given: a block mapping or scalar list.
      // When
      const result = await prepare(source, key, "unset");
      // Then
      expect(result).toEqual(Result.succeed(expected));
    });
    test.each([
      ["# keep\na: [1]\n", "a.b"],
      ["# keep\na: scalar\n", "a.b"],
      ["# keep\na:\n  - one\n", "a[3]"],
    ])("refuses uncertain edits of %s at %s", async (source, key) => {
      // Given: noncanonical authored syntax outside the supported subset.
      // When
      const result = await prepare(source, key, "set", 3);
      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.remediation).toContain("lando config edit");
    });
    test("allows a verified canonical fallback", async () => {
      // Given
      const source = "a: {}\n";
      // When
      const result = await prepare(source, "a.b", "set", 3);
      // Then
      expect(result).toEqual(Result.succeed("a:\n  b: 3\n"));
    });
    test("preserves a numeric exponent when editing a commented document", async () => {
      // Given
      const source = "a: 1 # keep\n";
      // When
      const result = await prepare(source, "a", "set", 1e21);
      // Then
      expect(Result.isSuccess(result)).toBe(true);
      if (Result.isSuccess(result)) {
        expect(await Effect.runPromise(parse(result.success))).toEqual({ a: 1e21 });
        expect(result.success.endsWith(" # keep\n")).toBe(true);
      }
    });
  });
}

test.each<[source: string, key: string, suppliedTree?: Record<string, unknown>]>([
  ["# keep\na: !reset\n", "a"],
  ["# keep\na: &base\n  b: 1\n", "a.b"],
  ["# keep\na:\n  b: &base value\n", "a"],
  ["# keep\na: |\n  words\n", "a.b"],
])("refuses unsupported Landofile syntax %s", async (source, key, suppliedTree) => {
  // Given
  const parse = (content: string) =>
    parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
      Effect.map((tree) => (Predicate.isObject(tree) ? tree : {})),
    );
  const tree = suppliedTree ?? (await Effect.runPromise(parse(source)));
  // When
  const result = await Effect.runPromise(
    Effect.result(
      prepareConfigEdit({
        source,
        key,
        path: resolvedPath(tree, key),
        tree,
        next: setAtPath(tree, key, 3),
        operation: "set",
        syntax: landofileSyntax("/fixture.yml"),
        file: "/fixture.yml",
        configCommand: "lando app:config",
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
});

// `replaces` is the ancestor a refusal suggests replacing whole, only where that replacement verifies.
test.each<{
  readonly source: string;
  readonly key: string;
  readonly reason: string;
  readonly path: ReadonlyArray<string | number>;
  readonly replaces?: string;
  readonly tree?: Record<string, unknown>;
}>([
  {
    source: "# keep\nservices:\n  web:\n    routes: [[{ k: hunter2 }], two] # r\n",
    key: "services.web.routes[0][0].k",
    reason: "flow-collection",
    path: ["services", "web", "routes", 0],
    replaces: "services.web.routes[0]",
  },
  {
    source: "# keep\na:\n  - key: [[{ k: 1 }]]\n",
    key: "a[0].key[0][0].k",
    reason: "flow-collection",
    path: ["a", 0, "key", 0],
    replaces: "a[0].key[0]",
  },
  {
    source: "# keep\na:\n  - key: !reset\n",
    key: "a[0].key.b",
    reason: "tag-or-merge-key",
    path: ["a", 0, "key"],
    replaces: "a[0]",
    tree: { a: [{ key: {} }] },
  },
  {
    source: "# keep\na:\n  - key: &x v\n",
    key: "a[0].key",
    reason: "anchor-or-alias",
    path: ["a", 0, "key"],
  },
  {
    source: "# keep\na:\n  - &x\n    key: v\n",
    key: "a[0].key",
    reason: "anchor-or-alias",
    path: ["a", 0],
  },
  { source: "# keep\na:\n  - k: 1\n    j: &x v\n", key: "a[0]", reason: "anchor-in-subtree", path: ["a", 0] },
  { source: "# keep\na:\n  b: &shared.default v\n", key: "a", reason: "anchor-in-subtree", path: ["a"] },
  // Replacing `s.a` splices cleanly, but the result lacks `extra`, so the verifier rejects the suggestion.
  {
    source: "# keep\ns:\n  a: [[{ k: 1 }]]\n",
    key: "s.a[0][0].k",
    reason: "flow-collection",
    path: ["s", "a", 0],
    tree: { s: { a: [[{ k: 1 }]] }, extra: 1 },
  },
  {
    source: "# keep\na:\n  b: |\n    x\n",
    key: "a.b.c",
    reason: "block-scalar-parent",
    path: ["a", "b"],
    replaces: "a.b",
    tree: { a: { b: "x\n" } },
  },
])("refuses $key in $source with reason $reason", async ({ source, key, reason, path, replaces, tree }) => {
  // Given
  const parse = (content: string) =>
    parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
      Effect.map((parsed) => (Predicate.isObject(parsed) ? parsed : {})),
    );
  const authored = tree ?? (await Effect.runPromise(parse(source)));
  const editPath = resolvedPath(authored, key);
  // When
  const result = await Effect.runPromise(
    Effect.result(
      prepareConfigEdit({
        source,
        key,
        path: editPath,
        tree: authored,
        next: setAtPath(authored, editPath, "rotated"),
        operation: "set",
        syntax: landofileSyntax("/fixture.yml"),
        file: "/fixture.yml",
        configCommand: "lando app:config",
      }),
    ),
  );
  // Then
  const command = `lando app:config set '${replaces}' "<value>" --type yaml`;
  expect(Result.isFailure(result) && result.failure.issues).toEqual([
    {
      reason,
      path,
      message: expect.any(String),
      ...(replaces === undefined ? {} : { suggestion: expect.stringContaining(`\`${command}\``) }),
    },
  ]);
  const remediation = Result.isFailure(result) ? result.failure.remediation : "";
  if (replaces === undefined) expect(remediation).toStartWith("Use `lando app:config edit`");
  else expect(remediation).toStartWith(`Replace \`${replaces}\` as a whole: \`${command}\``);
  expect(remediation).toContain("`lando app:config edit` or edit the file by hand");
  expect(JSON.stringify(Result.isFailure(result) && result.failure)).not.toMatch(/hunter2|rotated/u);
});

test("an alias refusal follows the chain to its definition without repeating authored values", async () => {
  // Given
  const source = "x-base: &base\n  token: hunter2\ncopy: &copy *base\nsecrets: *copy\n";
  const parse = (content: string) =>
    parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
      Effect.map((parsed) => (Predicate.isObject(parsed) ? parsed : {})),
    );
  const tree = await Effect.runPromise(parse(source));
  // When
  const result = await Effect.runPromise(
    Effect.result(
      prepareConfigEdit({
        source,
        key: "secrets.token",
        path: ["secrets", "token"],
        tree,
        next: setAtPath(tree, ["secrets", "token"], "rotated"),
        operation: "set",
        syntax: landofileSyntax("/fixture.yml"),
        file: "/fixture.yml",
        configCommand: "lando app:config",
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result) && result.failure.issues[0]).toMatchObject({
    reason: "anchor-or-alias",
    message: expect.stringMatching(/x-base\.token.*&base/),
    suggestion: expect.stringContaining("lando app:config edit"),
  });
  const reported = JSON.stringify(Result.isFailure(result) && result.failure);
  expect(reported).toContain("lando app:config edit");
  expect(reported).not.toMatch(/hunter2|rotated|lando app:config set/u);
});

test("authored equality distinguishes symbol-backed directives from empty maps", () => {
  // Given
  const directive = { a: reset() };
  // When
  const equal = authoredTreesEqual(directive, { a: {} });
  // Then
  expect(equal).toBe(false);
});
