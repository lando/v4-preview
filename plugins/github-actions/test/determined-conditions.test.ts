import { expect, it } from "bun:test";
import { Effect } from "effect";
import { parseWorkflowLanguage } from "../src/language/parse.ts";
import { planWorkflows } from "../src/operations.ts";
import { renderPlan } from "../src/plan-render.ts";
import { makeProjector, projectJobIntent } from "../src/plan-report.ts";
import type { PlannedJob } from "../src/plan-schema.ts";
import { analyzeWorkflow } from "../src/planning/intent.ts";
import { repository } from "./fixtures.ts";

const job = (id: string, extra = "") =>
  `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: echo ${id}\n`;
const plan = async (jobs: string) => {
  await using repo = await repository({ "ci.yml": `on: push\njobs:\n${jobs}` });
  return await Effect.runPromise(planWorkflows({ root: repo.root, event: "push", ref: "main" }));
};
const conditions = async (jobs: string) => {
  const report = await plan(jobs);
  return Object.fromEntries(
    (report.workflows[0]?.jobs ?? []).map((row): [string, PlannedJob["condition"]] => [
      row.id,
      row.condition,
    ]),
  );
};

it("skips every default-gated job downstream of a job whose condition is false, naming the cause", async () => {
  const jobs =
    job("gate", "    if: false\n") +
    job("child", "    needs: gate\n") +
    job("grandchild", "    needs: child\n") +
    job("sibling", "    needs: [gate, other]\n") +
    job("dev-only", "    needs: gate\n    if: github.ref == 'refs/heads/dev'\n") +
    job("other");
  const planned = await conditions(jobs);
  expect(
    ["gate", "child", "grandchild", "sibling", "dev-only"].map((id) => {
      const { status, because } = planned[id] ?? {};
      return { status, because };
    }),
  ).toEqual([
    { status: "never", because: undefined },
    { status: "never", because: [{ job: "gate", result: "skipped" }] },
    { status: "never", because: [{ job: "child", result: "skipped" }] },
    { status: "never", because: [{ job: "gate", result: "skipped" }] },
    { status: "never", because: undefined },
  ]);
  const output = renderPlan(await plan(jobs));
  expect(output).toContain("  child       skipped: gate is skipped\n");
  expect(output).toContain("  dev-only    skipped: condition is false\n");
});

it("runs an always() dependent of a skipped job without inventing that it succeeded", async () => {
  const planned = await conditions(
    job("gate", "    if: false\n") +
      job("cleanup", "    needs: gate\n    if: always()\n") +
      job("after-cleanup", "    needs: cleanup\n") +
      job("checks-cleanup", "    needs: cleanup\n    if: always() && needs.cleanup.result == 'success'\n") +
      job("reads-skip", "    needs: gate\n    if: always() && needs.gate.result == 'skipped'\n"),
  );
  expect(planned.cleanup?.status).toBe("always");
  // GitHub applies a skip to the whole chain below it unless a job's own condition continues.
  expect(planned["after-cleanup"]?.status).toBe("never");
  expect(planned["checks-cleanup"]).toMatchObject({
    status: "runtime",
    references: ["needs.cleanup.result"],
  });
  expect(planned["reads-skip"]?.status).toBe("always");
});

it("does not read a skipped ancestor as a failure", async () => {
  const planned = await conditions(
    job("gate", "    if: false\n") +
      job("rescue", "    needs: gate\n    if: failure()\n") +
      job("unknown-rescue", "    needs: [gate, other]\n    if: failure()\n") +
      job("other"),
  );
  expect(planned.rescue?.status).toBe("never");
  expect(planned["unknown-rescue"]).toMatchObject({ status: "runtime", depends: ["job-status"] });
});

