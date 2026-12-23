import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { loadTemplate } from "../../src/cli/templates/files.ts";
import { planFiles } from "../../src/cli/templates/plan.ts";
import { resolveTemplatePrompts } from "../../src/cli/templates/questions.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { makeTestSecretStore } from "../../src/testing/secret-store.ts";

const questions = `questions:
  - name: api_key
    type: secret
    message: API key
`;
const secretRule = `rules:
  - match: .env.local.tmpl
    secret: true
`;
const envTemplate = "KEY={{ answers.api_key }}\n";

const plan = async (declarations: string, files: Readonly<Record<string, string>>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-secrets-")));
  const starter = join(root, "starter");
  await mkdir(join(starter, "files"), { recursive: true });
  await writeFile(
    join(starter, "template.yml"),
    `id: starter\ntitle: Starter\ndescription: Secret plan\nversion: 1.0.0\n${questions}${declarations}`,
  );
  for (const [name, text] of Object.entries(files)) await writeFile(join(starter, "files", name), text);
  try {
    return await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const template = yield* loadTemplate("./starter", root, root);
          const { root: application, children } = yield* resolveTemplatePrompts(
            template,
            {
              host: { os: process.platform, arch: process.arch },
              template: { id: template.source.id, version: template.source.version },
              mode: "new",
              instance: "site",
              destination: { name: "site", path: join(root, "site") },
              project: {},
            },
            { explicit: {}, mode: "non-interactive", yes: true, preview: true },
          );
          return yield* planFiles(application, children);
        }),
      ).pipe(
        Effect.scoped,
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.each([
  {
    label: "a nonsecret file",
    declarations: secretRule,
    files: { ".env.local.tmpl": envTemplate, "README.md.tmpl": "Key {{ answers.api_key }}\n" },
    message: "Cannot render README.md.tmpl. Question api_key is secret",
  },
  {
    label: "a Mustache file",
    declarations: secretRule,
    files: { ".env.local.tmpl": envTemplate, "README.md.mustache": "Key {{ answers.api_key }}\n" },
    message: "Cannot render README.md.mustache. Question api_key is secret",
  },
  {
    label: "a file path",
    declarations: secretRule,
    files: { ".env.local.tmpl": envTemplate, "{{ answers.api_key }}.txt": "static\n" },
    message: "so file path {{ answers.api_key }}.txt cannot use its answer",
  },
  {
    label: "a shared mode",
    declarations: `${secretRule}    mode: "0644"\n`,
    files: { ".env.local.tmpl": envTemplate },
    message: "secret file .env.local must be private to its owner",
  },
])("refuses a template that exposes a secret through $label", async ({ declarations, files, message }) => {
  const failure = Result.getOrThrow(Result.flip(await plan(declarations, files)));
  expect(failure._tag).toBe("TemplateManifestError");
  expect(failure.message).toContain(message);
});

test("only .gitignore files this run writes can admit a secret file", async () => {
  const refusal = {
    _tag: "TemplatePolicyError",
    message: expect.stringContaining(".env.local"),
    remediation: expect.stringContaining(".gitignore"),
  };
  expect(
    Result.getOrThrow(Result.flip(await plan(secretRule, { ".env.local.tmpl": envTemplate }))),
  ).toMatchObject(refusal);
  expect(
    Result.getOrThrow(
      Result.flip(await plan(secretRule, { ".env.local.tmpl": envTemplate, ".gitignore": ".ENV.LOCAL\n" })),
    ),
  ).toMatchObject(refusal);

  // A merge into .gitignore counts, because only the final output is judged.
  const merged = Result.getOrThrow(
    await plan(
      `${secretRule}merges:
  - path: .gitignore
    format: text
    block: .env.local
`,
      { ".env.local.tmpl": envTemplate },
    ),
  );
  expect(merged.outputs.find(({ path }) => path === ".env.local")).toMatchObject({
    secret: true,
    mode: 0o600,
  });
});
