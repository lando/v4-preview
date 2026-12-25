import { type GuideLintDiagnostic, diagnostic } from "./lint-diagnostic.ts";
import type { GuideScenarioAst, GuideStepComponent, GuideStepNode } from "./model.ts";

const MESSAGE =
  '<Scenario layer="e2e"> must destroy without --keep-data in cleanup: the next run of this app name from a new root cannot adopt retained volumes.';

const cleanupDestroys = (
  steps: ReadonlyArray<GuideStepNode>,
): ReadonlyArray<{ readonly component: GuideStepComponent; readonly keepsData: boolean }> =>
  steps
    .filter((step) => step.components.some((component) => component.kind === "Cleanup"))
    .flatMap((step) =>
      step.components.flatMap((component) => {
        const argv = component.kind === "Run" || component.kind === "Verify" ? component.argv : undefined;
        if (argv?.[0] !== "lando" || (argv[1] !== "destroy" && argv[1] !== "app:destroy")) return [];
        return [{ component, keepsData: argv.includes("--keep-data") }];
      }),
    );

/**
 * Every e2e run starts the app from a fresh root on a shared provider. A cleanup `lando destroy
 * --keep-data` leaves volumes labeled with that root, so the next run of the same app name cannot
 * adopt them. Judge only the commands a cell actually executes: the
 * resolved steps already drop skipped blocks and unselected tabs, and a cell that is skipped
 * wholesale never runs. Cleanup steps are the teardown contract, so a destroy elsewhere in the
 * scenario does not remove the volumes of the destroy that runs in cleanup.
 */
export const lintE2eDestroyVolumes = (guide: GuideScenarioAst): ReadonlyArray<GuideLintDiagnostic> => {
  const e2eScenarios = new Set(
    guide.scenarios
      .filter((scenario) => (scenario.layer ?? guide.frontmatter.defaultLayer) === "e2e")
      .map((scenario) => scenario.id),
  );
  const diagnostics: GuideLintDiagnostic[] = [];
  const reported = new Set<number>();
  for (const { scenarioId, resolved } of guide.cells) {
    if (!e2eScenarios.has(scenarioId)) continue;
    if (resolved.variant?.skip !== undefined || resolved.skipOnly) continue;
    const destroys = cleanupDestroys(resolved.steps);
    if (destroys.some((destroy) => !destroy.keepsData)) continue;
    const [first] = destroys;
    if (first === undefined || reported.has(first.component.line)) continue;
    reported.add(first.component.line);
    diagnostics.push(
      diagnostic(
        guide.sourcePath,
        first.component.source ?? guide.root,
        "guide.scenario.e2e-destroy-volumes",
        MESSAGE,
      ),
    );
  }
  return diagnostics;
};
