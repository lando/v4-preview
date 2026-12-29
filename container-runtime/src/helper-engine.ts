import { redactProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import type { ProviderError } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import { confirmPublicationEngine, snapshotRestoreEngine } from "./snapshot-engine.ts";
import { snapshotObservationGuard } from "./snapshot-images.ts";

// A helper can spend seconds in the sweep, owner lookup or attach handshake.
// Its finalizer and create compensation must use the same live check as its start.
const SnapshotHelperEngine = Context.Reference<Effect.Effect<void, ProviderError>>(
  "@lando/container-runtime/SnapshotHelperEngine",
  { defaultValue: () => confirmPublicationEngine },
);
export const confirmHelperEngine = Effect.flatten(SnapshotHelperEngine);

export const helperEngineGuards = (options: ProviderDataPlaneOptions) => {
  const redact = mapFailures((error: ProviderError) => redactProviderError(error, options.redactor));
  const onHelperEngine = (confirm: Effect.Effect<void, ProviderError>) =>
    Effect.provideService(SnapshotHelperEngine, confirm.pipe(redact));

  // A publication callback can resolve a different client than the one staging
  // the snapshot. Even a label-only observation can supply the journal generation.
  const onObservationEngine =
    (store: string | undefined) =>
    <A>(observe: Effect.Effect<A, ProviderError>) =>
      Effect.gen(function* () {
        if (store === undefined) return yield* observe;
        const guard = yield* snapshotObservationGuard({ ...options, store }).pipe(redact);
        if (!guard) return yield* observe;
        const confirm = (yield* snapshotRestoreEngine) ? guard.pipe(redact) : Effect.void;
        yield* confirm;
        const result = yield* observe.pipe(onHelperEngine(guard));
        yield* confirm;
        return result;
      });
  return { onHelperEngine, onObservationEngine };
};
