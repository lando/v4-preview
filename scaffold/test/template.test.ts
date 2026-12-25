import { expect, test } from "bun:test";
import { TemplateSource, formatValidationIssueLine } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";
import {
  compileLocalTemplateChild,
  compileTemplateDeclarations,
  compileTemplateSource,
  manifestAt,
  parseTemplateSource,
  validateStepIds,
  validateTemplateApplication,
} from "../src/template.ts";

const base = "id: demo\ntitle: Demo\ndescription: Test files\nversion: 1.2.3";

test.each(["demo", "another-bundled-id", "./local", "https://example.invalid/template"])(
  "rejects a bundled template dependency during catalog compilation: %s",
  (locator) => {
    const source = `${base}\nrequires:\n  templates: [${JSON.stringify(locator)}]\n`;
    const error = Result.getOrThrow(Result.flip(compileTemplateSource(source, false, "bundled")));
    expect(error.message).toContain("Bundled templates cannot declare requires.templates.");
  },
);

const conditionalMerge = (path: string) => `${base}
questions:
  - name: enabled
    type: confirm
    message: Include settings?
    default: false
values:
  folder: '{{ answers.enabled ? "settings" : "" }}'
steps:
  - id: settings
    when: '{{ answers.enabled }}'
    files: {}
merges:
  - path: ${JSON.stringify(path)}
    format: json
    set:
      enabled: true
`;

test.each(["{{ answers. }}", "{{ answers.missing }}", "{{ values.missing }}", "{{ env.HOME }}"])(
  "rejects an invalid merge path even under a conditional files step (%s)",
  (segment) => {
    const error = Result.getOrThrow(
      Result.flip(compileTemplateSource(conditionalMerge(`${segment}/config.json`), false)),
    );
    expect(error._tag).toBe("TemplateManifestError");
    expect(error.message).toContain("Merge 1 path");
    expect(error.issues.map(({ path }) => path)).toEqual([["merges", 0, "path"]]);
  },
);

test.each([
  ["json", "set:\n      tasks:\n        - run: '{{ answers.missing }}'", ["set", "tasks", 0, "run"]],
  ["yaml", "set:\n      '{{ nope }}': 1", ["set", "{{ nope }}"]],
  ["env", "set:\n      TOKEN: 'a {{ instance'", ["set", "TOKEN"]],
  ["text", "block: '{{ env.HOME }}'", ["block"]],
])("rejects an invalid expression in what a %s merge adds", (format, adds, at) => {
  const merge = `merges:\n  - path: settings\n    format: ${format}\n    ${adds}\n`;
  const error = Result.getOrThrow(Result.flip(compileTemplateSource(`${base}\n${merge}`, true)));
  expect(error.message).toContain("Merge 1 for settings");
  expect(error.issues.map(({ path }) => path)).toEqual([["merges", 0, ...at]]);
});

test("accepts shell and CI text around merge expressions", () => {
  const merge = `merges:
  - path: settings
    format: json
    set:
      "{{ instance }}": "echo \${HOME} $USER {{ instance }}"
      ci: "\${{ secrets.TOKEN }}"
      lone: "a }} b"
`;
  expect(Result.isSuccess(compileTemplateSource(`${base}\n${merge}`, true))).toBe(true);
});

test("a wrapped nested-template issue keeps its own path and names where it came from", () => {
  const child = Result.getOrThrow(
    Result.flip(
      compileTemplateSource(`${base}\nquestions:\n  - name: q\n    type: nope\n    message: Q\n`, false),
    ),
  );
  const wrapped = manifestAt("Template child", child);
  expect(wrapped.issues.map(({ path }) => path)).toEqual(child.issues.map(({ path }) => path));
  expect(wrapped.issues.map(({ path }) => path)).toContainEqual(["questions", 0, "type"]);
  expect(wrapped.issues.every(({ message }) => message.startsWith("Template child: "))).toBe(true);
});

test.each([
  "{{ values.folder }}/config.json",
  "{{ values[answers.enabled ? 'folder' : 'other'] }}/config.json",
])("compiles a conditional merge path using a derived value (%s)", (path) => {
  const compiled = Result.getOrThrow(compileTemplateSource(conditionalMerge(path), false));
  expect(compiled.merges[0]?.path).toBe(path);
});

