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
// Positions refer to the caller document, excluding corpus settings. For normal
// schema errors the fixture supplies the location; the pin reports the empty
// expression body and the quoted scalar itself instead of their introducers.
type Diagnostic = readonly [code: string, line: number, column: number];
const localDiagnostics: Record<string, Diagnostic> = {
  "errors-empty-expression": ["workflow-invalid", 6, 19],
  "errors-matrix-max-depth": ["yaml-depth", 29, 71],
  "errors-parse-boolean": ["yaml-syntax", 4, 14],
  "errors-parse-float": ["yaml-syntax", 4, 14],
  "errors-parse-integer": ["yaml-syntax", 4, 14],
  "errors-yaml-invalid-style": ["yaml-syntax", 5, 35],
  "errors-yaml-tags-explicit-unsupported": ["yaml-syntax", 8, 21],
  // Accepted by the upstream oracle. Pinned strict YAML rejects integer
  // !!float, an adjacent comment and an under-indented multiline scalar.
  "coercion-to-string": ["yaml-syntax", 18, 17],
  "yaml-schema-float": ["yaml-syntax", 57, 13],
  "yaml-schema-sequence": ["yaml-syntax", 11, 18],
  "yaml-schema-str-flow-styles": ["yaml-syntax", 33, 19],
  // The pinned schema rejects null inputs, an empty definition, unknown
  // dispatch keys, and the experimental background step field.
  "on-workflow_dispatch-inputs-null": ["workflow-invalid", 3, 12],
  "on-workflow_dispatch-inputs": ["workflow-invalid", 19, 14],
  "on-workflow_dispatch-unknown-keys-ignored": ["workflow-invalid", 3, 5],
  "background-steps": ["workflow-invalid", 8, 9],
};
const oracleDiagnostic = (file: string, message: string): Diagnostic => {
  const match = /\(Line: (\d+), Col: (\d+)\):/.exec(message);
  if (!match) throw new Error(`unclassified negative fixture ${file}`);
  const duplicate = file === "errors-job-id-unique" || file === "errors-value-already-defined";
  return [duplicate ? "workflow-duplicate-key" : "workflow-invalid", Number(match[1]), Number(match[2])];
};
const admitted: Record<string, string> = {
  "errors-anchor-tag": "bounded value anchors are supported",
  "errors-max-depth": "fixture overrides depth to 5, below the local limit",
  "errors-max-file-size": "fixture overrides file size to 124 characters",
  "errors-max-result-size": "fixture overrides result size to 1141 bytes",
  "errors-matrix-empty-vector": "matrix vector validation belongs to planning",
  "errors-step-run-exceeds-length": "the pin does not enforce the runner's 21000-character run limit",
  "errors-step-uses-syntax": "the pin leaves uses reference validation to action admission",
};
// Each positive divergence must still parse and differ at this specific
// projection path. Most are fields omitted by the pinned conversion model.
const projectionGap: Record<string, string> = {
  "bad-character": "jobs.0.steps.1.with",
  "float-folded-style": "jobs.0.steps.0.with",
  "yaml-schema-string": "jobs.0.steps.0.with",
  "yaml-schema-timestamp": "jobs.0.steps.0.with",
  "misc-steps": "jobs.0.steps.0.with",
  "job-basic": "jobs.1.cancel-timeout-minutes",
  "job-cancel-timeout-minutes": "jobs.0.cancel-timeout-minutes",
  "job-concurrency": "jobs.1.cancel-timeout-minutes",
  "misc-jobs": "jobs.0.cancel-timeout-minutes",
  "job-continue-on-error": "jobs.0.continue-on-error",
  "job-defaults": "jobs.0.defaults",
  "job-permissions": "jobs.0.permissions",
  permissions: "jobs.0.permissions",
  "job-timeout-minutes": "jobs.0.timeout-minutes",
  "round-to-infinity": "jobs.0.timeout-minutes",
  "root-env-defaults": "defaults",
  "workflow-defaults": "defaults",
  "preserves-source-info-basic": "file-table",
  "preserves-source-info-simple": "file-table",
  concurrency: "jobs.1.steps", // [] instead of absent
  insert: "jobs.1.env.map.0.Key.directive", // expression token
  "matrix-basic": "jobs.2.strategy.map.0.Value.map.0.Value.seq.1", // Infinity serializes as null
  mvp: "jobs.0.steps.2.run", // decoded literal keeps trailing LF
  "scientific-notation-number": "jobs.0.steps.0.env.map.0.Value", // JS exponent formatting
};
const fieldAt = (value: unknown, path: string) =>
  path.split(".").reduce<unknown>((node, key) => {
    if (node === null || typeof node !== "object") throw new Error(`Missing parent in ${path}`);
    return (node as Record<string, unknown>)[key];
  }, value);

