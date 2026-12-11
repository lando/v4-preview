import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppLockTimeoutError, AppPlacementError, GlobalAppError } from "@lando/sdk/errors";
import {
  GlobalAppService,
  type PathsService,
  RuntimeProviderRegistry,
  type StateStore,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, type Scope } from "effect";

import { withAppMutationLock } from "../operations/app-mutation-lock.ts";
import {
  ensureAppPlacementState,
  requireOwningEngine,
  resolveAppPlacement,
} from "../providers/app-placement.ts";
import { hostProviderSelection } from "../providers/host-provider.ts";

export type GlobalMutationServices = GlobalAppService | PathsService | StateStore | PrivateFileAccessService;

const globalPlacementInput = Effect.gen(function* () {
  const selection = yield* hostProviderSelection;
  const globalApp = yield* GlobalAppService;
  const app = { kind: "global" as const, id: "global", root: (yield* globalApp.paths).root };
  return { selection, app };
});

export const resolveGlobalPlacement = Effect.fn("GlobalApp.resolvePlacement")(function* () {
  const { selection, app } = yield* globalPlacementInput;
  return { ...(yield* resolveAppPlacement(app, selection.providerId, undefined, true)), selection };
});

const globalCreatePlacement = Effect.fn("GlobalApp.createPlacement")(
  function* () {
    const { selection, app } = yield* globalPlacementInput;
    return yield* ensureAppPlacementState(app, selection.providerId).pipe(
      mapFailures((error) =>
        error instanceof AppPlacementError && selection.source === "env"
          ? new AppPlacementError({
              app: error.app,
              message: error.message,
              desiredProviderId: error.desiredProviderId,
              realizedProviderId: error.realizedProviderId,
              remediation: `${error.remediation} Unset \`LANDO_PROVIDER\` before keeping the old provider.`,
            })
          : error,
      ),
    );
  },
  mapFailures((cause) =>
    cause instanceof AppPlacementError
      ? cause
      : new GlobalAppError({
          message: "Unable to resolve global app placement.",
          operation: "placement",
          remediation:
            causeRemediation(cause) ?? "Run `lando setup` to install a runtime provider, then retry.",
          cause,
        }),
  ),
);

export const globalCreateProviderId = () =>
  globalCreatePlacement().pipe(Effect.map(({ desired }) => desired));

export const selectGlobalCreateProvider = Effect.fn("GlobalApp.selectCreateProvider")(function* () {
  const { desired: providerId, plan } = yield* globalCreatePlacement();
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(providerId);
  yield* requireOwningEngine(provider, "global", [plan]);
  return { providerId, provider };
});

export const globalObserveProviderId = resolveGlobalPlacement().pipe(
  Effect.map(({ desired, realized }) => realized ?? desired),
);

/** Serialize mutating global-app operations under one advisory lock on the global root. */
export const withGlobalMutation = Effect.fnUntraced(function* <A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | GlobalAppError, Exclude<R, Scope.Scope> | GlobalMutationServices> {
  const globalApp = yield* GlobalAppService;
  const paths = yield* globalApp.paths;
  // Capturing the full body exit preserves typed failure roles and defects outside lock error mapping.
  const outcome = yield* withAppMutationLock(
    { id: "global", root: paths.root },
    Effect.exit(Effect.scoped(body)),
  ).pipe(
    mapFailures(
      (cause) =>
        new GlobalAppError({
          operation: "coordination",
          message:
            cause instanceof AppLockTimeoutError
              ? "Another command is changing the global app."
              : "Unable to coordinate changes to the global app.",
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return yield* outcome;
});