test("standalone compilation refuses an unresolved bundled parent", () => {
  const error = Result.getOrThrow(
    Result.flip(compileTemplateSource(`${base}\nextends: drupal-module`, false)),
  );
  expect(error.message).toContain("Only a local template");
});

test.each(["", "    step: upstream\n"])(
  "keeps a bundled parent merge assigned to its original files step (%j)",
  (selector) => {
    const parent = Result.getOrThrow(
      compileTemplateSource(
        `${base}
steps:
  - id: upstream
    files: {}
merges:
  - path: data.json
    format: json
${selector}    set: {}
`,
        true,
      ),
    );
    const child = Result.getOrThrow(
      parseTemplateSource(`${base.replace("id: demo", "id: child")}
extends: demo
steps:
  - files: {}
`),
    );
    const compiled = Result.getOrThrow(compileLocalTemplateChild(child, parent, true));
    expect(compiled.source.assignments).toEqual([0]);
    expect(compiled.source.merges).toEqual(parent.merges);
  },
);

test.each([{ requires: { lando: "^4" } }, { checks: [{ assert: "{{ false }}", message: "Stop" }] }])(
  "preserves inherited prerequisites: %j",
  (prerequisites) => {
    const parent = Result.getOrThrow(compileTemplateSource(base, true));
    const child = Result.getOrThrow(
      parseTemplateSource(`${base.replace("id: demo", "id: child")}\nextends: demo`),
    );
    const compiled = Result.getOrThrow(
      compileLocalTemplateChild(child, { ...parent, ...prerequisites }, false),
    );
    expect(compiled.source).toMatchObject(prerequisites);
  },
);

test("placement diagnostics bound the number and length of available anchors", () => {
  const names = [`long-${"a".repeat(120)}`, ...Array.from({ length: 10 }, (_, i) => `anchor-${i}`)];
  const parent = Result.getOrThrow(
    compileTemplateSource(
      `${base}\nsteps:\n${names.map((id) => `  - id: ${id}\n    message: Ready`).join("\n")}`,
      false,
    ),
  );
  const author = `${base.replace("id: demo", "id: child")}\nextends: demo\nsteps:\n  - before: missing\n    message: Ready`;
  expect(Result.isFailure(parseTemplateSource(author))).toBe(true);
  const child = Result.getOrThrow(parseTemplateSource(author, "local"));
  const error = Result.getOrThrow(Result.flip(compileLocalTemplateChild(child, parent, false)));
  expect(error.message).toContain('Available parent anchors: "long-');
  expect(error.message).toContain("(and 3 more)");
  expect(error.message).not.toContain(names[0] ?? "missing fixture");
  expect(error.message).not.toContain('"anchor-9"');
});

test("keeps nested templates in order without assigning file merges to them", () => {
  const result = compileTemplateSource(
    `${base}
steps:
  - id: module
    template: drupal-module
  - id: docs
    files: {}
merges:
  - path: data.json
    format: json
    set: {}`,
    true,
  );
  expect(Result.getOrThrow(result)).toMatchObject({
    assignments: [1],
    steps: [
      { id: "module", template: "drupal-module" },
      { id: "docs", files: { directory: "files" } },
    ],
  });
});

test("only a local root can apply a bundled template", () => {
  const manifest = `${base}\nsteps:\n  - id: module\n    template: drupal-module`;
  expect(Result.getOrThrow(compileTemplateSource(manifest, true)).steps).toEqual([
    { files: { directory: "files" } },
    { id: "module", template: "drupal-module" },
  ]);
  expect(Result.isFailure(compileTemplateSource(manifest, true, "bundled"))).toBe(true);
});

test.each([true, false])(
  "checks effective step IDs after implicit insertion (files=%j)",
  (hasDefaultFiles) => {
    const steps = hasDefaultFiles
      ? '\nsteps:\n  - id: "1"\n    message: Done'
      : '\nsteps:\n  - message: First\n  - id: "1"\n    message: Done';
    const failure = Result.getOrThrow(Result.flip(compileTemplateSource(base + steps, hasDefaultFiles)));
    expect(failure.message).toContain("Step IDs must be unique");
    expect(failure.message).toContain('"1"');
  },
);

