import { type ServiceRunStatus, isIdleRunStatus } from "@lando/sdk/schema";
import { Effect } from "effect";

import {
  ROUTE_FILE_PREFIX,
  ROUTE_FILE_SUFFIX,
  dynamicConfigDir,
  joinFor,
  routingStateFile,
} from "./proxy-paths.ts";
import type { ProxyFileSystem, TraefikProxyDependencies } from "./proxy-types.ts";
import { isOwnerRouteFileName, parseRouteFileMetadata } from "./route-file-metadata.ts";
import { DEFAULT_AUTHORITY_PORTS, authorityPortsFrom, persistedAuthorities } from "./routing.ts";

const isConcurrentRemoval = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "_tag" in cause && cause._tag === "FileNotFoundError";

const readMarkerPorts = (fileSystem: ProxyFileSystem, path: string) =>
  fileSystem.readText(path).pipe(
    Effect.map((text) => authorityPortsFrom(text.split("\n"))),
    Effect.catch((cause) => (isConcurrentRemoval(cause) ? Effect.succeed(undefined) : Effect.fail(cause))),
  );

/** Ingress evidence for a different pair cannot survive a new acquisition. */
export const invalidateStaleRoutingMarker = Effect.fnUntraced(function* (
  { fileSystem, paths }: Pick<TraefikProxyDependencies, "fileSystem" | "paths">,
  pair: { readonly httpPort: number; readonly httpsPort: number },
) {
  const path = routingStateFile(paths);
  if (!(yield* fileSystem.exists(path))) return;
  const ports = yield* readMarkerPorts(fileSystem, path);
  if (ports !== undefined && (ports.http !== pair.httpPort || ports.https !== pair.httpsPort)) {
    yield* fileSystem
      .remove(path)
      .pipe(Effect.catch((cause) => (isConcurrentRemoval(cause) ? Effect.void : Effect.fail(cause))));
  }
});

/** Only a container that provably holds no runtime resources is `stopped`; a restarting or paused one may still own its ports. */
export const traefikStateFromRun = (status: ServiceRunStatus): "running" | "stopped" | "unknown" =>
  status === "running" ? "running" : isIdleRunStatus(status) ? "stopped" : "unknown";

export const observeTraefikState = Effect.fn("TraefikRouter.observeState")(function* (
  dependencies: Pick<TraefikProxyDependencies, "readTraefikState">,
) {
  const read = dependencies.readTraefikState;
  if (read === undefined) return "unknown" as const;
  return yield* Effect.suspend(read).pipe(Effect.catch(() => Effect.succeed("unknown" as const)));
});

export const persistedStatus = Effect.fnUntraced(function* (dependencies: TraefikProxyDependencies) {
  const directory = dynamicConfigDir(dependencies.paths);
  const statePath = routingStateFile(dependencies.paths);
  if (!(yield* dependencies.fileSystem.exists(directory))) {
    return { state: "stopped" as const, authorities: [], configuredApps: [] };
  }

  const marker = yield* dependencies.fileSystem.exists(statePath);
  const runtime = marker ? yield* observeTraefikState(dependencies) : "unknown";
  const markerPorts =
    runtime === "running" ? yield* readMarkerPorts(dependencies.fileSystem, statePath) : undefined;
  const running = markerPorts !== undefined;
  const ports = markerPorts ?? DEFAULT_AUTHORITY_PORTS;
  const routeFiles = (yield* dependencies.fileSystem.readDir(directory)).filter(
    (file) => file.startsWith(ROUTE_FILE_PREFIX) && file.endsWith(ROUTE_FILE_SUFFIX),
  );
  const entries = yield* Effect.forEach(routeFiles, (file) =>
    dependencies.fileSystem.readText(joinFor(dependencies.paths)(directory, file)).pipe(
      Effect.map((content) => {
        if (!isOwnerRouteFileName(file)) return undefined;
        const metadata = parseRouteFileMetadata(content);
        if (metadata === undefined) return undefined;
        return {
          app: metadata.app,
          authorities: persistedAuthorities(content, ports),
        };
      }),
      Effect.catch((cause) => (isConcurrentRemoval(cause) ? Effect.succeed(undefined) : Effect.fail(cause))),
    ),
  );
  const presentEntries = entries.filter((entry) => entry !== undefined);
  return {
    state: running ? ("running" as const) : ("stopped" as const),
    ...(running ? { ports } : {}),
    authorities: presentEntries.flatMap((entry) => entry.authorities),
    configuredApps: presentEntries.map((entry) => entry.app),
  };
});
