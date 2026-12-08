import { interruptOnAbort } from "@lando/container-runtime/healthcheck-attempt";
import type { ResetStorageOptions, StorageResetAppResult } from "@lando/sdk/app";
import { Effect, Ref } from "effect";
import { type ResolvedAppTarget, resolveDesiredAppTarget } from "../landofile/app-resolution.ts";
import { withStorageResetActivation } from "./app-activation.ts";
import type { StartManagedScope } from "./start-file-sync.ts";
import { launchAdmittedSelectedStart } from "./start-selected.ts";
import { type ReviewedStorageReset, decodeStorageResetRequest } from "./storage-reset-approval.ts";
import {
  emptyStorageResetLedger,
  storageResetOutcome,
  withStorageResetLedger,
} from "./storage-reset-ledger.ts";
import { publishPlacementVolumeTransitionNotices } from "./volume-transition-notice.ts";

export type { ResetStorageOptions, StorageResetAppResult } from "@lando/sdk/app";
export { previewSelectedStorageReset as previewAppStorageReset } from "./storage-reset-approval.ts";

export const resetAppStorage = Effect.fn("AppOperation.storage.reset")(function* (
  options: ResetStorageOptions,
  target?: ResolvedAppTarget,
  managed?: StartManagedScope,
  execution: { readonly beforeStart?: Effect.Effect<void>; readonly reviewed?: ReviewedStorageReset } = {},
) {
  const { services, signal, ...request } = options;
  const ledger = yield* Ref.make(emptyStorageResetLedger);
  const reset = Effect.gen(function* () {
    const reviewed = execution.reviewed;
    const initialTarget = reviewed?.target ?? target ?? (yield* resolveDesiredAppTarget("live"));
    const resetRequest = yield* decodeStorageResetRequest(initialTarget.plan, request);
    return yield* withStorageResetActivation(
      {
        operation: "start",
        target: initialTarget,
        services,
        signal,
        managed,
        resetStorage: resetRequest,
        ...(reviewed === undefined ? {} : { reviewed }),
      },
      Effect.fnUntraced(function* (admitted) {
        yield* (execution.beforeStart ?? Effect.void).pipe(Effect.uninterruptible);
        const { selection } = admitted.storageReset;
        yield* publishPlacementVolumeTransitionNotices(
          admitted.placement,
          admitted.selectedPlan,
          new Set(selection.reset.map(({ store }) => store.name)),
        );
        const result = yield* launchAdmittedSelectedStart(
          admitted,
          signal === undefined ? undefined : { signal },
          managed,
          admitted.preparedTargets === undefined ? {} : { preparedTargets: admitted.preparedTargets },
        );
        const dataVersionChanges = admitted.dataVersionChanges();
        return {
          ...result,
          ...(dataVersionChanges === undefined ? {} : { dataVersionChanges }),
          storage: storageResetOutcome(selection, yield* Ref.get(ledger)),
        } satisfies StorageResetAppResult;
      }),
    );
  });
  return yield* withStorageResetLedger(ledger, interruptOnAbort(reset, signal));
});

export type StorageResetAppError = Effect.Error<ReturnType<typeof resetAppStorage>>;
