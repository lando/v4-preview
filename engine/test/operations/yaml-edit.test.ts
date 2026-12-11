import { describe, expect, test } from "bun:test";
import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { parseLandofile, reset } from "@lando/sdk/landofile";
import { Effect, Predicate, Result } from "effect";
import { configYamlSyntax, landofileSyntax } from "../../src/config-write/document.ts";
import { resolveSelector } from "../../src/config-write/dot-path.ts";
import { authoredTreesEqual, editYamlDocument } from "../../src/config-write/yaml-edit.ts";

const resolvedPath = (tree: unknown, key: string) => {
  const resolution = resolveSelector(tree, key);
  if (resolution._tag !== "Resolved") throw new Error(`Invalid test selector: ${key}`);
  return resolution.path;
};

for (const mode of ["landofile", "config"] as const) {
  const parse = (content: string) =>
    mode === "config"
      ? Effect.sync(() => parseMinimalYaml(content))
      : parseLandofile({ content, file: "/fixture.yml", cwd: "/" }).pipe(
          Effect.map((tree) => (Predicate.isObject(tree) ? tree : {})),
        );

  const edit = async (
    source: string,
    key: string,
    operation: "set" | "unset",
    value?: unknown,
    suppliedTree?: Record<string, unknown>,
  ) => {
    const tree = suppliedTree ?? (await Effect.runPromise(parse(source)));
    const path = resolvedPath(tree, key);
    return Effect.runPromise(
      Effect.result(
        editYamlDocument({
          source,
          key,
          path,
          operation,
          ...(operation === "set" ? { value } : {}),
          syntax: mode === "config" ? configYamlSyntax : landofileSyntax("/fixture.yml"),
          file: "/fixture.yml",
          configCommand: "lando config",
        }),
      ),
    );
  };

  describe(`${mode} AST YAML editing`, () => {
    test("preserves leading, inline, and standalone comments on scalar updates", async () => {
      const source = "# leading\na: 1 # trailing\n# standalone\nb: 2\n";
      const result = await edit(source, "a", "set", 3);
      expect(Result.isSuccess(result)).toBe(true);
      if (!Result.isSuccess(result)) return;
      expect(result.success.text).toBe("# leading\na: 3 # trailing\n# standalone\nb: 2\n");
      expect(result.success.nextTree).toEqual({ a: 3, b: 2 });
    });

    test("preserves CRLF line endings and missing trailing newline", async () => {
      const crlf = await edit("# lead\r\na: 1\r\nb: 2\r\n", "a", "set", 3);
      expect(Result.isSuccess(crlf) && crlf.success.text).toBe("# lead\r\na: 3\r\nb: 2\r\n");

      const noNewline = await edit("a: 1", "a", "set", 3);
      expect(Result.isSuccess(noNewline) && noNewline.success.text).toBe("a: 3");
    });

    test("quotes strings that require quoting while keeping inline comments", async () => {
      const hash = await edit("a: 'old # value' # keep\n", "a", "set", "new # value");
      expect(Result.isSuccess(hash)).toBe(true);
      if (Result.isSuccess(hash)) {
        expect(hash.success.text).toContain("# keep");
        expect(hash.success.nextTree).toEqual({ a: "new # value" });
      }

      const secret = await edit("a: old # keep\n", "a", "set", "${secret:x}");
      expect(Result.isSuccess(secret)).toBe(true);
      if (Result.isSuccess(secret)) {
        expect(secret.success.text).toBe('a: "${secret:x}" # keep\n');
        expect(secret.success.nextTree).toEqual({ a: "${secret:x}" });
      }
    });

    test("handles blank and comment-only files", async () => {
      const blank = await edit("", "a", "set", 2);
      expect(Result.isSuccess(blank) && blank.success.text).toBe("a: 2\n");

      const commented = await edit("# only\n", "a", "set", 2);
      expect(Result.isSuccess(commented)).toBe(true);
      if (Result.isSuccess(commented)) {
        expect(commented.success.text).toContain("# only");
        expect(commented.success.nextTree).toEqual({ a: 2 });
      }
    });

    test("expands empty flow mappings and sequences into block style", async () => {
      const emptyMap = await edit("# c\na: {} # keep\nc: 2\n", "a.b", "set", 3);
      expect(Result.isSuccess(emptyMap)).toBe(true);
      if (Result.isSuccess(emptyMap)) {
        expect(emptyMap.success.text).toContain("# c");
        expect(emptyMap.success.text).toContain("# keep");
        expect(emptyMap.success.nextTree).toEqual({ a: { b: 3 }, c: 2 });
      }

      const emptyList = await edit("a: []\n", "a[+]", "set", "two");
      expect(Result.isSuccess(emptyList)).toBe(true);
      if (Result.isSuccess(emptyList)) {
        expect(emptyList.success.text).toBe("a:\n  - two\n");
        expect(emptyList.success.nextTree).toEqual({ a: ["two"] });
      }
    });

    test("creates intermediate block mappings and edits dotted keys cleanly", async () => {
      const nested = await edit("a: 1\n", "b.c.d", "set", 2);
      expect(Result.isSuccess(nested) && nested.success.text).toBe("a: 1\nb:\n  c:\n    d: 2\n");

      const dotted = await edit(
        'env:\n  "x.dotted": old # keep\n  APP_ENV: dev # sibling\n',
        'env["x.dotted"]',
        "set",
        "new",
      );
      expect(Result.isSuccess(dotted)).toBe(true);
      if (Result.isSuccess(dotted)) {
        expect(dotted.success.text).toContain("# keep");
        expect(dotted.success.text).toContain("# sibling");
        expect(dotted.success.nextTree).toEqual({ env: { "x.dotted": "new", APP_ENV: "dev" } });
      }

      const unsetDotted = await edit(
        'env:\n  "x.dotted": old\n  APP_ENV: dev # keep\n',
        'env["x.dotted"]',
        "unset",
      );
      expect(Result.isSuccess(unsetDotted) && unsetDotted.success.text).toBe("env:\n  APP_ENV: dev # keep\n");
    });

    test("edits list items, nested fields, and appends with [+]", async () => {
      const jobs = "jobs:\n  - name: one # first\n    overlap: skip # second\n  - name: two\n";
      const renamed = await edit(jobs, "jobs[0].name", "set", "uno");
      expect(Result.isSuccess(renamed) && renamed.success.text).toBe(
        "jobs:\n  - name: uno # first\n    overlap: skip # second\n  - name: two\n",
      );

      const appended = await edit(jobs, "jobs[+]", "set", { name: "three", overlap: "allow" });
      expect(Result.isSuccess(appended)).toBe(true);
      if (Result.isSuccess(appended)) {
        expect(appended.success.text).toContain("# first");
        expect(appended.success.text).toContain("# second");
        expect(appended.success.nextTree).toEqual({
          jobs: [{ name: "one", overlap: "skip" }, { name: "two" }, { name: "three", overlap: "allow" }],
        });
      }

      const removed = await edit(jobs, "jobs[0].overlap", "unset");
      expect(Result.isSuccess(removed)).toBe(true);
      if (Result.isSuccess(removed)) {
        expect(removed.success.text).toContain("# first");
        expect(removed.success.nextTree).toEqual({ jobs: [{ name: "one" }, { name: "two" }] });
      }
    });

    test("unsets last root key to empty text and preserves comments on non-empty deletes", async () => {
      const cleared = await edit("a: 1\n", "a", "unset");
      expect(Result.isSuccess(cleared) && cleared.success.text).toBe("");

      const kept = await edit("a:\n  - one # remove\n  - two\n# tail\n", "a[0]", "unset");
      expect(Result.isSuccess(kept)).toBe(true);
      if (Result.isSuccess(kept)) {
        expect(kept.success.text).toContain("# tail");
        expect(kept.success.nextTree).toEqual({ a: ["two"] });
      }
    });

    test("preserves numeric exponents on commented documents", async () => {
      const result = await edit("a: 1 # keep\n", "a", "set", 1e21);
      expect(Result.isSuccess(result)).toBe(true);
      if (Result.isSuccess(result)) {
        expect(result.success.nextTree).toEqual({ a: 1e21 });
        expect(result.success.text).toContain("# keep");
      }
    });

    test("allows own overrides on a mapping with merge keys and refuses unset/nested merge edits", async () => {
      const merged =
        "a: &base\n  image: ubuntu\n  env:\n    X: one\n    Y: two\nweb:\n  <<: *base # defaults\n";
      const override = await edit(merged, "web.image", "set", "debian");
      expect(Result.isSuccess(override)).toBe(true);
      if (Result.isSuccess(override)) {
        expect(override.success.text).toContain("# defaults");
        expect(override.success.nextTree).toMatchObject({ web: { image: "debian" } });
      }

      const unsetMerged = await edit(merged, "web.image", "unset");
      expect(Result.isFailure(unsetMerged) && unsetMerged.failure.issues[0]?.reason).toBe("merged-key");

      const nestedMerged = await edit(merged, "web.env.X", "set", "new");
      expect(Result.isFailure(nestedMerged) && nestedMerged.failure.issues[0]?.reason).toBe("merged-key");
    });

    test.each([
      ["# keep\na: scalar\n", "a.b", "scalar-parent"],
      ["# keep\na: |\n  words\n", "a.b", "block-scalar-parent"],
      ["# keep\na:\n  - one\n", "a[3]", "sparse-index"],
    ] as const)("refuses invalid traversal in %s at %s with %s", async (source, key, reason) => {
      const result = await edit(source, key, "set", 3);
      expect(Result.isFailure(result) && result.failure.issues[0]?.reason).toBe(reason);
      if (Result.isFailure(result)) expect(result.failure.remediation).toContain("lando config edit");
    });
  });
}

