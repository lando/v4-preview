import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { compileTemplateSource } from "@lando/scaffold/template";
import { type PromptAnswer, type PromptSpec, TemplateQuestion } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Redacted, Result, Schema } from "effect";
import type { LoadedTemplate } from "../../src/cli/templates/files.ts";
import { recipeQuestions, resolveTemplateRecipe } from "../../src/cli/templates/lando-recipe.ts";
import { describeTemplateQuestions, resolveTemplatePrompts } from "../../src/cli/templates/questions.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { makeTestSecretStore } from "../../src/testing/secret-store.ts";

const fixture = () => {
  const source = Result.getOrThrow(
    compileTemplateSource(
      `id: starter
title: Starter
description: Compose a component
version: 1.0.0
questions:
  - name: project
    type: text
    message: Site title
  - name: count
    type: number
    message: Count
values:
  machine: '{{ replace(lower(answers.project), " ", "_") }}'
steps:
  - id: module
    template: component
    instance: sidebar
    answers:
      project: '{{ values.machine }}'
      count: '{{ answers.count }}'
      enabled: true
      features: ['one,two', two]
      selected: '1'
      directory: nested
      ignored: '{{ project.missing }}'
`,
      false,
    ),
  );
  const step = source.steps[0];
  if (step === undefined || !("template" in step)) throw new Error("Expected application step");
  const child = Result.getOrThrow(
    compileTemplateSource(
      `id: component
title: Component
description: Independent questions
version: 1.0.0
questions:
  - name: project
    type: editor
    message: Machine name
  - name: count
    type: number
    message: Count
    validate:
      min: 1
  - name: enabled
    type: confirm
    message: Enabled?
  - name: features
    type: multiselect
    message: Features
    choices: ['one,two', one, two]
  - name: selected
    type: select
    message: Select the string choice
    choices: [1, '1']
  - name: directory
    type: path
    message: Destination-relative directory
  - name: gated
    type: text
    message: Child default
    when: '{{ answers.enabled }}'
    default: '{{ values.label }}'
  - name: ignored
    type: editor
    message: Inactive child question
    when: '{{ false }}'
    default: fallback
  - name: required
    type: editor
    message: Required child answer
values:
  label: '{{ template.id }}-{{ instance }}-{{ answers.project }}'
`,
      false,
      "bundled",
    ),
  );
  const template: LoadedTemplate = {
    kind: "local",
    root: join(tmpdir(), "starter"),
    source,
    parent: undefined,
    children: new Map([
      ["module", { step, template: { kind: "bundled", source: child, directories: new Map() } }],
    ]),
  };
  const resolve = (explicit: Readonly<Record<string, PromptAnswer>>) => {
    const interaction = makeInteractionService();
    const prompts: PromptSpec[] = [];
    return Effect.runPromise(
      resolveTemplatePrompts(
        template,
        {
          host: { os: process.platform, arch: process.arch },
          template: { id: source.id, version: source.version },
          mode: "new",
          instance: "site",
          destination: { name: "site", path: join(tmpdir(), "site") },
          project: {},
        },
        { explicit, mode: "non-interactive", yes: false, preview: false },
      ).pipe(
        Effect.provideService(InteractionService, {
          ...interaction,
          confirm: () => Effect.die("Unexpected editor launch confirmation"),
          promptAll: (specs, options) => {
            prompts.push(...specs);
            return interaction.promptAll(specs, options);
          },
        }),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
        Effect.scoped,
        Effect.result,
        Effect.map((result) => ({ result, prompts })),
      ),
    );
  };
  return { template, resolve };
};

