import { expect, test } from "bun:test";
import { TemplateSource } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";
import { compileLocalTemplateChild, compileTemplateSource, parseTemplateSource } from "../src/template.ts";

const base = "id: demo\ntitle: Demo\ndescription: Test files\nversion: 1.2.3";
test("standalone compilation refuses an unresolved bundled parent", () => {
  const error = Result.getOrThrow(
    Result.flip(compileTemplateSource(`${base}\nextends: drupal-module`, false)),
  );
  expect(error.message).toContain("Only a local template");
});

test.each(["", "    step: upstream\n"])(
  "rejects a bundled parent merge rather than reassigning or reattributing it (%j)",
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
    const error = Result.getOrThrow(Result.flip(compileLocalTemplateChild(child, parent, true)));
    expect(error.message).toContain("cannot use parent merges");
  },
);

test.each([{ requires: { lando: "^4" } }, { checks: [{ assert: "{{ false }}", message: "Stop" }] }])(
  "refuses to inherit parent prerequisites that are not composed: %j",
  (prerequisites) => {
    const parent = Result.getOrThrow(compileTemplateSource(base, true));
    const child = Result.getOrThrow(
      parseTemplateSource(`${base.replace("id: demo", "id: child")}\nextends: demo`),
    );
    const error = Result.getOrThrow(
      Result.flip(compileLocalTemplateChild(child, { ...parent, ...prerequisites }, false)),
    );
    expect(error.message).toContain("requirements that inheritance does not support");
  },
);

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
  "\nsteps:\n  - files: {}\n    message: Two kinds",
  "\nquestions:\n  - name: owner\n    type: text\n    message: Owner\n    default: '{{ env.HOME }}'",
  "\nquestions:\n  - name: key\n    type: secret\n    message: Key",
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
    expect(compiled.failure.issues).toEqual(["questions[0].choicesFrom: Use either choices or choicesFrom."]);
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
  expect(failure.issues.some((issue) => issue.includes(expected))).toBe(true);
  expect(failure.message).toContain(expected);
  expect(failure.remediation).toContain("templates:validate");
  expect(JSON.stringify(failure)).not.toContain("serviceDefaults");
  expect(JSON.stringify(failure)).not.toContain("private-manifest-value");
});

test("reports independent structural errors with their paths", () => {
  const manifest = `${base}
questions:
  - name: q
    type: secret
    message: Question
rules:
  - match: '*'
    rennder: private-manifest-value
`;
  const failure = Result.getOrThrow(Result.flip(compileTemplateSource(manifest, false)));
  expect(failure.issues).toEqual([
    'questions[0].type: Expected "text" | "select" | "multiselect" | "confirm" | "number" | "path"',
    'rules[0].rennder: Expected no excess property. Did you mean "render"?',
  ]);
  expect(JSON.stringify(failure)).not.toContain("private-manifest-value");
});

test("invalid template identity uses template diagnostics without echoing the id", () => {
  const manifest = base.replace("id: demo", "id: PRIVATE-MANIFEST-VALUE");
  const failure = Result.getOrThrow(Result.flip(compileTemplateSource(manifest, false)));
  expect(failure.message).toContain("id: Template id must be lowercase kebab-case");
  expect(JSON.stringify(failure)).not.toContain("PRIVATE-MANIFEST-VALUE");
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
  "{{ project.name }}",
  "{{ host.os }}",
  "{{ destination.path }}",
  "{{ values.enabled }}",
  '{{ fs.exists("sample.txt") }}',
  "${HOME}",
  "${secret:sample}",
])("rejects disallowed check expressions at their declared index: %s", (expression) => {
  const result = templateWithCheck(expression);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateManifestError", issues: [expect.stringContaining("checks[1].assert:")] },
  });
});

test("accepts named answers, literal member access and pure helpers in checks", () => {
  expect(
    Result.isSuccess(templateWithCheck('{{ and(eq(answers["choices"][0], "one"), ge(answers.index, 0)) }}')),
  ).toBe(true);
});