test("checks qualified step IDs with the same uniqueness rule", () => {
  const result = validateStepIds(["module", "module.1", "module.1"]);
  expect(Result.getOrThrow(Result.flip(result)).message).toContain('"module.1"');
});

const mappedApplication = {
  id: "module",
  template: "demo",
  answers: { project: "{{ values.machine }}" },
};
const mappedChild = () =>
  Result.getOrThrow(
    compileTemplateSource(
      `${base}
questions:
  - name: project
    type: text
    message: Name
`,
      true,
      "bundled",
    ),
  );

test("admits mappings only to declared child questions", () => {
  const child = mappedChild();
  expect(Result.isSuccess(validateTemplateApplication(mappedApplication, child))).toBe(true);
  const failure = Result.getOrThrow(
    Result.flip(validateTemplateApplication({ ...mappedApplication, answers: { typo: "name" } }, child)),
  );
  expect(failure.message).toContain("module.typo");
});

test("admits nested templates whose checks are evaluated in the run", () => {
  const child = { ...mappedChild(), checks: [{ assert: "{{ false }}", message: "Stop" }] };
  expect(Result.isSuccess(validateTemplateApplication(mappedApplication, child))).toBe(true);
});

test.each([
  ["{{ values.machine }}", true],
  ["{{ answers.project }}", true],
  ["literal-name", true],
  ["{{ answers.module.project }}", false],
  ["{{ values.unknown }}", false],
  ["{{ env.HOME }}", false],
])("checks mapping expressions in the parent scope: %s", (mapping, accepted) => {
  const source = emitYamlDocument({
    id: "starter",
    title: "Starter",
    description: "Mapped questions",
    version: "1.0.0",
    questions: [{ name: "project", type: "text", message: "Site title" }],
    values: { machine: "{{ lower(answers.project) }}" },
    steps: [{ ...mappedApplication, answers: { project: mapping } }],
  });
  const compiled = compileTemplateSource(source, false);
  expect(Result.isSuccess(compiled)).toBe(accepted);
  if (Result.isFailure(compiled)) expect(compiled.failure.message).toContain("Answer module.project");
});

test("retains nested template steps in a child declaration", () => {
  const parent = Result.getOrThrow(compileTemplateSource(base, true));
  const child = Result.getOrThrow(
    parseTemplateSource(
      `${base.replace("id: demo", "id: child")}
extends: demo
steps:
  - id: module
    template: drupal-module
`,
      "local",
    ),
  );
  const composed = Result.getOrThrow(compileLocalTemplateChild(child, parent, false));
  expect(composed.source.steps[1]).toEqual({ id: "module", template: "drupal-module" });
});

test("inserts the implicit files step before assigning merges", () => {
  const result = compileTemplateSource(
    base +
      "-rc.1+001\nmerges:\n  - path: data.json\n    format: json\n    set: {}\nsteps:\n  - message: Ready",
    true,
  );
  expect(Result.getOrThrow(result)).toMatchObject({
    target: "new",
    assignments: [0],
    steps: [{ files: { directory: "files" } }, { message: "Ready" }],
  });
});
test.each([
  "-rc.01",
  "\nid: also",
  "\nextra: typo",
  "\nrules:\n  - match: '*'\n    rennder: lando",
  "\nsteps:\n  - files: { typo: value }",
  "\nsteps:\n  - run: echo",
  "\nsteps:\n  - id: module\n    template: drupal-module\n  - id: module\n    message: Done",
  "\nsteps:\n  - id: module\n    template: drupal-module\n    when: '{{ answers.unknown }}'",
  "\nsteps:\n  - files: {}\n    message: Two kinds",
  "\nquestions:\n  - name: owner\n    type: text\n    message: Owner\n    default: '{{ env.HOME }}'",
  "\nquestions:\n  - name: key\n    type: secret\n    message: Key\n    default: value",
  "\nquestions:\n  - name: checked\n    type: confirm\n    message: Check\n    validate:\n      typo: true",
  "\nmerges:\n  - path: data.json\n    format: json\n    set: {}",
])("fails closed on unsupported or malformed input %s", (suffix) => {
  const result = compileTemplateSource(base + suffix, false);
  expect(Result.isFailure(result) && result.failure._tag).toBe("TemplateManifestError");
});