test("mapped answers are validated in the child's lexical scope; only unmapped questions are discoverable", async () => {
  const { template, resolve } = fixture();
  const description = await Effect.runPromise(describeTemplateQuestions(template));
  expect(description.questions.map(({ address }) => address)).toEqual([
    "project",
    "count",
    "module.gated",
    "module.required",
  ]);
  const { result, prompts } = await resolve({
    project: "News Site",
    count: "2",
    "module.required": "Choice\nSecond line",
  });
  const resolved = Result.getOrThrow(result);
  const parentAnswers = { project: "News Site", count: 2 };
  const childAnswers = {
    project: "news_site",
    count: 2,
    enabled: true,
    features: ["one,two", "two"],
    selected: "1",
    directory: join(tmpdir(), "site", "nested"),
    gated: "component-sidebar-news_site",
    ignored: "fallback",
    required: "Choice\nSecond line",
  };
  expect(resolved.root.scopes.answers).toEqual(parentAnswers);
  expect(resolved.children.get("module")?.scopes).toMatchObject({
    template: { id: "component" },
    instance: "sidebar",
    answers: childAnswers,
  });
  expect(resolved.answers).toEqual({
    ...parentAnswers,
    ...Object.fromEntries(Object.entries(childAnswers).map(([name, answer]) => [`module.${name}`, answer])),
  });
  expect(prompts.find(({ name }) => name === "module.required")?.message).toContain("module.required");
  expect(prompts.some(({ type }) => type === "editor")).toBe(false);
});

test("validates typed explicit answers without stringifying them", async () => {
  const { resolve } = fixture();
  const resolved = Result.getOrThrow(
    (
      await resolve({
        project: "News Site",
        count: 2,
        "module.required": "Choice",
      })
    ).result,
  );
  expect(resolved.answers).toMatchObject({
    project: "News Site",
    count: 2,
    "module.required": "Choice",
  });
  for (const invalid of [
    { project: "News Site", count: true, "module.required": "Choice" },
    { project: "News Site", count: 2, "module.required": ["Choice"] },
  ]) {
    const { result } = await resolve(invalid);
    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      _tag: "PromptValidationError",
    });
  }
});

test("failure remediation distinguishes missing child input from invalid mapped input", async () => {
  const { resolve } = fixture();
  const missing = await resolve({ project: "News Site", count: "2" });
  expect(Result.getOrThrow(Result.flip(missing.result))).toMatchObject({
    _tag: "InteractionRequiredError",
    promptName: "module.required",
    remediation: expect.stringContaining("--answer module.required="),
  });
  const invalid = await resolve({ project: "News Site", count: "0", "module.required": "Choice" });
  expect(Result.getOrThrow(Result.flip(invalid.result))).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "module.count",
    remediation: expect.stringContaining("mapping for module.count"),
  });
});

const promptCalls = (template: LoadedTemplate, explicit: Readonly<Record<string, PromptAnswer>>) => {
  const interaction = makeInteractionService();
  const calls: string[][] = [];
  return Effect.runPromise(
    resolveTemplatePrompts(
      template,
      {
        host: { os: process.platform, arch: process.arch },
        template: { id: template.source.id, version: template.source.version },
        mode: "new",
        instance: "site",
        destination: { name: "site", path: join(tmpdir(), "site") },
        project: {},
      },
      { explicit, mode: "non-interactive", yes: true, preview: false },
    ).pipe(
      Effect.provideService(InteractionService, {
        ...interaction,
        promptAll: (specs, options) => {
          calls.push(specs.map(({ name }) => name));
          return interaction.promptAll(specs, options);
        },
      }),
      Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
      Effect.scoped,
      Effect.map(({ answers }) => ({ answers, calls })),
    ),
  );
};

test("asks consecutive independent questions together and splits at a conditional question", async () => {
  const source = Result.getOrThrow(
    compileTemplateSource(
      `id: batched
title: Batched
description: Prompt grouping
version: 1.0.0
questions:
  - name: first
    type: text
    message: First
    default: one
  - name: second
    type: text
    message: Second
    default: two
  - name: gated
    type: text
    message: Gated
    default: gate
    when: '{{ answers.first == "one" }}'
  - name: last
    type: text
    message: Last
    default: last
`,
      false,
    ),
  );
  const template: LoadedTemplate = {
    kind: "local",
    root: join(tmpdir(), "batched"),
    source,
    parent: undefined,
    children: new Map(),
  };
  expect(await promptCalls(template, {})).toEqual({
    answers: { first: "one", second: "two", gated: "gate", last: "last" },
    calls: [["first", "second"], ["gated"], ["last"]],
  });
});

const secretTemplate = (): LoadedTemplate => ({
  kind: "local",
  root: join(tmpdir(), "secrets"),
  source: Result.getOrThrow(
    compileTemplateSource(
      `id: secrets
title: Secrets
description: Secret grouping
version: 1.0.0
questions:
  - name: first
    type: text
    message: First
  - name: key
    type: secret
    message: Key
    validate:
      pattern: '^sk_'
  - name: last
    type: text
    message: Last
  - name: gated
    type: secret
    message: Gated
    when: '{{ eq(answers.first, "gate") }}'
`,
      false,
    ),
  ),
  parent: undefined,
  children: new Map(),
});

