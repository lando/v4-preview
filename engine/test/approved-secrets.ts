import type { ConfigLintResult } from "@lando/sdk/schema";
import { Effect, Layer } from "effect";
import { ProjectApprovals } from "../src/project-approval/authorize.ts";

/** The user has approved everything a project asks for. */
export const approvedProjectsLayer = Layer.succeed(ProjectApprovals, () => Effect.void);

/** What lint reports apart from the secret references that need approval, which have their own tests. */
export const besidesSecretApprovals = (result: ConfigLintResult): ConfigLintResult => ({
  ...result,
  violations: result.violations.filter(({ reason }) => reason !== "secret-reference"),
});
