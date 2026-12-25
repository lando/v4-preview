import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import {
  matchesServiceContainer,
  observeBoundContainerVolume,
  observeWithinLimit,
} from "@lando/container-runtime/quiet-volume";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ServiceRestorePointError } from "@lando/sdk/errors";
import { isIdleRunStatus } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect } from "effect";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import { movedDataNotice, requireNoMigrationHelper } from "./data-migration.ts";
import { judgeDataVersion } from "./data-version-judgment.ts";
import { type ContainerDataUpgrade, mountShadowsRecords } from "./data-version-types.ts";
import { databaseVolumeMount } from "./database-convergence/target.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import {
  type CaptureContext,
  STORAGE_RETRY,
  acquireCaptureHelper,
  captureError,
  decideCapture,
  lockedBinding,
  quietVolumeError,
} from "./upgrade-snapshot-write.ts";
import { UpgradeTeardown } from "./upgrade-teardown-boundary.ts";

export const decideContainerCapture = Effect.fn("AppActivation.decideContainerCapture")(function* (
  context: CaptureContext,
  upgrade: ContainerDataUpgrade,
) {
  const { plan, provider, mover, undos, handles, discarded } = context;
  const { appliedPlan, service, target: destination, label, from, to } = upgrade;
  const app = plan.name;
  const fail = (failure: Parameters<typeof captureError>[2]) => captureError(app, upgrade, failure);
  const rollbackError = (message: string, remediation: string, cause: unknown) =>
    new ServiceRestorePointError({
      app,
      service,
      dataVersion: { label, from, to },
      message,
      remediation,
      cause,
    });
  const target = { app: appliedPlan.id, service, plan: appliedPlan };
  const applied = appliedPlan.services[service];
  const desired = plan.services[service];
  const family = applied?.connection?.family;
  const mount = applied === undefined ? undefined : databaseVolumeMount(appliedPlan, applied);
  const store = appliedPlan.stores.find(({ name }) => name === upgrade.store);
  const locked = yield* coordinatedVolume(appliedPlan, upgrade.store);
  if (
    family === undefined ||
    desired?.dataVersion === undefined ||
    mount?.target !== destination ||
    mount.store !== upgrade.store ||
    store === undefined ||
    locked?.identity === undefined
  )
    return yield* fail({
      problem: "the provider could not prove the coordinated database storage.",
      retry: STORAGE_RETRY,
    });
  const inspect = observeWithinLimit(provider.inspect(target), {
    providerId: provider.id,
    what: "the database container",
  }).pipe(
    mapFailures((cause) =>
      fail({
        reason: "container-unobserved",
        problem: "the applied database container could not be observed.",
        cause,
      }),
    ),
  );
  const runtime = yield* inspect;
  const { containerId, imageIdentity } = runtime;
  // A lifecycle state the user can end. Neither can be stopped and resumed around a copy.
  if (
    (runtime.status === "restarting" || runtime.status === "paused") &&
    matchesServiceContainer(appliedPlan, provider.id, service, runtime)
  )
    return yield* fail({
      reason: "container-not-ready",
      problem: `its container is ${runtime.status}.`,
      retry: `${
        runtime.status === "paused"
          ? "Unpause it with your container runtime"
          : // A selected stop only knows the app's current name.
            `Run \`lando stop${appliedPlan.id === plan.id ? ` --service ${service}` : ""}\``
      }, then retry`,
    });
  if (
    containerId === undefined ||
    imageIdentity === undefined ||
    !matchesServiceContainer(appliedPlan, provider.id, service, runtime) ||
    (runtime.status !== "running" && !isIdleRunStatus(runtime.status))
  )
    return yield* fail({
      reason: "container-not-ready",
      problem: "the applied database container, image, or run state could not be proven.",
    });
  const identity = { containerId, imageIdentity };
  if (
    runtime.mounts?.status === "present" &&
    mountShadowsRecords(
      runtime.mounts.mounts,
      mount,
      desired.dataVersion.series?.records.map(({ path }) => path) ?? [],
    )
  )
    return yield* fail({ problem: "a nested mount hides a database version record.", retry: STORAGE_RETRY });
  // Prove the mount before stopping anything; the quiet proof below repeats it once stopped.
  const expected = yield* lockedBinding(app, upgrade, locked);
  const bound = yield* observeBoundContainerVolume({
    provider,
    plan: appliedPlan,
    service,
    containerId,
    target: destination,
    expected,
  });
  if (bound.kind !== "matched") return yield* quietVolumeError(app, upgrade, bound);
  yield* acquireCaptureHelper(context, upgrade);

  const { suspend, resume } = provider;
  const { dataVersion } = desired;
  const wasRunning = runtime.status === "running";
  let onDisk: DataVersionRead | undefined;
  /** Says so when the data on disk is provably newer than what the original server opened. */
  const unopenable = () => {
    const opened = applied?.dataVersion?.series?.image ?? from;
    if (onDisk === undefined || dataVersion.series === undefined) return undefined;
    const verdict = judgeDataVersion({
      read: onDisk,
      evidence: "record",
      appliedSeries: undefined,
      series: { ...dataVersion.series, image: opened },
    });
    return verdict.kind === "refuse" && verdict.finding.direction === "downgrade"
      ? `Left ${service} stopped: its previous version ${label} ${opened} cannot open the ${label} ${verdict.finding.dataVersion} data now on disk. Fix the reported error, then run \`lando start\`.`
      : undefined;
  };
  undos.push(
    Effect.gen(function* () {
      const handle = handles.get(service);
      const kept = (reason: string) =>
        handle === undefined ? undefined : `Kept restore point ${handle.id} for ${service}: ${reason}.`;
      const phase = context.phases.get(service);
      if (phase !== undefined) return movedDataNotice(upgrade, phase, handle?.id);
      const teardown = yield* UpgradeTeardown;
      if (teardown?.has(appliedPlan.id)) return kept("teardown of the original runtime has begun");
      const current = yield* inspect;
      if (
        !matchesServiceContainer(appliedPlan, provider.id, service, current, identity) ||
        (current.status !== "running" && !isIdleRunStatus(current.status))
      )
        return kept("the original database could not be confirmed unchanged");
      if (wasRunning && current.status !== "running" && resume !== undefined) {
        const left = unopenable();
        if (left !== undefined)
          return [left, kept("the original database was not resumed")].filter(Boolean).join(" ");
        // A helper that outlived its removal may still run the old server on this volume.
        if (upgrade.migration !== undefined)
          yield* requireNoMigrationHelper(provider, appliedPlan, service, upgrade.store).pipe(
            mapFailures((cause) =>
              rollbackError(
                `The original database ${service} was not resumed. ${cause.message}`,
                causeRemediation(cause) ?? "Run `lando start` once the helper has ended.",
                cause,
              ),
            ),
          );
        yield* resume(target, identity).pipe(
          mapFailures((cause) =>
            rollbackError(
              `The original database ${service} could not resume${handle === undefined ? "" : `; kept restore point ${handle.id}`}.`,
              "Check the provider error and restore the previous database configuration before starting the original service.",
              cause,
            ),
          ),
        );
      }
      if (handle === undefined || mover === undefined) return undefined;
      const { id } = handle;
      yield* mover.removeSnapshot(handle).pipe(
        Effect.provideService(RuntimeProvider, provider),
        mapFailures((cause) =>
          rollbackError(
            `Unused restore point ${id} for ${service} could not be removed.`,
            "Fix the reported snapshot removal error before pruning unused recovery points with `lando db:snapshots:prune --recovery`.",
            cause,
          ),
        ),
      );
      discarded.add(id);
      return `Removed unused restore point ${id} for ${service}: the original database was not replaced.`;
    }),
  );
  if (wasRunning) {
    if (suspend === undefined || resume === undefined)
      return yield* fail({
        reason: "container-not-ready",
        problem: "the provider cannot safely stop and resume this exact container.",
      });
    yield* markStartMutation(plan).pipe(
      Effect.andThen(
        suspend(target, identity).pipe(
          mapFailures(() =>
            fail({ reason: "container-not-ready", problem: "the database could not be stopped." }),
          ),
        ),
      ),
      Effect.uninterruptible,
    );
  }
  return yield* decideCapture(context, {
    upgrade,
    volumePlan: appliedPlan,
    service: { ...desired, dataVersion },
    mount,
    store,
    expected,
    occupant: { kind: "stopped-container", ...identity, target: destination },
    metadata: { family, imageIdentity },
    onRead: (read) => {
      onDisk = read;
    },
  });
});
