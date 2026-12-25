import { expect, expectTypeOf, it } from "bun:test";
import { isMapping } from "@actions/workflow-parser";
import { Effect } from "effect";
import { loadActionMetadata } from "../src/actions/source/index.ts";
import { coerceInputs } from "../src/events/inputs.ts";
import { parseWorkflowLanguage } from "../src/language/parse.ts";
import { workflowEventTriggers } from "../src/planning/events.ts";
import { advanceSchedule, scheduleWorkflow } from "../src/planning/schedule.ts";
import { verifiedFixture } from "./action-fixture.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

it("composes upstream tokens, typed event inputs, verified metadata, and deferred graph facts without workloads", async () => {
  expectTypeOf<Effect.Services<ReturnType<typeof scheduleWorkflow>>>().toEqualTypeOf<never>();
  expectTypeOf<Effect.Services<ReturnType<typeof advanceSchedule>>>().toEqualTypeOf<never>();
  const secret = "private-planning-secret";
  const { verified, uses } = await verifiedFixture();
  expect((await run(loadActionMetadata(verified))).kind).toBe("node24");
  const parsed = await run(
    parseWorkflowLanguage(
      "ci.yml",
      `on:
  workflow_dispatch:
    inputs:
      enabled:
        type: boolean
        default: true
jobs:
  build:
    if: inputs.enabled
    outputs:
      publish: resolved-externally
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [20, 22, 24]
    steps:
      - uses: ${uses}
      - &script
        run: echo ${secret}
      - *script
  publish:
    needs: build
    if: needs.build.outputs.publish == 'yes'
    runs-on: ubuntu-latest
    steps:
      - run: echo publish
  cleanup:
    needs: build
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: echo cleanup
`,
    ),
  );
  expect(isMapping(parsed.token)).toBe(true);
  expect(parsed.aliasProvenance).toHaveLength(1);
  const trigger = workflowEventTriggers(parsed).find((candidate) => candidate.name === "workflow_dispatch");
  if (trigger === undefined) throw new Error("expected a dispatch trigger");
  const selected = coerceInputs(trigger, new Map([["enabled", true]]));
  if (selected.status !== "coerced") throw new Error("expected coerced inputs");
  const initial = await run(
    scheduleWorkflow(parsed, {
      facts: {
        inputs: selected.inputs,
        github: { event_name: "workflow_dispatch", event: { sensitive: secret } },
      },
      actionSources: [verified],
    }),
  );
  expect(initial.actions[0]?.kind).toBe("node24");
  expect(initial.legs.filter((leg) => leg.jobId === "build")).toHaveLength(3);
  expect(initial.jobs.find((job) => job.id === "publish")?.state).toBe("deferred");
  const advanced = await run(
    advanceSchedule(initial, {
      completions: initial.legs
        .filter((leg) => leg.jobId === "build")
        .map((leg) => ({ legId: leg.id, outcome: "success" as const, outputs: { publish: "yes" } })),
    }),
  );
  expect(advanced.legs.find((leg) => leg.jobId === "publish")?.state).toBe("ready");
  expect(JSON.stringify(advanced)).toBe('"<private Actions schedule state>"');
});

it("rejects supplied verified metadata that does not match authored uses", async () => {
  const { verified } = await verifiedFixture();
  const parsed = await run(
    parseWorkflowLanguage(
      "ci.yml",
      `on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: owner/different@${"a".repeat(40)}
`,
    ),
  );
  expect(await run(Effect.flip(scheduleWorkflow(parsed, { actionSources: [verified] })))).toMatchObject({
    code: "action-metadata-mismatch",
    source: { file: "ci.yml" },
  });
});
