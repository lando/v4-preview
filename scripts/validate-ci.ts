import * as Schema from "effect/Schema";
import { PROFILES, resultFailures } from "./ci-selection.ts";

if (import.meta.main) {
  const env = Schema.decodeUnknownSync(
    Schema.Struct({
      CI_PROFILE: Schema.Literals(PROFILES),
      CI_BROAD: Schema.Literals(["true", "false"]),
      CI_MERGE_QUEUE: Schema.Literals(["true", "false"]),
      CI_ARM64_PLANNING_CHANGES: Schema.Literals(["true", "false"]),
      CI_WINDOWS_APP_CHANGES: Schema.Literals(["true", "false"]),
      CI_NEEDS: Schema.String,
    }),
  )(process.env);
  const needs = Schema.decodeUnknownSync(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        // GitHub can return undocumented results such as "abandoned".
        result: Schema.String,
      }),
    ),
  )(JSON.parse(env.CI_NEEDS));
  const failures = resultFailures(
    {
      profile: env.CI_PROFILE,
      broad: env.CI_BROAD === "true",
      mergeQueue: env.CI_MERGE_QUEUE === "true",
      arm64PlanningChanges: env.CI_ARM64_PLANNING_CHANGES === "true",
      windowsAppChanges: env.CI_WINDOWS_APP_CHANGES === "true",
      reason: "gate",
    },
    needs,
  );
  for (const failure of failures) console.error(failure);
  process.exitCode = failures.length > 0 ? 1 : 0;
}
