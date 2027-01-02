import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { admitSecrets, evaluateCondition, evaluateContextExpression } from "../src/contexts/index.ts";

const source = { file: ".github/workflows/test.yml", line: 8, column: 5 };
const success = { cancelled: false, previousSteps: [], ancestorJobs: [] } as const;
const condition = (text: string, facts = {}, status: Parameters<typeof evaluateCondition>[3] = success) =>
  Effect.runPromise(evaluateCondition(text, "step.if", facts, status, source));

test("missing property uses upstream null while unavailable root defers lazily", async () => {
  expect(await condition("env.missing == ''", { env: {} })).toEqual({ kind: "known", value: true });
  expect(await condition("runner.os == 'Linux'")).toEqual({
    kind: "deferred",
    reason: "context-unavailable",
    depends: ["runner"],
    references: ["runner.os"],
  });
  expect(await condition("true || runner.os == 'Linux'")).toEqual({ kind: "known", value: true });
});
test("field eligibility rejects forbidden contexts even with supplied facts", async () => {
  const result = await Effect.runPromise(
    Effect.result(evaluateCondition("matrix.x == 1", "job.if", { matrix: { x: 1 } }, success, source)),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { code: "expression-syntax", source } });
  const matrix = await Effect.runPromise(
    Effect.result(evaluateContextExpression("matrix.x", "job.strategy", { matrix: { x: 1 } }, source)),
  );
  expect(matrix).toMatchObject({ _tag: "Failure", failure: { code: "expression-syntax", source } });
});
test("invalid syntax remains an error despite unavailable roots or failed status", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      evaluateCondition("runner.os == (", "step.if", {}, { ...success, cancelled: true }, source),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { code: "expression-syntax", source } });
});
test("implicit success uses AST calls and outcome remains separate from conclusion", async () => {
  const continued = {
    ...success,
    previousSteps: [{ outcome: "failure" as const, conclusion: "success" as const }],
  };
  expect(await condition("true", {}, continued)).toEqual({ kind: "known", value: true });
  const failed = {
    ...success,
    previousSteps: [{ outcome: "failure" as const, conclusion: "failure" as const }],
  };
  expect(await condition("'failure()' == 'failure()'", {}, failed)).toEqual({ kind: "known", value: false });
  expect(await condition("failure()", {}, failed)).toEqual({ kind: "known", value: true });
  expect(await condition("always()", {}, { ...success, cancelled: true })).toEqual({
    kind: "known",
    value: true,
  });
  expect(await condition("cancelled()", {}, { ...success, cancelled: true })).toEqual({
    kind: "known",
    value: true,
  });
  expect(
    await Effect.runPromise(
      evaluateCondition(
        "failure()",
        "job.if",
        {},
        { ...success, ancestorJobs: [{ result: "failure" }] },
        source,
      ),
    ),
  ).toEqual({ kind: "known", value: true });
});
test("secrets require explicit canonical registration and safe representations", async () => {
  const registered: string[] = [];
  const secrets = await Effect.runPromise(
    admitSecrets({ KEY: "PRIVATE_VALUE" }, (values) =>
      Effect.sync(() => {
        registered.push(...values);
      }),
    ),
  );
  expect(registered).toEqual(["PRIVATE_VALUE"]);
  for (const value of [JSON.stringify(secrets), String(secrets), Bun.inspect(secrets)])
    expect(value).not.toContain("PRIVATE_VALUE");
  const value = await Effect.runPromise(
    evaluateContextExpression("secrets.KEY", "step.run", { secrets }, source),
  );
  expect(value.kind).toBe("known");
  if (value.kind === "known") expect(value.value.coerceString()).toBe("PRIVATE_VALUE");
  const missing = await Effect.runPromise(
    evaluateContextExpression("secrets.GITHUB_TOKEN == ''", "step.run", { secrets }, source),
  );
  if (missing.kind === "known") expect(missing.value.coerceString()).toBe("true");
});
test("runner facts are explicit and context limits return fixed source errors", async () => {
  expect(await condition("runner.os == 'Linux'", { runner: { os: "Linux" } })).toEqual({
    kind: "known",
    value: true,
  });
  const result = await Effect.runPromise(
    Effect.result(
      evaluateContextExpression("env.X", "step.run", { env: { X: "PRIVATE".repeat(100000) } }, source),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(JSON.stringify(result.failure)).not.toContain("PRIVATE");
});

test("context admission rejects accessors, cycles, wide arrays and UTF8 byte overflow", async () => {
  let invoked = false;
  const env = Object.defineProperty({}, "X", {
    enumerable: true,
    get() {
      invoked = true;
      return "x";
    },
  });
  for (const facts of [
    { env },
    { inputs: { big: new Array(60000).fill(1) } },
    { env: { X: "🥳".repeat(70000) } },
  ]) {
    const result = await Effect.runPromise(
      Effect.result(evaluateContextExpression("true", "step.run", facts, source)),
    );
    expect(Result.isFailure(result)).toBe(true);
  }
  expect(invoked).toBe(false);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const cyclic = await Effect.runPromise(
    Effect.result(evaluateContextExpression("true", "step.run", { github: cycle as never }, source)),
  );
  expect(Result.isFailure(cyclic)).toBe(true);
});
test("status snapshot arrays are bounded", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      evaluateCondition(
        "success()",
        "step.if",
        {},
        { ...success, previousSteps: new Array(100000).fill({ outcome: "success", conclusion: "success" }) },
        source,
      ),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
});

test("hashFiles is available only in eligible fields and unavailable capture defers", async () => {
  expect(await condition("always() || hashFiles('**/*.ts') != ''")).toEqual({ kind: "known", value: true });
  expect(await condition("hashFiles('**/*.ts') != ''")).toEqual({
    kind: "deferred",
    reason: "context-unavailable",
    depends: [],
    references: [],
  });
  const forbidden = await Effect.runPromise(
    Effect.result(evaluateContextExpression("hashFiles('**/*.ts')", "job.runs-on", {}, source)),
  );
  expect(forbidden).toMatchObject({ _tag: "Failure", failure: { code: "expression-syntax", source } });
});

test("needs result remains known while undeclared output facts defer lazily", async () => {
  const facts = { needs: { build: { result: "success" as const } } };
  expect(
    await Effect.runPromise(
      evaluateCondition("needs.build.result == 'success'", "job.if", facts, success, source),
    ),
  ).toEqual({ kind: "known", value: true });
  expect(await condition("true || needs.build.outputs.foo == 'ready'", facts)).toEqual({
    kind: "known",
    value: true,
  });
  expect(await condition("needs.build.outputs.foo == 'ready'", facts)).toEqual({
    kind: "deferred",
    reason: "context-unavailable",
    depends: ["needs"],
    references: ["needs.build.outputs.foo"],
  });
  expect(await condition("needs.build.other == ''", facts)).toEqual({ kind: "known", value: true });
  expect(
    await condition("needs.build.outputs.foo == ''", {
      needs: { build: { result: "success", outputs: { values: {}, complete: true } } },
    }),
  ).toEqual({ kind: "known", value: true });
  const malformed = await Effect.runPromise(
    Effect.result(evaluateCondition("needs.build.outputs.foo == (", "step.if", facts, success, source)),
  );
  expect(Result.isFailure(malformed)).toBe(true);
  if (Result.isFailure(malformed))
    expect(malformed.failure).toMatchObject({ code: "expression-syntax", source });
});

test("partial context declarations never invoke accessors", async () => {
  let reads = 0;
  const getter = () => {
    reads++;
    return "github";
  };
  for (const facts of [
    Object.defineProperty({}, "open", { get: getter }),
    { open: Object.defineProperty([], "0", { get: getter, enumerable: true }) },
  ]) {
    const result = await Effect.runPromise(
      Effect.result(evaluateContextExpression("github.ref", "step.run", facts, source)),
    );
    expect(reads).toBe(0);
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "expression-limit", source } });
  }
});

