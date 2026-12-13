import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { removeRuntimeContainer } from "@lando/container-runtime/container-removal";
import {
  type EngineHttpApi,
  type EngineHttpRequest,
  isSuccessStatus,
} from "@lando/container-runtime/engine-api";
import { apiResponseFailure, missingApi, missingRequest } from "@lando/container-runtime/engine-errors";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { causeMessage } from "@lando/sdk/errors";
import { LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { VolumeIdentity, listTempRootResources } from "./temp-root-resources.ts";

type Resource = {
  readonly kind: "container" | "network" | "volume";
  readonly id: string;
  readonly name: string | undefined;
  readonly state?: string;
  readonly label: string | undefined;
};

type ReapOptions = {
  readonly under: string;
  readonly yes: boolean;
  readonly endpoint: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

type ReapOutcome =
  | { readonly kind: "candidate" | "removed" | "absent" }
  | { readonly kind: "failed"; readonly reason: string };

const reapTempRootsEffect = Effect.fnUntraced(function* (options: ReapOptions, engineApi?: EngineHttpApi) {
  const context = {
    providerId: "podman",
    operation: "reapTempRoots",
    env: options.env,
    remediation: "Check the Podman socket and use --under to name the disposable test directory.",
  };
  const invalid = (message: string) => missingRequest(context, context.operation, message);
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
  const endpoint = options.endpoint.replace(/^unix:\/\//u, "");
  if (!isAbsolute(endpoint))
    return yield* invalid("LANDO_TEST_PODMAN_SOCKET must be an absolute socket path.");
  const send = (engineApi ?? makePodmanApiClient(endpoint, context)).request;
  if (send === undefined) return yield* missingApi(context, context.operation);
  const request = (input: EngineHttpRequest) => send(input).pipe(Effect.timeout("30 seconds"));
  const missing = (path: string) =>
    Effect.tryPromise({
      try: async () => {
        try {
          await lstat(path);
          return false;
        } catch (cause) {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return true;
          throw cause;
        }
      },
      catch: (cause) => invalid(`Cannot check ${path}: ${causeMessage(cause)}`),
    });

  const lists = yield* Effect.all(listTempRootResources({ api: { request: send }, context }), {
    concurrency: "unbounded",
  }).pipe(Effect.timeout("30 seconds"));
  const candidates: readonly Resource[] = [
    ...lists.container.map(({ Id, Names, State, Labels }) => ({
      kind: "container" as const,
      id: Id,
      name: Names?.[0]?.replace(/^\//u, ""),
      ...(State === undefined ? {} : { state: State }),
      label: Labels?.[LANDO_DATA_ROOT_LABEL],
    })),
    ...lists.network.map(({ Id, Name, Labels }) => ({
      kind: "network" as const,
      id: Id,
      name: Name,
      label: Labels?.[LANDO_DATA_ROOT_LABEL],
    })),
    ...lists.volume.map(({ Name, Labels }) => ({
      kind: "volume" as const,
      id: Name,
      name: Name,
      label: Labels?.[LANDO_DATA_ROOT_LABEL],
    })),
  ];
  const groups = new Map<string, Resource[]>();
  for (const resource of candidates) {
    if (resource.label === undefined || !isAbsolute(resource.label)) continue;
    const root = resolve(resource.label);
    const child = relative(under, root);
    if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) continue;
    const group = groups.get(root);
    if (group === undefined) groups.set(root, [resource]);
    else group.push(resource);
  }

  const remove = Effect.fnUntraced(function* (resource: Resource) {
    const path = `/${resource.kind}s/${encodeURIComponent(resource.id)}` as const;
    if (resource.kind === "container") {
      const stopped = yield* request({ method: "POST", path: `${path}/stop` });
      if (stopped.status === 404) return false;
      if (!isSuccessStatus(stopped.status) && stopped.status !== 304) {
        return yield* apiResponseFailure(
          context,
          context.operation,
          stopped,
          `Stop returned HTTP ${stopped.status}.`,
        );
      }
      return yield* removeRuntimeContainer({ request }, resource.id, context);
    }
    if (resource.kind === "volume") {
      // Volumes use names as native identifiers. Check the owner again in case the name was reused.
      const inspected = yield* request({ method: "GET", path });
      if (inspected.status === 404) return false;
      if (!isSuccessStatus(inspected.status)) {
        return yield* apiResponseFailure(
          context,
          context.operation,
          inspected,
          `Inspect returned HTTP ${inspected.status}.`,
        );
      }
      const volume = yield* Schema.decodeUnknownEffect(VolumeIdentity)(inspected.body);
      if (volume.Name !== resource.id || volume.Labels?.[LANDO_DATA_ROOT_LABEL] !== resource.label) {
        return yield* invalid("Volume identity or ownership changed after listing.");
      }
    }
    const deleted = yield* request({ method: "DELETE", path });
    if (deleted.status === 404) return false;
    if (!isSuccessStatus(deleted.status)) {
      return yield* apiResponseFailure(
        context,
        context.operation,
        deleted,
        `Remove returned HTTP ${deleted.status}.`,
      );
    }
    return true;
  });

  const orphanGroups = [];
  for (const [root, resources] of groups) {
    if (!(yield* missing(root))) continue;
    const orphans = [];
    for (const resource of resources) {
      if (resource.label !== undefined && resource.label !== root && !(yield* missing(resource.label)))
        continue;
      orphans.push(resource);
    }
    if (orphans.length > 0) orphanGroups.push({ root, orphans });
  }

  const reports = [];
  for (const { root, orphans } of orphanGroups) {
    const entries = [];
    for (const resource of orphans) {
      let outcome: ReapOutcome = { kind: "candidate" };
      if (options.yes) {
        const result = yield* Effect.result(
          Effect.gen(function* () {
            const label = resource.label;
            if (
              !(yield* missing(root)) ||
              (label !== undefined && label !== root && !(yield* missing(label)))
            ) {
              return yield* invalid("Data root reappeared after listing.");
            }
            return yield* remove(resource);
          }),
        );
        outcome =
          result._tag === "Failure"
            ? { kind: "failed", reason: causeMessage(result.failure) }
            : { kind: result.success ? "removed" : "absent" };
      }
      entries.push({ resource, outcome });
    }
    reports.push({ root, entries });
  }
  return {
    reports,
    exitCode: reports.some(({ entries }) => entries.some(({ outcome }) => outcome.kind === "failed")) ? 1 : 0,
  };
});

export const reapTempRoots = (options: ReapOptions, engineApi?: EngineHttpApi) =>
  Effect.runPromise(reapTempRootsEffect(options, engineApi));