const resolveSecrets = async (
  explicit: Readonly<Record<string, PromptAnswer>>,
  options: {
    readonly preview?: boolean;
    readonly typed?: Readonly<Record<string, string>>;
    readonly output?: string;
  } = {},
) => {
  const calls: PromptSpec[][] = [];
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* Effect.result(
        resolveTemplatePrompts(
          secretTemplate(),
          {
            host: { os: process.platform, arch: process.arch },
            template: { id: "secrets", version: "1.0.0" },
            mode: "new",
            instance: "site",
            destination: { name: "site", path: join(tmpdir(), "site") },
            project: {},
          },
          { explicit, mode: "auto", yes: false, preview: options.preview === true },
        ),
      );
      const redactor = yield* (yield* RedactionService).forProfile("secrets");
      return { result, shown: redactor.redactString(options.output ?? "") };
    }).pipe(
      Effect.provideService(InteractionService, {
        ...makeInteractionService(),
        promptAll: (specs) => {
          calls.push([...specs]);
          return Effect.succeed(
            Object.fromEntries(specs.map(({ name }) => [name, options.typed?.[name] ?? `typed ${name}`])),
          );
        },
      }),
      Effect.provide([
        makeTestSecretStore({ secrets: { KEY: "sk_stored-value", WRONG: "pk_stored-value", EMPTY: "" } })
          .layer,
        RedactionService.layer,
      ]),
      Effect.scoped,
    ),
  );
  return { ...outcome, calls };
};

test("a typed secret shares its neighbors' prompt call and stays out of the answers", async () => {
  const { result, calls, shown } = await resolveSecrets(
    {},
    { typed: { key: "sk_typed-value" }, output: "saw sk_typed-value here" },
  );
  const { root, answers } = Result.getOrThrow(result);
  expect(calls.map((specs) => specs.map(({ name }) => name))).toEqual([["first", "key", "last"]]);
  expect(answers).toEqual({ first: "typed first", last: "typed last" });
  expect(root.scopes.answers).toEqual(answers);
  expect(Object.keys(root.secrets)).toEqual(["key"]);
  expect(root.secrets.key && Redacted.value(root.secrets.key)).toBe("sk_typed-value");
  expect(shown).not.toContain("sk_typed-value");
});

test("the masked prompt admits a reference that the question's own pattern would refuse", async () => {
  const { result, calls } = await resolveSecrets({}, { typed: { key: "${secret:KEY}" } });
  const { secrets } = Result.getOrThrow(result).root;
  expect(secrets.key && Redacted.value(secrets.key)).toBe("sk_stored-value");
  const pattern = new RegExp(calls[0]?.[1]?.validate?.pattern ?? "(?!)");
  const accepts = (raw: string) => pattern.test(raw);
  expect(["${secret:KEY}", "sk_x", "pk_x", "x${secret:KEY}"].map(accepts)).toEqual([
    true,
    true,
    false,
    false,
  ]);
});

test("supplied secrets must be references whose stored value passes validation", async () => {
  for (const answer of ["sk_literal-value", "x${secret:KEY}", 12345, true, ["${secret:KEY}"]]) {
    const { result, calls, shown } = await resolveSecrets({ key: answer }, { output: String(answer) });
    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      _tag: "PromptValidationError",
      promptName: "key",
      promptType: "secret",
      remediation: expect.stringContaining("--answer 'key=${secret:NAME}'"),
    });
    expect(calls).toEqual([]);
    if (answer === "sk_literal-value") expect(shown).not.toContain(answer);
  }
  const wrong = Result.getOrThrow(Result.flip((await resolveSecrets({ key: "${secret:WRONG}" })).result));
  expect(wrong._tag).toBe("PromptValidationError");
  expect(JSON.stringify(wrong)).not.toContain("pk_stored-value");
  const empty = await resolveSecrets(
    { key: "${secret:KEY}", gated: "${secret:EMPTY}" },
    { typed: { first: "gate" } },
  );
  expect(Result.getOrThrow(Result.flip(empty.result))).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "gated",
  });
  const missing = Result.getOrThrow(Result.flip((await resolveSecrets({ key: "${secret:ABSENT}" })).result));
  expect(missing).toMatchObject({ _tag: "SecretNotFoundError", secret: "ABSENT" });
});

