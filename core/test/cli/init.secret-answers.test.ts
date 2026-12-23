import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecipePromptValidationError } from "@lando/sdk/errors";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { prepareInitApp } from "../../src/cli/commands/init-preparation.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const marker = "RAW_SECRET_CANARY_d894";
const writeRecipe = async (root: string) => {
  const recipe = join(root, "secret-example");
  await mkdir(recipe);
  await Bun.write(
    join(recipe, "recipe.yml"),
    `id: secret-example
title: Secret example
description: Secret example
version: 1.0.0
options:
  token:
    type:
      kind: secret
    disposition:
      kind: secret-store
      field: services.web.environment.TOKEN
config:
  services:
    web:
      image: alpine:3.21
`,
  );
  return recipe;
};
const cases = [marker, "prefix ${secret:EXISTING}"];

for (const transport of ["inline", "file"] as const) {
  test.each(cases)(`rejects raw secret input from ${transport} before prompting (%s)`, async (value) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-secret-answers-"));
    let promptCalls = 0;
    try {
      const recipe = await writeRecipe(root);
      const answersFile = join(root, "answers.json");
      if (transport === "file") await Bun.write(answersFile, JSON.stringify({ token: value }));
      // When
      const result = Effect.runPromise(
        prepareInitApp({
          recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
          cwd: root,
          recipe,
          name: "secret-example",
          destination: join(root, "output"),
          ...(transport === "file" ? { answersFile } : { answers: { token: value } }),
          privateFileAccess: ownerOnlyFileAccess,
        }).pipe(
          Effect.provideService(InteractionService, {
            id: "test-secret",
            isInteractive: Effect.succeed(true),
            prompt: () => Effect.die("Unexpected prompt"),
            promptAll: () =>
              Effect.sync(() => {
                promptCalls += 1;
                return { name: "secret-example", token: value };
              }),
            confirm: () => Effect.succeed(true),
            select: () => Effect.die(new Error("Unexpected recipe selection")),
            secret: () => Effect.die("Unexpected secret"),
          }),
        ),
      );
      // Then
      const error = await result.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(RecipePromptValidationError);
      expect(error).toMatchObject({
        _tag: "RecipePromptValidationError",
        promptName: "token",
        promptType: "secret",
      });
      expect(JSON.stringify(error)).not.toContain(value);
      expect(promptCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test.each(["inline", "file", "interactive"])(
  "preserves approved secret input via %s without exporting secret answers",
  async (transport) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-approved-secret-"));
    const value = "${secret:EXISTING}";
    try {
      const recipe = await writeRecipe(root);
      const answersFile = join(root, "answers.json");
      if (transport === "file") await Bun.write(answersFile, JSON.stringify({ token: value }));
      // When
      const result = await Effect.runPromise(
        prepareInitApp({
          recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
          cwd: root,
          recipe,
          name: "secret-example",
          destination: join(root, "output"),
          ...(transport === "file"
            ? { answersFile }
            : transport === "inline"
              ? { answers: { token: value } }
              : {}),
          privateFileAccess: ownerOnlyFileAccess,
        }).pipe(
          Effect.provideService(InteractionService, {
            id: "test-secret",
            isInteractive: Effect.succeed(true),
            prompt: () => Effect.die("Unexpected prompt"),
            promptAll: (prompts, options) =>
              Effect.sync(() => {
                expect(prompts).toContainEqual(expect.objectContaining({ name: "token", type: "secret" }));
                expect(options?.answers?.token).toBe(transport === "interactive" ? undefined : value);
                return { name: "secret-example", token: value };
              }),
            confirm: () => Effect.succeed(true),
            select: () => Effect.die(new Error("Unexpected recipe selection")),
            secret: () => Effect.die("Unexpected secret"),
          }),
        ),
      );
      // Then
      expect(result.prepared.status).toBe("ready");
      expect(result.prepared).not.toHaveProperty("secretAnswers");
      expect(result.publicAnswers).toEqual({ name: "secret-example" });
      expect(result.prepared.preview.landofile).toContain(value);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("rejects raw input returned by an interactive host without exposing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-interactive-secret-"));
  try {
    const recipe = await writeRecipe(root);
    const error = await Effect.runPromise(
      prepareInitApp({
        recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
        cwd: root,
        recipe,
        name: "secret-example",
        destination: join(root, "output"),
        privateFileAccess: ownerOnlyFileAccess,
      }).pipe(
        Effect.provideService(InteractionService, {
          id: "test-secret",
          isInteractive: Effect.succeed(true),
          prompt: () => Effect.die("Unexpected prompt"),
          promptAll: () => Effect.succeed({ name: "secret-example", token: marker }),
          confirm: () => Effect.succeed(true),
          select: () => Effect.die(new Error("Unexpected recipe selection")),
          secret: () => Effect.die("Unexpected secret"),
        }),
      ),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(RecipePromptValidationError);
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(await Bun.file(join(root, "output", ".lando.yml")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
