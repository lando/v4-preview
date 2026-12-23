import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { createTrackedExistingFiles } from "../../src/cli/templates/existing-file.ts";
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

interface Existing {
  readonly files: Readonly<Record<string, string>>;
  readonly mode?: number;
  readonly outputPrefix?: string;
}

/** Plan with a preview answer; `existing` plans the same template into a project that has those files. */
const plan = async (
  declarations: string,
  files: Readonly<Record<string, string>>,
  existing?: Existing,
  preview = true,
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-template-secrets-")));
  const starter = join(root, "starter");
  await mkdir(join(starter, "files"), { recursive: true });
  await writeFile(
    join(starter, "template.yml"),
    `id: starter\ntitle: Starter\ndescription: Secret plan\nversion: 1.0.0\n${questions}${declarations}`,
  );
  for (const [name, text] of Object.entries(files)) await writeFile(join(starter, "files", name), text);
  const site = join(root, "site");
  if (existing !== undefined) await mkdir(site);
  for (const [name, text] of Object.entries(existing?.files ?? {})) {
    await mkdir(dirname(join(site, name)), { recursive: true });
    await writeFile(join(site, name), text, { mode: existing?.mode ?? 0o600 });
  }
  const tracked = createTrackedExistingFiles(site);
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
              mode: existing === undefined ? "new" : "add",
              instance: "site",
              destination: { name: "site", path: site },
              project: {},
            },
            {
              explicit: preview ? {} : { api_key: "${secret:API_KEY}" },
              mode: "non-interactive",
              yes: true,
              preview,
            },
            existing?.outputPrefix === undefined ? undefined : { rootOutputPrefix: existing.outputPrefix },
          );
          const planned = yield* planFiles(application, children, {
            projectRoot: site,
            preview,
            ...(existing === undefined ? {} : { existingFiles: tracked.read }),
          });
          const written = new Set(planned.outputs.map(({ path }) => path));
          return { ...planned, readConditions: tracked.readConditions(written) };
        }),
      ).pipe(
        Effect.scoped,
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([
          makeTestSecretStore({ secrets: { API_KEY: "test-secret" } }).layer,
          RedactionService.layer,
        ]),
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
    label: "a nonsecret file that has a fallback",
    declarations: secretRule,
    files: {
      ".env.local.tmpl": envTemplate,
      "README.md.tmpl": 'Key {{ default(answers.api_key, "none") }}\n',
    },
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

const starter = { ".env.local.tmpl": envTemplate };
const addSecret = (existing: Existing, preview = true, declarations = secretRule) =>
  plan(declarations, starter, existing, preview);

test("a project's own .gitignore admits a secret file added to it", async () => {
  const added = Result.getOrThrow(await addSecret({ files: { ".gitignore": ".env.local\n" } }));
  expect(added.outputs).toMatchObject([{ path: ".env.local", secret: true, mode: 0o600 }]);
  expect(added.outputs[0]).not.toHaveProperty("added");
});

test("a nested .gitignore in the project can still expose the secret file", async () => {
  const refused = await addSecret({
    files: { ".gitignore": ".env.local\n", "web/.gitignore": "!.env.local\n" },
    outputPrefix: "web",
  });
  expect(Result.getOrThrow(Result.flip(refused))).toMatchObject({
    _tag: "TemplatePolicyError",
    message: expect.stringContaining("web/.env.local because the project's .gitignore"),
  });
});

test("a matching secret file stays unwritten even when the template wants it executable", async () => {
  const settled = Result.getOrThrow(
    await addSecret(
      { files: { ".gitignore": ".env.local\n", ".env.local": "KEY=test-secret\n" } },
      false,
      `${secretRule}    mode: "0700"\n`,
    ),
  );
  expect(settled.outputs).toEqual([]);
  expect(settled.unchanged).toEqual([".env.local"]);
  if (process.platform !== "win32")
    expect(settled.messages).toEqual([expect.stringContaining("mode 0600, not the template's 0700")]);
});

test.skipIf(process.platform === "win32")(
  "a matching secret file that others can read is left alone with a message",
  async () => {
    const existing = {
      files: { ".gitignore": ".env.local\n", ".env.local": "KEY=test-secret\n" },
      mode: 0o644,
    };
    for (const preview of [false, true]) {
      const settled = Result.getOrThrow(await addSecret(existing, preview));
      expect(settled.outputs).toEqual([]);
      expect(settled.messages).toContainEqual(
        expect.stringContaining(".env.local has mode 0644, not the template's 0600"),
      );
    }
    const quiet = Result.getOrThrow(await addSecret({ ...existing, mode: 0o600 }, false));
    expect(quiet.messages).toEqual([]);
  },
);

test.each([
  ["a secret file", {}, secretRule],
  [
    "a secret file that replaces an ordinary one",
    { ".env.local": "KEY=\n" },
    `${secretRule}    replace: true\n`,
  ],
])("the recovery journal gets no digest of an existing file behind %s", async (_, files, declarations) => {
  const content = "KEY=test-secret\n";
  const settled = Result.getOrThrow(
    await plan(
      declarations,
      { ...starter, ...files, "README.md": "New\n" },
      { files: { ".gitignore": ".env.local\n", ".env.local": content } },
      false,
    ),
  );
  expect(settled.outputs.map(({ path }) => path)).toEqual(["README.md"]);
  expect(settled.unchanged).toEqual([".env.local"]);
  expect(settled.readConditions.map(({ path }) => path)).toEqual([".gitignore"]);
});

test("a different secret file is a conflict that names no value", async () => {
  const refused = await addSecret(
    { files: { ".gitignore": ".env.local\n", ".env.local": "KEY=older-secret\n" } },
    false,
  );
  const failure = Result.getOrThrow(Result.flip(refused));
  expect(failure).toMatchObject({ _tag: "TemplateConflictError", path: ".env.local" });
  expect(JSON.stringify(failure)).not.toMatch(/test-secret|older-secret/u);
});

test("a preview cannot compare an existing secret file, so it says the real run will", async () => {
  const preview = Result.getOrThrow(
    await addSecret({ files: { ".gitignore": ".env.local\n", ".env.local": "KEY=test-secret\n" } }),
  );
  expect(preview.outputs).toEqual([]);
  expect(preview.unchanged).toEqual([".env.local"]);
  expect(preview.messages).toEqual([expect.stringContaining(".env.local already exists")]);
});
