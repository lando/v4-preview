import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { prepareBatchEdit } from "../../src/config-write/batch-edit.ts";
import { parseBatchInput } from "../../src/config-write/batch-input.ts";
import { landofileSyntax } from "../../src/config-write/document.ts";
import { runSetVerb } from "../../src/config-write/verbs.ts";

const prepare = (
  source: string,
  entries: Parameters<typeof prepareBatchEdit>[0]["entries"],
  file = "/app/.lando.yml",
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const syntax = landofileSyntax(file);
      const tree = yield* syntax.parse(source);
      const result = yield* Effect.result(
        prepareBatchEdit({ file, source, tree, syntax, entries, configCommand: "lando app:config" }),
      );
      expect(tree).toEqual(yield* syntax.parse(source));
      return result;
    }),
  );

const source = "jobs:\n  - name: nightly # keep\n    enabled: false\nother: 2\n";

test("a matched selector addresses the original entry even after an indexed rename", async () => {
  const result = await prepare(source, [
    { key: "jobs[0].name", value: "weekly" },
    { key: "other", value: 2 },
    { key: "jobs[name=nightly].enabled", value: true },
  ]);
  expect(Result.isSuccess(result) && result.success).toMatchObject({
    text: source.replace("nightly", "weekly").replace("false", "true"),
    changedIndexes: [0, 2],
    targets: [["jobs", 0, "name"], ["other"], ["jobs", 0, "enabled"]],
    paths: [
      ["jobs", 0, "name"],
      ["jobs", 0, "enabled"],
    ],
  });
});

test("siblings can create the same missing mapping with typed values, including null", async () => {
  const result = await prepare("name: test\n", [
    { key: 'environment["key.with.dots"]', value: "true" },
    { key: "environment.missing", value: null },
    { key: "environment.other", value: [false, 42] },
  ]);
  expect(Result.isSuccess(result) && result.success.tree).toEqual({
    name: "test",
    environment: { "key.with.dots": "true", missing: null, other: [false, 42] },
  });
});

test.each(["jobs[+]", "jobs[1].enabled", "jobs.1.name", "new[0]", "jobs[2]", "jobs[name=canary]", '["<<"]'])(
  "refuses appends, missing entries and merge keys at %s without echoing the input",
  async (key) => {
    const result = await prepare(source, [
      { key: "other", value: "canary" },
      { key, value: { canary: true } },
    ]);
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "LandofileWriteValidationError",
      issues: [{ path: ["entry", 1] }],
    });
    expect(JSON.stringify(result)).not.toContain("canary");
  },
);

test.each([
  ["jobs[0]", "jobs[0].enabled"],
  ["jobs[0].enabled", "jobs[name=nightly]"],
  ["jobs.0.enabled", "jobs[name=nightly].enabled"],
  ["other", '["other"]'],
])("rejects resolved overlap between %s and %s even for a no-op", async (first, second) => {
  const result = await prepare(source, [
    { key: first, value: first === "other" ? 2 : false },
    { key: second, value: second === "jobs[name=nightly]" ? { name: "nightly", enabled: false } : false },
  ]);
  expect(Result.isFailure(result) && result.failure.message).toContain("overlap");
});

const anchored = "base: &base\n  retries: 1\nweb:\n  <<: *base\nother: 2\n";
test.each([true, false])(
  "checks merge fan-out against the original before any override (reverse=%s)",
  async (reverse) => {
    const edits = [
      { key: "base.retries", value: 3 },
      { key: "web.retries", value: 4 },
    ];
    const result = await prepare(anchored, reverse ? edits.reverse() : edits);
    expect(Result.isFailure(result) && result.failure.message).toContain("overlap");
  },
);

test("a disjoint anchor edit keeps its references and reports exact propagated paths", async () => {
  const result = await prepare(anchored, [
    { key: "other", value: 5 },
    { key: "base.retries", value: 3 },
  ]);
  expect(Result.isSuccess(result) && result.success).toMatchObject({
    text: anchored.replace("other: 2", "other: 5").replace("retries: 1", "retries: 3"),
    paths: [["other"], ["base", "retries"], ["web", "retries"]],
  });
});

