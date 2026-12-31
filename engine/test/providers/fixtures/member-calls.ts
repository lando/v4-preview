import type { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { PortablePath, ProviderId, type VolumeSnapshotRef } from "@lando/sdk/schema";
import type { HostChangeApplyError, ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, type Scope, Stream } from "effect";
import type { ProviderErrorMember } from "../../../src/providers/output-policy.ts";
import { plan, target } from "./error-registry.ts";

const required = <T>(member: T | undefined): T => {
  if (member === undefined) throw new Error("Required test member is missing");
  return member;
};
const command = { command: ["false"] };
const run = { image: "test", command: ["false"], owner: target };
const identity = { containerId: "container", imageIdentity: "image" };
const artifact = { providerId: ProviderId.make("test"), ref: "image" };
const volume = { app: plan.id, store: "data" };
const snapshot: VolumeSnapshotRef = {
  provider: "test",
  id: "snapshot",
  digest: "digest",
  sizeBytes: 0,
  format: "native",
};
const destination = PortablePath.make("/data");
type Invoke = (
  provider: RuntimeProviderShape,
) => Effect.Effect<
  unknown,
  ProviderError | HostChangeApplyError | ExecutionPolicyError | ExecutionSessionClosedError,
  Scope.Scope
>;

export const memberCalls = {
  isAvailable: (p) => p.isAvailable,
  appliedPlans: (p) => required(p.appliedPlans),
  cleanupOwnedResources: (p) => required(p.cleanupOwnedResources)(plan.root, { volumes: false }),
  listDataRootResources: (p) => required(p.listDataRootResources),
  removeDataRootResource: (p) =>
    required(p.removeDataRootResource)(
      { kind: "container", id: "contract", name: "contract", dataRoot: plan.root },
      Effect.succeed(false),
    ),
  inspectReclaimableStorage: (p) =>
    required(p.inspectReclaimableStorage)({ detail: "summary", sizes: false }),
  removeReclaimableStorage: (p) =>
    required(p.removeReclaimableStorage)([], { fingerprint: "test", endpoint: "unix:///test.sock" }),
  planHostChanges: (p) => required(p.planHostChanges)({ force: false }),
  setup: (p) => p.setup({ force: false }),
  ensureReady: (p) => required(p.ensureReady),
  getStatus: (p) => p.getStatus,
  getVersions: (p) => p.getVersions,
  occupiedPublishPorts: (p) => required(p.occupiedPublishPorts)([]),
  matchingPublishPorts: (p) => required(p.matchingPublishPorts)("container", []),
  openHostProxyBridge: (p) =>
    required(p.openHostProxyBridge)({
      appId: plan.id,
      sessionId: "session",
      loopbackUrl: "http://localhost",
    }),
  openAgentSocketBridge: (p) =>
    required(p.openAgentSocketBridge)({
      appId: plan.id,
      appRoot: plan.root,
      sessionId: "session",
      kind: "ssh",
      upstream: { _tag: "unix", path: plan.root },
      socketName: "agent",
    }),
  buildArtifact: (p) =>
    p.buildArtifact({
      app: plan.id,
      service: target.service,
      plan,
      buildKey: "key",
      ref: "built",
      labels: { "dev.lando.test": "member-calls" },
    }),
  pullArtifact: (p) => p.pullArtifact({ ref: "image" }),
  findArtifact: (p) => p.findArtifact({ ref: "image" }),
  removeArtifact: (p) => p.removeArtifact(artifact),
  listArtifacts: (p) => p.listArtifacts({ labels: {} }),
  inspectAppliedFileSync: (p) => required(p.inspectAppliedFileSync)(plan),
  prepareFileSyncTargets: (p) => required(p.prepareFileSyncTargets)(plan),
  inspectRecordedFileSyncDisposal: (p) =>
    required(p.inspectRecordedFileSyncDisposal)({ kind: "user", id: plan.id, root: plan.root }, [], false),
  prepareRecordedFileSyncDisposal: (p) =>
    required(p.prepareRecordedFileSyncDisposal)({
      app: { kind: "user", id: plan.id, root: plan.root },
      targets: [],
    }),
  quiesceRetainedFileSync: (p) => required(p.quiesceRetainedFileSync)({ plan, containers: "stop" }),
  disposeFileSyncTargets: (p) => required(p.disposeFileSyncTargets)(plan),
  previewApply: (p) => required(p.previewApply)(plan, { reconcile: false }),
  apply: (p) => p.apply(plan, { reconcile: true }),
  restart: (p) => p.restart(target),
  reconcileAppNetworks: (p) => required(p.reconcileAppNetworks)(target, [plan], ["site.lndo.site"]),
  resume: (p) => required(p.resume)(target, identity),
  suspend: (p) => required(p.suspend)(target, identity),
  waitForExit: (p) => p.waitForExit(target),
  bringDown: (p) => p.bringDown(target, { containers: "remove", volumes: false }),
  bringDownObserved: (p) =>
    p.bringDownObserved(
      { ...target, providerId: plan.provider, status: "running", publications: { status: "unknown" } },
      "remove",
    ),
  quiesceForFileSync: (p) => required(p.quiesceForFileSync)(target),
  readContainerSecrets: (p) => p.readContainerSecrets(target, { services: [] }),
  exec: (p) => p.exec(target, command),
  execStream: (p) => Stream.runCollect(p.execStream(target, command)),
  run: (p) => p.run(run),
  runStream: (p) => Stream.runCollect(p.runStream(run)),
  runEphemeralService: (p) =>
    Stream.runCollect(required(p.runEphemeralService)({ ...target, plan }, command)),
  exportVolume: (p) => Stream.runCollect(p.exportVolume(volume)),
  importVolume: (p) => p.importVolume({ target: volume, archive: Stream.empty, beforeCommit: Effect.void }),
  logs: (p) => Stream.runCollect(p.logs(target, { follow: false })),
  inspect: (p) => p.inspect(target),
  list: (p) => p.list({}),
  snapshotVolume: (p) => p.snapshotVolume({ volume }),
  removeVolumeSnapshot: (p) => required(p.removeVolumeSnapshot)(snapshot),
  listVolumeSnapshots: (p) => required(p.listVolumeSnapshots)(),
  inspectVolumeSnapshot: (p) => required(p.inspectVolumeSnapshot)(snapshot),
  restoreVolume: (p) => p.restoreVolume({ snapshot, target: volume, expectedTargetGeneration: "generation" }),
  listVolumes: (p) => p.listVolumes({}),
  locateVolume: (p) => p.locateVolume(volume),
  volumeHolders: (p) => p.volumeHolders(volume),
  adoptDataRoot: (p) => required(p.adoptDataRoot)(plan, () => Effect.succeed(undefined)),
  inspectResourceNames: (p) => required(p.inspectResourceNames)({ kind: "volume", limit: 1 }),
  observeVolume: (p) => required(p.observeVolume)(target, destination),
  observeBoundVolume: (p) =>
    required(p.observeBoundVolume)({ ...target, expectedContainerId: "native-id" }, destination),
  adoptVolume: (p) => required(p.adoptVolume)(target, destination),
  removeVolume: (p) => p.removeVolume(volume, "generation"),
  copyToService: (p) => p.copyToService(target, { sourcePath: plan.root, targetPath: destination }),
  copyFromService: (p) => Stream.runCollect(p.copyFromService(target, { sourcePath: destination })),
  exportArtifact: (p) => Stream.runCollect(p.exportArtifact(artifact)),
  importArtifact: (p) => p.importArtifact(Stream.empty),
} satisfies Readonly<Record<ProviderErrorMember, Invoke>>;
