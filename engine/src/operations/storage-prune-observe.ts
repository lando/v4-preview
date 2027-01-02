import { FileSyncStopError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { observeRuntime, prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { readJournal } from "./accelerated-start-journal.ts";
import { recordedStartCommand } from "./accelerated-start-record.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { resolveStorageOwner, unusedAppVolumes } from "./storage-list.ts";

/** `observe` never launches a runtime; `prepare` uses teardown preparation on the proven owner. */
type Readiness = "observe" | "prepare";

const inventoryUnavailable = (providerId: string, readiness: Readiness) =>
  new ProviderUnavailableError({
    providerId,
    operation: "getStatus",
    message: "Lando can't read a complete volume inventory because the app's runtime is not running.",
    remediation:
      readiness === "prepare"
        ? "Start the app's runtime, for example with `lando start`, then retry storage:prune."
        : "Lando starts a stopped runtime for storage:prune only when it can ask you first. Start the app's runtime with `lando start` and review its volumes with `lando storage:list`, then rerun storage:prune where Lando can show a prompt, or pass `--yes`.",
  });

/**
 * Resolves the owning provider from applied placement, refusing unsafe evidence, and makes its
 * live inventory readable. Preparation applies only to an owner proven by an applied plan.
 */
export const observePruneTarget = Effect.fn("StoragePrune.observeTarget")(function* (
  desired: ResolvedAppTarget,
  readiness: Readiness,
) {
  const { app, plan } = yield* reconcileAppDataIdentity(desired, {
    capabilities: "available",
    purpose: "existing",
    readOnly: true,
  });
  const { pending } = yield* readJournal(app);
  if (pending !== null && pending.phase !== "completed")
    return yield* new FileSyncStopError({
      engineId: pending.engineId,
      sessionRef: pending.appId,
      message: "An unfinished accelerated start prevents pruning this app's storage.",
      remediation: `Run \`${recordedStartCommand(pending)}\` to finish the start, then retry storage:prune.`,
    });
  const owned = yield* resolveStorageOwner({ app, plan });
  const { provider } = owned;
  if (readiness === "prepare" && owned.applied) yield* prepareTeardownOwners([provider]);
  else {
    const runtime = yield* observeRuntime(provider);
    switch (runtime.kind) {
      case "running":
        break;
      case "unavailable":
        return yield* runtime.error ?? inventoryUnavailable(provider.id, readiness);
      case "idle":
        return yield* inventoryUnavailable(provider.id, readiness);
      default:
        return runtime satisfies never;
    }
  }
  yield* requireOwningEngine(provider, app.kind, owned.records);
  return { ...owned, rows: yield* unusedAppVolumes(owned) };
});
