import { describe, expect, test } from "bun:test";
import { TemplateQuestion, TemplateSource, getJsonSchema } from "@lando/sdk/schema";
import Ajv2020 from "ajv/dist/2020.js";
import { Result, Schema } from "effect";
import { ajvOptions } from "./landofile-parity-harness.ts";

const identity = { id: "starter", title: "Starter", description: "Seed files", version: "1.2.3-rc.1" };
const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownResult(TemplateSource);
const validate = new Ajv2020(ajvOptions).compile(getJsonSchema("TemplateSource"));

describe("standalone template author source", () => {
  test("preserves authored declarations, leaving defaults and merge assignment to compilation", () => {
    const source = {
      ...identity,
      authors: ["Lando"],
      tags: ["demo"],
      target: "either",
      requires: { lando: ">=4.0.0-rc.1 <5" },
      questions: [
        { name: "name", type: "text", message: "Name", default: "{{ destination.name }}" },
        { name: "body", type: "editor", message: "Body" },
      ],
      checks: [
        { assert: '{{ ne(answers.name, "") }}', message: "Give the site a name." },
        { assert: "{{ true }}", message: "Second check." },
      ],
      values: { greeting: "{{ answers.name }}" },
      rules: [{ match: "*.tmpl", render: false, replace: true }],
      merges: [
        { path: "package.json", format: "json", set: { private: true }, step: "base" },
        { path: ".gitignore", format: "text", block: "node_modules/" },
      ],
      steps: [
        { id: "base", group: "setup", when: "{{ true }}", files: {} },
        {
          id: "module",
          template: "drupal-module",
          instance: "news",
          when: "{{ true }}",
          group: "setup",
          answers: { project: "{{ lower(answers.name) }}", enabled: true, count: 2, options: ["first", 2] },
        },
        { id: "sidebar", template: "drupal-module", instance: "sidebar" },
        { id: "welcome", group: "setup", message: "Welcome {{ answers.name }}" },
      ],
    } satisfies typeof TemplateSource.Encoded;
    const decoded = Result.getOrThrow(decode(source, strict));
    expect(decoded).toEqual(source);
    const encoded = Schema.encodeSync(TemplateSource)(decoded);
    expect(encoded).toEqual(source);
    expect(Result.getOrThrow(decode(encoded, strict))).toEqual(decoded);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(true);
    expect(Result.getOrThrow(decode(identity, strict))).toEqual(identity);
    expect(validate(identity), JSON.stringify(validate.errors)).toBe(true);
  });

  test.each(["1.2.3-rc.0", "1.2.3-rc-01", "1.2.3+001"])("accepts valid semver %s", (version) => {
    const source = { ...identity, version };
    expect(Result.isSuccess(decode(source, strict))).toBe(true);
    expect(validate(source)).toBe(true);
  });

  test.each([
    ["0400", true],
    ["0755", true],
    ["0777", true],
    ["0000", false],
    ["0044", false],
    ["0200", false],
    ["4755", false],
    [755, false],
  ] as const)("decodes template rule mode %j with owner-read permission", (mode, accepted) => {
    const source = { ...identity, rules: [{ match: "file", mode }] };
    expect(Result.isSuccess(decode(source, strict))).toBe(accepted);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(accepted);
  });

  test.each([
    { extends: "drupal-module" },
    { extends: "./other" },
    { requires: {} },
    { rules: [{ match: ".env", secret: true }] },
    { requires: { lando: "^4", plugins: ["@example/fixture"] } },
    { steps: [{ template: "drupal-module" }] },
    { steps: [{ id: "module", template: "./other" }] },
    { steps: [{ id: "module", template: "drupal-module", path: "subdir" }] },
  ])("preserves supported local author declarations: %j", (fields) => {
    const source = { ...identity, ...fields };
    expect(Result.getOrThrow(decode(source, strict))).toEqual(source);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(true);
  });

  test.each([" ", "not a range", "{{ answers.version }}"])(
    "rejects a malformed or dynamic Lando version requirement %j",
    (lando) => {
      expect(Result.isFailure(decode({ ...identity, requires: { lando } }, strict))).toBe(true);
    },
  );

  test("publishes authored step definitions, not composed step definitions", () => {
    const artifact = getJsonSchema("TemplateSource");
    expect(artifact).toHaveProperty("$defs.TemplateFileStepSource");
    expect(artifact).toHaveProperty("$defs.TemplateMessageStepSource");
    expect(artifact).toHaveProperty("$defs.TemplateApplicationStepSource");
    expect(artifact).not.toHaveProperty("$defs.ComposedTemplateFileStep");
    expect(artifact).not.toHaveProperty("$defs.ComposedTemplateMessageStep");
  });

  test.each([
    [{}, true],
    [{ choices: ["one", "two"] }, true],
    [{ choices: [] }, true],
    [{ choicesFrom: '{{ ["one", "two"] }}' }, true],
    [{ choices: ["one"], choicesFrom: '{{ ["two"] }}' }, false],
    [{ choices: [], choicesFrom: '{{ ["two"] }}' }, false],
  ] as const)("choice sources are exclusive in the question and manifest schemas: %j", (fields, accepted) => {
    const question = { name: "option", type: "select", message: "Option", ...fields };
    const source = { ...identity, questions: [question] };
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplateQuestion)(question, strict))).toBe(accepted);
    expect(Result.isSuccess(decode(source, strict))).toBe(accepted);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(accepted);
  });

  test.each([
    ["secret", {}, true],
    ["secret", { when: "{{ true }}", validate: { minLength: 8, message: "Too short." } }, true],
    ["secret", { default: "value" }, false],
    ["secret", { choices: ["one"] }, false],
    ["secret", { choicesFrom: "{{ [] }}" }, false],
    ["secret", { flag: "key" }, false],
    ["text", { default: "value", flag: "key" }, true],
  ] as const)("a %s question with %j is accepted: %p", (type, fields, accepted) => {
    const question = { name: "key", type, message: "Key", ...fields };
    const source = { ...identity, questions: [question] };
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplateQuestion)(question, strict))).toBe(accepted);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(accepted);
  });

  test.each([
    { typo: true },
    { extends: "git:https://example.invalid/sample" },
    { extends: "https://example.invalid/sample" },
    { extends: "git@invalid:sample" },
    { extends: ["first", "second"] },
    { environments: {} },
    { requires: { lando: 4 } },
    { requires: { plugins: [4] } },
    { requires: { templates: "./other" } },
    { target: "add" },
    { checks: {} },
    { checks: [{ assert: "{{ true }}" }] },
    { checks: [{ message: "Check failed." }] },
    { checks: [{ assert: " ", message: "Check failed." }] },
    { checks: [{ assert: "{{ true }}", message: " " }] },
    { checks: [{ assert: true, message: "Check failed." }] },
    { checks: [{ assert: "{{ true }}", message: "Check failed.", extra: true }] },
    { id: "Upper-case" },
    { title: " " },
    { version: "1.2" },
    { version: "01.2.3" },
    { version: "1.2.3-rc.01" },
    { version: "1.2.3-01+build" },
    { steps: [{ id: "a.b", template: "drupal-module" }] },
    { steps: [{ template: " " }] },
    { steps: [{ template: "./other", path: " " }] },
    { steps: [{ id: "module", template: "drupal-module", instance: "" }] },
    { steps: [{ id: "module", template: "drupal-module", answers: { project: null } }] },
    { steps: [{ id: "module", template: "drupal-module", answers: { "other.project": "name" } }] },
    { steps: [{ id: "module", template: "drupal-module", answers: { project: { value: "name" } } }] },
    { steps: [{ id: "module", template: "drupal-module", files: {} }] },
    { steps: [{ files: {}, message: "Two kinds" }] },
    { steps: [{ files: { directory: "" } }] },
    { steps: [{ message: "Hello", before: "base" }] },
    { steps: [{ files: {}, after: "base" }] },
    { steps: [{ id: "base", drop: true }] },
    { steps: [{ run: "echo hello" }] },
    { questions: [{ name: "path", type: "path", message: "Path", validate: { exists: true } }] },
    { questions: [{ name: "name", type: "text", message: "Name", choicesFrom: { source: "plugin" } }] },
    { rules: [{ match: "*", secret: "yes" }] },
    { merges: [{ path: "x", format: "text", block: "text", secret: true }] },
    { merges: [{ path: "x", format: "text", block: "text", set: {} }] },
  ])("rejects malformed and unsupported declarations: %j", (fields) => {
    const source = { ...identity, ...fields };
    expect(Result.isFailure(decode(source, strict))).toBe(true);
    expect(validate(source), JSON.stringify(validate.errors)).toBe(false);
  });
});
