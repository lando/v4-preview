import { dirname } from "node:path";
import {
  type LoadUnavailableSite,
  attributeEffectiveLintIssue,
  overlapsUnavailable,
} from "@lando/landofile/lint";
import { pathsOverlap } from "@lando/landofile/validation";
import type { ConfigLintViolation, LoadScopedLandofile, ValidationIssuePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { inspectBuildInputs } from "../planner/build-inputs.ts";
import { composeBuildToArtifact, isComposeBuild } from "../services/compose-build-artifact.ts";
import { EVENTS_BEFORE_FIRST_BUILD, STEP_CAN_WRITE_IT } from "./event-step-availability.ts";

export const lintBuildInputs = Effect.fnUntraced(function* (
  compiled: Pick<LoadScopedLandofile, "document" | "pendingSites" | "provenance">,
  file: string,
  unavailable: readonly LoadUnavailableSite[],
) {
  const checks = (path: ValidationIssuePath) =>
    !overlapsUnavailable(path, unavailable) &&
    !compiled.pendingSites.some((site) => pathsOverlap(site.path, path));
  const { events, services = {} } = compiled.document;
  const written = EVENTS_BEFORE_FIRST_BUILD.some((event) => (events?.[event]?.length ?? 0) > 0);
  const findings: ConfigLintViolation[] = [];
  for (const [name, { build }] of Object.entries(services)) {
    if (build === undefined || !isComposeBuild(build)) continue;
    const issue = yield* inspectBuildInputs(
      { ...composeBuildToArtifact(build, dirname(file)), name },
      checks,
    ).pipe(
      // Candidate lint records the narrowed read as skipped, not a finding.
      Effect.catchTag("PlanningInputUnavailableError", () => Effect.succeed(undefined)),
    );
    if (issue === undefined) continue;
    findings.push(
      attributeEffectiveLintIssue(
        compiled,
        written ? { ...issue, severity: "warning", message: `${issue.message} ${STEP_CAN_WRITE_IT}` } : issue,
      ),
    );
  }
  return findings;
});
