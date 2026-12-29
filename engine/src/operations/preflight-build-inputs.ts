import { attributeEffectiveLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type LoadScopedLandofile,
  type ValidationIssue,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { inspectBuildInputs } from "../planner/build-inputs.ts";
import { artifactBuildTargets } from "../services/build-artifact-sharing.ts";

interface BuildInputTarget {
  readonly plan: AppPlan;
  readonly landofile?: LoadScopedLandofile;
}

/** What the builds of the selected services would fail on now. */
export const findBuildInputIssues = Effect.fnUntraced(function* (
  selected: AppPlan,
  { plan, landofile }: BuildInputTarget,
) {
  const issues: ValidationIssue[] = [];
  for (const { name, artifact } of Object.values(artifactBuildTargets(selected.services, plan.services))) {
    if (artifact?.kind !== "build") continue;
    const issue = yield* inspectBuildInputs({ ...artifact, name }).pipe(
      Effect.catchTag("PlanningInputUnavailableError", (error) => Effect.die(error)),
    );
    if (issue === undefined) continue;
    if (landofile === undefined) {
      issues.push(issue);
    } else {
      const {
        scopes: _scopes,
        severity: _severity,
        ...located
      } = attributeEffectiveLintIssue(landofile, issue);
      issues.push(located);
    }
  }
  return issues;
});

/** Refuse services that can't be built, without making observation or teardown depend on build inputs. */
export const requireBuildInputs = Effect.fnUntraced(function* (
  issues: readonly ValidationIssue[],
  { plan, landofile }: BuildInputTarget,
) {
  const first = issues[0];
  if (first === undefined) return;
  const location = first.source && "file" in first.source ? first.source.file : undefined;
  const path = formatValidationIssuePath(first.source?.path ?? first.path);
  return yield* new LandofileValidationError({
    message: `${first.message} Check ${path}${location === undefined ? "" : ` at ${location}${first.line === undefined ? "" : `:${first.line}`}`}.`,
    remediation: first.suggestion ?? "Fix the reported build inputs.",
    file: location ?? provenanceOf(landofile)?.landofilePath ?? plan.root,
    issues,
  });
});