test("computes values between questions and rejects forward reads", () => {
  const manifest =
    base +
    `
questions:
  - name: first
    type: confirm
    message: First
  - name: next
    type: text
    message: Next
    when: "{{ values.show }}"
values:
  show: "{{ answers.first }}"
`;
  const source = Result.getOrThrow(compileTemplateSource(manifest, true));
  expect(source.valueBatches[1]?.get("show")).toBe("{{ answers.first }}");
  expect(
    Result.isFailure(compileTemplateSource(manifest.replace("answers.first", "answers.next"), true)),
  ).toBe(true);
});

const merge = `
merges:
  - path: data.json
    format: json
    set:
`;

test.each([
  ["large integer", "9007199254740993"],
  ["high-precision fraction", "0.1234567890123456789"],
  ["negative zero", "-0"],
  ["underflow", `0.${"0".repeat(324)}1`],
  ["flow array", "[9007199254740993]"],
  ["anchor definition", "&number 9007199254740993"],
])("rejects a lossy authored number (%s)", (_, literal) => {
  const result = compileTemplateSource(`${base + merge}      value: ${literal}`, true);
  expect(Result.getOrThrow(Result.flip(result)).message).toContain("cannot be represented without loss");
});

test("checks anchor definitions outside merges before projecting aliases", () => {
  const result = compileTemplateSource(
    base +
      `
questions:
  - name: count
    type: number
    message: Count
    default: &count 9007199254740993
` +
      merge +
      "      count: *count",
    true,
  );
  expect(Result.getOrThrow(Result.flip(result)).message).toContain(
    "A number on line 9 cannot be represented without loss",
  );
});

test("accepts equivalent decimal spellings and exact quoted identifiers", () => {
  const result = compileTemplateSource(
    base +
      merge +
      `      identifier: "9007199254740993"
      amount: &amount 0001.2500
      nested: [*amount, -0001.500, 0.000, 0.0000001, 1000000000000000000000]
`,
    true,
  );
  expect(Result.getOrThrow(result).merges).toMatchObject([
    {
      set: {
        identifier: "9007199254740993",
        amount: 1.25,
        nested: [1.25, -1.5, 0, 1e-7, 1e21],
      },
    },
  ]);
});

test.each([
  [{}, true],
  [{ choices: ["one", "two"] }, true],
  [{ choices: [] }, true],
  [{ choicesFrom: '{{ ["one", "two"] }}' }, true],
  [{ choices: ["one"], choicesFrom: '{{ ["two"] }}' }, false],
  [{ choices: [], choicesFrom: '{{ ["two"] }}' }, false],
] as const)("choice declarations agree between SDK and YAML compiler: %j", (fields, accepted) => {
  const source = {
    id: "demo",
    title: "Demo",
    description: "Test choices",
    version: "1.2.3",
    questions: [{ name: "option", type: "select", message: "Option", ...fields }],
  };
  const decoded = Schema.decodeUnknownResult(TemplateSource)(source, { onExcessProperty: "error" });
  const compiled = compileTemplateSource(emitYamlDocument(source), false);
  expect(Result.isSuccess(decoded)).toBe(accepted);
  expect(Result.isSuccess(compiled)).toBe(accepted);
  if (Result.isSuccess(decoded) && Result.isSuccess(compiled)) {
    expect(compiled.success.questions).toEqual(decoded.success.questions ?? []);
  } else if (Result.isFailure(compiled)) {
    expect(compiled.failure.issues.map(({ path }) => path)).toEqual([["questions", 0, "choicesFrom"]]);
  }
});

