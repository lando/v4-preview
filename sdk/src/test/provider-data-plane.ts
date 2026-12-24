import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Redacted, Schema, type Scope, Stream } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import {
  CapabilityError,
  DataEndpointUnsupportedError,
  DataTransferError,
  EnvironmentValueResolutionError,
  ProviderCapabilityError,
  ProviderInternalError,
  VolumeOperationError,
} from "../errors/index.ts";
import { followLogSources, logFollowLineChunks, makeMemoryLogFileAccess } from "../log-follow/index.ts";
import {
  AbsolutePath,
  type AppId,
  type DataEndpoint,
  type MountPlan,
  PortablePath,
  ProviderId,
  type ServiceName,
  type VolumeMountPlan,
  type VolumeRef,
  type VolumeSnapshotRef,
  planDataId,
} from "../schema/index.ts";
import { isSecretEnvName } from "../secrets/index.ts";
import type {
  AppEnvironmentValue,
  AppSelector,
  ExecChunk,
  LogChunk,
  ResolvedSecretFile,
  RuntimeProviderShape,
} from "../services/index.ts";
import {
  CONTRACT_LONG_LINE,
  CONTRACT_SPLIT_LINE,
  type ContractFailure,
  TEST_APP_ID,
  TEST_PROVIDER_ID,
  TEST_SERVICE_NAME,
  TEST_VOLUME_PATH,
  bytesEqual,
  cloneBytes,
  collectByteStream,
  collectStdoutBytes,
  concatBytes,
  contractFailure,
  decodeUtf8,
  isSdkError,
  makeTestAppPlan,
  mapProviderFailure,
  mapProviderOrContractFailure,
  requireContract,
  runsContractServiceScript,
  sampleBytes,
  streamBytes,
  tarPayloadMember,
  testCapabilities,
  utf8,
} from "./_shared.ts";
import { makeTestProviderContainers } from "./provider-containers.ts";
import type { TestProviderVolumesOptions, makeTestProviderVolumes } from "./provider-volumes.ts";

export interface ProviderDataPlaneContractInput {
  readonly providerName?: string;
  readonly factory: () => Effect.Effect<RuntimeProviderShape, unknown>;
  readonly observations?: {
    readonly usedNativeVolumeSnapshot?: () => boolean;
    readonly usedNativeServiceFileCopy?: () => boolean;
  };
}

const endpointKind = (endpoint: DataEndpoint): string => endpoint._tag;

const unsupportedDataPlanePair = (
  from: DataEndpoint,
  to: DataEndpoint,
): Effect.Effect<never, DataEndpointUnsupportedError> =>
  Effect.fail(
    new DataEndpointUnsupportedError({
      message: `Cannot transfer ${endpointKind(from)} to ${endpointKind(to)} with the provider data-plane contract fixture.`,
      fromEndpoint: endpointKind(from),
      toEndpoint: endpointKind(to),
      remediation: "Use DataMover with a supported endpoint pair or provide a matching native capability.",
    }),
  );

const requireGenericVolumeFallback = (
  provider: RuntimeProviderShape,
): Effect.Effect<void, CapabilityError> =>
  provider.capabilities.ephemeralMounts
    ? Effect.void
    : Effect.fail(
        new CapabilityError({
          message: "Provider data-plane contract requires ephemeral mounts.",
          feature: "provider data-plane contract",
          capability: "ephemeralMounts",
          providerId: provider.id,
          remediation: "Implement EphemeralRunSpec.mounts before running the shared data-plane contract.",
        }),
      );

const nextContractRunId = (): string => {
  return `contract-data-${randomUUID()}`;
};

const plannedFileBytes = (mount: MountPlan): Uint8Array | undefined => {
  switch (mount.type) {
    case "bind":
      return mount.fileMode === undefined ? undefined : cloneBytes(readFileSync(mount.source));
    case "inline":
      return new TextEncoder().encode(mount.content);
    case "volume":
    case "tmpfs":
      return undefined;
    default:
      return mount satisfies never;
  }
};

const dataStoreMount = (store: string): VolumeMountPlan => ({
  type: "volume",
  store,
  target: Schema.decodeUnknownSync(PortablePath)("/data"),
  readOnly: false,
});

const emptyVolumeArchive = (): Uint8Array => new Uint8Array(0);

/** One-member uncompressed ustar archive used to exercise volume import/export. */
const volumeArchiveFixture = (payload: Uint8Array): Uint8Array => {
  const encoder = new TextEncoder();
  const header = new Uint8Array(512);
  const write = (offset: number, text: string) => header.set(encoder.encode(text), offset);
  write(0, "payload");
  write(100, "0000644\0");
  write(108, "0000000\0");
  write(116, "0000000\0");
  write(124, `${payload.byteLength.toString(8).padStart(11, "0")}\0`);
  write(136, "00000000000\0");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  write(257, "ustar\0");
  write(263, "00");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  write(148, `${checksum.toString(8).padStart(6, "0")}\0 `);
  const padded = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512);
  padded.set(payload);
  return concatBytes([header, padded, new Uint8Array(1024)]);
};

