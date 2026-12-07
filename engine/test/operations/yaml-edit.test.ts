import { describe, expect, test } from "bun:test";
import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { parseLandofile, reset } from "@lando/sdk/landofile";
import { Effect, Predicate, Result } from "effect";
import { resolveSelector, setAtPath, unsetAtPath } from "../../src/config-write/dot-path";
import { prepareConfigEdit } from "../../src/config-write/prepare-edit";
import { authoredTreesEqual } from "../../src/config-write/yaml-verify";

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
  { source: "a: 1", key: "b.c.d", value: 2, expected: "a: 1\nb:\n  c:\n    d: 2" },
  { source: "", key: "a", value: 2, expected: "a: 2\n" },
  // An empty `{}` left by unsetting the last child becomes a block mapping again.
  { source: "# c\na: {} # keep\nc: 2\n", key: "a.b", value: 3, expected: "# c\na: # keep\n  b: 3\nc: 2\n" },
  { source: "a: {}", key: "a.b.c", value: 3, expected: "a:\n  b:\n    c: 3" },
  { source: "# only\n", key: "a", value: 2, expected: "# only\na: 2\n" },
  {
    source: "a:\n  - one # keep\n  - two\n",
    key: "a[0]",
    value: "three",
    expected: "a:\n  - three # keep\n  - two\n",
  },
  { source: "a:\n  b: 1\n  c: 2\n# tail\nd: 4\n", key: "a", value: 3, expected: "a: 3\n# tail\nd: 4\n" },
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
    expected: "jobs:\n    # between\n\n  - overlap: skip # second\n    # trailing\n  - name: two\n",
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
];

// Item shapes only the Landofile reader accepts: nested fields, `{}` items, and block scalars.
const nestedListItemEdits: typeof listItemEdits = [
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
    expected: "jobs:\n    # c\n  - name: one\n",
  },
  {
    source: "jobs:\n  - env:\n      X: 1\n    name: one\n",
    key: "jobs[0].env.X",
    value: 2,
    expected: "jobs:\n  - env:\n      X: 2\n    name: one\n",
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
  {
    source: "jobs:\n  - {} # keep\n",
    key: "jobs[0].env.X",
    value: 1,
    expected: "jobs:\n  - env: # keep\n      X: 1\n",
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
const appends: typeof listItemEdits = [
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
  { source: "a: []\n", key: "a[+]", value: "two", expected: "a: [two]\n" },
  { source: "b: 1\n", key: "a[+]", value: "two", expected: "b: 1\na:\n  - two\n" },
  {
    source: "jobs: [] # none\nb: 1\n",
    key: "jobs[+]",
    value: { name: "x" },
    expected: "jobs: # none\n  - name: x\nb: 1\n",
  },
  { source: "a: [one]\n", key: "a[+]", value: { name: "x" }, expected: "a:\n  - one\n  - name: x\n" },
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
    const path = resolveSelector(tree, key);
    if (path === undefined) throw new Error(`Invalid test selector: ${key}`);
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
          parse,
          file: "/fixture.yml",
          editCommand: "lando config edit",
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
  describe(`${mode} verified offset edits`, () => {
    if (mode === "landofile") {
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
    ])("removes %s at %s without rewriting untouched text", async (source, key, expected) => {
      // Given: a block mapping or scalar list.
      // When
      const result = await prepare(source, key, "unset");
      // Then
      expect(result).toEqual(Result.succeed(expected));
    });
    test("refuses ambiguous source even if the caller supplies a last-wins tree", async () => {
      const result = await prepare("# keep\na: 1\na: 2\n", "a", "set", 3, { a: 2 });
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.remediation).toContain("lando config edit");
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
  ['# keep\na: 1\n"a": 2\n', "a", { a: 2 }],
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
        path: resolveSelector(tree, key) ?? [],
        tree,
        next: setAtPath(tree, key, 3),
        operation: "set",
        parse,
        file: "/fixture.yml",
        editCommand: "lando app:config edit",
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
});

test.each<[source: string, key: string, reason: string, suppliedTree?: Record<string, unknown>]>([
  ["# keep\na:\n  - \n    key: v\n", "a[0].key", "mapping starts on the next line", { a: [{ key: "v" }] }],
  ["# keep\na:\n  -\n    key: v\n", "a[0].key", "Uncertain block syntax", { a: [{ key: "v" }] }],
  ["# keep\na:\n  - key: [1]\n", "a[0].key[0]", "Flow collections"],
  ["# keep\na:\n  - key: !reset\n", "a[0].key.b", "Tags, anchors", { a: [{ key: {} }] }],
  ["# keep\na:\n  - key: &x v\n", "a[0].key", "Tags, anchors"],
  ["# keep\na:\n  - key: *x\n", "a[0].key", "Tags, anchors", { a: [{ key: "v" }] }],
  ["# keep\na:\n  - &x key: v\n", "a[0].key", "Tags, anchors", { a: [{ key: "v" }] }],
  ["# keep\na:\n  - k: 1\n    j: &x v\n", "a[0]", "An anchor is defined"],
  ["# keep\na:\n  - - x\n", "a[0][0]", "scalar parents", { a: [["x"]] }],
  ["# keep\na:\n  - k: 1\n    k: 2\n", "a[0].k", "Duplicate or merge keys", { a: [{ k: 2 }] }],
])("refuses list-item syntax %s at %s", async (source, key, reason, suppliedTree) => {
  // Given
  const parse = (content: string) =>
    parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
      Effect.map((tree) => (Predicate.isObject(tree) ? tree : {})),
    );
  const tree = suppliedTree ?? (await Effect.runPromise(parse(source)));
  const path = resolveSelector(tree, key) ?? [];
  // When
  const result = await Effect.runPromise(
    Effect.result(
      prepareConfigEdit({
        source,
        key,
        path,
        tree,
        next: setAtPath(tree, path, 3),
        operation: "set",
        parse,
        file: "/fixture.yml",
        editCommand: "lando app:config edit",
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure.issues[0]?.message).toContain(reason);
});

test("authored equality distinguishes symbol-backed directives from empty maps", () => {
  // Given
  const directive = { a: reset() };
  // When
  const equal = authoredTreesEqual(directive, { a: {} });
  // Then
  expect(equal).toBe(false);
});
