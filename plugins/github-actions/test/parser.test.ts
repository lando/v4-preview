import { expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { inspectWorkflow } from "../src/inspect.ts";
import { listWorkflows } from "../src/operations.ts";
import { renderInspection } from "../src/render.ts";
import { WorkflowInspection } from "../src/schema.ts";
import { repository, validWorkflow } from "./fixtures.ts";

it("projects literal trigger, dependency, runner, and step facts with source positions", async () => {
  const content = `name: Checks
on: [push, workflow_dispatch]
jobs:
  prepare:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
  build:
    needs: prepare
    runs-on: [self-hosted, linux]
    steps:
      - run: echo PRIVATE_SCRIPT
      - uses: ./PRIVATE_LOCAL
      - uses: docker://PRIVATE_IMAGE
`;
  const result = await Effect.runPromise(inspectWorkflow(".github/workflows/ci.yml", content));
  expect(result.status).toBe("inspected");
  expect(result.triggers).toEqual(["push", "workflow_dispatch"]);
  expect(result.jobs[1]).toMatchObject({
    id: "build",
    needs: ["prepare"],
    runnerLabels: ["self-hosted", "linux"],
    runnerAssessment: "literal",
    source: { line: 8, column: 3 },
  });
  expect(result.jobs[1]?.steps.map((step) => step.category)).toEqual([
    "script",
    "local-action",
    "container-action",
  ]);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_");
});

it("leaves expressions, matrix, and reusable workflow bodies unresolved", async () => {
  const content = `on: push
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: echo hello
  shared:
    uses: owner/repo/.github/workflows/PRIVATE.yml@main
`;
  const result = await Effect.runPromise(inspectWorkflow(".github/workflows/ci.yml", content));
  expect(result.status).toBe("inspected");
  expect(result.jobs[0]).toMatchObject({
    matrix: "unassessed",
    runnerAssessment: "unresolved",
    runnerLabels: [],
  });
  expect(result.jobs[1]).toMatchObject({
    kind: "reusable-workflow",
    steps: [],
    runnerAssessment: "unassessed",
  });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});

for (const [label, strategy] of [
  ["absent strategy", ""],
  ["empty strategy", "    strategy: {}\n"],
  ["fail-fast only", "    strategy:\n      fail-fast: false\n"],
  ["max-parallel only", "    strategy:\n      max-parallel: 2\n"],
] as const) {
  it(`reports no matrix for ${label} and omits the rendered job note`, async () => {
    await using repo = await repository({
      "ci.yml": validWorkflow.replace("    runs-on:", `${strategy}    runs-on:`),
    });
    const result = await Effect.runPromise(listWorkflows({ root: repo.root }));
    expect(result.workflows[0]?.status).toBe("inspected");
    expect(result.workflows[0]?.jobs[0]?.matrix).toBe("absent");
    const row = renderInspection(result)
      .split("\n")
      .find((line) => line.includes("| build  "));
    expect(row).toBe("  4 | build  ubuntu-latest  1 script");
  });
}

for (const [label, strategy] of [
  ["literal matrix", "    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-latest]\n"],
  ["expression matrix", "    strategy:\n      matrix: ${{ fromJSON(inputs.matrix) }}\n"],
  ["expression strategy", "    strategy: ${{ fromJSON(inputs.strategy) }}\n"],
] as const) {
  it(`keeps ${label} unassessed and renders the matrix job note`, async () => {
    await using repo = await repository({
      "ci.yml": validWorkflow.replace("    runs-on:", `${strategy}    runs-on:`),
    });
    const result = await Effect.runPromise(listWorkflows({ root: repo.root }));
    expect(result.workflows[0]?.status).toBe("inspected");
    expect(result.workflows[0]?.jobs[0]?.matrix).toBe("unassessed");
    const row = renderInspection(result)
      .split("\n")
      .find((line) => line.includes("| build  "));
    expect(row).toBe("  4 | build  matrix  ubuntu-latest  1 script");
  });
}

for (const [label, content, code] of [
  ["syntax", "on: [push\njobs: {}", "yaml-syntax"],
  ["duplicate keys", "on: push\non: pull_request\njobs: {}", "workflow-duplicate-key"],
  [
    "bad expression",
    validWorkflow.replace("echo PRIVATE_SCRIPT", "${{ PRIVATE_SENTINEL( }}"),
    "workflow-invalid",
  ],
  ["unknown keys", "PRIVATE_SENTINEL: PRIVATE_VALUE\non: push\njobs: {}", "workflow-unknown-key"],
  ["deep YAML", `on: push\nenv: ${"[".repeat(70)}0${"]".repeat(70)}\njobs: {}`, "yaml-depth"],
  ["large YAML", `on: push\nenv: [${"a,".repeat(50_001)}]\njobs: {}`, "yaml-nodes"],
] as const) {
  it(`reports a safe bounded diagnostic when parsing ${label}`, async () => {
    const result = await Effect.runPromise(inspectWorkflow(".github/workflows/ci.yml", content));
    expect(result.status).toBe("failed");
    expect(result.diagnostics[0]?.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    expect(result.diagnostics[0]?.remediation.length).toBeGreaterThan(0);
  });
}

it("projects value aliases for runner labels and mapping steps", async () => {
  const result = await Effect.runPromise(
    inspectWorkflow(
      "ci.yml",
      "on: push\njobs:\n  first:\n    runs-on: &runner ubuntu-latest\n    steps:\n      - &step {run: echo PRIVATE_SCRIPT}\n  second:\n    runs-on: *runner\n    steps:\n      - *step\n",
    ),
  );
  expect(result.status).toBe("inspected");
  expect(
    result.jobs.map((job) => [job.id, job.runnerLabels, job.steps.map((step) => step.category)]),
  ).toEqual([
    ["first", ["ubuntu-latest"], ["script"]],
    ["second", ["ubuntu-latest"], ["script"]],
  ]);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_SCRIPT");
});

it.each([
  ["unknown", "on: push\nname: *PRIVATE_MISSING\njobs: {}", "yaml-alias-unresolved", 2, 7],
  ["circular", "on: push\nenv: &a [*a]\njobs: {}", "yaml-alias-cycle", 2, 10],
  ["key", "on: &trigger push\n*trigger : value\njobs: {}", "yaml-alias-key", 2, 1],
  [
    "occurrence limit",
    `name: &name demo\non: push\nenv:\n${Array.from({ length: 1001 }, (_, i) => `  key${i}: *name`).join("\n")}\njobs: {}\n`,
    "yaml-expansion-limit",
    1004,
    12,
  ],
  [
    "nested expansion",
    `name: &value ${"x".repeat(2000)}\non: push\nenv: &outer\n${Array.from({ length: 400 }, (_, i) => `  key${i}: *value`).join("\n")}\njobs: *outer\n`,
    "yaml-expansion-limit",
    404,
    7,
  ],
] as const)(
  "reports the %s alias failure at its original source",
  async (_label, content, code, line, column) => {
    const result = await Effect.runPromise(inspectWorkflow("ci.yml", content));
    expect(result.status).toBe("failed");
    expect(result.diagnostics.map(({ code, source }) => ({ code, source }))).toEqual([
      { code, source: { workflow: "ci.yml", line, column } },
    ]);
    expect(JSON.stringify(result.diagnostics)).not.toContain("PRIVATE_MISSING");
  },
);

it("locates block expression diagnostics at their headers without moving the next field", async () => {
  const result = await Effect.runPromise(
    inspectWorkflow(
      "ci.yml",
      "name: |-\n  ${{ 42 }}\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: >\n          echo ${{ INVALID(\n        imaginary: value\n",
    ),
  );
  expect(result.status).toBe("failed");
  expect(result.diagnostics.map(({ source }) => [source.line, source.column])).toEqual([
    [1, 7],
    [8, 14],
    [10, 9],
  ]);
});

it("keeps alias-looking text opaque inside multiline scripts", async () => {
  const result = await Effect.runPromise(
    inspectWorkflow(
      ".github/workflows/ci.yml",
      validWorkflow.replace(
        "echo PRIVATE_SCRIPT",
        "|\n          echo '*alias &anchor'\n          echo PRIVATE_SCRIPT",
      ),
    ),
  );
  expect(result.status).toBe("inspected");
  expect(result.jobs[0]?.steps[0]?.category).toBe("script");
});

it("caps authoritative validation diagnostics and declares truncation", async () => {
  const content = `on: push\njobs:\n${Array.from({ length: 70 }, (_, index) => `  j${index}:\n    PRIVATE_${index}: nope\n    runs-on: ubuntu-latest\n    steps: []`).join("\n")}`;
  const result = await Effect.runPromise(inspectWorkflow(".github/workflows/ci.yml", content));
  expect(result.diagnostics).toHaveLength(50);
  expect(result.diagnosticsTruncated).toBe(true);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_");
});

it("escapes terminal controls in essential metadata and round-trips the report", async () => {
  await using repo = await repository({
    "ci.yml": validWorkflow.replace("Checks", '"Check\\u001b[31m\\u202e"'),
  });
  const result = await Effect.runPromise(listWorkflows({ root: repo.root }));
  expect(result.workflows[0]?.name).toBe("Check\\u{1b}[31m\\u{202e}");
  expect(
    Schema.decodeUnknownSync(WorkflowInspection)(JSON.parse(JSON.stringify(result)), {
      onExcessProperty: "error",
    }),
  ).toEqual(result);
});
