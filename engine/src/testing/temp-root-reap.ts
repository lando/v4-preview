import { realpath, stat } from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";
import {
  type EngineDataRootResource,
  makeDataRootResources,
} from "@lando/container-runtime/data-root-resources";
import { isLocalEngineEndpoint } from "@lando/container-runtime/data-root-state";
import type { EngineHttpApi, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { missingRequest } from "@lando/container-runtime/engine-errors";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { normalizeHostPlatform } from "@lando/paths";
import { causeMessage } from "@lando/sdk/errors";
import { Effect } from "effect";
import { orphanedRootsOf, reclaimOrphanedRoot } from "../operations/orphaned-data-roots.ts";

type ReapOptions = {
  readonly under: string;
  readonly yes: boolean;
  readonly endpoint: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

type ReapResource = {
  readonly kind: "container" | "network" | "volume";
  readonly id: string;
  readonly name: string;
  readonly state?: string;
  readonly label: string;
};

type ListedReapResource = EngineDataRootResource & { readonly listedDataRoot: string };

type ReapOutcome =
  | { readonly kind: "candidate" | "removed" | "absent" | "skipped" }
  | { readonly kind: "failed"; readonly reason: string };

const toReapResource = (resource: EngineDataRootResource): ReapResource => ({
  kind: resource.kind,
  id: resource.id,
  name: resource.name,
  ...(resource.kind === "container" && resource.state !== undefined ? { state: resource.state } : {}),
  label: resource.dataRoot,
});

const reapOutcomeOf = (
  outcome: "removed" | "absent" | "changed" | "failed",
  reason: string | undefined,
): ReapOutcome => {
  switch (outcome) {
    case "removed":
      return { kind: "removed" };
    case "absent":
      return { kind: "absent" };
    case "changed":
      return { kind: "skipped" };
    case "failed":
      return { kind: "failed", reason: reason ?? "Remove failed." };
    default:
      return outcome satisfies never;
  }
};

const reapTempRootsEffect = Effect.fnUntraced(function* (options: ReapOptions, engineApi?: EngineHttpApi) {
  const context: ProviderErrorContext = {
    providerId: "podman",
    env: options.env,
    remediation: "Check the Podman socket and use --under to name the disposable test directory.",
  };
  const invalid = (message: string) => missingRequest(context, "reapTempRoots", message);
  const under = yield* Effect.tryPromise({
    try: () => realpath(resolve(options.under)),
    catch: (cause) => invalid(`Cannot resolve --under: ${causeMessage(cause)}`),
  });
  const directory = yield* Effect.tryPromise({
    try: () => stat(under),
    catch: (cause) => invalid(`Cannot inspect --under: ${causeMessage(cause)}`),
  });
  if (!directory.isDirectory() || under === parse(under).root) {
    return yield* invalid("--under must name a directory other than the filesystem root.");
  }
  if (!isLocalEngineEndpoint(options.endpoint)) {
    return yield* invalid("LANDO_TEST_PODMAN_SOCKET must name a local Unix socket or Windows named pipe.");
  }
  const endpoint = options.endpoint.replace(/^unix:\/\//u, "");
  if (!isAbsolute(endpoint))
    return yield* invalid("LANDO_TEST_PODMAN_SOCKET must be an absolute socket path.");
  const api = engineApi ?? makePodmanApiClient(endpoint, context);
  const resources = makeDataRootResources(api, context);
  const port = {
    list: resources.list(["container", "network", "volume"]).pipe(
      Effect.map((rows) =>
        rows.flatMap((resource) => {
          if (!isAbsolute(resource.dataRoot)) return [];
          return [
            {
              ...resource,
              listedDataRoot: resource.dataRoot,
              dataRoot: resolve(resource.dataRoot),
            } satisfies ListedReapResource,
          ];
        }),
      ),
    ),
    remove: (resource: ListedReapResource, stillOrphaned: Effect.Effect<boolean>) => {
      const { listedDataRoot, ...listed } = resource;
      return resources.remove({ ...listed, dataRoot: listedDataRoot }, stillOrphaned);
    },
  };
  const platform = normalizeHostPlatform();
  const groups = yield* orphanedRootsOf(port, {
    endpoint: options.endpoint,
    platform,
    within: under,
  });
  const reports = [];
  let failed = false;
  for (const group of groups) {
    const entries: { readonly resource: ReapResource; readonly outcome: ReapOutcome }[] = [];
    if (!options.yes) {
      for (const resource of group.resources)
        entries.push({ resource: toReapResource(resource), outcome: { kind: "candidate" } });
    } else {
      const reclaimed = yield* reclaimOrphanedRoot(port, group.resources, platform);
      for (const outcome of reclaimed.resources) {
        const resource = group.resources.find(
          (candidate) =>
            candidate.kind === outcome.kind && candidate.id === outcome.id && candidate.name === outcome.name,
        );
        if (resource === undefined) continue;
        const mapped = reapOutcomeOf(outcome.outcome, outcome.reason);
        if (mapped.kind === "failed") failed = true;
        entries.push({ resource: toReapResource(resource), outcome: mapped });
      }
    }
    reports.push({ root: group.dataRoot, entries });
  }
  return { reports, exitCode: failed ? 1 : 0 };
});

export const reapTempRoots = (options: ReapOptions, engineApi?: EngineHttpApi) =>
  Effect.runPromise(reapTempRootsEffect(options, engineApi));
