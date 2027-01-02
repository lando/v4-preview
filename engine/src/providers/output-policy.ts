import type { AppSelector, LogTarget, ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option, Stream } from "effect";
import { SharedOutputRead } from "./shared-output-read.ts";

type OutputPolicy =
  | "metadata"
  | "lifecycle"
  | "app-output"
  | "owner-output"
  | "artifact-bytes"
  | "environment-read";

type ErrorChannel<T> =
  NonNullable<T> extends Effect.Effect<infer _A, infer E, infer _R>
    ? [E] extends [never]
      ? "none"
      : "effect"
    : NonNullable<T> extends Stream.Stream<infer _A, infer _E, infer _R>
      ? "stream"
      : NonNullable<T> extends (...args: never[]) => Effect.Effect<infer _A, infer _E, infer _R>
        ? "effect"
        : NonNullable<T> extends (...args: never[]) => Stream.Stream<infer _A, infer _E, infer _R>
          ? "stream"
          : "none";
type MemberPolicy<K extends keyof RuntimeProviderShape> = readonly [
  OutputPolicy,
  ErrorChannel<RuntimeProviderShape[K]>,
];

export const providerMemberPolicy = {
  id: ["metadata", "none"],
  displayName: ["metadata", "none"],
  version: ["metadata", "none"],
  platform: ["metadata", "none"],
  runtimeIdentity: ["metadata", "none"],
  engineIdentity: ["metadata", "none"],
  readEngineIdentity: ["metadata", "none"],
  advisories: ["metadata", "none"],
  capabilities: ["metadata", "none"],
  healthyDependencyContinuation: ["metadata", "none"],
  describeCreateConfig: ["metadata", "none"],
  isAvailable: ["lifecycle", "effect"],
  appliedPlans: ["metadata", "effect"],
  cleanupOwnedResources: ["lifecycle", "effect"],
  listDataRootResources: ["metadata", "effect"],
  removeDataRootResource: ["lifecycle", "effect"],
  inspectReclaimableStorage: ["metadata", "effect"],
  removeReclaimableStorage: ["lifecycle", "effect"],
  planHostChanges: ["lifecycle", "effect"],
  setup: ["lifecycle", "effect"],
  ensureReady: ["lifecycle", "effect"],
  getStatus: ["metadata", "effect"],
  getVersions: ["metadata", "effect"],
  occupiedPublishPorts: ["metadata", "effect"],
  matchingPublishPorts: ["metadata", "effect"],
  openHostProxyBridge: ["lifecycle", "effect"],
  openAgentSocketBridge: ["lifecycle", "effect"],
  buildArtifact: ["app-output", "effect"],
  pullArtifact: ["lifecycle", "effect"],
  findArtifact: ["metadata", "effect"],
  removeArtifact: ["lifecycle", "effect"],
  listArtifacts: ["metadata", "effect"],
  inspectAppliedFileSync: ["metadata", "effect"],
  inspectRecordedFileSyncDisposal: ["lifecycle", "effect"],
  prepareRecordedFileSyncDisposal: ["lifecycle", "effect"],
  prepareFileSyncTargets: ["lifecycle", "effect"],
  quiesceRetainedFileSync: ["lifecycle", "effect"],
  disposeFileSyncTargets: ["lifecycle", "effect"],
  previewApply: ["metadata", "effect"],
  apply: ["lifecycle", "effect"],
  restart: ["lifecycle", "effect"],
  reconcileAppNetworks: ["lifecycle", "effect"],
  resume: ["lifecycle", "effect"],
  suspend: ["lifecycle", "effect"],
  waitForExit: ["lifecycle", "effect"],
  bringDown: ["lifecycle", "effect"],
  bringDownObserved: ["lifecycle", "effect"],
  quiesceForFileSync: ["lifecycle", "effect"],
  readContainerSecrets: ["environment-read", "effect"],
  exec: ["app-output", "effect"],
  execStream: ["app-output", "stream"],
  runEphemeralService: ["app-output", "stream"],
  run: ["owner-output", "effect"],
  runStream: ["owner-output", "stream"],
  exportVolume: ["artifact-bytes", "stream"],
  importVolume: ["lifecycle", "effect"],
  logs: ["app-output", "stream"],
  inspect: ["metadata", "effect"],
  list: ["metadata", "effect"],
  snapshotVolume: ["lifecycle", "effect"],
  removeVolumeSnapshot: ["lifecycle", "effect"],
  listVolumeSnapshots: ["metadata", "effect"],
  inspectVolumeSnapshot: ["metadata", "effect"],
  restoreVolume: ["lifecycle", "effect"],
  listVolumes: ["metadata", "effect"],
  locateVolume: ["metadata", "effect"],
  volumeHolders: ["metadata", "effect"],
  adoptDataRoot: ["metadata", "effect"],
  inspectResourceNames: ["metadata", "effect"],
  observeVolume: ["metadata", "effect"],
  observeBoundVolume: ["metadata", "effect"],
  adoptVolume: ["lifecycle", "effect"],
  removeVolume: ["lifecycle", "effect"],
  copyToService: ["lifecycle", "effect"],
  copyFromService: ["app-output", "stream"],
  exportArtifact: ["artifact-bytes", "stream"],
  importArtifact: ["lifecycle", "effect"],
} as const satisfies { readonly [K in keyof RuntimeProviderShape]-?: MemberPolicy<K> };

