import { expect, test } from "bun:test";
import { Result } from "effect";
import { compileTemplateSource } from "../src/template.ts";

const base = "id: demo\ntitle: Demo\ndescription: Test files\nversion: 1.2.3";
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
