import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { configYamlSyntax, landofileSyntax } from "../../src/config-write/document.ts";
import { runSetVerb, runUnsetVerb } from "../../src/config-write/verbs.ts";

test.each([
  { file: "/.lando.yml", syntax: landofileSyntax("/.lando.yml"), configCommand: "lando app:config" },
  { file: "/config.yml", syntax: configYamlSyntax, configCommand: "lando config" },
])("$file: alias no-ops never write; a changing set points to the definition", async (document) => {
  const writes: string[] = [];
  const input = {
    ...document,
    readText: Effect.succeed("defaults: &base\n  image: alpine\n  count: 2\nweb: *base\n"),
    decode: () => Result.succeed(true),
    writeText: (_file: string, text: string) =>
      Effect.sync(() => {
        writes.push(text);
      }),
    dryRun: false,
  };
  const same = await Effect.runPromise(runSetVerb({ ...input, key: "web.image", raw: "alpine" }));
  expect(same).toMatchObject({ changed: false, affectedPaths: [] });
  const inferred = await Effect.runPromise(runSetVerb({ ...input, key: "web.count", raw: "2" }));
  expect(inferred).toMatchObject({ changed: false, affectedPaths: [], value: 2 });
  const absent = await Effect.runPromise(runUnsetVerb({ ...input, key: "web.missing" }));
  expect(absent).toMatchObject({ changed: false, affectedPaths: [] });
  const different = await Effect.runPromise(
    Effect.result(runSetVerb({ ...input, key: "web.image", raw: "nginx" })),
  );
  expect(Result.isFailure(different) && different.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [
      {
        reason: "anchor-or-alias",
        suggestion: expect.stringContaining(`${document.configCommand} set 'defaults.image'`),
      },
    ],
  });
  expect(writes).toEqual([]);
});

test.each([
  { file: "/.lando.yml", syntax: landofileSyntax("/.lando.yml"), configCommand: "lando app:config" },
  { file: "/config.yml", syntax: configYamlSyntax, configCommand: "lando config" },
])("$file: nested set replaces null/empty YAML parents and unset leaves them unchanged", async (document) => {
  for (const source of ["a: null\n", "a:\n"]) {
    const writes: string[] = [];
    const input = {
      ...document,
      readText: Effect.succeed(source),
      decode: () => Result.succeed(true),
      writeText: (_file: string, text: string) =>
        Effect.sync(() => {
          writes.push(text);
        }),
      dryRun: false,
    };

    const unsetResult = await Effect.runPromise(runUnsetVerb({ ...input, key: "a.b" }));
    expect(unsetResult).toMatchObject({ changed: false, affectedPaths: [] });
    expect(writes).toEqual([]);

    const setResult = await Effect.runPromise(runSetVerb({ ...input, key: "a.b", raw: "1" }));
    expect(setResult).toMatchObject({ changed: true, value: "1" });
    expect(setResult.affectedPaths.length).toBeGreaterThan(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/a:\n\s+b: ["']?1["']?\n/);
  }

  const anchoredWrites: string[] = [];
  const anchored = await Effect.runPromise(
    Effect.result(
      runSetVerb({
        ...document,
        readText: Effect.succeed("a: &ref null\n"),
        decode: () => Result.succeed(true),
        writeText: (_file: string, text: string) =>
          Effect.sync(() => {
            anchoredWrites.push(text);
          }),
        dryRun: false,
        key: "a.b",
        raw: "hello",
      }),
    ),
  );
  expect(Result.isFailure(anchored) && anchored.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [{ reason: "anchor-or-alias" }],
  });
  expect(anchoredWrites).toEqual([]);

  const seqWrites: string[] = [];
  const seqSet = await Effect.runPromise(
    runSetVerb({
      ...document,
      readText: Effect.succeed("items:\n  - null\n"),
      decode: () => Result.succeed(true),
      writeText: (_file: string, text: string) =>
        Effect.sync(() => {
          seqWrites.push(text);
        }),
      dryRun: false,
      key: "items.0.name",
      raw: "web",
    }),
  );
  expect(seqSet).toMatchObject({ changed: true, value: "web" });
  expect(seqWrites).toHaveLength(1);
  expect(seqWrites[0]).toContain("name: web");
});
