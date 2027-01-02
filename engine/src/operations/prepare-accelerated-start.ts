import { activePodmanStorageIdentity } from "@lando/container-runtime/provider-assembly";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { FileSyncStartError } from "@lando/sdk/errors";
import type { AppPlanBase, AppRef, PreparedFileSyncTarget, ServiceName } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect } from "effect";
import { beginOrResumeAcceleratedStart } from "./accelerated-start-journal.ts";
import { matchesRecordedTargets, recordedStartCommand } from "./accelerated-start-record.ts";
import { acquirePlannedFileSyncEngine, requireFileSyncProvider } from "./file-sync-acquire.ts";
import { fileSyncBundle } from "./file-sync-bundle.ts";
import { verifyPreparedFileSyncTargets } from "./prepared-file-sync-targets.ts";
import { type StartManagedScope, startFileSyncSessions } from "./start-file-sync.ts";

export const prepareAcceleratedStart = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  execution: {
    readonly app: AppRef;
    readonly events: ProgressEmitter;
    readonly managed: StartManagedScope | undefined;
    readonly preparedTargets?: readonly PreparedFileSyncTarget[];
    readonly services?: readonly ServiceName[];
  },
) {
  const bundle = yield* fileSyncBundle(plan);
  if (bundle.kind === "ordinary") return { pendingStart: undefined };
  yield* requireFileSyncProvider(bundle, provider);
  const prepare = provider.prepareFileSyncTargets;
  const engineId = bundle.id;
  if (prepare === undefined)
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId,
        message: "The selected provider cannot prepare accelerated targets.",
        remediation: "Restore the recorded provider or use ordinary bind mounts for a new app.",
      }),
    );
  if (
    (provider.readEngineIdentity !== undefined || isPodmanStorageIdentity(provider.engineIdentity)) &&
    (yield* activePodmanStorageIdentity(provider.id)) === undefined
  )
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId,
        message: "Accelerated start requires a verified Podman storage binding.",
        remediation: "Restore verifiable access to the original storage and retry.",
      }),
    );
  const pendingStart = yield* beginOrResumeAcceleratedStart(plan, execution.app, execution.services);
  const prepared =
    execution.preparedTargets === undefined ? yield* prepare(plan) : { targets: execution.preparedTargets };
  yield* verifyPreparedFileSyncTargets(plan, prepared.targets);
  if (!matchesRecordedTargets(pendingStart.record, prepared.targets))
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId,
        message: "Prepared volume names differ from the journal.",
        remediation:
          "Restore the recorded sync target volumes and provider settings, then run `lando start`. Sessions have been left untouched.",
      }),
    );
  const selected = yield* acquirePlannedFileSyncEngine(plan);
  const bind = selected.bindPreparedTargets;
  const bound = bind === undefined ? undefined : yield* bind(plan, prepared.targets);
  if (
    bound !== undefined &&
    (bound.boundApp.kind !== execution.app.kind ||
      bound.boundApp.id !== execution.app.id ||
      bound.boundApp.root !== (plan.identity?.appRoot ?? plan.root))
  )
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId,
        message: "The file-sync engine returned a binding for another app.",
        remediation: "Fix the engine's app binding before retrying accelerated startup.",
      }),
    );
  yield* startFileSyncSessions(
    plan,
    execution.events,
    execution.managed,
    bound,
    pendingStart.resumedFrom === "apply-intent" ? recordedStartCommand(pendingStart.record) : undefined,
  );
  return { pendingStart };
});
