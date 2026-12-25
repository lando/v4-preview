import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  AppId,
  ServiceName,
  type SnapshotFilter,
  appIdentityKey,
  planDataId,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import type { SqlCommandDeps } from "./command-types.ts";
import { type SqlPlan, sqlPlanDataId } from "./views.ts";

type SnapshotSourceInput = {
  readonly plan: SqlPlan;
  readonly findAppliedSource?: SqlCommandDeps["findAppliedSource"];
  readonly store?: string;
  readonly ownerKey?: string;
  readonly repoGroupKey?: string;
  readonly service: string;
  readonly fromApp?: string;
  readonly sourceRoot?: AbsolutePath;
};

export const resolveSnapshotSource = (
  input: SnapshotSourceInput,
): Effect.Effect<SnapshotFilter, SqlRecoveryUnavailableError> => {
  if (input.fromApp !== undefined) {
    if (input.repoGroupKey === undefined) {
      return Effect.fail(
        new SqlRecoveryUnavailableError({
          message: `Cannot establish repository ownership for snapshot source ${input.fromApp}.`,
          service: input.service,
          reason: "The current app has no Git repository group identity.",
          remediation: "Select the exact source app root with --from-path.",
        }),
      );
    }
    const fromApp = input.fromApp;
    const repoGroupKey = input.repoGroupKey;
    return Effect.gen(function* () {
      const source =
        fromApp === input.plan.id || input.findAppliedSource === undefined
          ? undefined
          : yield* input.findAppliedSource({ id: fromApp }).pipe(
              mapFailures(
                (cause) =>
                  new SqlRecoveryUnavailableError({
                    message: `Cannot resolve snapshot source ${fromApp}.`,
                    service: input.service,
                    reason: cause.message,
                    remediation: cause.remediation,
                  }),
              ),
            );
      return {
        app:
          fromApp === input.plan.id
            ? sqlPlanDataId(input.plan)
            : source === undefined
              ? AppId.make(fromApp)
              : planDataId(source),
        service: ServiceName.make(input.service),
        repoGroupKey,
      };
    });
  }
  if (input.sourceRoot !== undefined) {
    return Effect.succeed({
      ownerKey: appIdentityKey("owner", input.sourceRoot),
      service: ServiceName.make(input.service),
    });
  }
  return Effect.succeed({
    app: sqlPlanDataId(input.plan),
    service: ServiceName.make(input.service),
    ...(input.store === undefined ? {} : { store: input.store }),
    ...(input.ownerKey === undefined ? {} : { ownerKey: input.ownerKey }),
  });
};