const resolverGap = (id: string, negative: boolean) => {
  if (id === "skip-reusable-workflows") return "source wrappers and explicit empty callee jobs";
  if (!negative) return "expanded callee jobs";
  if (id.includes("permissions-not-allowed")) return "caller/callee permission comparison";
  const reason: Record<string, string> = {
    "errors-max-job-limit-with-reusable-workflow": "expanded job count",
    "errors-reusable-workflow-job-inputs-required": "missing required callee input",
    "errors-reusable-workflow-job-inputs-type-mismatch": "callee input type",
    "errors-reusable-workflow-job-inputs-undefined": "undeclared callee input",
    "errors-reusable-workflow-job-secrets-required": "missing required callee secret",
    "errors-reusable-workflow-job-secrets-undefined": "undeclared callee secret",
    "errors-reusable-workflow-job-nested-depth-exceeded": "nested call depth",
    "errors-reusable-workflow-max-result-size": "expanded result size",
  };
  if (!reason[id]) throw new Error(`unclassified resolver gap ${id}`);
  return reason[id];
};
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
const exceptions = new Set([
  ...Object.keys(localDiagnostics),
  ...Object.keys(projectionGap),
  ...Object.keys(admitted),
]);
for (const file of workflowFiles) {
  const id = file.replace(/\.yml$/, "");
  const docs = readFileSync(new URL(file, workflows), "utf8").split(/\r?\n---\r?\n/);
  const options = parseYaml(docs[0] ?? "") as { "experimental-features"?: unknown; skip?: string[] };
  const expected = JSON.parse(docs.at(-1) ?? "{}") as { errors?: { Message: string }[]; jobs?: unknown[] };
  const negative = expected.errors !== undefined;
  const excluded = upstreamUnsupported.has(file) || options?.["experimental-features"] !== undefined;
  const callerOnly = docs.length > 3 && id !== "errors-reusable-workflow-job-secrets";
  const gap = projectionGap[id];
  const reason = callerOnly
    ? `#1775 caller only, pending ${resolverGap(id, negative)}`
    : (admitted[id] ?? (gap ? `projection differs at ${gap}` : undefined));
  exceptions.delete(id);
  it(`upstream reader ${file}${reason ? ` — ${reason}` : ""}`, async () => {
    const input = docs[1];
    if (input === undefined) throw new Error("missing corpus input");
    const result = await Effect.runPromise(Effect.result(parseWorkflowLanguage(file, input)));
    if (callerOnly) {
      // Validate every local call without opening or executing a callee.
      if (result._tag === "Failure") throw result.failure;
      const refs = result.success.workflow.jobs
        .filter((job) => job.type === "reusableWorkflowJob")
        .map((job) => job.ref.value);
      const caller = parseYaml(input) as { jobs: Record<string, { uses?: string }> };
      const expectedRefs = Object.values(caller.jobs).flatMap((job) =>
        job.uses === undefined ? [] : [job.uses],
      );
      expect(expectedRefs.length).toBeGreaterThan(0);
      expect(refs).toEqual(expectedRefs);
      const callees = docs.slice(2, -1).filter((_, index) => index % 2 === 0);
      for (const ref of refs) expect(callees).toContain(ref);
      return;
    }
    if (admitted[id]) {
      expect(negative && excluded).toBe(true);
      expect(result._tag).toBe("Success");
      return;
    }
    if (negative || localDiagnostics[id]) {
      if (!negative) expect(excluded).toBe(true);
      const [code, line, column] =
        localDiagnostics[id] ?? oracleDiagnostic(id, expected.errors?.[0]?.Message ?? "");
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "LanguageError", code, source: { file, line, column } },
      });
      return;
    }
    if (result._tag === "Failure") throw result.failure;
    const actual = JSON.parse(JSON.stringify(result.success.workflow)) as Record<string, unknown>;
    const includeEvents =
      options?.skip?.some((x) => x.toLowerCase() === "go") &&
      options?.skip?.some((x) => x.toLowerCase() === "c#");
    const { events, ...withoutEvents } = actual;
    const projected = includeEvents ? actual : withoutEvents;
    if (gap) {
      expect(excluded).toBe(true);
      const oracle = fieldAt(expected, gap);
      const value = fieldAt(projected, gap);
      if (id === "concurrency") {
        expect(oracle).toBeUndefined();
        expect(value).toEqual([]);
      } else {
        expect(oracle).toBeDefined();
        if (id === "matrix-basic") expect(value).toBeNull();
        else if (id === "mvp") expect(value).toBe(`${oracle}\n`);
        else if (id === "scientific-notation-number") expect(value).toBe("1345678912345678800");
        else expect(value).toBeUndefined();
      }
    } else expect(projected).toEqual(expected);
  });
}
it("accounts for every workflow fixture and local disposition", () => {
  expect(workflowFiles).toHaveLength(195);
  expect([...upstreamUnsupported].filter((file) => !workflowFiles.includes(file))).toEqual([]);
  expect([...exceptions]).toEqual([]);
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

it.each([
  ["!!timestamp 2022-10-26T00:00:00Z", 14],
  ["!!binary cHJpdmF0ZQ==", 14],
  ["!private value", 14],
  ['!!int "300"', 20],
  ["!!bool 'true'", 21],
  ["!!float |\n      3.1", 14],
] as const)("locates unsupported YAML scalar %s without echoing it", async (value, column) => {
  const input = workflow("      - run: echo hi").replace("ubuntu-latest", value);
  const error = await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", input)));
  expect(error.code).toBe("yaml-syntax");
  expect(error.source).toEqual({ file: "ci.yml", line: 4, column });
  expect(JSON.stringify(error)).not.toContain(value);
  expect(JSON.stringify(error)).not.toContain("private");
});
it("preserves quoted explicit strings", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", workflow('      - run: !!str "300"')),
  );
  expect(parsed.workflow.jobs).toMatchObject([{ steps: [{ run: { value: "300" } }] }]);
});
it("does not mistake authored diagnostic text for a duplicate", async () => {
  const error = await Effect.runPromise(
    Effect.flip(parseWorkflowLanguage("ci.yml", workflow("      - already defined: private"))),
  );
  expect(error.code).toBe("workflow-invalid");
  expect(error.source).toEqual({ file: "ci.yml", line: 6, column: 9 });
});

it("retains located non-core tag diagnostics under a YAML version directive", async () => {
  const input = `%YAML 1.1\n---\n${workflow("      - run: !!binary cHJpdmF0ZQ==")}`;
  const error = await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", input)));
  expect(error.code).toBe("yaml-syntax");
  expect(error.source).toEqual({ file: "ci.yml", line: 8, column: 14 });
});
it("keeps the converter location of an invalid composite action condition", async () => {
  const input =
    "name: Local\ndescription: Local action\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      if: bad((\n      run: echo hello\n";
  const error = await Effect.runPromise(Effect.flip(parseActionLanguage("action.yml", input)));
  expect(error.code).toBe("action-invalid");
  expect(error.source).toEqual({ file: "action.yml", line: 7, column: 11 });
});
it("recognizes duplicate keys containing an escaped newline", async () => {
  const input = 'on: push\nenv:\n  "a\\nb": one\n  "a\\nb": two\njobs: {}';
  const error = await Effect.runPromise(Effect.flip(parseWorkflowLanguage("ci.yml", input)));
  expect(error.code).toBe("workflow-duplicate-key");
  expect(error.source).toEqual({ file: "ci.yml", line: 4, column: 3 });
});