test("an invalid status snapshot fails at the source even when a missing context stops evaluation", async () => {
  for (const snapshot of [
    { ...success, previousSteps: new Array(100000).fill({ outcome: "success", conclusion: "success" }) },
    { ...success, previousSteps: [{ outcome: "success", conclusion: "invalid" }] } as never,
  ]) {
    const result = await Effect.runPromise(
      Effect.result(evaluateContextExpression("runner.os && success()", "step.if", {}, source, snapshot)),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "expression-limit", source } });
  }
});

test("step status defers only conclusions that cancellation could change", async () => {
  const failed = {
    ancestorJobs: [],
    previousSteps: [{ outcome: "failure", conclusion: "failure" }],
  } as const;
  const fresh = { ancestorJobs: [], previousSteps: [] };
  expect(await condition("success()", {}, failed)).toEqual({ kind: "known", value: false });
  expect(await condition("failure()", {}, fresh)).toEqual({ kind: "known", value: false });
  expect(await condition("failure()", {}, failed)).toMatchObject({
    kind: "deferred",
    depends: ["job-status"],
  });
  expect(await condition("success()", {}, fresh)).toMatchObject({
    kind: "deferred",
    depends: ["job-status"],
  });
});

test("a step reads explicit facts across phases and incomplete roots remain open", async () => {
  const facts = {
    open: ["github", "vars", "github"],
    github: { event_name: "workflow_dispatch" },
    vars: { target: "release" },
    inputs: { deploy: true },
    needs: { build: { result: "success" } },
    matrix: { os: "linux" },
    strategy: { "job-index": 0 },
    runner: { os: "Linux" },
    job: { status: "success" },
    env: { STAGE: "release" },
    steps: { build: { outcome: "failure", conclusion: "success", outputs: { artifact: "app" } } },
  } as const;
  expect(
    await condition(
      [
        "github.event_name == 'workflow_dispatch'",
        "env.STAGE == vars.target",
        "inputs.deploy",
        "needs.build.result == job.status",
        "runner.os == matrix.os",
        "strategy.job-index == 0",
        "steps.build.outputs.artifact == 'app'",
        "steps.build.outcome != steps.build.conclusion",
      ].join(" && "),
      facts,
    ),
  ).toEqual({ kind: "known", value: true });
  expect(await condition("github.actor == vars.owner", facts)).toMatchObject({
    kind: "deferred",
    depends: ["github", "vars"],
    references: ["github.actor", "vars.owner"],
  });
});