test("a preview neither asks for a secret nor reads the secret store", async () => {
  for (const explicit of [{}, { key: "${secret:ABSENT}" }]) {
    const { result, calls } = await resolveSecrets({ ...explicit, first: "x", last: "y" }, { preview: true });
    expect(Object.keys(Result.getOrThrow(result).root.secrets)).toEqual(["key"]);
    expect(calls.flat().some(({ type }) => type === "secret")).toBe(false);
  }
});

test("only a question named like a lando create flag loses its own flag", async () => {
  const names = ["abort", "keep-failed", "approve", "dry-run"];
  const source = Result.getOrThrow(
    compileTemplateSource(
      `id: flags\ntitle: Flags\ndescription: Question flags\nversion: 1.0.0\nquestions:\n${names
        .map((name) => `  - name: q-${name}\n    flag: ${name}\n    type: text\n    message: ${name}\n`)
        .join("")}`,
      false,
      "bundled",
    ),
  );
  const { questions } = await Effect.runPromise(
    describeTemplateQuestions({ kind: "bundled", source, directories: new Map() }),
  );
  expect(questions.map(({ flag }) => flag)).toEqual(["abort", "keep-failed", undefined, undefined]);
});

test("wrapped recipe templates preserve option constraints and narrow statically mapped recipe options", async () => {
  const compiled = await Effect.runPromise(resolveTemplateRecipe("drupal", tmpdir()));
  const unmappedQuestions = await Effect.runPromise(recipeQuestions(compiled, { recipe: "drupal" }, []));
  const phpQuestion = unmappedQuestions.find(({ name }) => name === "php");
  expect(phpQuestion?.constraints?.length).toBeGreaterThan(0);

  const template: LoadedTemplate = {
    kind: "bundled",
    source: {
      ...Result.getOrThrow(
        compileTemplateSource(
          "id: drupal-wrapper\ntitle: Drupal Wrapper\ndescription: Wraps drupal recipe\nversion: 1.0.0\n",
          false,
          "bundled",
        ),
      ),
      questions: unmappedQuestions,
      valueBatches: Array.from({ length: unmappedQuestions.length + 1 }, () => new Map()),
    },
    directories: new Map(),
  };
  const runTemplate = (explicit: Readonly<Record<string, PromptAnswer>>) =>
    Effect.runPromise(
      resolveTemplatePrompts(
        template,
        {
          host: { os: process.platform, arch: process.arch },
          template: { id: template.source.id, version: template.source.version },
          mode: "new",
          instance: "wrapped-drupal",
          destination: { path: tmpdir(), name: "wrapped-drupal" },
          project: {},
        },
        { explicit, mode: "non-interactive", yes: true, preview: false },
      ).pipe(
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
        Effect.scoped,
        Effect.result,
      ),
    );

  const promoted = Result.getOrThrow(await runTemplate({ drupal: "12" }));
  expect(promoted.root.scopes?.answers).toMatchObject({ drupal: "12", php: "8.5" });

  const rejected = Result.getOrThrow(Result.flip(await runTemplate({ drupal: "12", php: "8.4" })));
  expect(rejected).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "php",
    issue: expect.stringContaining("Drupal 12 needs PHP 8.5 or newer."),
  });

  const mappedQuestions = await Effect.runPromise(
    recipeQuestions(compiled, { recipe: "drupal", options: { drupal: "12" } }, []),
  );
  expect(mappedQuestions.find(({ name }) => name === "php")).toMatchObject({
    default: "8.5",
    choices: ["8.5", "8.6"],
  });
  expect(mappedQuestions.find(({ name }) => name === "database")?.choices).not.toContain("postgres:16");
  expect(mappedQuestions.find(({ name }) => name === "composer")?.constraints?.length).toBe(1);

  expect(() =>
    Schema.decodeUnknownSync(TemplateQuestion)({
      name: "apiKey",
      type: "secret",
      message: "API key",
      constraints: [{ when: "{{ true }}", exclude: ["x"] }],
    }),
  ).toThrow();
});
