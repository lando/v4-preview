import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { recipesValidate } from "../../src/cli/commands/recipes.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent.ts";

test("recipe validation acquires one preparation redactor for all checked answers", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-recipe-validation-"));
  try {
    await mkdir(join(cwd, "docs"));
    await writeFile(
      join(cwd, "docs", "recipe.yml"),
      `id: docs
title: Docs
description: Check answer-specific services.
version: 1.0.0
options:
  docs:
    type:
      kind: boolean
    default: false
    prompt:
      message: Docs
config:
  runtime: 4
  services:
    web:
      type: lando
      image: busybox:1.37
      command: sleep infinity
variants:
  - when: '{{ recipe.docs }}'
    config:
      services:
        web:
          webroot: public
`,
    );
    const redaction = makeRedactionService();
    let acquisitions = 0;
    const result = await Effect.runPromise(
      recipesValidate("./docs", {
        cwd,
        recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
      }).pipe(
        Effect.provideService(RedactionService, {
          ...redaction,
          forProfile: (profile, options) =>
            Effect.sync(() => {
              if (profile === "secrets") acquisitions += 1;
            }).pipe(Effect.andThen(redaction.forProfile(profile, options))),
        }),
      ),
    );

    expect(result.lint).toMatchObject({ answers: { docs: false }, result: { valid: true } });
    expect(result.variants).toMatchObject([{ answers: { docs: true }, result: { valid: false } }]);
    expect(acquisitions).toBe(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
