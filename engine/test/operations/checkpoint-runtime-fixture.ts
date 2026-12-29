import { expect, spyOn } from "bun:test";
import { dataHelperImage, volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppPlan, ServiceName, VolumeSnapshotArtifact } from "@lando/sdk/schema";
import type { ExecChunk, RuntimeProviderShape } from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect, Stream } from "effect";
import {
  type CheckpointLayout,
  alpha,
  beta,
  peer,
  checkpointProvider as providerId,
} from "./checkpoint-plan-fixture.ts";
import { pulledDatabaseImage } from "./data-version-support.ts";

export const expectRestoreRefusal = async <A, E>(
  provider: RuntimeProviderShape,
  restore: Effect.Effect<A, E>,
  tag = "SqlRecoveryUnavailableError",
) => {
  const writes = [
    spyOn(provider, "suspend"),
    spyOn(provider, "snapshotVolume"),
    spyOn(provider, "restoreVolume"),
    spyOn(provider, "exportVolume"),
    spyOn(provider, "importVolume"),
    spyOn(provider, "buildArtifact"),
    spyOn(provider, "pullArtifact"),
    spyOn(provider, "run"),
    spyOn(provider, "apply"),
  ];
  try {
    const result = await Effect.runPromise(Effect.result(restore));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: tag, ...(tag === "SqlRecoveryUnavailableError" && { service: beta }) },
    });
    for (const operation of writes) expect(operation).not.toHaveBeenCalled();
  } finally {
    for (const operation of writes) operation.mockRestore();
  }
};

const fail = (operation: string) =>
  new ProviderUnavailableError({
    providerId,
    operation,
    message: "The fixture runtime rejected the volume operation.",
    remediation: "Check the volume operation and retry.",
  });

