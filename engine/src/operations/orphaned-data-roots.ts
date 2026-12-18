import { resolve, relative, sep, isAbsolute as isAbsolutePath } from "node:path";
import { dataRootStateOf, isLocalEngineEndpoint } from "@lando/container-runtime/data-root-state";
import { sha256Hex } from "@lando/sdk/digest";
import {
  type DataRootResourceRemoval,
  EngineIdentity,
  type HostPlatform,
  ProviderId,
} from "@lando/sdk/schema";
import {
  PathsService,
  type ProviderError,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";

const OrphanedContainer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  app: Schema.optionalKey(Schema.String),
  service: Schema.optionalKey(Schema.String),
  running: Schema.Boolean,
});
const OrphanedNetwork = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

export const OrphanedDataRoot = Schema.Struct({
  dataRoot: Schema.String,
  provider: ProviderId,
  engine: EngineIdentity,
  containers: Schema.Array(OrphanedContainer),
  networks: Schema.Array(OrphanedNetwork),
  approval: Schema.String,
  approveCommand: Schema.String,
});
export type OrphanedDataRoot = typeof OrphanedDataRoot.Type;

export const OrphanScan = Schema.Struct({
  provider: ProviderId,
  status: Schema.Literals(["scanned", "skipped", "failed"]),
  reason: Schema.optionalKey(
    Schema.Literals(["unsupported", "engine-not-local", "runtime-not-running"]),
  ),
  endpoint: Schema.optionalKey(Schema.String),
  errorTag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type OrphanScan = typeof OrphanScan.Type;

export const OrphanResourceOutcome = Schema.Struct({
  kind: Schema.Literals(["container", "network", "volume"]),
  id: Schema.String,
  name: Schema.String,
  outcome: Schema.Literals(["removed", "absent", "changed", "failed"]),
  reason: Schema.optionalKey(Schema.String),
});
export type OrphanResourceOutcome = typeof OrphanResourceOutcome.Type;

export const OrphanOutcome = Schema.Struct({
  dataRoot: Schema.String,
  provider: ProviderId,
  approval: Schema.String,
  outcome: Schema.Literals(["reclaimed", "retained", "failed"]),
  reason: Schema.String,
  resources: Schema.Array(OrphanResourceOutcome),
});
export type OrphanOutcome = typeof OrphanOutcome.Type;

export type OrphanedRootEvidence = Omit<OrphanedDataRoot, "approval" | "approveCommand">;

interface DataRootResourceRow {
  readonly kind: "container" | "network" | "volume";
  readonly id: string;
  readonly name: string;
  readonly dataRoot: string;
}

/** Generic over the port so the reap script can pass volumes and a raw-API port. */
export interface DataRootResourcePort<R extends DataRootResourceRow> {
  readonly list: Effect.Effect<ReadonlyArray<R>, ProviderError>;
  readonly remove: (
    resource: R,
    stillOrphaned: Effect.Effect<boolean>,
  ) => Effect.Effect<DataRootResourceRemoval, ProviderError>;
}

export interface OrphanedRootGroup<R extends DataRootResourceRow> {
  readonly dataRoot: string;
  readonly resources: ReadonlyArray<R>;
}

export interface OrphanReclaimResult {
  readonly outcome: OrphanOutcome["outcome"];
  readonly reason: string;
  readonly resources: ReadonlyArray<OrphanResourceOutcome>;
}

/** `"v1:" + 32 hex`, bound to the root, provider, engine fingerprint, and exact resource ids. */
export const approvalTokenOf = (row: OrphanedRootEvidence): string => {
  const key = JSON.stringify([
    row.dataRoot,
    row.provider,
    row.engine.fingerprint,
    row.containers.map(({ id }) => id).sort(),
    row.networks.map(({ id }) => id).sort(),
  ]);
  return `v1:${sha256Hex(key).slice(0, 32)}`;
};

const approveCommandOf = (approval: string): string =>
  `lando apps:gc --prune --approve ${approval}`;

export interface OrphanedRootsOptions {
  readonly ownDataRoot?: string;
  readonly endpoint?: string;
  readonly platform: HostPlatform;
  readonly within?: string;
}

/** Group resources by data root, keeping only roots proven missing on a local endpoint. */
export const orphanedRootsOf = <R extends DataRootResourceRow>(
  port: Pick<DataRootResourcePort<R>, "list">,
  options: OrphanedRootsOptions,
): Effect.Effect<ReadonlyArray<OrphanedRootGroup<R>>, ProviderError> =>
  Effect.gen(function* () {
    if (options.endpoint !== undefined && !isLocalEngineEndpoint(options.endpoint)) return [];
    const listed = yield* port.list;
    const within = options.within === undefined ? undefined : resolve(options.within);
    const grouped = new Map<string, R[]>();
    for (const resource of listed) {
      if (resource.dataRoot.length === 0) continue;
      if (options.ownDataRoot !== undefined && resource.dataRoot === options.ownDataRoot) continue;
      if (within !== undefined) {
        const root = resolve(resource.dataRoot);
        const child = relative(within, root);
        if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolutePath(child)) continue;
      }
      const group = grouped.get(resource.dataRoot);
      if (group === undefined) grouped.set(resource.dataRoot, [resource]);
      else group.push(resource);
    }
    const missing: OrphanedRootGroup<R>[] = [];
    for (const [dataRoot, resources] of grouped) {
      const state = yield* dataRootStateOf(dataRoot, options.platform);
      if (state === "missing") missing.push({ dataRoot, resources });
    }
    return missing;
  });

const kindOrder = { container: 0, network: 1, volume: 2 } as const;

/** Reclaim one root's resources: containers first, then networks, then volumes. */
export const reclaimOrphanedRoot = <R extends DataRootResourceRow>(
  port: Pick<DataRootResourcePort<R>, "remove">,
  resources: ReadonlyArray<R>,
  platform: HostPlatform,
): Effect.Effect<OrphanReclaimResult, never> =>
  Effect.gen(function* () {
    const ordered = [...resources].sort((left, right) => kindOrder[left.kind] - kindOrder[right.kind]);
    const outcomes: OrphanResourceOutcome[] = [];
    for (const resource of ordered) {
      const stillOrphaned = dataRootStateOf(resource.dataRoot, platform).pipe(
        Effect.map((state) => state === "missing"),
      );
      const result = yield* Effect.result(port.remove(resource, stillOrphaned));
      if (Result.isSuccess(result)) {
        outcomes.push({
          kind: resource.kind,
          id: resource.id,
          name: resource.name,
          outcome: result.success,
        });
      } else {
        outcomes.push({
          kind: resource.kind,
          id: resource.id,
          name: resource.name,
          outcome: "failed",
          reason: result.failure.message,
        });
      }
    }
    if (outcomes.every(({ outcome }) => outcome === "removed" || outcome === "absent"))
      return {
        outcome: "reclaimed" as const,
        reason: "Reclaimed every container and network left by the missing data root.",
        resources: outcomes,
      };
    const dataRoot = resources[0]?.dataRoot;
    const rootState = dataRoot === undefined ? "unknown" : yield* dataRootStateOf(dataRoot, platform);
    if (outcomes.some(({ outcome }) => outcome === "changed") && rootState !== "missing")
      return {
        outcome: "retained" as const,
        reason: "The data root exists again.",
        resources: outcomes,
      };
    const failure = outcomes.find(({ outcome }) => outcome === "failed");
    return {
      outcome: "failed" as const,
      reason:
        failure?.reason ??
        "A resource changed after confirmation; run apps:gc again.",
      resources: outcomes,
    };
  });

/**
 * Scan observed providers for containers and networks whose data-root label names a missing root.
 * Never calls getStatus and never launches a runtime; a provider failure stays isolated to its row.
 */
export const scanOrphanedDataRoots = Effect.fn("OrphanedDataRoots.scan")(function* (
  observed: ReadonlyArray<{ readonly providerId: ProviderId; readonly runtimeObserved: boolean }>,
) {
  const registry = yield* RuntimeProviderRegistry;
  const paths = yield* PathsService;
  const rows: OrphanedDataRoot[] = [];
  const scans: OrphanScan[] = [];
  for (const entry of observed) {
    const provider = entry.providerId;
    if (!entry.runtimeObserved) {
      scans.push({ provider, status: "skipped", reason: "runtime-not-running" });
      continue;
    }
    const selected = yield* Effect.result(registry.select(provider));
    if (Result.isFailure(selected)) {
      scans.push({
        provider,
        status: "failed",
        errorTag: selected.failure._tag,
        message: selected.failure.message,
      });
      continue;
    }
    const runtime = selected.success;
    const endpoint = runtime.engineIdentity?.endpoint;
    if (runtime.capabilities.dataRootResources !== true) {
      scans.push({
        provider,
        status: "skipped",
        reason: "unsupported",
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      continue;
    }
    if (runtime.engineIdentity === undefined || !isLocalEngineEndpoint(runtime.engineIdentity.endpoint)) {
      scans.push({
        provider,
        status: "skipped",
        reason: "engine-not-local",
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      continue;
    }
    const list = runtime.listDataRootResources;
    const remove = runtime.removeDataRootResource;
    if (list === undefined || remove === undefined) {
      scans.push({
        provider,
        status: "skipped",
        reason: "unsupported",
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      continue;
    }
    const groups = yield* Effect.result(
      orphanedRootsOf(
        { list },
        {
          ownDataRoot: paths.roots.userDataRoot,
          endpoint: runtime.engineIdentity.endpoint,
          platform: paths.platform,
        },
      ),
    );
    if (Result.isFailure(groups)) {
      scans.push({
        provider,
        status: "failed",
        endpoint: runtime.engineIdentity.endpoint,
        errorTag: groups.failure._tag,
        message: groups.failure.message,
      });
      continue;
    }
    scans.push({ provider, status: "scanned", endpoint: runtime.engineIdentity.endpoint });
    for (const group of groups.success) {
      const containers = group.resources
        .filter((resource) => resource.kind === "container")
        .map((resource) => ({
          id: resource.id,
          name: resource.name,
          ...("app" in resource && resource.app !== undefined ? { app: resource.app } : {}),
          ...("service" in resource && resource.service !== undefined ? { service: resource.service } : {}),
          running: "running" in resource && resource.running === true,
        }));
      const networks = group.resources
        .filter((resource) => resource.kind === "network")
        .map((resource) => ({ id: resource.id, name: resource.name }));
      if (containers.length === 0 && networks.length === 0) continue;
      const evidence = {
        dataRoot: group.dataRoot,
        provider,
        engine: runtime.engineIdentity,
        containers,
        networks,
      };
      const approval = approvalTokenOf(evidence);
      rows.push({ ...evidence, approval, approveCommand: approveCommandOf(approval) });
    }
  }
  return { rows, scans };
});
