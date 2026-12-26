import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { RedactionService } from "@lando/redaction/service";
import { compileTemplateSource } from "@lando/scaffold/template";
import { type PromptAnswer, type PromptSpec, type RecipePrompt, TemplateQuestion } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Redacted, Result, Schema } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { type LoadedTemplate, loadTemplate } from "../../src/cli/templates/files.ts";
import {
  prepareTemplateRecipe,
  recipeQuestions,
  resolveTemplateRecipe,
} from "../../src/cli/templates/lando-recipe.ts";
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

test("wrapped recipe templates carry option constraints, expose them in describe, enforce mapped/typed answers, and promote expression-mapped defaults", async () => {
  const compiled = await Effect.runPromise(resolveTemplateRecipe("drupal", tmpdir()));
  const unmapped = await Effect.runPromise(recipeQuestions(compiled, { recipe: "drupal" }, []));
  expect(unmapped.recipeConstraints.get("php")?.length).toBeGreaterThan(0);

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
      questions: unmapped.questions,
      valueBatches: Array.from({ length: unmapped.questions.length + 1 }, () => new Map()),
    },
    directories: new Map(),
    recipeConstraints: unmapped.recipeConstraints,
    recipeInitialResolved: unmapped.recipeInitialResolved,
    expressionMappedDependents: unmapped.expressionMappedDependents,
  };

  const described = await Effect.runPromise(describeTemplateQuestions(template));
  expect(described.questions.find(({ name }) => name === "php")?.constraints?.length).toBeGreaterThan(0);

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

  // Mapped child answers must fail validation rather than silently promoting an excluded choice.
  const parentSource = Result.getOrThrow(
    compileTemplateSource(
      `id: drupal-parent
title: Drupal Parent
description: Applies a child wrapping drupal
version: 1.0.0
steps:
  - id: app
    template: drupal-wrapper
    answers:
      drupal: "12"
      php: "8.4"
`,
      false,
    ),
  );
  const childStep = parentSource.steps[0];
  if (childStep === undefined || !("template" in childStep)) throw new Error("Expected template step");
  const parentTemplate: LoadedTemplate = {
    kind: "local",
    root: join(tmpdir(), "drupal-parent"),
    source: parentSource,
    parent: undefined,
    children: new Map([["app", { step: childStep, template }]]),
  };
  const mappedFailure = Result.getOrThrow(
    Result.flip(
      await Effect.runPromise(
        resolveTemplatePrompts(
          parentTemplate,
          {
            host: { os: process.platform, arch: process.arch },
            template: { id: parentSource.id, version: parentSource.version },
            mode: "new",
            instance: "mapped-drupal",
            destination: { path: tmpdir(), name: "mapped-drupal" },
            project: {},
          },
          { explicit: {}, mode: "non-interactive", yes: true, preview: false },
        ).pipe(
          Effect.provideService(InteractionService, makeInteractionService()),
          Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
          Effect.scoped,
          Effect.result,
        ),
      ),
    ),
  );
  expect(mappedFailure).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "app.php",
    issue: expect.stringContaining("Drupal 12 needs PHP 8.5 or newer."),
  });

  // Static literal mapping narrows php/database up front and keeps composer's dynamic php constraint.
  const mapped = await Effect.runPromise(
    recipeQuestions(compiled, { recipe: "drupal", options: { drupal: "12" } }, []),
  );
  expect(mapped.questions.find(({ name }) => name === "php")).toMatchObject({
    default: "8.5",
    choices: ["8.5", "8.6"],
  });
  expect(mapped.questions.find(({ name }) => name === "database")?.choices).not.toContain("postgres:16");
  expect(mapped.recipeConstraints.get("composer")?.length).toBe(1);

  // Dynamic expression mapping leaves omitted dependent defaults eligible for promotion during preparation.
  const dynamic = await Effect.runPromise(
    recipeQuestions(compiled, { recipe: "drupal", options: { drupal: "{{ answers.major }}" } }, []),
  );
  expect(dynamic.expressionMappedDependents.has("php")).toBe(true);
  expect(dynamic.expressionMappedDependents.has("composer")).toBe(true);
  const preparedDynamic = await Effect.runPromise(
    prepareTemplateRecipe({
      compiled,
      options: { drupal: "{{ answers.major }}" },
      scopes: {
        host: { os: process.platform, arch: process.arch },
        template: { id: "dyn", version: "1.0.0" },
        mode: "new",
        instance: "dyn-drupal",
        destination: { path: tmpdir(), name: "dyn-drupal" },
        project: {},
        answers: { major: "12", php: "8.4" },
        values: {},
      },
      appRoot: join(tmpdir(), "dyn-drupal"),
      appName: "dyn-drupal",
      explicitAnswers: new Set(["major"]),
      expressionMappedDependents: dynamic.expressionMappedDependents,
    }),
  );
  expect(preparedDynamic.answers.php).toBe("8.5");

  // Promptless recipe defaults are seeded into template constraint evaluation.
  const promptlessCompiled = await Effect.runPromise(
    resolveTemplateRecipe(
      {
        id: "promptless-wrap",
        title: "Promptless Wrap",
        description: "Constrained option reads earlier promptless optional default.",
        version: "1.0.0",
        options: {
          strict: { type: { kind: "optional", inner: { kind: "boolean" } }, default: true },
          major: { type: { kind: "enum", values: ["1", "2"] }, default: "1", prompt: { message: "Major" } },
          php: {
            type: { kind: "enum", values: ["8.4", "8.5"] },
            default: "8.4",
            constraints: [
              {
                when: '{{ or(eq(options.major, "2"), default(options.strict, false)) }}',
                exclude: ["8.4"],
                message: "Strict mode requires PHP 8.5.",
              },
            ],
            prompt: { message: "PHP" },
          },
        },
        config: { lando: "^4", services: { appserver: { type: "php:{{ recipe.php }}" } } },
      },
      tmpdir(),
    ),
  );
  const promptlessWrapped = await Effect.runPromise(
    recipeQuestions(promptlessCompiled, { recipe: "promptless-wrap" }, []),
  );
  expect(promptlessWrapped.recipeInitialResolved).toEqual({ strict: true });
  const promptlessTemplate: LoadedTemplate = {
    kind: "bundled",
    source: {
      ...Result.getOrThrow(
        compileTemplateSource(
          "id: strict-wrapper\ntitle: Strict Wrapper\ndescription: Wraps promptless recipe\nversion: 1.0.0\n",
          false,
          "bundled",
        ),
      ),
      questions: promptlessWrapped.questions,
      valueBatches: Array.from({ length: promptlessWrapped.questions.length + 1 }, () => new Map()),
    },
    directories: new Map(),
    recipeConstraints: promptlessWrapped.recipeConstraints,
    recipeInitialResolved: promptlessWrapped.recipeInitialResolved,
    expressionMappedDependents: promptlessWrapped.expressionMappedDependents,
  };
  const promptlessPromoted = Result.getOrThrow(
    await Effect.runPromise(
      resolveTemplatePrompts(
        promptlessTemplate,
        {
          host: { os: process.platform, arch: process.arch },
          template: { id: "strict-wrapper", version: "1.0.0" },
          mode: "new",
          instance: "strict-app",
          destination: { path: tmpdir(), name: "strict-app" },
          project: {},
        },
        { explicit: {}, mode: "non-interactive", yes: true, preview: false },
      ).pipe(
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
        Effect.scoped,
        Effect.result,
      ),
    ),
  );
  expect(promptlessPromoted.root.scopes?.answers).toMatchObject({ major: "1", php: "8.5" });

  // Authored template.yml questions strictly reject constraints (templates use when / choicesFrom / checks).
  expect(() =>
    Schema.decodeUnknownSync(TemplateQuestion)(
      {
        name: "php",
        type: "select",
        message: "PHP",
        choices: ["8.4", "8.5"],
        constraints: [{ when: "{{ true }}", exclude: ["8.4"] }],
      },
      { onExcessProperty: "error" },
    ),
  ).toThrow();
});

