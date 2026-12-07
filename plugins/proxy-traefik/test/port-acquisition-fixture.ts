import { expect } from "bun:test";
import { GlobalAppError, ServiceStartError } from "@lando/sdk/errors";
import { ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect } from "effect";
import { type AcquisitionState, readAcquisitionState } from "../src/port-acquisition-state.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import type { ProxyFileSystem, ProxyPaths } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

export const router = {
  httpPort: 46080,
  httpsPort: 46443,
  httpFallbacks: [46081, 46082],
  httpsFallbacks: [46444, 46445],
} as const;
export const config = { defaultDomain: "lndo.site", router };
export const common = {
  fingerprint: {
    http: [router.httpPort, ...router.httpFallbacks],
    https: [router.httpsPort, ...router.httpsFallbacks],
    bindAddress: "127.0.0.1",
  },
} as const;
export const direct = {
  ...common,
  mode: "direct",
  httpPort: 46080,
  httpsPort: 46443,
} as const satisfies AcquisitionState;
export const fallback = {
  ...common,
  mode: "fallback",
  httpPort: 46081,
  httpsPort: 46444,
  fallbackReasons: { http: "occupied", https: "occupied" },
} as const satisfies AcquisitionState;

export const fixture = (
  platform: ProxyPaths["platform"] = "linux",
  options: {
    readonly rootless?: boolean;
    readonly hostDeniesPreferred?: boolean;
    readonly unreachable?: boolean;
    readonly onTcpProbe?: Effect.Effect<void>;
    readonly unclassifiedFailure?: boolean;
    readonly reportThreshold?: boolean;
  } = {},
) => {
  const paths = { platform, globalAppRoot: "/lando/global" };
  const files = new Map<string, string>();
  const own = new Set<number>();
  const foreign = new Set<number>();
  const ownershipRequests: number[][] = [];
  const probedPorts: number[] = [];
  const procReads: string[] = [];
  const record = async (path: string) => {
    procReads.push(path);
    return undefined;
  };
  const applied: AcquisitionState[] = [];
  let ownershipFails = false;
  let refusePreferred = false;
  let running = true;
  let engineFingerprint = "first-engine";
  const fileSystem: ProxyFileSystem = {
    mkdir: () => Effect.void,
    exists: (path) => Effect.succeed(files.has(path)),
    readDir: () => Effect.succeed([]),
    readText: (path) => {
      const content = files.get(path);
      return content === undefined ? Effect.fail(new Error("missing fixture file")) : Effect.succeed(content);
    },
    writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
    writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
    remove: (path) => Effect.sync(() => void files.delete(path)),
  };
  const service = makeTraefikRouterService({
    stateStore: makeAckStore([]),
    paths,
    fileSystem,
    certificateAuthority: makeTestCertificateAuthority(),
    procWalk: { names: record, text: record, link: record },
    probeBind: (_host, port) =>
      Effect.sync(() => {
        probedPorts.push(port);
        return options.hostDeniesPreferred && (port === 781 || port === 782)
          ? { kind: "EACCES" as const, code: "EACCES" }
          : foreign.has(port) || (platform !== "win32" && own.has(port))
            ? { kind: "EADDRINUSE" as const, code: "EADDRINUSE" }
            : { kind: "success" as const };
      }),
    probeTcpOpen: () => (options.onTcpProbe ?? Effect.void).pipe(Effect.as(options.unreachable !== true)),
    probeForward: () => Effect.succeed({ kind: "success" as const }),
    globalApp: {
      publishEngine: () =>
        Effect.sync(() => ({
          providerId: ProviderId.make("podman"),
          rootless: options.rootless ?? true,
          fingerprint: engineFingerprint,
        })),
      occupiedPublishPorts: (ports) =>
        Effect.succeed(ports.filter((port) => own.has(port) || foreign.has(port))),
      ownedPublishPorts: (serviceId, ports) => {
        expect(serviceId).toBe(ServiceName.make("traefik"));
        ownershipRequests.push([...ports]);
        return ownershipFails
          ? Effect.fail(new Error("provider unavailable"))
          : Effect.succeed(ports.filter((port) => own.has(port)));
      },
      observePublishPorts: (serviceId, ports) => {
        expect(serviceId).toBe(ServiceName.make("traefik"));
        ownershipRequests.push([...ports]);
        if (ownershipFails)
          return Effect.fail(
            new GlobalAppError({
              message: "Provider unavailable.",
              operation: "observePublishPorts",
              remediation: "Retry.",
            }),
          );
        const owned = ports.filter((port) => own.has(port));
        return Effect.succeed({ owned, running: running ? owned : [] });
      },
      ensureRunning: Effect.fnUntraced(function* () {
        const state = yield* readAcquisitionState(fileSystem, paths);
        if (state !== undefined) applied.push(state);
        if (options.unclassifiedFailure && state?.httpPort === 781)
          return yield* Effect.fail(new Error("Unclassified global start failure"));
        const refused = state?.httpPort === 781 ? 781 : state?.httpsPort === 782 ? 782 : undefined;
        if (refusePreferred && refused !== undefined) {
          return yield* new GlobalAppError({
            message: "Global start failed.",
            operation: "ensureRunning",
            remediation: "Retry.",
            cause: new ServiceStartError({
              message: "Publication was refused.",
              providerId: "podman",
              operation: "start",
              service: ServiceName.make("traefik"),
              remediation: "Retry.",
              publishRefusal: {
                reason: "permission-denied",
                hostPorts: [refused],
                ...(options.reportThreshold === false ? {} : { unprivilegedPortStart: 1024 }),
              },
            }),
          });
        }
        return [{ name: "traefik", state: "running", endpoints: [] }];
      }),
    },
  });
  return {
    service,
    own,
    foreign,
    applied,
    ownershipRequests,
    probedPorts,
    procReads,
    refusePreferred: (refuse = true) => {
      refusePreferred = refuse;
    },
    changeEngine: () => {
      engineFingerprint = "new-engine";
    },
    stopRouter: () => {
      running = false;
    },
    failOwnership: () => {
      ownershipFails = true;
    },
    seed: <Persisted extends Pick<AcquisitionState, "httpPort" | "httpsPort">>(record: Persisted) => {
      files.set(acquisitionStateFile(paths), JSON.stringify(record));
      own.add(record.httpPort);
      own.add(record.httpsPort);
    },
    state: () => Effect.runPromise(readAcquisitionState(fileSystem, paths)),
  };
};