it("decides a condition from its known operands when other operands are unknown", async () => {
  const planned = await conditions(
    job("build") +
      job(
        "off",
        "    needs: build\n    if: always() && vars.MODE == 'x' && github.ref == 'refs/heads/dev'\n",
      ) +
      job(
        "on",
        "    needs: build\n    if: always() && (vars.MODE == 'x' || github.ref == 'refs/heads/main')\n",
      ) +
      job(
        "guarded",
        "    needs: build\n    if: always() && fromJSON(vars.FLAGS).on && github.ref == 'refs/heads/dev'\n",
      ) +
      job(
        "cancel",
        "    needs: build\n    if: always() && !cancelled() && github.ref == 'refs/heads/main'\n",
      ),
  );
  expect(planned.off?.status).toBe("never");
  expect(planned.on?.status).toBe("always");
  // fromJSON can fail at run time before GitHub reaches the false operand.
  expect(planned.guarded).toMatchObject({ status: "runtime", references: ["vars.FLAGS"] });
  expect(planned.cancel?.status).toBe("always");
});

it("names each unresolved context path a condition or matrix may read", async () => {
  const report = await plan(
    job("selection", "    outputs:\n      profile: x\n") +
      job("helper") +
      job(
        "gated",
        "    needs: [selection, helper]\n    if: ${{ always() && needs.selection.result == 'success' && needs['helper'].result == 'success' && (needs.selection.outputs.profile == 'a' || NEEDS.Selection.Outputs.Profile == 'b') && vars['two words'] != '' && github.event.pull_request.draft == false && needs.selection.outputs[vars.KEY] == '' }}\n",
      ) +
      job(
        "fan",
        "    needs: selection\n    strategy:\n      matrix:\n        os: ${{ fromJSON(needs.selection.outputs.profile) }}\n",
      ),
  );
  const rows = report.workflows[0]?.jobs ?? [];
  const gated = rows.find((row) => row.id === "gated");
  const fan = rows.find((row) => row.id === "fan");
  expect(gated?.condition.references).toEqual([
    "needs.selection.result",
    "needs.helper.result",
    "needs.selection.outputs.profile",
    "vars['two words']",
    "github.event.pull_request.draft",
    "vars.KEY",
    "needs.selection.outputs[?]",
  ]);
  expect(gated?.condition.depends).toEqual(["github", "vars", "needs"]);
  expect(fan?.strategy).toEqual({
    status: "runtime",
    depends: ["needs"],
    references: ["needs.selection.outputs.profile"],
  });
  expect(renderPlan(report)).toContain(
    "  fan        runtime matrix  when selection succeeds\n    matrix waits on needs.selection.outputs.profile",
  );
});

it("bounds, redacts, and budgets the unresolved paths it reports", async () => {
  const twenty = Array.from({ length: 20 }, (_, index) => `vars.V${index} == 'x'`).join(" || ");
  const long = `vars['${"k".repeat(300)}'] == 'x'`;
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      `on: push\njobs:\n${job("many", `    if: \${{ ${twenty} }}\n`)}${job("long", `    if: \${{ ${long} || vars['password=hunter2-private'] == 'x' }}\n`)}`,
    ),
  );
  const intents = await Effect.runPromise(analyzeWorkflow(parsed, { open: ["vars"] }));
  const projector = Effect.runSync(makeProjector());
  const rows = [];
  for (const intent of intents)
    rows.push(await Effect.runPromise(projectJobIntent(projector, "ci.yml", intent, [])));
  expect(rows[0]?.condition.references).toEqual(Array.from({ length: 16 }, (_, index) => `vars.V${index}`));
  expect(rows[1]?.condition.references).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain("hunter2-private");
  expect(JSON.stringify(rows)).not.toContain("k".repeat(300));
  expect(projector.budget.truncated).toBe(true);
  const [first] = intents;
  if (first === undefined || first.condition.status !== "runtime")
    throw new Error("expected a runtime condition");
  const { condition } = first;
  const charged = async (references: readonly string[]) => {
    const fresh = Effect.runSync(makeProjector());
    const start = fresh.budget.remaining;
    await Effect.runPromise(
      projectJobIntent(fresh, "ci.yml", { ...first, condition: { ...condition, references } }, []),
    );
    return start - fresh.budget.remaining;
  };
  expect((await charged(condition.references)) - (await charged([]))).toBe(
    Array.from({ length: 16 }, (_, index) => `vars.V${index}`).join("").length,
  );
});
