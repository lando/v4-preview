import { mapFailures } from "@lando/sdk/command-result";
import { FileSyncStopError } from "@lando/sdk/errors";
import {
  AppId,
  type AppRef,
  type OwnedResourcesCleanupResult,
  ProviderId,
  type VolumeRemovalCounts,
  noVolumesRemoved,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { removeExactVolumes, volumeInUseFailure } from "../lifecycle/volume-removal.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import { acceleratedStartStopError } from "./accelerated-start-disposal.ts";
import { openJournal, readPendingAcceleratedStart } from "./accelerated-start-journal.ts";
import { type PendingStart, digest, pendingStartTransitions } from "./accelerated-start-record.ts";
import { acquireFileSyncEngine } from "./file-sync-acquire.ts";
import {
  retainsIdleFileSyncHistory,
  usesFileSyncStorageMarker,
  verifyFileSyncStorage,
  withFileSyncStorage,
} from "./file-sync-storage.ts";

export const prepareMissingRootStartDisposal = Effect.fn("AppOperation.prepareMissingRootStartDisposal")(
  function* (
    app: AppRef,
    record: PendingStart,
    /** `removable` deletes the targets where Lando can, and otherwise keeps them and returns their journal as `kept`. */
    options:
      | { readonly volumes: boolean | "removable"; readonly idleStop?: never }
      | { readonly volumes: false; readonly idleStop: "observed" | "check" },
  ) {
    const failure = (message: string) =>
      new FileSyncStopError({
        engineId: record.engineId,
        sessionRef: record.appId,
        message,
        remediation: `Restore access to the recorded provider ${record.providerId} and file-sync engine ${record.engineId}, then run the same command again with the same options. Keep journal attempt ${record.attemptId} until its file-sync copies are removed.`,
      });
    const recordedApp: AppRef = { kind: "user", id: AppId.make(record.appId), root: app.root };
    const selected = yield* TeardownProvider;
    if (selected !== undefined && selected !== record.providerId)
      return yield* Effect.fail(
        failure("The selected provider differs from the journal's recorded provider."),
      );
    const checked = yield* readPendingAcceleratedStart(recordedApp).pipe(
      mapFailures((cause) => acceleratedStartStopError(recordedApp, cause)),
    );
    if (checked === null || digest(checked) !== digest(record) || record.appRoot !== app.root)
      return yield* Effect.fail(failure("The missing-root journal identity changed."));
    const registry = yield* RuntimeProviderRegistry;
    const provider = yield* registry.select(ProviderId.make(record.providerId));
    if (provider.id !== record.providerId)
      return yield* Effect.fail(failure("The recorded provider does not match."));
    const stopWithMarker =
      options.idleStop !== undefined && usesFileSyncStorageMarker(provider, record.engineIdentity);
    const status = stopWithMarker && options.idleStop === "check" ? yield* provider.getStatus : undefined;
    const idleMarkerStorage = stopWithMarker && (options.idleStop === "observed" || status?.state === "idle");
    const verifyStorage = verifyFileSyncStorage(provider, { ...record, source: "journal" });
    const observedStorage = idleMarkerStorage ? undefined : yield* verifyStorage;
    const prepared = record.targets.length > 0 && provider.capabilities.fileSyncTargets === "prepared-volume";
    const undeletable =
      prepared &&
      (provider.prepareRecordedFileSyncDisposal === undefined ||
        (options.volumes === "removable" &&
          provider.inspectRecordedFileSyncDisposal !== undefined &&
          !(yield* withFileSyncStorage(
            observedStorage,
            provider.inspectRecordedFileSyncDisposal(recordedApp, record.targets, false),
          )).supported));
    if (options.volumes === true && undeletable)
      return yield* Effect.fail(
        new FileSyncStopError({
          engineId: record.engineId,
          sessionRef: record.appId,
          message: `Lando cannot remove this provider's file-sync copies of a deleted app yet (${record.providerId}). The copies are kept.`,
          remediation:
            "To keep the file-sync copies and their ownership journal, retry `lando destroy --root` with --keep-data instead of --volumes or --purge, or retry `lando apps:gc --prune` without --volumes and --purge.",
        }),
      );
    const engine = yield* acquireFileSyncEngine(record.engineId).pipe(
      mapFailures((cause) => acceleratedStartStopError(recordedApp, cause)),
    );
    if (engine.id !== record.engineId || !(yield* engine.isAvailable))
      return yield* Effect.fail(failure("The recorded file-sync engine is unavailable."));
    const sessions =
      idleMarkerStorage && retainsIdleFileSyncHistory(engine)
        ? []
        : yield* withFileSyncStorage(observedStorage, engine.listSessions({ app: recordedApp }));
    for (const session of sessions) {
      if (
        session.app.kind !== "user" ||
        session.app.id !== recordedApp.id ||
        session.app.root !== app.root ||
        !record.sessions.some(
          (entry) =>
            entry.name === `${session.service}/${session.mountKey}` &&
            entry.specDigest === digest(session.spec),
        )
      )
        return yield* Effect.fail(
          failure("An engine-listed session does not match the recorded app and session identity."),
        );
    }
    const storage = idleMarkerStorage && sessions.length > 0 ? yield* verifyStorage : observedStorage;
    const removesTargets = options.volumes !== false && !undeletable;
    if (removesTargets && prepared) {
      // The journal records one target per planned session, including sessions that never started.
      const names = record.targets.map(({ service, mountKey }) => `${service}/${mountKey}`);
      if (
        new Set(names).size !== names.length ||
        new Set(record.targets.map(({ volumeName }) => volumeName)).size !== names.length ||
        names.length !== record.sessions.length ||
        record.sessions.some(({ name }, index) => name !== names[index])
      )
        return yield* Effect.fail(failure("The journal's sync targets do not uniquely match its sessions."));
    }
    const disposePrepared =
      removesTargets && prepared && provider.prepareRecordedFileSyncDisposal !== undefined
        ? yield* withFileSyncStorage(
            storage,
            provider.prepareRecordedFileSyncDisposal({
              app: recordedApp,
              targets: record.targets.map(({ service, mountKey, volumeName }) => ({
                service,
                mountKey,
                volumeName,
              })),
            }),
          )
        : undefined;
    // A stop while the folder existed may already have flushed and paused this
    // app. Direct session termination is then forbidden. Resume its app disposal
    // without ever trying to flush into the missing folder.
    const lifecycle = prepared && !idleMarkerStorage ? engine.appLifecycle : undefined;
    const phase =
      lifecycle === undefined
        ? undefined
        : yield* withFileSyncStorage(storage, lifecycle.disposalPhase(recordedApp));
    const disposing = phase === "drained" || phase === "disposing";
    // Keep paused sessions restartable with the retained copies and journal.
    const terminate =
      disposing && lifecycle !== undefined
        ? removesTargets
          ? withFileSyncStorage(storage, lifecycle.dispose(recordedApp))
          : Effect.void
        : Effect.forEach(
            sessions,
            (session) =>
              withFileSyncStorage(
                storage,
                Effect.suspend(() => engine.terminateSession(session.ref)),
              ),
            { discard: true },
          );
    const genericTargets = removesTargets && !prepared ? record.targets : [];
    const volumes =
      genericTargets.length > 0 ? yield* provider.listVolumes({ app: AppId.make(record.appId) }) : [];
    const targets = genericTargets.map((target) => ({
      target,
      volume: volumes.find((volume) => volume.identity?.nativeName === target.volumeName),
    }));
    for (const { target, volume } of targets) {
      if (volume === undefined) {
        const located = yield* provider.locateVolume({
          app: AppId.make(record.appId),
          store: target.volumeName,
        });
        if (located.nativeName === target.volumeName && located.presence === "absent") continue;
        return yield* Effect.fail(
          failure(`The absence of file-sync target ${target.volumeName} cannot be verified.`),
        );
      }
      if (
        volume.identity?.ownerRoot !== app.root ||
        volume.ref.app !== recordedApp.id ||
        volume.labels?.["dev.lando.provider"] !== record.providerId ||
        volume.labels?.["dev.lando.sync.service"] !== target.service ||
        volume.labels?.["dev.lando.sync.mount-key"] !== target.mountKey
      )
        return yield* Effect.fail(
          failure(`The ownership labels of file-sync target ${target.volumeName} cannot be verified.`),
        );
    }
    const bucket = yield* openJournal(recordedApp).pipe(
      mapFailures((cause) => acceleratedStartStopError(recordedApp, cause)),
    );
    return {
      app: recordedApp,
      idleMarkerStorage,
      checkStorage: storage?.check ?? Effect.void,
      kept: options.volumes === "removable" && undeletable ? record : undefined,
      terminate,
      removeTargets: removesTargets
        ? withFileSyncStorage(
            storage,
            Effect.gen(function* () {
              if (disposePrepared !== undefined) {
                const data = yield* disposePrepared;
                if (disposing && lifecycle !== undefined)
                  yield* withFileSyncStorage(storage, lifecycle.completeDisposal(recordedApp));
                // Keep the journal available for retry until the engine settles.
                const forgetDisposal = lifecycle?.forgetDisposal;
                if (forgetDisposal !== undefined && (disposing || phase === "completed"))
                  yield* withFileSyncStorage(storage, forgetDisposal(recordedApp));
                return { volumesRemoved: { data, cache: 0 }, skipped: [] };
              }
              // Owned and orphan cleanup can delete a target first. Skip only verified absence;
              // removeVolume pins the generation if the target is still present.
              let data = 0;
              const skipped: Array<NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]> = [];
              for (const { target, volume } of targets) {
                const located = yield* provider.locateVolume({
                  app: AppId.make(record.appId),
                  store: target.volumeName,
                });
                if (located.nativeName !== target.volumeName || located.presence === undefined)
                  return yield* Effect.fail(
                    failure(`The presence of file-sync target ${target.volumeName} cannot be verified.`),
                  );
                if (located.presence === "absent") continue;
                if (volume?.identity === undefined)
                  return yield* Effect.fail(
                    failure(`File-sync target ${target.volumeName} appeared after its absence was verified.`),
                  );
                const candidate = { ref: volume.ref, identity: volume.identity };
                yield* removeExactVolumes(provider, "destroy", [candidate], (entry, outcome) => {
                  switch (outcome.outcome) {
                    case "removed":
                      return Effect.sync(() => {
                        data += 1;
                      });
                    case "absent":
                      return Effect.void;
                    case "changed":
                      return Effect.sync(() => {
                        skipped.push({
                          appId: AppId.make(record.appId),
                          kind: "volume",
                          resource: entry.identity.nativeName,
                          reason: "volume changed after enumeration",
                        });
                      });
                    case "in-use":
                      return Effect.fail(volumeInUseFailure(provider.id, entry.ref, outcome.holders));
                    default:
                      return outcome satisfies never;
                  }
                });
              }
              const volumesRemoved: VolumeRemovalCounts = { data, cache: 0 };
              return { volumesRemoved, skipped };
            }),
          )
        : Effect.succeed({ volumesRemoved: noVolumesRemoved, skipped: [] }),
      complete:
        !removesTargets && record.targets.length > 0
          ? Effect.void
          : bucket
              .transition({
                transitions: pendingStartTransitions,
                operation: "abandon",
                state: (current) =>
                  current === null
                    ? "absent"
                    : digest(current) === digest(record)
                      ? current.phase
                      : "foreign",
                next: () => null,
                illegal: () => failure("The journal changed during missing-root teardown."),
              })
              .pipe(
                Effect.asVoid,
                mapFailures(() => failure("Unable to settle the missing-root journal.")),
                (clear) => (storage?.check ?? Effect.void).pipe(Effect.andThen(clear)),
              ),
    };
  },
);
