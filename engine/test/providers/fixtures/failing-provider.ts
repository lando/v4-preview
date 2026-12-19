import { ProviderUnavailableError, ServiceStartError } from "@lando/sdk/errors";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { canary, errorFields } from "./error-registry.ts";

export const memberError = new ServiceStartError({
  ...errorFields,
  service: canary,
  logTail: { service: canary, lines: [canary], truncated: true, exitCode: 7, timedOut: true },
});
export const availabilityError = new ProviderUnavailableError(errorFields);

export const failingProvider = (): Required<RuntimeProviderShape> => {
  const fail = () => Effect.fail(memberError);
  const stream = () => Stream.fail(memberError);
  return {
    ...TestRuntimeProvider,
    runtimeIdentity: "test-runtime",
    engineIdentity: { fingerprint: "test", endpoint: "unix:///test.sock" },
    advisories: [],
    healthyDependencyContinuation: true,
    describeCreateConfig: () => ({ status: "invalid", field: canary, reason: canary, remediation: canary }),
    isAvailable: Effect.fail(availabilityError),
    appliedPlans: fail(),
    cleanupOwnedResources: fail,
    listDataRootResources: Effect.fail(memberError),
    removeDataRootResource: fail,
    planHostChanges: fail,
    setup: fail,
    ensureReady: fail(),
    getStatus: fail(),
    getVersions: fail(),
    occupiedPublishPorts: fail,
    matchingPublishPorts: fail,
    openHostProxyBridge: fail,
    openAgentSocketBridge: fail,
    buildArtifact: fail,
    pullArtifact: fail,
    removeArtifact: fail,
    listArtifacts: () => Effect.fail(availabilityError),
    inspectAppliedFileSync: fail,
    prepareFileSyncTargets: fail,
    quiesceRetainedFileSync: fail,
    disposeFileSyncTargets: fail,
    apply: fail,
    restart: fail,
    reconcileAppNetworks: fail,
    resume: fail,
    suspend: fail,
    waitForExit: fail,
    bringDown: fail,
    bringDownObserved: fail,
    quiesceForFileSync: fail,
    readAppEnvironment: fail,
    exec: fail,
    execStream: stream,
    run: fail,
    runStream: stream,
    runEphemeralService: stream,
    logs: stream,
    inspect: fail,
    list: fail,
    snapshotVolume: fail,
    removeVolumeSnapshot: fail,
    listVolumeSnapshots: fail,
    restoreVolume: fail,
    listVolumes: fail,
    locateVolume: fail,
    volumeHolders: fail,
    adoptDataRoot: fail,
    inspectResourceNames: fail,
    observeVolume: fail,
    observeBoundVolume: fail,
    adoptVolume: fail,
    removeVolume: fail,
    copyToService: fail,
    copyFromService: stream,
    exportVolume: stream,
    importVolume: fail,
    exportArtifact: stream,
    importArtifact: fail,
  };
};
