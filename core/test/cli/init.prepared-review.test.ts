import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptSpec } from "@lando/sdk/schema";
import { InteractionService, type InteractionServiceShape, type LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import type { InitAppOptions } from "../../src/cli/commands/init-options.ts";
import { prepareInitApp } from "../../src/cli/commands/init-preparation.ts";
import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent.ts";
import { initAppWithProcessRunner as initApp, ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "init-prepared-hook-"));
  roots.push(root);
  const events: LandoEvent[] = [];
  let confirmations = 0;
  const interaction: InteractionServiceShape = {
    id: "test-prepared-review",
    isInteractive: Effect.succeed(true),
    prompt: () => Effect.die("Unexpected prompt"),
    promptAll: (prompts: readonly PromptSpec[]) =>
      Effect.succeed(
        prompts.some(({ name }) => name === "__recipe__") ? { __recipe__: "toolbox" } : { name: "reviewed" },
      ),
    confirm: () =>
      Effect.sync(() => {
        confirmations++;
        return false;
      }),
    select: () => Effect.die(new Error("Unexpected selection")),
    secret: () => Effect.die("Unexpected secret"),
  };
  const options: InitAppOptions = {
    cwd: root,
    recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
    recipe: "toolbox",
    destination: join(root, "output"),
    userDataRoot: join(root, "state"),
    privateFileAccess: ownerOnlyFileAccess,
    events: {
      publish: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    },
  };
  return { root, options, interaction, events, confirmations: () => confirmations };
};

test("shares the questionnaire interaction service while withholding all progress and publication during review", async () => {
  // Given
  const f = await fixture();
  const controller = new AbortController();
  const entered = Promise.withResolvers<string | undefined>();
  const release = Promise.withResolvers<void>();
  // When
  const completion = initApp({
    ...f.options,
    interaction: f.interaction,
    signal: controller.signal,
    onPrepared: (review) =>
      Effect.gen(function* () {
        const ambient = yield* Effect.serviceOption(InteractionService);
        expect(ambient._tag === "Some" ? ambient.value : undefined).toBe(f.interaction);
        expect(review).toMatchObject({ appName: "reviewed", appRoot: f.options.destination });
        expect(
          yield* Effect.scoped(f.interaction.confirm({ name: "skip", message: "skip", default: false })),
        ).toBe(false);
        entered.resolve(review.outputs.find(({ destination }) => destination === ".lando.yml")?.digest);
        yield* Effect.promise(() => release.promise);
      }),
  });
  const reviewedDigest = await entered.promise;
  try {
    expect(f.events).toEqual([]);
    expect(await readdir(f.root)).toEqual([]);
  } finally {
    release.resolve();
  }
  const result = await completion;
  // Then
  expect(f.confirmations()).toBe(1);
  expect(f.events[0]?._tag).toBe("task.tree.start");
  expect(f.events.at(-1)?._tag).toBe("task.tree.complete");
  if (reviewedDigest === undefined) throw new Error("Missing reviewed Landofile digest");
  expect(recipeAssetDigest(await Bun.file(join(result.directory, ".lando.yml")).bytes())).toBe(
    reviewedDigest,
  );
});

test("propagates callback rejection by identity without creating progress or files", async () => {
  // Given
  const f = await fixture();
  const sentinel = new TypeError("review rejected");
  // When
  const completion = initApp({
    ...f.options,
    interaction: f.interaction,
    onPrepared: () => Effect.die(sentinel),
  });
  // Then
  await expect(completion).rejects.toBe(sentinel);
  expect(await readdir(f.root)).toEqual([]);
  expect(f.events).toEqual([]);
});

test("aborts the review callback before progress or publication via fiber interruption", async () => {
  // Given
  const f = await fixture();
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const completion = initApp({
    ...f.options,
    interaction: f.interaction,
    signal: controller.signal,
    onPrepared: () =>
      Effect.sync(() => entered.resolve()).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Effect.sync(() => stopped.resolve())),
      ),
  }).then(
    () => "success",
    () => "interrupted",
  );
  await entered.promise;
  // When
  controller.abort();
  // Then
  expect(await completion).toBe("interrupted");
  await stopped.promise;
  expect(await readdir(f.root)).toEqual([]);
  expect(f.events).toEqual([]);
});

test.each([
  { yes: true },
  { nonInteractive: true },
  { yes: true, nonInteractive: true },
  { name: "reviewed" },
])("suppresses review when human input is unnecessary: %j", async (mode) => {
  // Given
  const f = await fixture();
  let reviews = 0;
  // When
  await initApp({
    ...f.options,
    interaction: f.interaction,
    ...mode,
    onPrepared: () =>
      Effect.sync(() => {
        reviews++;
      }),
  });
  // Then
  expect(reviews).toBe(0);
  expect(f.events[0]?._tag).toBe("task.tree.start");
});

test("recipe selection makes review eligible even when the app name is supplied", async () => {
  // Given
  const f = await fixture();
  const { recipe: _recipe, ...options } = f.options;
  // When
  const result = await Effect.runPromise(
    prepareInitApp({ ...options, name: "reviewed" }).pipe(
      Effect.provideService(InteractionService, f.interaction),
    ),
  );
  // Then
  expect(result.reviewEligible).toBe(true);
  expect(await readdir(f.root)).toEqual([]);
});
