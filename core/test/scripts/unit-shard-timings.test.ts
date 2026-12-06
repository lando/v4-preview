import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { pinnedActionRef } from "../../../scripts/action-pins.ts";
import { renderCiWorkflow } from "../../../scripts/build-ci-workflow.ts";
import { localUnitTestCommand, runUnitTestCommand } from "../../../scripts/test-shards.ts";
import { parseTestTimings } from "../../../scripts/test-timing-data.ts";
import { runMeasuredUnitShard, shardTimingWarnings } from "../../../scripts/unit-shard-timings.ts";

test("names only files crossing both slowdown thresholds", () => {
  const baseline = new Map([
    ["slow.test.ts", 20_000],
    ["short.test.ts", 1_000],
    ["normal.test.ts", 40_000],
  ]);
  const measured = new Map([
    ["slow.test.ts", 42_000],
    ["short.test.ts", 29_000],
    ["normal.test.ts", 80_000],
    ["new.test.ts", 82_000],
  ]);

  expect(shardTimingWarnings(measured, baseline, "runner-1")).toEqual([
    expect.stringContaining("slow.test.ts"),
  ]);
});

test("warns about a degraded runner only with widespread slowdown and enough comparable files", () => {
  const files = Array.from({ length: 10 }, (_, index) => `file-${index}.test.ts`);
  const baseline = new Map(files.map((file) => [file, 200]));
  const measured = new Map(files.map((file) => [file, 1_200]));
  const oneSlow = new Map(files.map((file, index) => [file, index === 0 ? 1_200 : 200]));
  const few = new Map(files.slice(0, 9).map((file) => [file, 1_200]));

  expect(shardTimingWarnings(measured, baseline, "runner-1")).toEqual([expect.stringContaining("runner-1")]);
  expect(shardTimingWarnings(oneSlow, baseline, "runner-1")).toEqual([]);
  expect(shardTimingWarnings(few, baseline, "runner-1")).toEqual([]);
});

test.each([
  { name: "green shard", body: "", expected: 0, writable: true },
  { name: "red shard", body: 'throw new Error("deliberate fixture failure");', expected: 1, writable: true },
  { name: "unwritable timing output", body: "", expected: 0, writable: false },
])("preserves the test exit status for $name", async ({ body, expected, writable }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-measured-shard-"));
  const file = "chosen.test.ts";
  try {
    await Bun.write(join(root, file), `import { test } from "bun:test"; test("sample", () => { ${body} });`);
    await Bun.write(join(root, "not-chosen.test.ts"), `throw new Error("not part of the shard");`);
    const directory = writable ? root : join(root, "not-a-directory");
    if (!writable) await Bun.write(directory, "");
    const path = join(directory, "unit-test-timings.json");
    const output = { path, revision: "8".repeat(40), runner: "fixture" };

    const code = await runMeasuredUnitShard(
      (timingsPath) => runUnitTestCommand(localUnitTestCommand([file], timingsPath), root),
      new Map([["not-chosen.test.ts", 9_000]]),
      output,
    );

    expect(code).toBe(expected);
    expect(await Bun.file(path).exists()).toBe(writable);
    if (writable) {
      const document: unknown = await Bun.file(path).json();
      const { revision } = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String }))(document);
      expect(revision).toBe(output.revision);
      expect([...parseTestTimings(document, path).keys()]).toEqual([file]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CI routes failed-shard timings outside the baseline refresh artifact names", () => {
  const strings = Schema.Record(Schema.String, Schema.String);
  const { jobs } = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({
          steps: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                run: Schema.optionalKey(Schema.String),
                uses: Schema.optionalKey(Schema.String),
                if: Schema.optionalKey(Schema.String),
                env: Schema.optionalKey(strings),
                with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
                "continue-on-error": Schema.optionalKey(Schema.Boolean),
              }),
            ),
          ),
        }),
      ),
    }),
  )(Bun.YAML.parse(renderCiWorkflow()));
  const steps = jobs["unit-tests-linux-x64-shard"]?.steps ?? [];
  const testStep = steps.findIndex((step) => step.run?.startsWith("bun run test:unit:shard "));
  const upload = steps
    .slice(testStep + 1)
    .find((step) => step.uses === pinnedActionRef("actions/upload-artifact"));

  expect(steps[testStep]?.env?.LANDO_TEST_SHARD_TIMINGS).toBe("${{ runner.temp }}/unit-test-timings.json");
  expect(upload).toMatchObject({
    if: "${{ !cancelled() && (steps.unit-tests.outcome == 'success' || steps.unit-tests.outcome == 'failure') }}",
    "continue-on-error": true,
    with: {
      name: "unit-test-timings-${{ steps.unit-tests.outcome == 'failure' && 'failed-' || '' }}${{ matrix.shard }}",
      path: "${{ runner.temp }}/unit-test-timings.json",
      overwrite: true,
    },
  });
});