test.each([
  ["plain document", "qz: g\n", 9],
  ["anchored document", "qz: &v g\ncopy: *v\n", 9],
  ["oversized anchor projection", "qz: &v g\ncopy: *v\n", 4],
] as const)("reports a private document-wide size refusal for %s", async (_name, original, headroom) => {
  const file = "/app/.lando.yml";
  const text = `name: capped\n${original}`;
  const small = await prepare(text, [{ key: "qz", value: "fits" }], file);
  expect(small).toMatchObject({ _tag: "Success", success: { changedIndexes: [0] } });

  const value = "private-payload".padEnd(1_048_576 - headroom, "g");
  const entries = Effect.runSync(parseBatchInput(`qz: ${value}`, file));
  const result = await prepare(text, entries, file);
  if (Result.isSuccess(result)) throw new Error("Accepted an oversized batch candidate");
  const failure = result.failure;
  expect(failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [{ path: [], reason: "document-too-large" }],
  });
  expect(failure).not.toHaveProperty("path");
  expect(failure.issues[0]).not.toHaveProperty("suggestion");
  expect(JSON.stringify(failure)).not.toMatch(/qz|private-payload|g{32}|\b(?!1048576\b)\d{7}\b/);

  // A private batch must preserve the same stage-specific advice as a single edit.
  const single = await Effect.runPromise(
    Effect.flip(
      runSetVerb({
        file,
        syntax: landofileSyntax(file),
        configCommand: "lando app:config",
        readText: Effect.succeed(text),
        decode: () => Result.succeed(true),
        writeText: () => Effect.void,
        dryRun: true,
        key: "qz",
        raw: value,
        type: "string",
      }),
    ),
  );
  expect(single._tag).toBe("LandofileWriteValidationError");
  expect(failure.remediation).toMatch(/\S/);
  expect(failure.remediation).toBe(single.remediation);
});

test("a service selector redirected to its sole variant collides with an explicit variant selector", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-batch-variant-"));
  try {
    const file = join(root, ".lando.yml");
    const source =
      "name: example\nvariants:\n  - when: true\n    config:\n      services:\n        web:\n          type: php:8.3\n";
    await Bun.write(file, source);
    const result = await prepare(
      source,
      [
        { key: "services.web.environment.MODE", value: "one" },
        { key: "variants[0].config.services.web.environment.MODE", value: "two" },
      ],
      file,
    );
    expect(Result.isFailure(result) && result.failure.message).toContain("overlap");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unset removes its key beside sets in the same file, and an absent key changes nothing", async () => {
  const result = await prepare(source, [
    { key: "jobs[0].enabled", operation: "unset" },
    { key: "other", value: 3 },
    { key: "missing", operation: "unset" },
  ]);
  expect(Result.isSuccess(result) && result.success).toMatchObject({
    text: source.replace("    enabled: false\n", "").replace("other: 2", "other: 3"),
    changedIndexes: [0, 1],
  });
});

test("an alias no-op still reserves a destination changed by an anchor", async () => {
  const result = await prepare("base: &base canary\ncopy: *base\n", [
    { key: "copy", value: "canary" },
    { key: "base", value: "new" },
  ]);
  expect(Result.isFailure(result) && result.failure.message).toContain("overlap");
  expect(JSON.stringify(result)).not.toContain("canary");
});

test("over-deep selectors fail before building a nested mapping", async () => {
  const result = await prepare(source, [{ key: `${"private.".repeat(10_000)}leaf`, value: 1 }]);
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [{ path: ["entry", 0] }],
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("batch YAML applies Compose octal modes at resolved and nested paths", async () => {
  const source = "services:\n  web:\n    configs:\n      - source: ini\n        mode: 292\n";
  const inputs = [
    "services.web.configs[0].mode: 0600",
    "services.web.configs: [{source: ini, mode: 0600}]",
    "services.web.configs:\n  - source: ini\n    mode: 0600",
    "services.web.configs[0]:\n  source: ini\n  mode: 0600",
  ];
  for (const input of inputs) {
    const entries = Effect.runSync(parseBatchInput(input, "/app/.lando.yml"));
    const result = await prepare(source, entries);
    expect(Result.isSuccess(result) && result.success.tree).toMatchObject({
      services: { web: { configs: [{ source: "ini", mode: 384 }] } },
    });
  }
});