test("expression-mapped recipe options narrow dependent questions interactively and reject excluded answers", async () => {
  const root = makeProcessTestDir("lando-template-expr-constraint-");
  writeFileSync(
    join(root, "template.yml"),
    `id: drupal-expr
title: Drupal Expr
description: Maps drupal major from a template question
version: 1.0.0
questions:
  - name: major
    type: select
    message: Drupal major
    choices: ["11", "12"]
    default: "11"
lando:
  recipe: drupal
  options:
    drupal: "{{ answers.major }}"
`,
  );
  const loaded = await Effect.runPromise(loadTemplate(root, root, root));

  // Describe omits rules referencing non-answerable mapped options (drupal) while keeping answerable ones (php).
  const described = await Effect.runPromise(describeTemplateQuestions(loaded));
  expect(described.questions.find(({ name }) => name === "php")?.constraints).toBeUndefined();
  expect(described.questions.find(({ name }) => name === "composer")?.constraints?.length).toBe(1);

  const base = {
    host: { os: process.platform, arch: process.arch },
    template: { id: loaded.source.id, version: loaded.source.version },
    mode: "new" as const,
    instance: "expr-app",
    destination: { path: join(root, "out"), name: "expr-app" },
    project: {},
  };

  // Interactive TTY: choosing major=12 narrows php/database/composer before prompting them.
  const seen = new Map<string, RecipePrompt>();
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  const interactive = makeInteractionService({
    stdin,
    stdout,
    stderr,
    resolveDriver: async () => ({
      readRaw: async (request) => {
        seen.set(request.prompt.name, request.prompt);
        if (request.prompt.name === "major") return "2";
        return "";
      },
    }),
  });
  const interactiveResolved = Result.getOrThrow(
    await Effect.runPromise(
      resolveTemplatePrompts(loaded, base, { explicit: {}, mode: "auto", yes: false, preview: false }).pipe(
        Effect.provideService(InteractionService, interactive),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
        Effect.scoped,
        Effect.result,
      ),
    ),
  );
  expect(seen.get("php")?.choices).toEqual(["8.5", "8.6"]);
  expect(seen.get("php")?.default).toBe("8.5");
  expect(seen.get("database")?.choices).not.toContain("postgres:16");
  expect(seen.get("database")?.choices).not.toContain("postgres:17");
  expect(seen.get("composer")?.choices).not.toContain("2.7.7");
  expect(interactiveResolved.root.scopes?.answers).toMatchObject({
    major: "12",
    php: "8.5",
    composer: "2",
  });

  // Non-interactive --yes promotes php immediately during prompt resolution and rejects excluded explicit answers.
  const runNonInteractive = (explicit: Readonly<Record<string, PromptAnswer>>) =>
    Effect.runPromise(
      resolveTemplatePrompts(loaded, base, {
        explicit,
        mode: "non-interactive",
        yes: true,
        preview: false,
      }).pipe(
        Effect.provideService(InteractionService, makeInteractionService()),
        Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
        Effect.scoped,
        Effect.result,
      ),
    );
  expect(Result.getOrThrow(await runNonInteractive({ major: "12" })).root.scopes?.answers).toMatchObject({
    major: "12",
    php: "8.5",
  });
  expect(Result.getOrThrow(Result.flip(await runNonInteractive({ major: "12", php: "8.4" })))).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "php",
    issue: expect.stringContaining("Drupal 12 needs PHP 8.5 or newer."),
  });
});

