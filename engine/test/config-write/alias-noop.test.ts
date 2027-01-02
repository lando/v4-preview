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
  expect(inferred).toMatchObject({ changed: false, affectedPaths: [] });
  expect(inferred).not.toHaveProperty("value");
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
