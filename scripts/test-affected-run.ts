import type { AffectedGuideRunPlan } from "./guides/affected-guide-run.ts";
import { notExecutedReason } from "./guides/affected-guide-run.ts";
import { LIVE_TEST_ADMISSION_ENV, scrubLiveEnvironment } from "./test-live-environment.ts";
import { runUnitTestFiles, spawnWithSignals } from "./test-shards.ts";

export const unitTestEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { env: scrubbed } = scrubLiveEnvironment(env);
  return Object.fromEntries(
    Object.entries(scrubbed).filter(
      ([name]) => name !== "LANDO_TEST_USE_REAL_ROOTS" && name !== LIVE_TEST_ADMISSION_ENV,
    ),
  );
};

/**
 * A run that executes nothing must fail; a run that executed units or guide
 * variants succeeds and reports whatever did not run.
 */
export const affectedRunOutcome = (plan: AffectedGuideRunPlan, unitsRan: boolean): 0 | 1 =>
  unitsRan || plan.command !== undefined ? 0 : 1;

/** The lines a run with nothing executed prints before it exits nonzero. */
export const nothingExecutedReport = (plan: AffectedGuideRunPlan): readonly string[] => {
  const reason =
    plan.guides.length > 0 && plan.summary.variants === 0
      ? "the selected guides have no scenario variants"
      : notExecutedReason(plan.summary);
  return [
    `[test-affected] nothing was executed: ${reason}.`,
    ...(plan.e2eCommand === undefined
      ? []
      : [`[test-affected] ${plan.e2eCommand}`, ...plan.e2eHints.map((hint) => `[test-affected] ${hint}`)]),
  ];
};

/** Runs the selected unit files, then the guide pass, and reports what did not run. */
export const runAffectedChildren = async (input: {
  readonly root: string;
  readonly unitFiles: readonly string[];
  readonly plan: AffectedGuideRunPlan;
  readonly env: NodeJS.ProcessEnv;
}): Promise<number> => {
  let executed = false;
  if (input.unitFiles.length > 0) {
    executed = true;
    const unitCode = await runUnitTestFiles(input.unitFiles, {
      cwd: input.root,
      env: unitTestEnvironment(input.env),
    });
    if (unitCode !== 0) return unitCode;
  }
  if (input.plan.command !== undefined) {
    // The guide child keeps the caller's environment so dev:guides can allocate live roots.
    const guideCode = await spawnWithSignals(input.plan.command, input.plan.env, input.root);
    if (guideCode !== 0) return guideCode;
    executed = true;
  }
  if (affectedRunOutcome(input.plan, executed) !== 0) {
    for (const line of nothingExecutedReport(input.plan)) console.log(line);
    return 1;
  }
  if (input.plan.notRun !== undefined) {
    console.log(`[test-affected] ${input.plan.notRun}`);
    if (input.plan.e2eCommand !== undefined) {
      console.log(`[test-affected] ${input.plan.e2eCommand}`);
      for (const hint of input.plan.e2eHints) console.log(`[test-affected] ${hint}`);
    }
  }
  return 0;
};
