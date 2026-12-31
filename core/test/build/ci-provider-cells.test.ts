import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Schema from "effect/Schema";
import { PROVIDER_SUITE_IMAGES } from "../../../scripts/ci-prepull-images.ts";

const JOB = "provider-integration-linux-x64-runner";

const readWorkflow = async () =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        selection: Schema.Struct({ outputs: Schema.Record(Schema.String, Schema.String) }),
        [JOB]: Schema.Struct({
          "timeout-minutes": Schema.Number,
          strategy: Schema.Struct({ matrix: Schema.Struct({ suite: Schema.Array(Schema.String) }) }),
          steps: Schema.Array(
            Schema.Struct({
              run: Schema.optionalKey(Schema.String),
              "timeout-minutes": Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
              if: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      }),
    }),
  )(Bun.YAML.parse(await Bun.file(resolve(import.meta.dirname, "../../../.github/workflows/ci.yml")).text()));

test("every Linux provider matrix suite has one test branch and a prepull list, and no branch or step names a missing suite", async () => {
  const { jobs } = await readWorkflow();
  const { strategy, steps } = jobs[JOB];
  const dispatch = steps.find(({ run }) => run?.includes('case "$LANDO_PROVIDER_TEST_SUITE" in'))?.run ?? "";
  const branches = [...dispatch.matchAll(/^ {2}([a-z0-9-]+)\)$/gmu)].map((match) => match[1]);
  const stepSuites = steps.flatMap(({ if: condition }) =>
    [...(condition ?? "").matchAll(/matrix\.suite == '([^']+)'/gu)].map((match) => match[1]),
  );

  expect(branches.toSorted()).toEqual([...strategy.matrix.suite].sort());
  expect(stepSuites.filter((suite) => !strategy.matrix.suite.includes(suite ?? ""))).toEqual([]);
  expect([...PROVIDER_SUITE_IMAGES.keys()].sort()).toEqual([...strategy.matrix.suite].sort());
});

test("runs SQL Server activation only in the Linux providers matrix cell for provider changes", async () => {
  const { jobs } = await readWorkflow();
  const step = jobs[JOB].steps.find(({ run }) => run?.includes("test:selection providers-mssql-activation"));
  expect(jobs.selection.outputs.provider_changes).toBe("${{ steps.select.outputs.provider_changes }}");
  const expression = step?.if?.replace(/^\$\{\{|\}\}$/g, "");
  const evaluate = new Function("matrix", "needs", `return ${expression}`);
  for (const suite of jobs[JOB].strategy.matrix.suite) {
    for (const providerChanges of ["true", "false"]) {
      const selected: unknown = evaluate(
        { suite },
        { selection: { outputs: { provider_changes: providerChanges } } },
      );
      expect({ suite, providerChanges, selected }).toEqual({
        suite,
        providerChanges,
        selected: suite === "providers" && providerChanges === "true",
      });
    }
  }
});

test("only the providers suite reserves twelve minutes for setup and diagnostics", async () => {
  const { jobs } = await readWorkflow();
  const job = jobs[JOB];
  const dispatch = job.steps.find(({ run }) => run?.includes('case "$LANDO_PROVIDER_TEST_SUITE" in'));
  expect(job["timeout-minutes"]).toBe(50);
  expect(job.strategy.matrix.suite).toContain("providers");
  expect(dispatch?.["timeout-minutes"]).toBe("${{ matrix.suite == 'providers' && 38 || 50 }}");
});