test("child templates dropping inherited wrapped-recipe questions preserve valid constraint evaluation", async () => {
  const root = makeProcessTestDir("lando-template-drop-constraint-");
  const parentYaml = `id: drupal-parent
title: Drupal Parent
description: Base drupal template
version: 1.0.0
lando:
  recipe: drupal
`;
  const dropDrupalDir = join(root, "drop-drupal");
  const dropPhpDir = join(root, "drop-php");
  mkdirSync(join(dropDrupalDir, "parent"), { recursive: true });
  mkdirSync(join(dropPhpDir, "parent"), { recursive: true });

  writeFileSync(join(dropDrupalDir, "parent", "template.yml"), parentYaml);
  writeFileSync(join(dropPhpDir, "parent", "template.yml"), parentYaml);
  writeFileSync(
    join(dropDrupalDir, "template.yml"),
    `id: drupal-no-version
title: Drupal No Version
description: Drops inherited drupal question
version: 1.0.0
extends: ./parent
questions:
  - name: drupal
    drop: true
`,
  );
  writeFileSync(
    join(dropPhpDir, "template.yml"),
    `id: drupal-no-php
title: Drupal No PHP
description: Drops inherited php question
version: 1.0.0
extends: ./parent
questions:
  - name: php
    drop: true
`,
  );

  const dropDrupal = await Effect.runPromise(loadTemplate(dropDrupalDir, root, root));
  const dropDrupalDesc = await Effect.runPromise(describeTemplateQuestions(dropDrupal));
  expect(dropDrupalDesc.questions.find(({ name }) => name === "php")?.constraints).toBeUndefined();
  expect(dropDrupalDesc.questions.find(({ name }) => name === "database")?.constraints).toBeUndefined();
  expect(dropDrupalDesc.questions.find(({ name }) => name === "composer")?.constraints?.length).toBe(1);

  const run = (loaded: LoadedTemplate, explicit: Readonly<Record<string, PromptAnswer>>) =>
    Effect.runPromise(
      resolveTemplatePrompts(
        loaded,
        {
          host: { os: process.platform, arch: process.arch },
          template: { id: loaded.source.id, version: loaded.source.version },
          mode: "new",
          instance: "child-app",
          destination: { path: join(root, "out"), name: "child-app" },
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

  // Dropping drupal statically resolves its default ("11") so php/database constraints stay valid.
  expect(Result.getOrThrow(await run(dropDrupal, {})).root.scopes?.answers).toMatchObject({
    php: "8.5",
    database: "mariadb:11.4",
  });

  // Dropping php hides its constraint from describe, dynamically resolves dropped php against drupal,
  // and enforces composer's options.php constraint against that effective php default.
  const dropPhp = await Effect.runPromise(loadTemplate(dropPhpDir, root, root));
  const dropPhpDesc = await Effect.runPromise(describeTemplateQuestions(dropPhp));
  expect(dropPhpDesc.questions.find(({ name }) => name === "composer")?.constraints).toBeUndefined();
  expect(dropPhpDesc.questions.find(({ name }) => name === "database")?.constraints?.length).toBe(1);

  expect(Result.getOrThrow(await run(dropPhp, { drupal: "12" })).root.scopes?.answers).toMatchObject({
    drupal: "12",
    composer: "2",
  });
  expect(
    Result.getOrThrow(Result.flip(await run(dropPhp, { drupal: "12", composer: "2.7.7" }))),
  ).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "composer",
    issue: expect.stringContaining('Composer "2.7.7" cannot run on PHP 8.5.'),
  });

  // Also verify dynamic promotion of a dropped option whose unpromoted default (8.4) allows composer 2.7.7
  // while its promoted default (8.5) rejects it.
  const dynamicDropDir = join(root, "dynamic-drop-php");
  mkdirSync(join(dynamicDropDir, "parent"), { recursive: true });
  writeFileSync(
    join(dynamicDropDir, "parent", "template.yml"),
    `id: legacy-php-parent
title: Legacy PHP Parent
description: Inline recipe defaulting to PHP 8.4 and promoting to 8.5 for major 12
version: 1.0.0
lando:
  recipe:
    id: legacy-php-recipe
    title: Legacy PHP Recipe
    description: Tests dynamic promotion of dropped php
    version: 1.0.0
    options:
      major:
        type: { kind: enum, values: ["11", "12"] }
        default: "11"
        prompt: { message: "Major" }
      php:
        type: { kind: enum, values: ["8.4", "8.5"] }
        default: "8.4"
        constraints:
          - when: '{{ eq(options.major, "12") }}'
            exclude: ["8.4"]
            message: "Major 12 needs PHP 8.5."
        prompt: { message: "PHP" }
      composer:
        type: { kind: enum, values: ["2", "2.7.7"] }
        default: "2"
        constraints:
          - when: '{{ eq(options.php, "8.5") }}'
            exclude: ["2.7.7"]
            message: 'Composer "2.7.7" cannot run on PHP {{ options.php }}.'
        prompt: { message: "Composer" }
    config:
      lando: "^4"
`,
  );
  writeFileSync(
    join(dynamicDropDir, "template.yml"),
    `id: legacy-php-drop
title: Legacy PHP Drop
description: Drops php from legacy-php-parent
version: 1.0.0
extends: ./parent
questions:
  - name: php
    drop: true
`,
  );
  const dynamicDropPhp = await Effect.runPromise(loadTemplate(dynamicDropDir, root, root));
  expect(
    Result.getOrThrow(Result.flip(await run(dynamicDropPhp, { major: "12", composer: "2.7.7" }))),
  ).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "composer",
    issue: expect.stringContaining('Composer "2.7.7" cannot run on PHP 8.5.'),
  });
  expect(
    Result.getOrThrow(await run(dynamicDropPhp, { major: "11", composer: "2.7.7" })).root.scopes?.answers,
  ).toMatchObject({
    major: "11",
    composer: "2.7.7",
  });
});