const writeMountedVolume = (
  provider: RuntimeProviderShape,
  owner: AppSelector,
  store: string,
  payload: Uint8Array,
): Effect.Effect<void, unknown | ContractFailure, Scope.Scope> =>
  provider
    .run({
      owner,
      image: "alpine:3.20",
      command: ["sh", "-c", "cat > /data/payload"],
      mounts: [dataStoreMount(store)],
      stdinStream: streamBytes(payload),
      remove: true,
    })
    .pipe(
      Effect.flatMap((result) =>
        requireContract(
          result.exitCode === 0,
          "volume import via EphemeralRunSpec.stdinStream exits successfully",
          {
            exitCode: result.exitCode,
          },
        ),
      ),
    );

const readMountedVolume = (
  provider: RuntimeProviderShape,
  owner: AppSelector,
  store: string,
): Effect.Effect<Uint8Array, unknown | ContractFailure, Scope.Scope> =>
  collectStdoutBytes(
    provider.runStream({
      owner,
      image: "alpine:3.20",
      command: ["sh", "-c", "cat /data/payload"],
      mounts: [dataStoreMount(store)],
      captureStdout: true,
      remove: true,
    }),
  );

const withTempCopySource = <A, E, R>(
  payload: Uint8Array,
  use: (path: AbsolutePath) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | unknown, R> =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const directory = await mkdtemp(join(tmpdir(), "lando-provider-contract-"));
      const path = join(directory, "payload.bin");
      await writeFile(path, payload);
      return { directory, path: Schema.decodeUnknownSync(AbsolutePath)(path) };
    }),
    ({ path }) => use(path),
    ({ directory }) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );

export const runProviderDataPlaneContract = Effect.fnUntraced(function* (
  input: ProviderDataPlaneContractInput,
): Effect.fn.Return<void, ContractFailure, Scope.Scope> {
  const provider = yield* input
    .factory()
    .pipe(mapFailures(mapProviderFailure(`${input.providerName ?? "provider"} data-plane factory resolves`)));
  const store = nextContractRunId();
  const volumePlan = {
    ...makeTestAppPlan(ProviderId.make(provider.id)),
    identity: {
      appRoot: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
      ownerKey: "lando-sdk-contract-myapp",
    },
    stores: [{ name: store, scope: "app" as const, kind: "data" as const }],
  };
  const volumeOwner = { app: TEST_APP_ID, plan: volumePlan };
  const serviceTarget = {
    app: TEST_APP_ID,
    service: TEST_SERVICE_NAME,
    plan: volumePlan,
  };
  const volumePayload = sampleBytes(0, 1, 2, 3, 128, 255);
  const mutatedPayload = sampleBytes(255, 128, 3, 2, 1, 0);
  const servicePayload = sampleBytes(9, 8, 7, 6, 5, 4);
  const artifactPayload = sampleBytes(4, 5, 6, 7, 8, 9);

  yield* requireContract(
    provider.capabilities.serviceFileCopy !== "none",
    "data-plane provider declares service file copy support",
    provider.capabilities,
  );
  yield* requireContract(
    provider.capabilities.artifactExport,
    "data-plane provider declares artifact export support",
    provider.capabilities,
  );
  yield* requireContract(
    provider.capabilities.artifactImport,
    "data-plane provider declares artifact import support",
    provider.capabilities,
  );

  const unsupportedExit = yield* Effect.exit(
    unsupportedDataPlanePair(
      { _tag: "artifact", ref: "web:test" },
      {
        _tag: "servicePath",
        app: TEST_APP_ID,
        service: TEST_SERVICE_NAME,
        path: TEST_VOLUME_PATH,
      },
    ),
  );
  yield* requireContract(
    unsupportedExit._tag === "Failure" &&
      unsupportedExit.cause.reasons.length === 1 &&
      unsupportedExit.cause.reasons.some(
        (reason) => reason._tag === "Fail" && isSdkError(reason.error, DataEndpointUnsupportedError),
      ),
    "unrealizable transfer fails DataEndpointUnsupportedError",
    unsupportedExit,
  );

  yield* requireGenericVolumeFallback(provider).pipe(
    mapFailures((error) =>
      contractFailure("data-plane contract without ephemeral mounts fails CapabilityError", error),
    ),
  );

  yield* writeMountedVolume(provider, volumeOwner, store, volumePayload).pipe(
    mapFailures(mapProviderOrContractFailure("volume import via EphemeralRunSpec.stdinStream succeeds")),
  );
  const targetVolumes = yield* provider
    .listVolumes({ app: TEST_APP_ID, store }, { requireComplete: true })
    .pipe(mapFailures(mapProviderFailure("listVolumes succeeds")));
  const targetGeneration = targetVolumes.find((volume) => volume.ref.store === store)?.instanceId;
  if (targetGeneration === undefined) {
    return yield* contractFailure("created data-plane volume has a generation", targetVolumes);
  }
  const exportedVolume = yield* readMountedVolume(provider, volumeOwner, store).pipe(
    mapFailures(mapProviderFailure("volume export via runStream succeeds")),
  );
  yield* requireContract(
    bytesEqual(exportedVolume, volumePayload),
    "mounted volume write/read round-trips file bytes",
    { expected: Array.from(volumePayload), actual: Array.from(exportedVolume) },
  );

  yield* requireContract(
    provider.capabilities.volumeArchive === true,
    "data-plane provider declares typed volume archive support",
    provider.capabilities,
  );
  yield* Effect.gen(function* () {
    const alphaPayload = sampleBytes(1, 2, 3, 4);
    const betaPayload = sampleBytes(5, 6, 7, 8);
    const alpha = volumeArchiveFixture(alphaPayload);
    const beta = volumeArchiveFixture(betaPayload);
    let commits = 0;
    const onCommit = () => {
      commits += 1;
    };
    const importArchive = (archive: Stream.Stream<Uint8Array, never>) =>
      provider
        .importVolume({ target: { app: TEST_APP_ID, store }, archive, beforeCommit: Effect.void, onCommit })
        .pipe(mapFailures(mapProviderFailure("importVolume succeeds")));
    const requirePayload = (expected: Uint8Array, label: string) =>
      Effect.gen(function* () {
        const actual = yield* readMountedVolume(provider, volumeOwner, store).pipe(
          mapFailures(mapProviderFailure("volume read via runStream succeeds")),
        );
        yield* requireContract(bytesEqual(actual, expected), label, {
          expected: Array.from(expected),
          actual: Array.from(actual),
        });
      });

    yield* importArchive(Stream.make(alpha));
    yield* requirePayload(alphaPayload, "importVolume publishes the archive's file bytes");
    yield* requireContract(commits === 1, "importVolume reports its commit once", commits);

    const exported = yield* collectByteStream(provider.exportVolume({ app: TEST_APP_ID, store })).pipe(
      mapFailures(mapProviderFailure("exportVolume succeeds")),
    );
    yield* requireContract(
      exported.byteLength > 0,
      "exportVolume returns the volume's archive bytes",
      exported.byteLength,
    );

    yield* importArchive(Stream.make(exported));
    yield* requirePayload(alphaPayload, "importVolume(exportVolume(x)) keeps the same volume contents");

    yield* importArchive(Stream.make(beta));
    yield* requirePayload(betaPayload, "importVolume replaces the volume's contents");

    const archiveFailure = new DataTransferError({
      message: "Synthetic archive failure.",
      operation: "contract",
      remediation: "Propagate the archive stream's own failure.",
    });
    const failedArchive = yield* Effect.result(
      provider.importVolume({
        target: { app: TEST_APP_ID, store },
        archive: Stream.fail(archiveFailure),
        beforeCommit: Effect.void,
      }),
    );
    yield* requireContract(
      failedArchive._tag === "Failure" && failedArchive.failure === archiveFailure,
      "a failing archive stream fails importVolume with its own error",
      failedArchive,
    );
    yield* requirePayload(betaPayload, "a failing archive stream leaves volume contents unchanged");

    const emptyArchive = yield* Effect.result(
      provider.importVolume({
        target: { app: TEST_APP_ID, store },
        archive: Stream.empty,
        beforeCommit: Effect.void,
      }),
    );
    yield* requireContract(
      emptyArchive._tag === "Failure",
      "an empty archive fails importVolume",
      emptyArchive,
    );
    yield* requirePayload(betaPayload, "an empty archive leaves volume contents unchanged");

    const beforeCommitFailure = new DataTransferError({
      message: "Synthetic beforeCommit failure.",
      operation: "contract",
      remediation: "Leave the volume unchanged when the caller's check fails.",
    });
    const rejectedCommit = yield* Effect.result(
      provider.importVolume({
        target: { app: TEST_APP_ID, store },
        archive: Stream.make(alpha),
        beforeCommit: Effect.fail(beforeCommitFailure),
        onCommit,
      }),
    );
    yield* requireContract(
      rejectedCommit._tag === "Failure" && rejectedCommit.failure === beforeCommitFailure,
      "a beforeCommit failure fails importVolume with its own error",
      rejectedCommit,
    );
    yield* requireContract(commits === 3, "a refused importVolume reports no commit", commits);
    yield* requirePayload(betaPayload, "a beforeCommit failure leaves volume contents unchanged");

    // Restore the fixture contents the snapshot section expects.
    yield* writeMountedVolume(provider, volumeOwner, store, volumePayload).pipe(
      mapFailures(mapProviderOrContractFailure("volume fixture restore via EphemeralRunSpec succeeds")),
    );
  });

  if (provider.capabilities.volumeSnapshot === "native") {
    const snapshot = yield* provider
      .snapshotVolume({ volume: { app: TEST_APP_ID, store } })
      .pipe(mapFailures(mapProviderFailure("snapshotVolume succeeds")));
    if (input.observations?.usedNativeVolumeSnapshot !== undefined) {
      yield* requireContract(
        input.observations.usedNativeVolumeSnapshot(),
        "native volume snapshots use the provider-native path",
        provider.capabilities,
      );
    }
    yield* writeMountedVolume(provider, volumeOwner, store, mutatedPayload).pipe(
      mapFailures(mapProviderOrContractFailure("volume mutation via EphemeralRunSpec.stdinStream succeeds")),
    );
    const replacedTarget = yield* Effect.result(
      provider.restoreVolume({
        snapshot,
        target: { app: TEST_APP_ID, store },
        expectedTargetGeneration: "00000000-0000-4000-8000-0000000000ff",
        overwrite: true,
      }),
    );
    yield* requireContract(
      replacedTarget._tag === "Failure",
      "restoreVolume refuses a target whose generation differs from the expected one",
      replacedTarget,
    );
    const afterRefusal = yield* readMountedVolume(provider, volumeOwner, store).pipe(
      mapFailures(mapProviderFailure("volume read after a refused restore succeeds")),
    );
    yield* requireContract(
      bytesEqual(afterRefusal, mutatedPayload),
      "a refused restore leaves the volume unchanged",
      { expected: Array.from(mutatedPayload), actual: Array.from(afterRefusal) },
    );
    yield* provider
      .restoreVolume({
        snapshot,
        target: { app: TEST_APP_ID, store },
        expectedTargetGeneration: targetGeneration,
        overwrite: true,
      })
      .pipe(mapFailures(mapProviderFailure("restoreVolume succeeds")));
    const restoredVolume = yield* readMountedVolume(provider, volumeOwner, store).pipe(
      mapFailures(mapProviderFailure("restored volume export via runStream succeeds")),
    );
    if (provider.removeVolumeSnapshot === undefined) {
      return yield* contractFailure("native snapshot providers implement removeVolumeSnapshot", provider.id);
    }
    yield* provider
      .removeVolumeSnapshot(snapshot, { startRuntime: false })
      .pipe(mapFailures(mapProviderFailure("removeVolumeSnapshot succeeds without runtime startup")));
    yield* provider
      .removeVolumeSnapshot(snapshot)
      .pipe(mapFailures(mapProviderFailure("removeVolumeSnapshot is idempotent")));
    yield* requireContract(
      bytesEqual(restoredVolume, volumePayload),
      "snapshot -> mutate -> restore restores volume bytes",
      { expected: Array.from(volumePayload), actual: Array.from(restoredVolume) },
    );
  } else {
    const result = yield* provider
      .snapshotVolume({ volume: { app: TEST_APP_ID, store } })
      .pipe(Effect.result);
    yield* requireContract(
      result._tag === "Failure" &&
        (isSdkError(result.failure, ProviderCapabilityError) || isSdkError(result.failure, CapabilityError)),
      "unsupported volume snapshots fail with a typed capability error",
      result,
    );
  }

  yield* withTempCopySource(servicePayload, (sourcePath) =>
    provider.copyToService(serviceTarget, { sourcePath, targetPath: TEST_VOLUME_PATH, overwrite: true }),
  ).pipe(mapFailures(mapProviderFailure("copyToService succeeds")));
  if (
    provider.capabilities.serviceFileCopy === "native" &&
    input.observations?.usedNativeServiceFileCopy !== undefined
  ) {
    yield* requireContract(
      input.observations.usedNativeServiceFileCopy(),
      "native service file copy uses the provider-native path",
      provider.capabilities,
    );
  }
  const copiedServiceBytes = yield* collectByteStream(
    provider.copyFromService(serviceTarget, { sourcePath: TEST_VOLUME_PATH }),
  ).pipe(mapFailures(mapProviderFailure("copyFromService succeeds")));
  yield* requireContract(
    bytesEqual(copiedServiceBytes, servicePayload),
    "copyToService/copyFromService round-trips bytes",
    { expected: Array.from(servicePayload), actual: Array.from(copiedServiceBytes) },
  );

  const importedArtifact = yield* provider
    .importArtifact(Stream.make(artifactPayload))
    .pipe(mapFailures(mapProviderFailure("importArtifact succeeds")));
  const exportedArtifact = yield* collectByteStream(provider.exportArtifact(importedArtifact)).pipe(
    mapFailures(mapProviderFailure("exportArtifact succeeds")),
  );
  yield* requireContract(
    bytesEqual(exportedArtifact, artifactPayload),
    "artifact export/import round-trips bytes",
    { expected: Array.from(artifactPayload), actual: Array.from(exportedArtifact) },
  );
}, Effect.scoped);