export type ProviderErrorMember = {
  [K in keyof typeof providerMemberPolicy]: (typeof providerMemberPolicy)[K][1] extends "none" ? never : K;
}[keyof typeof providerMemberPolicy];

type OutputMember = {
  [K in keyof typeof providerMemberPolicy]: (typeof providerMemberPolicy)[K][0] extends
    | "app-output"
    | "owner-output"
    ? K
    : never;
}[keyof typeof providerMemberPolicy];

/** What the output about to appear can print. */
export type OutputOrigin =
  /** What these existing containers hold, by planned service or by native id. */
  | {
      readonly kind: "container";
      readonly services: ReadonlyArray<string>;
      readonly containerIds: ReadonlyArray<string>;
    }
  /** What a temporary container is given, or finds on a volume it shares. */
  | { readonly kind: "one-off" }
  /** Only what an image build is given. */
  | { readonly kind: "build" };

export const withOutputRegistration = (
  runtime: RuntimeProviderShape,
  register: (target: AppSelector, origin: OutputOrigin) => Effect.Effect<void, ProviderError>,
): RuntimeProviderShape => {
  const selector = ({ app, plan }: AppSelector): AppSelector => ({
    app,
    ...(plan === undefined ? {} : { plan }),
  });
  const beforeOneOff = (target: AppSelector | undefined) =>
    target === undefined ? Effect.void : register(selector(target), { kind: "one-off" });
  const before = Effect.fnUntraced(function* (target: LogTarget) {
    const shared = yield* Effect.serviceOption(SharedOutputRead);
    if (Option.isSome(shared))
      return yield* shared.value.once(
        register(selector(target), { kind: "container", ...shared.value.shown }),
      );
    const { service, containerId } = target;
    yield* register(
      selector(target),
      containerId === undefined
        ? { kind: "container", services: [service], containerIds: [] }
        : { kind: "container", services: [], containerIds: [containerId] },
    );
  });
  const { runEphemeralService } = runtime;
  const adapters = {
    ...(runEphemeralService === undefined
      ? {}
      : {
          runEphemeralService: (target, command) =>
            Stream.unwrap(
              beforeOneOff(target).pipe(
                Effect.as(Stream.suspend(() => runEphemeralService.call(runtime, target, command))),
              ),
            ),
        }),
    exec: (target, command) => before(target).pipe(Effect.flatMap(() => runtime.exec(target, command))),
    execStream: (target, command) =>
      Stream.unwrap(
        before(target).pipe(Effect.as(Stream.suspend(() => runtime.execStream(target, command)))),
      ),
    logs: (target, options) =>
      Stream.unwrap(before(target).pipe(Effect.as(Stream.suspend(() => runtime.logs(target, options))))),
    run: (spec) => beforeOneOff(spec.owner).pipe(Effect.flatMap(() => runtime.run(spec))),
    buildArtifact: (spec) =>
      register({ app: spec.app, plan: spec.plan }, { kind: "build" }).pipe(
        Effect.flatMap(() => runtime.buildArtifact(spec)),
      ),
    runStream: (spec) =>
      Stream.unwrap(beforeOneOff(spec.owner).pipe(Effect.as(Stream.suspend(() => runtime.runStream(spec))))),
    copyFromService: (target, spec) =>
      Stream.unwrap(
        before(target).pipe(Effect.as(Stream.suspend(() => runtime.copyFromService(target, spec)))),
      ),
  } satisfies Pick<RuntimeProviderShape, OutputMember>;
  return { ...runtime, ...adapters };
};