test.each([
  ["-rc.01", "version: Numeric prerelease identifiers cannot start with zero."],
  ["-invalid+private-manifest-value!", "version: Template version must be a semver string"],
  ["\nappEnv: private-manifest-value", "appEnv: Expected no excess property"],
  ["\nsteps:\n  - run: private-manifest-value", "steps[0].run: Expected no excess property"],
  [
    "\nquestions:\n  - name: q\n    type: private-manifest-value\n    message: Question",
    "questions[0].type: Expected",
  ],
  [
    "\nrules:\n  - match: '*'\n    rennder: private-manifest-value",
    'rules[0].rennder: Expected no excess property. Did you mean "render"?',
  ],
] as const)("schema errors identify the rejected field without echoing values: %s", (suffix, expected) => {
  const failure = Result.getOrThrow(Result.flip(compileTemplateSource(base + suffix, false)));
  expect(failure._tag).toBe("TemplateManifestError");
  expect(failure.issues.map(formatValidationIssueLine).some((line) => line.includes(expected))).toBe(true);
  expect(failure.message).toContain(expected);
  expect(failure.remediation).toContain("templates:validate");
  expect(JSON.stringify(failure)).not.toContain("serviceDefaults");
  expect(JSON.stringify(failure)).not.toContain("private-manifest-value");
});

test("reports independent structural errors with their paths", () => {
  const manifest = `${base}
questions:
  - name: q
    type: nope
    message: Question
rules:
  - match: '*'
    rennder: private-manifest-value
`;
  const failure = Result.getOrThrow(Result.flip(compileTemplateSource(manifest, false)));
  expect(failure.issues.map(({ path }) => path)).toEqual([
    ["questions", 0, "type"],
    ["rules", 0, "rennder"],
  ]);
  expect(JSON.stringify(failure)).not.toContain("private-manifest-value");
});

test("invalid template identity uses template diagnostics without echoing the id", () => {
  const manifest = base.replace("id: demo", "id: PRIVATE-MANIFEST-VALUE");
  const failure = Result.getOrThrow(Result.flip(compileTemplateSource(manifest, false)));
  expect(failure.message).toContain("id: Template id must be lowercase kebab-case");
  expect(JSON.stringify(failure)).not.toContain("PRIVATE-MANIFEST-VALUE");
});

test("reports YAML syntax errors with line numbers and construct-specific fixes without echoing values", () => {
  const flow = Result.getOrThrow(
    Result.flip(
      compileTemplateSource(
        `${base}\nmerges:\n  - path: data.json\n    format: json\n    set: { a: secret-val }\n`,
        false,
      ),
    ),
  );
  expect(flow._tag).toBe("TemplateManifestError");
  expect(flow.message).toContain("line 8");
  expect(flow.message.toLowerCase()).toContain("inline");
  expect(flow.message.toLowerCase()).toContain("block");
  expect(JSON.stringify(flow)).not.toContain("secret-val");

  const dup = Result.getOrThrow(
    Result.flip(compileTemplateSource(`${base}\ntitle: secret-duplicate\n`, false)),
  );
  expect(dup._tag).toBe("TemplateManifestError");
  expect(dup.message).toContain('"title"');
  expect(dup.message).toContain("line 5");
  expect(dup.message).toContain("line 2");
  expect(JSON.stringify(dup)).not.toContain("secret-duplicate");
});

const templateWithCheck = (assert: string) =>
  compileTemplateSource(
    emitYamlDocument({
      id: "demo",
      title: "Demo",
      description: "Test checks",
      version: "1.2.3",
      questions: [
        { name: "choices", type: "multiselect", message: "Choices?" },
        { name: "index", type: "number", message: "Index?" },
      ],
      checks: [
        { assert: "{{ true }}", message: "First." },
        { assert, message: "Second." },
      ],
    }),
    true,
  );

test.each([
  "true",
  "text {{ true }}",
  "{{ true }}{{ true }}",
  "{{ not( }}",
  "{{ answers }}",
  "{{ answers.nonexistent }}",
  "{{ answers[answers.index] }}",
  "{{ answers.choices[answers.index] }}",
  '{{ split("a,b", ",")[answers.index] }}',
  "{{ secrets.project }}",
  "{{ host.os }}",
  "{{ destination.path }}",
  "{{ values.enabled }}",
  '{{ fs.size("sample.txt") }}',
  "${HOME}",
  "${secret:sample}",
])("rejects disallowed check expressions at their declared index: %s", (expression) => {
  const result = templateWithCheck(expression);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "TemplateManifestError",
      issues: [expect.objectContaining({ path: ["checks", 1, "assert"] })],
    },
  });
});