const servicePathKey = (
  target: { readonly app: AppId; readonly service: ServiceName },
  path: PortablePath,
): string => `${target.app}:${target.service}:${path}`;

const collectAsyncBytes = (input: AsyncIterable<Uint8Array> | undefined): Effect.Effect<Uint8Array> =>
  Effect.promise(async () => {
    const chunks: Uint8Array[] = [];
    if (input === undefined) return concatBytes(chunks);
    for await (const chunk of input) chunks.push(chunk);
    return concatBytes(chunks);
  });

const mountedVolumeRefForSpec = (spec: Parameters<RuntimeProviderShape["run"]>[0]): VolumeRef | undefined => {
  const mount = spec.mounts?.[0];
  if (mount === undefined) return undefined;
  const plan = spec.owner?.plan;
  const app = plan === undefined ? (spec.owner?.app ?? TEST_APP_ID) : planDataId(plan);
  const scope = plan?.stores.find((store) => store.name === mount.store)?.scope;
  return { app, store: mount.store, ...(scope === undefined ? {} : { scope }) };
};

const runTestEphemeral = Effect.fnUntraced(function* (
  volumes: ReturnType<typeof makeTestProviderVolumes>,
  spec: Parameters<RuntimeProviderShape["run"]>[0],
) {
  const command = spec.command.join(" ");
  const ref = mountedVolumeRefForSpec(spec);

  if (ref !== undefined && command === "sh -c cat > /data/payload") {
    const payload = yield* collectAsyncBytes(spec.stdinStream);
    volumes.ensure({ ref }).volume.fileBytes = cloneBytes(payload);
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (ref !== undefined && command === "sh -c cat /data/payload") {
    return {
      exitCode: 0,
      stdout: decodeUtf8(volumes.get(ref)?.fileBytes ?? utf8("")),
      stderr: "",
    };
  }

  return {
    exitCode: 0,
    stdout: spec.command.join(" "),
    stderr: "",
  };
});

/**
 * Creates an in-memory `RuntimeProvider` reference implementation with its own volumes,
 * artifacts, and applied environments, so independent tests do not share provider state.
 */
export const makeTestRuntimeProvider = (options: TestProviderVolumesOptions = {}) => {
  const { volumes, apply: applyContainers, ...containers } = makeTestProviderContainers(options);
  const testSnapshotBytes = new Map<
    string,
    { readonly fileBytes: Uint8Array; readonly treeBytes: Uint8Array }
  >();
  const testServicePathBytes = new Map<string, Uint8Array>();
  const testArtifactBytes = new Map<string, Uint8Array>();
  const testBuiltArtifacts = new Map<string, Readonly<Record<string, string>>>();
  let testArtifactImportCount = 0;
  // Variable names whose values a reference supplied, as the real providers' creation label records.
  const testSecretNames = new Map<string, ReadonlySet<string>>();
  const testSecretFiles = new Map<string, ReadonlyMap<string, ReadonlyArray<ResolvedSecretFile>>>();
  const testAppliedEnvironments = new Map<string, ReadonlyMap<string, Readonly<Record<string, string>>>>();

  const provider: RuntimeProviderShape = {
    ...containers,
    id: TEST_PROVIDER_ID,
    displayName: "Test Runtime Provider",
    version: "0.0.0-test",
    platform: "linux",
    capabilities: testCapabilities,
    healthyDependencyContinuation: true,

    isAvailable: Effect.succeed(true),
    setup: (_options) => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
    getVersions: Effect.succeed({ provider: "0.0.0-test", runtime: "0.0.0-test" }),

    buildArtifact: (spec) =>
      Effect.suspend(() => {
        if ((spec.secrets?.length ?? 0) > 0)
          return Effect.fail(
            new ProviderInternalError({
              providerId: TEST_PROVIDER_ID,
              operation: "buildArtifact",
              message: "The test provider cannot give secrets to an image build.",
              remediation: "Declare buildSecrets only on a provider that implements it.",
            }),
          );
        testBuiltArtifacts.set(spec.ref, spec.labels);
        return Effect.succeed({ providerId: TEST_PROVIDER_ID, ref: spec.ref });
      }),
    pullArtifact: (spec) => {
      const digest = spec.ref.includes("@") ? spec.ref.slice(spec.ref.lastIndexOf("@") + 1) : undefined;
      return Effect.succeed({
        providerId: TEST_PROVIDER_ID,
        ref: spec.ref,
        ...(digest === undefined ? {} : { digest }),
      });
    },
    listArtifacts: (selector) =>
      Effect.sync(() =>
        [...testBuiltArtifacts.entries()]
          .filter(([, labels]) =>
            Object.entries(selector.labels).every(([key, value]) => labels[key] === value),
          )
          .map(([ref]) => ({ id: ref, refs: [ref] })),
      ),
    removeArtifact: (ref) =>
      Effect.sync(() => {
        const built = testBuiltArtifacts.delete(ref.ref);
        const imported = testArtifactBytes.delete(ref.ref);
        return built || imported ? { kind: "removed" as const } : { kind: "absent" as const };
      }),

    apply: (plan, options) =>
      Effect.forEach(Object.values(plan.services), (service) =>
        (options.resolveServiceEnvironment === undefined
          ? Effect.forEach(Object.entries(service.environment), ([key, value]) =>
              typeof value === "string"
                ? Effect.succeed([key, value] as const)
                : Effect.fail(
                    new EnvironmentValueResolutionError({
                      message: "Environment requires resolution.",
                      variable: key,
                      reason: "unresolved-binding",
                      remediation: "Supply an operation-scoped environment resolver.",
                    }),
                  ),
            ).pipe(Effect.map(Object.fromEntries))
          : options.resolveServiceEnvironment(service)
        ).pipe(
          Effect.zip(
            (service.secretFiles?.length ?? 0) === 0
              ? Effect.succeed([])
              : (options.resolveSecretFiles?.(service) ??
                  Effect.fail(
                    new EnvironmentValueResolutionError({
                      message: "Secret files require resolution.",
                      reason: "unresolved-binding",
                      remediation: "Supply an operation-scoped secret file resolver.",
                    }),
                  )),
          ),
          Effect.map(([environment, files]) => [service.name, environment, files] as const),
        ),
      ).pipe(
        Effect.flatMap((services) =>
          Effect.sync(() => {
            const resolved = new Map(services.map(([name, environment]) => [name, environment] as const));
            testSecretFiles.set(plan.id, new Map(services.map(([name, , files]) => [name, files] as const)));
            testAppliedEnvironments.set(plan.id, resolved);
            for (const service of Object.values(plan.services)) {
              testSecretNames.set(
                `${plan.id}:${service.name}`,
                new Set(
                  Object.entries(service.environment).flatMap(([name, value]) =>
                    typeof value !== "string" && value._tag !== "RouteText" ? [name] : [],
                  ),
                ),
              );
            }
            let changed = false;
            // Planned private file copies (file-mode binds and inline files) expose their bytes.
            for (const service of Object.values(plan.services)) {
              for (const mount of service.mounts) {
                const bytes = plannedFileBytes(mount);
                if (bytes === undefined) continue;
                testServicePathBytes.set(
                  servicePathKey({ app: plan.id, service: service.name }, mount.target),
                  bytes,
                );
                changed = true;
              }
            }
            return { changed, environments: resolved };
          }),
        ),
        Effect.flatMap((result) =>
          applyContainers(plan, options, result.environments).pipe(
            Effect.map((applied) => ({
              changed: result.changed || applied.changed,
              ...(applied.createdVolumes === undefined ? {} : { createdVolumes: applied.createdVolumes }),
            })),
          ),
        ),
      ),
    waitForExit: (_target) => Effect.succeed({ exitCode: 0 }),
    bringDown: (target, options) =>
      containers.bringDown(target, options).pipe(
        Effect.map((outcome) => {
          if (options.containers === "stop" || !testAppliedEnvironments.delete(target.app)) return outcome;
          testSecretFiles.delete(target.app);
          return outcome.kind === "removed"
            ? outcome
            : { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      ),

    readAppEnvironment: (target, names) =>
      Effect.gen(function* () {
        const observed = yield* containers.list({ app: target.app });
        const applied = testAppliedEnvironments.get(target.app);
        const values = new Set<string>();
        const requested: AppEnvironmentValue[] = [];
        if (target.containerId !== undefined) {
          const service = observed.find(({ containerId }) => containerId === target.containerId)?.service;
          if (service === undefined) return [];
          const secretNames = testSecretNames.get(`${target.app}:${service}`);
          for (const [name, value] of Object.entries(applied?.get(service) ?? {})) {
            if (
              value.length > 0 &&
              (secretNames?.has(name) || (isSecretEnvName(name) && !target.knownLiterals?.has(value)))
            )
              values.add(value);
          }
          return [...values].map((value) => ({ value: Redacted.make(value) }));
        }
        for (const [service, keys] of Object.entries(names)) {
          if (!observed.some((container) => container.service === service)) continue;
          const environment = applied?.get(service);
          for (const key of keys) {
            const value = environment?.[key];
            if (value !== undefined && value.length > 0)
              requested.push({ value: Redacted.make(value), variable: { service, name: key } });
          }
        }
        return requested;
      }),
    readSecretFiles: Effect.fnUntraced(function* (target, targets) {
      if (target.containerId !== undefined) {
        const observed = yield* containers.list({ app: target.app });
        const service = observed.find(({ containerId }) => containerId === target.containerId)?.service;
        if (service === undefined) return [];
        return (testSecretFiles.get(target.app)?.get(service) ?? []).map((file) => ({
          service,
          target: file.target,
          content: file.content,
        }));
      }
      return Object.entries(targets).flatMap(([service, paths]) =>
        (testSecretFiles.get(target.app)?.get(service) ?? []).flatMap((file) =>
          paths.includes(file.target) ? [{ service, target: file.target, content: file.content }] : [],
        ),
      );
    }),
    exec: (target, command) =>
      Effect.scoped(
        provider.execStream(target, command).pipe(
          Stream.runCollect,
          Effect.map((chunks) => {
            const stdout: Uint8Array[] = [];
            const stderr: Uint8Array[] = [];
            let exitCode = 0;
            for (const chunk of chunks) {
              if ("exitCode" in chunk) exitCode = chunk.exitCode;
              else (chunk.kind === "stdout" ? stdout : stderr).push(chunk.chunk);
            }
            return {
              exitCode,
              stdout: decodeUtf8(concatBytes(stdout)),
              stderr: decodeUtf8(concatBytes(stderr)),
            };
          }),
        ),
      ),
    execStream: (target, command) => {
      const stdoutChunk: ExecChunk = {
        kind: "stdout",
        chunk: new TextEncoder().encode(`${command.command.join(" ")}\n`),
      };
      const exitChunk: ExecChunk = { exitCode: 0 };

      return Stream.unwrap(
        containers
          .inspect(target, "exec")
          .pipe(
            Effect.map(
              ({ containerId }) =>
                volumes.probe(target, containerId, command) ?? Stream.make(stdoutChunk, exitChunk),
            ),
          ),
      );
    },
    // A one-off needs no running service container: it echoes its argv like exec does.
    runEphemeralService: (_target, command) =>
      Stream.make<ReadonlyArray<ExecChunk>>(
        { kind: "stdout", chunk: new TextEncoder().encode(`${command.command.join(" ")}\n`) },
        { exitCode: 0 },
      ),
    run: (spec) => runTestEphemeral(volumes, spec),
    runStream: (spec) => {
      const command = spec.command.join(" ");
      const ref = mountedVolumeRefForSpec(spec);
      if (ref !== undefined && command === "sh -c cat /data/payload") {
        const stdoutChunk: ExecChunk = {
          kind: "stdout",
          chunk: cloneBytes(volumes.get(ref)?.fileBytes ?? utf8("")),
        };
        const exitChunk: ExecChunk = { exitCode: 0 };

        return Stream.make(stdoutChunk, exitChunk);
      }

      return Stream.unwrap(
        runTestEphemeral(volumes, spec).pipe(
          Effect.map((result) => {
            const stdoutChunk: ExecChunk = {
              kind: "stdout",
              chunk: utf8(result.stdout),
            };
            const exitChunk: ExecChunk = { exitCode: result.exitCode };

            return Stream.make(stdoutChunk, exitChunk);
          }),
        ),
      );
    },
    logs: (target, options) => {
      const planned = target.plan?.services[target.service];
      // A parked container never runs the planned program, so it writes none of its lines.
      const lines =
        runsContractServiceScript(planned) && planned?.parked !== true
          ? ["ready", CONTRACT_SPLIT_LINE, CONTRACT_LONG_LINE]
          : ["ready"];
      const consoleChunks: LogChunk[] = lines.map((line) => ({
        service: target.service,
        stream: "stdout",
        line,
      }));

      if (target.containerId !== undefined)
        return Stream.unwrap(
          containers
            .list({ app: target.app })
            .pipe(
              Effect.map((rows) =>
                rows.some((row) => row.containerId === target.containerId)
                  ? Stream.fromIterable(consoleChunks)
                  : Stream.empty,
              ),
            ),
        );

      const sources = options.sources ?? [];
      const followSources = sources.filter((source) => source.strategy === "follow");
      const fs = makeMemoryLogFileAccess();
      for (const source of followSources) {
        fs.writeFile(String(source.path), `follow:${String(source.id)}\n`);
      }
      const chunks =
        followSources.length === 0
          ? Stream.fromIterable(consoleChunks)
          : Stream.concat(
              Stream.fromIterable(consoleChunks),
              logFollowLineChunks(
                followLogSources({
                  service: target.service,
                  sources,
                  follow: options.follow,
                  access: fs.access,
                  ...(options.tail === undefined ? {} : { tail: options.tail }),
                  ...(options.source === undefined ? {} : { source: options.source }),
                }),
              ),
            );

      // Like the real providers, a planned service whose container does not exist has no logs.
      return Stream.unwrap(
        planned === undefined
          ? containers.inspect(target, "logs").pipe(Effect.as(chunks))
          : containers
              .list({ app: target.app })
              .pipe(
                Effect.map((rows) =>
                  rows.some((row) => row.service === target.service) ? chunks : Stream.empty,
                ),
              ),
      );
    },
    snapshotVolume: (spec) =>
      Effect.sync(() => {
        const id = spec.snapshotId ?? `${spec.volume.store}-snapshot`;
        const volume = volumes.get(spec.volume);
        const fileBytes = cloneBytes(volume?.fileBytes ?? utf8(""));
        const treeBytes = cloneBytes(volume?.treeBytes ?? emptyVolumeArchive());
        testSnapshotBytes.set(id, { fileBytes, treeBytes });
        const payload = concatBytes([fileBytes, treeBytes]);
        return {
          provider: TEST_PROVIDER_ID,
          id,
          digest: createHash("sha256").update(payload).digest("hex"),
          sizeBytes: payload.byteLength,
          format: "native",
        };
      }),
    removeVolumeSnapshot: (snapshot: VolumeSnapshotRef) =>
      Effect.sync(() => {
        testSnapshotBytes.delete(snapshot.id);
      }),
    restoreVolume: <E = never>(
      spec: Parameters<RuntimeProviderShape["restoreVolume"]>[0],
      options?: { readonly beforeCommit?: Effect.Effect<void, E>; readonly onCommit?: () => void },
    ) =>
      Effect.gen(function* () {
        const volume = volumes.get(spec.target);
        const snapshot = testSnapshotBytes.get(spec.snapshot.id);
        if (snapshot === undefined || volume?.info.identity.generation !== spec.expectedTargetGeneration) {
          return yield* Effect.fail(
            new VolumeOperationError({
              providerId: TEST_PROVIDER_ID,
              operation: "restoreVolume",
              message:
                snapshot === undefined
                  ? "The storage snapshot does not exist."
                  : "The restore target volume was replaced.",
              remediation: "Take a new snapshot of the current volume and retry the restore.",
            }),
          );
        }
        if (options?.beforeCommit !== undefined) yield* options.beforeCommit;
        volume.fileBytes = cloneBytes(snapshot.fileBytes);
        volume.treeBytes = cloneBytes(snapshot.treeBytes);
        options?.onCommit?.();
      }),
    listVolumes: (filter) => Effect.sync(() => volumes.list(filter)),
    locateVolume: (ref, lookup) => Effect.sync(() => volumes.locate(ref, lookup)),
    observeBoundVolume: (target, destination) =>
      containers
        .inspect(target)
        .pipe(Effect.flatMap(({ containerId }) => volumes.observe(target, containerId, destination))),
    exportVolume: (ref) => Stream.sync(() => cloneBytes(volumes.get(ref)?.treeBytes ?? emptyVolumeArchive())),
    importVolume: (spec) =>
      Effect.gen(function* () {
        const payload = yield* collectByteStream(spec.archive);
        if (payload.byteLength === 0) {
          return yield* Effect.fail(
            new VolumeOperationError({
              providerId: TEST_PROVIDER_ID,
              operation: "importVolume",
              message: "The volume archive is empty.",
              remediation: "Export the source volume again and retry the import.",
            }),
          );
        }
        yield* spec.beforeCommit;
        const fileBytes = tarPayloadMember(payload);
        yield* Effect.sync(() => {
          const { volume } = volumes.ensure({ ref: spec.target });
          volume.treeBytes = cloneBytes(payload);
          if (fileBytes !== undefined) volume.fileBytes = cloneBytes(fileBytes);
          spec.onCommit?.();
        });
      }),
    removeVolume: volumes.remove,
    copyToService: (target, spec) =>
      Effect.promise(async () => {
        const payload = await readFile(spec.sourcePath);
        testServicePathBytes.set(servicePathKey(target, spec.targetPath), cloneBytes(payload));
      }),
    copyFromService: (target, spec) =>
      Stream.make(cloneBytes(testServicePathBytes.get(servicePathKey(target, spec.sourcePath)) ?? utf8(""))),
    exportArtifact: (ref) => Stream.make(cloneBytes(testArtifactBytes.get(ref.ref) ?? utf8(ref.ref))),
    importArtifact: Effect.fnUntraced(function* (data) {
      const payload = yield* collectByteStream(data);
      testArtifactImportCount += 1;
      const ref = `imported:${testArtifactImportCount}`;
      testArtifactBytes.set(ref, cloneBytes(payload));
      return { providerId: TEST_PROVIDER_ID, ref };
    }),
  };
  return { ...provider, mountForeignVolume: volumes.mountForeignVolume };
};

/** Shared in-memory `RuntimeProvider` reference implementation for SDK contract tests. */
export const TestRuntimeProvider: RuntimeProviderShape = makeTestRuntimeProvider();