test.each<[source: string, key: string, operation: "set" | "unset", reason: string]>([
  ["# keep\na: !reset\n", "a", "set", "tag-or-merge-key"],
  ["# keep\na:\n  b: &base value\n", "a", "set", "anchor-in-subtree"],
  ["# keep\na:\n  - key: &x v\n", "a[0].key", "unset", "anchor-or-alias"],
  ["# keep\na:\n  - k: 1\n    j: &x v\n", "a[0]", "set", "anchor-in-subtree"],
])("refuses protected Landofile construct %s at %s (%s) with %s", async (source, key, operation, reason) => {
  const tree = await Effect.runPromise(
    parseLandofile({ content: source, file: "/fixture.yml", cwd: "/" }).pipe(
      Effect.map((parsed) => (Predicate.isObject(parsed) ? parsed : {})),
    ),
  );
  const result = await Effect.runPromise(
    Effect.result(
      editYamlDocument({
        source,
        key,
        path: resolvedPath(tree, key),
        operation,
        ...(operation === "set" ? { value: "rotated" } : {}),
        syntax: landofileSyntax("/fixture.yml"),
        file: "/fixture.yml",
        configCommand: "lando app:config",
      }),
    ),
  );
  expect(Result.isFailure(result) && result.failure.issues[0]?.reason).toBe(reason);
  if (Result.isFailure(result)) {
    expect(result.failure.remediation).toContain("lando app:config edit");
    expect(JSON.stringify(result.failure)).not.toContain("rotated");
  }
});

test("an alias refusal names the anchor and definition path without repeating authored values", async () => {
  const source = "x-base: &base\n  token: hunter2\nsecrets: *base\n";
  const result = await Effect.runPromise(
    Effect.result(
      editYamlDocument({
        source,
        key: "secrets.token",
        path: ["secrets", "token"],
        operation: "set",
        value: "rotated",
        syntax: landofileSyntax("/fixture.yml"),
        file: "/fixture.yml",
        configCommand: "lando app:config",
      }),
    ),
  );
  expect(Result.isFailure(result) && result.failure.issues[0]).toMatchObject({
    reason: "anchor-or-alias",
    message: expect.stringMatching(/x-base\.token.*&base/),
    suggestion: expect.stringContaining("lando app:config edit"),
  });
  const reported = JSON.stringify(Result.isFailure(result) && result.failure);
  expect(reported).not.toMatch(/hunter2|rotated/u);
});

test("authored equality distinguishes symbol-backed directives from empty maps", () => {
  const directive = { a: reset() };
  expect(authoredTreesEqual(directive, { a: {} })).toBe(false);
});