test("same-named authored questions neither leak mapped constraints in describe nor shadow seeded recipe options", async () => {
  const root = makeProcessTestDir("lando-template-shadow-constraint-");
  // Case 1: Template authors a question named `drupal` (domain: lts|next) and expression-maps recipe option `drupal`.
  const exprDir = join(root, "expr-same-name");
  mkdirSync(exprDir, { recursive: true });
  writeFileSync(
    join(exprDir, "template.yml"),
    `id: drupal-alias
title: Drupal Alias
description: Authored drupal question maps to recipe drupal option
version: 1.0.0
questions:
  - name: drupal
    type: select
    message: Release track
    choices: ["lts", "next"]
    default: "lts"
lando:
  recipe: drupal
  options:
    drupal: '{{ eq(answers.drupal, "next") ? "12" : "11" }}'
`,
  );
  const exprLoaded = await Effect.runPromise(loadTemplate(exprDir, root, root));
  const exprDesc = await Effect.runPromise(describeTemplateQuestions(exprLoaded));
  expect(exprDesc.questions.find(({ name }) => name === "php")?.constraints).toBeUndefined();
  expect(exprDesc.questions.find(({ name }) => name === "database")?.constraints).toBeUndefined();
  expect(exprDesc.questions.find(({ name }) => name === "composer")?.constraints?.length).toBe(1);

  const run = (loaded: LoadedTemplate, explicit: Readonly<Record<string, PromptAnswer>>) =>
    Effect.runPromise(
      resolveTemplatePrompts(
        loaded,
        {
          host: { os: process.platform, arch: process.arch },
          template: { id: loaded.source.id, version: loaded.source.version },
          mode: "new",
          instance: "shadow-app",
          destination: { path: join(root, "out"), name: "shadow-app" },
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

  expect(Result.getOrThrow(await run(exprLoaded, { drupal: "next" })).root.scopes?.answers).toMatchObject({
    drupal: "next",
    php: "8.5",
  });
  expect(Result.getOrThrow(Result.flip(await run(exprLoaded, { drupal: "next", php: "8.4" })))).toMatchObject(
    {
      _tag: "PromptValidationError",
      promptName: "php",
      issue: expect.stringContaining("Drupal 12 needs PHP 8.5 or newer."),
    },
  );

  // Case 2: Authored question `tier` (default "starter") must not shadow static mapping `tier: "pro"`
  // in a compound constraint referencing both `options.tier` and prompted `options.mode`.
  const staticDir = join(root, "static-shadow");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(
    join(staticDir, "template.yml"),
    `id: tier-shadow
title: Tier Shadow
description: Authored tier question shares name with static recipe mapping
version: 1.0.0
questions:
  - name: tier
    type: select
    message: Template tier
    choices: ["starter", "enterprise"]
    default: "starter"
lando:
  recipe:
    id: compound-tier
    title: Compound Tier
    description: Compound constraint over static tier and prompted mode
    version: 1.0.0
    options:
      tier:
        type: { kind: enum, values: ["starter", "pro"] }
        default: "starter"
        prompt: { message: "Recipe tier" }
      mode:
        type: { kind: enum, values: ["dev", "prod"] }
        default: "dev"
        prompt: { message: "Mode" }
      size:
        type: { kind: enum, values: ["small", "large"] }
        default: "small"
        constraints:
          - when: '{{ and(eq(options.tier, "pro"), eq(options.mode, "prod")) }}'
            exclude: ["small"]
            message: "Pro prod requires large."
        prompt: { message: "Size" }
    config:
      lando: "^4"
  options:
    tier: "pro"
`,
  );
  const staticLoaded = await Effect.runPromise(loadTemplate(staticDir, root, root));
  expect(Result.getOrThrow(await run(staticLoaded, { mode: "prod" })).root.scopes?.answers).toMatchObject({
    tier: "starter",
    mode: "prod",
    size: "large",
  });
  expect(
    Result.getOrThrow(Result.flip(await run(staticLoaded, { mode: "prod", size: "small" }))),
  ).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "size",
    issue: "Pro prod requires large.",
  });

  // Case 3: Deferred expression-mapped explicit excluded answer fails with PromptValidationError and rule message.
  const compiledDrupal = await Effect.runPromise(resolveTemplateRecipe("drupal", root));
  const deferredFailure = Result.getOrThrow(
    Result.flip(
      await Effect.runPromise(
        prepareTemplateRecipe({
          compiled: compiledDrupal,
          options: { drupal: "{{ answers.major }}" },
          scopes: {
            host: { os: process.platform, arch: process.arch },
            template: { id: "deferred", version: "1.0.0" },
            mode: "new",
            instance: "deferred-app",
            destination: { path: join(root, "deferred-out"), name: "deferred-app" },
            project: {},
            answers: { major: "12", php: "8.4" },
            values: {},
          },
          appRoot: join(root, "deferred-out"),
          appName: "deferred-app",
          prefix: "app",
          explicitAnswers: new Set(["major", "php"]),
          expressionMappedDependents: new Set(["php"]),
        }).pipe(Effect.result),
      ),
    ),
  );
  expect(deferredFailure).toMatchObject({
    _tag: "PromptValidationError",
    promptName: "app.php",
    issue: "Drupal 12 needs PHP 8.5 or newer.",
  });

  // Case 4: Omitted optional authored text/secret questions sharing a statically mapped recipe option name
  // must remain omitted rather than inheriting the recipe seed.
  const optionalTextDir = join(root, "optional-text-seed");
  const optionalSecretDir = join(root, "optional-secret-seed");
  mkdirSync(optionalTextDir, { recursive: true });
  mkdirSync(optionalSecretDir, { recursive: true });
  writeFileSync(
    join(optionalTextDir, "template.yml"),
    `id: optional-text-seed
title: Optional Text Seed
description: Optional text question sharing statically mapped option name
version: 1.0.0
questions:
  - name: drupal
    type: text
    message: Optional note
    validate:
      optional: true
lando:
  recipe: drupal
  options:
    drupal: "12"
`,
  );
  writeFileSync(
    join(optionalSecretDir, "template.yml"),
    `id: optional-secret-seed
title: Optional Secret Seed
description: Optional secret question sharing statically mapped option name
version: 1.0.0
questions:
  - name: drupal
    type: secret
    message: Optional token
    validate:
      optional: true
lando:
  recipe: drupal
  options:
    drupal: "12"
`,
  );
  const optTextLoaded = await Effect.runPromise(loadTemplate(optionalTextDir, root, root));
  const optTextResolved = Result.getOrThrow(await run(optTextLoaded, {}));
  expect(Object.hasOwn(optTextResolved.root.scopes?.answers ?? {}, "drupal")).toBe(false);
  expect(optTextResolved.root.scopes?.answers).toMatchObject({ php: "8.5" });

  const optSecretLoaded = await Effect.runPromise(loadTemplate(optionalSecretDir, root, root));
  const optSecretResolved = Result.getOrThrow(await run(optSecretLoaded, {}));
  expect(Object.hasOwn(optSecretResolved.root.secrets, "drupal")).toBe(false);
  expect(optSecretResolved.root.scopes?.answers).toMatchObject({ php: "8.5" });
});