test("reports an invalid detect expression at detect", () => {
  const result = compileTemplateSource(
    emitYamlDocument({
      id: "demo",
      title: "Demo",
      description: "Test detect",
      version: "1.2.3",
      detect: "true",
    }),
    true,
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateManifestError", issues: [expect.objectContaining({ path: ["detect"] })] },
  });
});

test("accepts named answers, literal member access and pure helpers in checks", () => {
  expect(
    Result.isSuccess(templateWithCheck('{{ and(eq(answers["choices"][0], "one"), ge(answers.index, 0)) }}')),
  ).toBe(true);
});

const withSecret = (declarations: Record<string, unknown>, questions: readonly unknown[] = []) =>
  parseTemplateSource(
    emitYamlDocument({
      id: "demo",
      title: "Demo",
      description: "Test secrets",
      version: "1.2.3",
      questions: [{ name: "key", type: "secret", message: "Key" }, ...questions],
      ...declarations,
    }),
  );

test.each([
  ["value", { values: { copy: "{{ answers.key }}" } }],
  ["check", { checks: [{ assert: '{{ eq(answers["key"], "") }}', message: "No." }] }],
  ["file rule condition", { rules: [{ match: "*", secret: true, when: "{{ answers.key }}" }] }],
  ["step condition", { steps: [{ files: {}, when: "{{ answers.key }}" }] }],
  ["message", { steps: [{ message: "Use {{ answers.key }}" }] }],
  ["merge path", { merges: [{ path: "{{ answers.key }}.json", format: "json", set: {} }] }],
  ["mapped answer", { steps: [{ id: "a", template: "x", answers: { name: "{{ answers.key }}" } }] }],
  ["recipe option", { lando: { recipe: "node", options: { name: "{{ answers.key }}" } } }],
  ["fragment value", { lando: { fragment: { services: { web: { image: "{{ answers.key }}" } } } } }],
  ["fragment key", { lando: { fragment: { services: { "{{ answers.key }}": {} } } } }],
] as const)("refuses a secret answer in a %s", (_label, declarations) => {
  const source = Result.getOrThrow(withSecret(declarations));
  const failure = Result.getOrThrow(Result.flip(compileTemplateDeclarations(source, true)));
  expect(failure._tag).toBe("TemplateManifestError");
  expect(failure.message).toContain("Question key is secret");
});

test.each([
  ["condition", { when: "{{ answers.key }}" }],
  ["default", { default: "{{ answers.key }}" }],
  ["choices expression", { type: "select", choicesFrom: "{{ answers.key }}" }],
] as const)("refuses a secret answer in a later question's %s", (_label, fields) => {
  const source = Result.getOrThrow(withSecret({}, [{ name: "next", type: "text", message: "N", ...fields }]));
  const failure = Result.getOrThrow(Result.flip(compileTemplateDeclarations(source, true)));
  expect(failure.message).toContain("Question key is secret");
});

test("a parent template cannot map an answer onto a nested secret question", () => {
  const child = Result.getOrThrow(compileTemplateDeclarations(Result.getOrThrow(withSecret({})), true));
  const step = { id: "module", template: "module" };
  expect(Result.isSuccess(validateTemplateApplication(step, child))).toBe(true);
  const refused = validateTemplateApplication({ ...step, answers: { key: "literal" } }, child);
  expect(Result.getOrThrow(Result.flip(refused)).message).toContain("module.key is secret");
});

test("a child template keeps an inherited secret question out of its own expressions", () => {
  const parent = Result.getOrThrow(compileTemplateDeclarations(Result.getOrThrow(withSecret({})), true));
  const child = Result.getOrThrow(
    parseTemplateSource(`${base}\nextends: ./parent\nvalues:\n  copy: '{{ answers.key }}'\n`, "local"),
  );
  const failure = Result.getOrThrow(Result.flip(compileLocalTemplateChild(child, parent, false)));
  expect(failure.message).toContain("Question key is secret");
});
