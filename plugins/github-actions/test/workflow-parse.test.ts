import { expect, it } from "bun:test";
import { isMapping, isString } from "@actions/workflow-parser";
import { Effect } from "effect";
import { parseActionLanguage, parseWorkflowLanguage } from "../src/language/parse.ts";

const workflow = (steps: string) =>
  `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
it("preserves upstream tokens, on, scripts, and bounded alias provenance", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      workflow("      - &step\n        run: |\n          echo first\n          echo second\n      - *step\n"),
    ),
  );
  expect(isMapping(parsed.token)).toBe(true);
  if (!isMapping(parsed.token)) throw new Error("mapping required");
  const on = parsed.token.find("on");
  expect(on !== undefined && isString(on) && on.value).toBe("push");
  expect(parsed.workflow.jobs).toHaveLength(1);
  expect(parsed.aliasProvenance).toMatchObject([{ use: { line: 10 }, anchor: { line: 7 } }]);
});
it.each([
  ["duplicate", "on: push\non: pull_request\njobs: {}", "workflow-duplicate-key"],
  ["cycle", workflow("      - &a [*a]\n"), "yaml-alias-cycle"],
  ["unresolved", workflow("      - *missing\n"), "yaml-alias-unresolved"],
  ["unsupported", workflow("      - uses: x/y@v1\n        imaginary: private-value\n"), "workflow-invalid"],
])("rejects %s with bounded safe diagnostics", async (_name, content, code) => {
  const result = await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", content)));
  expect(String(result.code)).toBe(code);
  expect(JSON.stringify(result)).not.toContain("private-value");
});
it("parses action metadata using the pinned public action schema", async () => {
  const parsed = await Effect.runPromise(
    parseActionLanguage(
      "action.yml",
      "name: Local\ndescription: Local action\nruns:\n  using: composite\n  steps:\n    - run: echo hello\n      shell: bash\n",
    ),
  );
  expect(isMapping(parsed.token)).toBe(true);
});

// Compare the single-file reader with upstream, including its known divergences.
import { readFileSync, readdirSync } from "node:fs";
import { parse as parseYaml } from "yaml";

const corpus = new URL("./fixtures/actions-language/", import.meta.url);
const workflows = new URL("workflows/", corpus);
const upstreamUnsupported = new Set(
  readFileSync(new URL("workflow-upstream-unsupported.txt", corpus), "utf8").split(/\r?\n/).filter(Boolean),
);
// These upstream rejection cases are admitted by Lando's reader. The other
// negative cases can exercise Lando's rejection even without diagnostic parity.
const acceptedUpstreamErrors = new Set([
  "errors-anchor-tag.yml",
  "errors-matrix-empty-vector.yml",
  "errors-max-depth.yml",
  "errors-max-file-size.yml",
  "errors-max-result-size.yml",
  "errors-step-run-exceeds-length.yml",
  "errors-step-uses-syntax.yml",
  "errors-yaml-invalid-style.yml",
]);
it("preserves the attributed upstream corpus bytes", () => {
  const entries = readFileSync(new URL("SHA256SUMS", corpus), "utf8").trim().split("\n");
  expect(entries.length).toBe(225);
  for (const entry of entries) {
    const [expected, path] = entry.split("  ");
    if (path === undefined) throw new Error("invalid fixture checksum manifest");
    expect(new Bun.CryptoHasher("sha256").update(readFileSync(new URL(path, corpus))).digest("hex")).toBe(
      expected ?? "",
    );
  }
});
const workflowFiles = readdirSync(workflows).sort();
for (const file of workflowFiles) {
  const docs = readFileSync(new URL(file, workflows), "utf8").split(/\r?\n---\r?\n/);
  // These fixtures have additional input documents for the upstream resolver.
  if (docs.length > 3) continue;
  const options = parseYaml(docs[0] ?? "") as { "experimental-features"?: unknown; skip?: string[] };
  const experimental = options?.["experimental-features"] !== undefined;
  const expected = JSON.parse(docs.at(-1) ?? "{}") as { errors?: unknown[]; jobs?: unknown[] };
  const diverges =
    expected.errors === undefined
      ? experimental || upstreamUnsupported.has(file)
      : upstreamUnsupported.has(file) && acceptedUpstreamErrors.delete(file);
  it(`upstream reader ${diverges ? "differs from the upstream oracle for " : ""}${file}`, async () => {
    const input = docs[1];
    if (input === undefined) throw new Error("missing corpus input");
    const result = await Effect.runPromise(Effect.result(parseWorkflowLanguage("ci.yml", input)));
    if (expected.errors !== undefined) {
      expect(result._tag).toBe(diverges ? "Success" : "Failure");
      return;
    }
    if (result._tag === "Failure") {
      expect(diverges, result.failure.code).toBe(true);
      return;
    }
    const actual = JSON.parse(JSON.stringify(result.success.workflow)) as Record<string, unknown>;
    const includeEvents =
      options?.skip?.some((x) => x.toLowerCase() === "go") &&
      options?.skip?.some((x) => x.toLowerCase() === "c#");
    const { events, ...withoutEvents } = actual;
    const projected = includeEvents ? actual : withoutEvents;
    if (diverges) expect(projected).not.toEqual(expected);
    else expect(projected).toEqual(expected);
  });
}
it("keeps upstream exclusion names in the corpus and local exceptions on upstream rejection cases", () => {
  expect([...upstreamUnsupported].filter((file) => !workflowFiles.includes(file))).toEqual([]);
  expect([...acceptedUpstreamErrors]).toEqual([]);
});

import { data } from "@actions/expressions";
import { BasicExpressionToken } from "@actions/workflow-parser/templates/tokens/basic-expression-token";
import { MappingToken } from "@actions/workflow-parser/templates/tokens/mapping-token";
import { SequenceToken } from "@actions/workflow-parser/templates/tokens/sequence-token";
import { StringToken } from "@actions/workflow-parser/templates/tokens/string-token";
import { evaluateTemplate } from "../src/language/template.ts";

it("bounds alias fanout and source names before upstream expansion", async () => {
  const text = `on: push\njobs: &a {one: &b [${"a,".repeat(60)}]}\nextra: [${"*a,".repeat(1000)}]\n`;
  const result = await Effect.runPromise(Effect.flip(parseWorkflowLanguage("bad\u001b", text)));
  expect(result.code).toBe("yaml-nodes");
  expect(result.source.file.length).toBeLessThan(3000);
  expect(result.source.file).not.toContain("\u001b");
});
it("preserves a complete long valid workflow path and explicitly rejects oversized source names", async () => {
  const file = `.github/workflows/${"x".repeat(251)}.yml`;
  expect(file.length).toBe(273);
  const parsed = await Effect.runPromise(parseWorkflowLanguage(file, workflow("      - run: echo hello\n")));
  expect(parsed.source.file).toBe(file);
  const invalid = await Effect.runPromise(
    Effect.flip(parseWorkflowLanguage(file, "on: push\non: pull_request\n")),
  );
  expect(invalid.source.file).toBe(file);
  const oversized = await Effect.runPromise(
    Effect.flip(parseWorkflowLanguage("x".repeat(4097), "on: push\n")),
  );
  expect(oversized.code).toBe("source-limit");
  expect(oversized.source.file.endsWith(" [source name truncated]")).toBe(true);
  expect(oversized.source.file.length).toBeLessThan(4200);
});
it.each([
  ["|", "          hello ${{ 42 }}\n          second\n\n", "hello 42\nsecond\n"],
  [">", "          hello ${{ 42 }}\n          second\n\n", "hello 42 second\n"],
  [">-", "          hello ${{ 42 }}\n          second\n\n", "hello 42 second"],
  ["|+", "          hello ${{ 42 }}\n          second\n\n", "hello 42\nsecond\n\n"],
  [
    ">2+",
    "          hello ${{ 42 }}\n            indented\n          next ${{ 43 }}\n\n          last\n\n",
    "hello 42\n  indented\nnext 43\nlast\n\n",
  ],
])("preserves YAML %s script bytes through interpolation and aliasing", async (header, body, expected) => {
  const content = workflow(`      - &step\n        run: ${header}\n${body}      - *step\n`);
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", header === ">2+" ? content.replaceAll("\n", "\r\n") : content),
  );
  const jobs = parsed.token.assertMapping("root").find("jobs")?.assertMapping("jobs");
  const job = jobs?.find("test")?.assertMapping("test");
  const steps = job?.find("steps")?.assertSequence("steps");
  if (steps === undefined) throw new Error("steps required");
  expect(steps.count).toBe(2);
  for (const step of steps) {
    const run = step.assertMapping("step").find("run");
    if (!(run instanceof BasicExpressionToken)) throw new Error("run expression required");
    const actual = await Effect.runPromise(
      evaluateTemplate(run, new data.Dictionary(), { source: parsed.source }),
    );
    expect(actual.coerceString()).toBe(expected);
  }
});

it("preserves folded script bytes when reading composite action metadata", async () => {
  const parsed = await Effect.runPromise(
    parseActionLanguage(
      "action.yml",
      "name: Local\ndescription: Local action\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: >-\n        echo ${{ 42 }}\n        second\n",
    ),
  );
  const run = parsed.token
    .assertMapping("root")
    .find("runs")
    ?.assertMapping("runs")
    .find("steps")
    ?.assertSequence("steps")
    .get(0)
    .assertMapping("step")
    .find("run");
  if (!(run instanceof BasicExpressionToken)) throw new Error("run expression required");
  const actual = await Effect.runPromise(
    evaluateTemplate(run, new data.Dictionary(), { source: parsed.source }),
  );
  expect(actual.coerceString()).toBe("echo 42 second");
});

it("enforces shared template budgets", async () => {
  const sequence = new SequenceToken(undefined, undefined, undefined);
  sequence.add(
    new BasicExpressionToken(
      undefined,
      undefined,
      "format('{0}{0}', '1234567890')",
      undefined,
      undefined,
      undefined,
    ),
  );
  sequence.add(
    new BasicExpressionToken(
      undefined,
      undefined,
      "format('{0}{0}', '1234567890')",
      undefined,
      undefined,
      undefined,
    ),
  );
  expect(
    (
      await Effect.runPromise(
        Effect.flip(
          evaluateTemplate(sequence, new data.Dictionary(), {
            source: { file: "synthetic.yml" },
            limits: { valueBytes: 60 },
          }),
        ),
      )
    ).code,
  ).toBe("expression-limit");
  const mapping = new MappingToken(undefined, undefined, undefined);
  mapping.add(
    new StringToken(undefined, undefined, "key", undefined),
    new StringToken(undefined, undefined, "value", undefined),
  );
  expect(
    JSON.stringify(
      await Effect.runPromise(
        evaluateTemplate(mapping, new data.Dictionary(), { source: { file: "synthetic.yml" } }),
      ),
      data.replacer,
    ),
  ).toBe('{"key":"value"}');
});

it("rejects source, expanded alias scalar bytes, and depth before upstream parsing", async () => {
  const oversized = "x".repeat(256 * 1024 + 1);
  expect((await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", oversized)))).code).toBe(
    "file-limit",
  );
  const repeated = `name: &value ${"x".repeat(2000)}\non: push\nenv:\n${Array.from({ length: 600 }, (_, i) => `  key${i}: *value`).join("\n")}\n`;
  expect((await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", repeated)))).code).toBe(
    "yaml-expansion-limit",
  );
  const deep = `${"[".repeat(65)}0${"]".repeat(65)}`;
  expect((await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", deep)))).code).toBe(
    "yaml-depth",
  );
});