export const checkpointRuntime = (plan: AppPlan, layout: CheckpointLayout) => {
  const base = makeTestRuntimeProvider({
    volumeLabels: (app, store, generation) => ({
      ...volumeCreationLabels(app, store),
      [VOLUME_INSTANCE_LABEL]: generation,
    }),
  });
  const faults: {
    export: string;
    interrupt: string;
    restartOnExport?: string;
    import: string;
    staging?: { readonly store: string; readonly archive: Uint8Array };
    remove: boolean;
    denySuspend: boolean;
    resume?: ServiceName;
    databaseImage: string;
    databaseVersion: string | undefined;
    databaseRecord: string;
    notReady: boolean;
    ownerKind: "user" | "global" | "scratch";
  } = {
    export: "",
    interrupt: "",
    import: "",
    remove: false,
    denySuspend: false,
    databaseImage: "fixture-image",
    databaseVersion: layout === "mariadb" ? "11.4.6-MariaDB" : "16.4",
    databaseRecord: layout === "mariadb" ? "11.4.6" : "16",
    notReady: false,
    ownerKind: "user",
  };
  const inspected: RuntimeProviderShape["inspect"] = (target) =>
    base.inspect(target).pipe(
      Effect.map((info) => ({
        ...info,
        imageIdentity: target.service === beta ? faults.databaseImage : "fixture-image",
      })),
      Effect.catchTag("ServiceNotFoundError", () =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId,
          status: "absent" as const,
          publications: { status: "missing" as const },
        }),
      ),
    );
  const services = [alpha, peer, beta];
  const statuses = Effect.forEach(services, (service) =>
    inspected({ app: plan.id, plan, service }).pipe(
      Effect.map(({ containerId, status }) => ({ service, containerId, status })),
    ),
  );
  const exports: { store: string; running: ServiceName[] }[] = [];
  const artifacts: VolumeSnapshotArtifact[] = [];
  const provider: RuntimeProviderShape = {
    ...base,
    capabilities: {
      ...base.capabilities,
      artifactPull: true,
      ...(layout === "native" ? { volumeSnapshot: "native" as const, volumeArchive: false } : {}),
    },
    snapshotVolume: (spec) =>
      base
        .snapshotVolume(spec)
        .pipe(
          Effect.tap((ref) =>
            Effect.map(DateTime.now, (createdAt) => artifacts.push({ ref, createdAt, labels: {} })),
          ),
        ),
    listVolumeSnapshots: () => Effect.succeed(artifacts),
    inspect: inspected,
    findArtifact: (spec) =>
      Effect.succeed(
        layout === "postgres-unstamped"
          ? { ref: spec.ref, providerId, imageId: "fixture-image" }
          : pulledDatabaseImage(spec, providerId),
      ),
    pullArtifact: ({ ref }) =>
      ref === dataHelperImage.ref
        ? Effect.succeed({ ref, providerId, digest: dataHelperImage.digest })
        : Effect.fail(fail("pullArtifact")),
    run: ({ image, command, mounts }) => {
      if (image !== dataHelperImage.ref) return Effect.fail(fail("run"));
      if (classifyVolumeArchiveCommand(command).kind !== "reconcile")
        return Effect.succeed({
          exitCode: 0,
          stdout: `populated\0+${faults.databaseRecord}\n\0`,
          stderr: "",
        });
      const staged = faults.staging;
      if (staged === undefined || staged.store !== mounts?.[0]?.store) return Effect.fail(fail("reconcile"));
      return base
        .importVolume({
          target: { app: plan.id, store: staged.store, scope: "app" },
          archive: Stream.make(staged.archive),
          beforeCommit: Effect.void,
        })
        .pipe(Effect.as({ exitCode: 0, stdout: "lando-volume-reconcile:finished-swap\n", stderr: "" }));
    },
    bringDownObserved: () => Effect.fail(fail("unexpected-second-stop")),
    suspend: (target, identity) =>
      inspected(target).pipe(
        Effect.flatMap((info) =>
          !faults.denySuspend &&
          info.containerId === identity.containerId &&
          info.imageIdentity === identity.imageIdentity
            ? base.bringDownObserved(info, "stop").pipe(Effect.asVoid)
            : Effect.fail(fail("suspend")),
        ),
      ),
    resume: (target, identity) =>
      inspected(target).pipe(
        Effect.flatMap((info) =>
          faults.resume !== target.service &&
          info.containerId === identity.containerId &&
          info.imageIdentity === identity.imageIdentity
            ? base.restart(target)
            : Effect.fail(fail("resume")),
        ),
      ),
    observeVolume: (target, destination) =>
      inspected(target).pipe(
        Effect.flatMap(({ containerId }) =>
          containerId === undefined || base.observeBoundVolume === undefined
            ? Effect.fail(fail("observeVolume"))
            : base.observeBoundVolume({ ...target, expectedContainerId: containerId }, destination),
        ),
      ),
    execStream: (target, { command }) =>
      Stream.unwrap(
        inspected(target).pipe(
          Effect.map(({ status }) =>
            target.service === beta &&
            status === "running" &&
            (command.includes("SELECT 1") ||
              (faults.databaseVersion !== undefined &&
                (command.includes("SHOW server_version") || command.includes("SELECT VERSION()"))))
              ? Stream.make(
                  {
                    kind: "stdout",
                    chunk: new TextEncoder().encode(
                      command.includes("SELECT 1") ? "1\n" : `${faults.databaseVersion}\n`,
                    ),
                  } satisfies ExecChunk,
                  { exitCode: 0 },
                )
              : Stream.fail(fail("execStream")),
          ),
        ),
      ),
    exportVolume: (ref) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const current = yield* statuses;
          exports.push({
            store: ref.store,
            running: services.filter((_, i) => current[i]?.status === "running"),
          });
          if (faults.interrupt === ref.store) return yield* Effect.interrupt;
          if (faults.restartOnExport === ref.store)
            yield* base.restart({ app: plan.id, plan, service: beta });
          const holders = yield* base.volumeHolders(ref);
          return faults.export === ref.store || holders.some(({ idle }) => idle !== true)
            ? Stream.fail(fail("exportVolume"))
            : base.exportVolume(ref);
        }),
      ),
    importVolume: (spec) =>
      faults.import === spec.target.store ? Effect.fail(fail("importVolume")) : base.importVolume(spec),
  };
  const stop = (service: ServiceName, disposition: "remove" | "stop" = "stop") =>
    Effect.runPromise(
      inspected({ app: plan.id, plan, service }).pipe(
        Effect.flatMap((info) => base.bringDownObserved(info, disposition)),
      ),
    );
  return { base, provider, faults, runtimes: () => Effect.runPromise(statuses), stop, exports };
};
