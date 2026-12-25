import { AbsolutePath, normalizeAppSlug } from "@lando/sdk/schema";
import { LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { loadUserLandofile, userAppRef } from "../landofile/app-resolution.ts";
import { resolveAppliedLogsTarget, validateResolvedAppTarget } from "./applied-state-target.ts";

/**
 * The applied target at this app root. When providers disagree about the root, the app this
 * folder's Landofile names decides.
 */
const resolveAppliedTargetEvidence = resolveAppliedLogsTarget.pipe(
  Effect.map((evidence) => ({ ...evidence, landofile: undefined })),
  Effect.catchTag("AppResolveError", (error) => {
    if (error.reason !== "ambiguous") return Effect.fail(error);
    return Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const landofile = yield* loadUserLandofile(yield* LandofileService).pipe(
        Effect.catch(() => Effect.fail(error)),
      );
      const root = AbsolutePath.make(landofile.context.appRoot);
      const plan = yield* registry.resolveAppliedPlan(
        root,
        {
          kind: "user",
          id: normalizeAppSlug(landofile.document.name ?? "app", root),
        },
        "exact",
      );
      const target =
        plan === undefined
          ? undefined
          : yield* validateResolvedAppTarget({
              phase: "applied",
              plan,
              root: plan.root,
              app: userAppRef(plan),
              landofile,
            });
      return { target, root, exact: true, landofile };
    });
  }),
);

export const resolveAppliedTarget = resolveAppliedTargetEvidence.pipe(Effect.map(({ target }) => target));

export const resolveInfoTarget = resolveAppliedTargetEvidence.pipe(
  Effect.catchIf(
    (error) =>
      error instanceof AppliedStateVersionError ||
      (error instanceof ProviderUnavailableError && error.operation === "applied-state.read"),
    () => Effect.succeed(undefined),
  ),
);

import { AppliedStateVersionError, ProviderUnavailableError } from "@lando/sdk/errors";
