import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { Effect, Result } from "effect";
import { readAuxiliaryScaffoldContent } from "../../src/recipes/init-pipeline/files.ts";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { runRecipeInitPipeline } from "../_support/recipe-pipeline.ts";
import { compileTestSource, prepareTestSource, testSource } from "./fixtures/prepared-source.ts";

const roots: string[] = [];
const temporary = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-init-bytes-"));
  roots.push(root);
  return root;
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("roundtrips static disk bytes without decoding or template interpolation", async () => {
  // Given invalid UTF-8, a BOM, NUL, and an inert template token.
  const sourceRoot = await temporary();
  const appRoot = await temporary();
  const bytes = new Uint8Array([
    0xef,
    0xbb,
    0xbf,
    0,
    0xff,
    0xc3,
    0x28,
    ...new TextEncoder().encode("{{ app.name }}\r\n"),
  ]);
  await Bun.write(join(sourceRoot, "asset.bin"), bytes);

  // When a static scaffold is copied.
  const prepared = await prepareTestSource(
    { ...testSource, files: [{ src: "asset.bin", dest: "asset.bin" }] },
    sourceRoot,
    appRoot,
  );
  await Effect.runPromise(
    runRecipeInitPipeline({
      prepared,
      privateFileAccess: ownerOnlyFileAccess,
      journalRoot: () => join(sourceRoot, "journal"),
    }),
  );

  // Then every byte survives unchanged.
  expect(await Bun.file(join(appRoot, "asset.bin")).bytes()).toEqual(bytes);
});

test("returns bytes when a static source is valid UTF-8", async () => {
  // Given a static text file, whose encoding must remain opaque.
  const sourceRoot = await temporary();
  const bytes = new TextEncoder().encode("hello\r\n");
  await Bun.write(join(sourceRoot, "text"), bytes);
  // When acquiring it.
  const content = await readAuxiliaryScaffoldContent({
    sourceRoot,
    file: { src: "text", dest: "text" },
  });
  // Then the prepared value is the exact byte sequence.
  expect(content).toBeInstanceOf(Uint8Array);
  expect(content).toEqual(bytes);
});

test("writes prepared bytes after their original source has disappeared", async () => {
  // Given acquired bytes and a removed source.
  const appRoot = await temporary();
  const sourceRoot = await temporary();
  const bytes = new Uint8Array([0xff, 0, 0xfe]);
  await Bun.write(join(sourceRoot, "asset"), bytes);
  const prepared = await prepareTestSource(
    { ...testSource, files: [{ src: "asset", dest: "asset" }] },
    sourceRoot,
    appRoot,
  );
  await rm(join(sourceRoot, "asset"));
  // When publishing the prepared value, no source is needed.
  await Effect.runPromise(
    runRecipeInitPipeline({
      prepared,
      privateFileAccess: ownerOnlyFileAccess,
      journalRoot: () => join(sourceRoot, "journal"),
    }),
  );
  // Then the originally prepared bytes are published unchanged.
  expect(await Bun.file(join(appRoot, "asset")).bytes()).toEqual(bytes);
});

test("refuses raw secret bytes before creating the destination's parents", async () => {
  // Given invalid UTF-8 surrounding an invalid raw secret answer.
  const appRoot = await temporary();
  const content = new Uint8Array([0xff, ...new TextEncoder().encode("RAW_SECRET_HIDDEN"), 0xfe]);
  const sourceRoot = await temporary();
  await Bun.write(join(sourceRoot, "asset"), content);
  const compiled = await compileTestSource(
    {
      ...testSource,
      files: [{ src: "asset", dest: "nested/asset" }],
      options: {
        token: {
          type: { kind: "secret" },
          disposition: { kind: "secret-store", field: "services.app.environment.TOKEN" },
        },
      },
    },
    sourceRoot,
  );
  const loader = plugin.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing encoder");
  // When the answer is translated, it is rejected before publication.
  const result = await Effect.runPromise(
    Effect.result(
      prepareRecipeInit({
        compiled,
        appRoot,
        appName: "prepared",
        answers: {},
        secretAnswers: { token: "RAW_SECRET_HIDDEN" },
        encoder: await loader(),
      }),
    ),
  );
  expect(Result.isFailure(result) && result.failure).toMatchObject({ stage: "secret-prompts" });
  expect(await Bun.file(join(appRoot, "nested/asset")).exists()).toBe(false);
});
