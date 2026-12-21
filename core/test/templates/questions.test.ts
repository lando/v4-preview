import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileTemplateSource } from "@lando/scaffold/template";
import type { PromptAnswer, PromptSpec } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import type { LoadedTemplate } from "../../src/cli/templates/files.ts";
import { describeTemplateQuestions, resolveTemplatePrompts } from "../../src/cli/templates/questions.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";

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
        { explicit, mode: "non-interactive", yes: false },
      ).pipe(
        Effect.provideService(InteractionService, {
          ...interaction,
          confirm: () => Effect.die("Unexpected editor launch confirmation"),
          promptAll: (specs, options) => {
            prompts.push(...specs);
            return interaction.promptAll(specs, options);
          },
        }),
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
      { explicit, mode: "non-interactive", yes: true },
    ).pipe(
      Effect.provideService(InteractionService, {
        ...interaction,
        promptAll: (specs, options) => {
          calls.push(specs.map(({ name }) => name));
          return interaction.promptAll(specs, options);
        },
      }),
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
