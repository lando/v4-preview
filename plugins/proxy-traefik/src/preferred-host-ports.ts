import { readFile } from "node:fs/promises";

import { globalAppRootPath } from "@lando/paths";
import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import type { HostPlatform } from "@lando/sdk/schema";
import { Effect } from "effect";

import {
  commLooksLikeRootlessport,
  normalizeProcExe,
  resolveRuntimeBinDir,
  runtimeBinDirOfExe,
  runtimeDataRootOf,
} from "./leftover-proxy-ports-linux.ts";
import { probeTcp } from "./loopback-probe.ts";
import { DESIRED_HTTPS_PORT, DESIRED_HTTP_PORT } from "./port-acquisition.ts";
import {
  type OccupancyHolderIdentity,
  type OccupancyHolderInput,
  classifyOccupancyHolder,
  solutionsForOccupancyHolder,
} from "./preferred-host-ports-holders.ts";
import {
  type PreferredHostPortHolderKind,
  classifyPreferredHostHolderKind,
  identifyAnyPortHolder,
} from "./preferred-host-ports-linux.ts";
import { systemProcWalk } from "./proc-walk.ts";
import { acquisitionStateFile } from "./proxy-paths.ts";
import type { ProxyPaths } from "./proxy-types.ts";

export type PreferredHostPortKind = PreferredHostPortHolderKind;

export interface PreferredHostPortSnapshot {
  readonly port: number;
  readonly listening: boolean;
  readonly comm?: string;
  readonly pid?: number;
  readonly cmdline?: string;
  readonly exe?: string;
  readonly ownerRuntimeBinDir?: string;
  readonly kind?: PreferredHostPortKind;
}

export interface PreferredHostPortReaders {
  readonly readPort: (
    port: number,
    platform: HostPlatform,
    runtimeBinDir?: string,
  ) => Promise<PreferredHostPortSnapshot>;
}

const LOOPBACK_HOST = "127.0.0.1" as const;
const TCP_PROBE_MS = 200;
const PREFERRED_PORTS = [DESIRED_HTTP_PORT, DESIRED_HTTPS_PORT] as const;

type AcquisitionClaim = {
  readonly mode?: string;
  readonly httpPort?: number;
  readonly httpsPort?: number;
};

const idleSnapshot = (port: number): PreferredHostPortSnapshot => ({
  port,
  listening: false,
});

const readPort = async (
  port: number,
  platform: HostPlatform,
  runtimeBinDir?: string,
): Promise<PreferredHostPortSnapshot> => {
  const tcp = await probeTcp({ host: LOOPBACK_HOST, port, timeoutMs: TCP_PROBE_MS });
  if (tcp === "refused") return idleSnapshot(port);
  if (platform !== "linux" && platform !== "wsl") return { port, listening: true };

  const holder = await identifyAnyPortHolder({ address: LOOPBACK_HOST, port });
  if (holder === undefined) return { port, listening: true };

  const exeRaw = commLooksLikeRootlessport(holder.comm)
    ? await systemProcWalk.link(`/proc/${String(holder.pid)}/exe`)
    : undefined;
  const exe = exeRaw === undefined || exeRaw.length === 0 ? undefined : normalizeProcExe(exeRaw);
  const kind = classifyPreferredHostHolderKind(
    { comm: holder.comm, ...(exe === undefined ? {} : { exe }) },
    runtimeBinDir,
  );
  const ownerRuntimeBinDir = exe === undefined ? undefined : runtimeBinDirOfExe(exe);
  return {
    port,
    listening: true,
    comm: holder.comm,
    pid: holder.pid,
    ...(holder.cmdline === undefined ? {} : { cmdline: holder.cmdline }),
    ...(exe === undefined ? {} : { exe }),
    ...(ownerRuntimeBinDir === undefined ? {} : { ownerRuntimeBinDir }),
    ...(kind === undefined ? {} : { kind }),
  };
};

const systemReaders: PreferredHostPortReaders = { readPort };

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

const claimFromUnknown = (value: unknown): AcquisitionClaim | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const mode = "mode" in value && typeof value.mode === "string" ? value.mode : undefined;
  const httpPort = "httpPort" in value ? optionalNumber(value.httpPort) : undefined;
  const httpsPort = "httpsPort" in value ? optionalNumber(value.httpsPort) : undefined;
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(httpPort === undefined ? {} : { httpPort }),
    ...(httpsPort === undefined ? {} : { httpsPort }),
  };
};

const resolveClaim = (input: {
  readonly userDataRoot: string | undefined;
  readonly platform: HostPlatform;
}): Effect.Effect<AcquisitionClaim | undefined> => {
  if (input.userDataRoot === undefined) return Effect.succeed(undefined);
  const paths: ProxyPaths = {
    platform: input.platform,
    globalAppRoot: globalAppRootPath(input.userDataRoot, input.platform),
  };
  return Effect.tryPromise(async () =>
    claimFromUnknown(JSON.parse(await readFile(acquisitionStateFile(paths), "utf8"))),
  ).pipe(Effect.catch(() => Effect.succeed(undefined)));
};

const claimsPort = (claim: AcquisitionClaim | undefined, port: number): boolean =>
  claim !== undefined &&
  (claim.mode === "socket-helper" || claim.httpPort === port || claim.httpsPort === port);

const isLeftoverRootlessport = (snapshot: PreferredHostPortSnapshot): boolean =>
  snapshot.kind === "leftover-rootlessport" ||
  (snapshot.kind === undefined && snapshot.comm !== undefined && commLooksLikeRootlessport(snapshot.comm));

const isOtherDataRootRouter = (snapshot: PreferredHostPortSnapshot): boolean =>
  snapshot.kind === "other-data-root-router";

const peerRouterSolutions = (dataRoot: string | undefined) => [
  {
    kind: "manual" as const,
    description:
      "Another Lando install's live router holds these preferred ports. Do not stop that rootlessport process from this data root.",
  },
  {
    kind: "manual" as const,
    description:
      dataRoot === undefined
        ? "Stop the other Lando install's global services, or use this install's fallback ports under router:."
        : `Stop the Lando install whose data root is ${dataRoot} (run \`lando global:stop\` with \`LANDO_USER_DATA_ROOT\` set to that root), or use this install's fallback ports under router:.`,
  },
];

const holderInputOf = (snapshot: PreferredHostPortSnapshot): OccupancyHolderInput => ({
  ...(snapshot.comm === undefined ? {} : { comm: snapshot.comm }),
  ...(snapshot.cmdline === undefined ? {} : { cmdline: snapshot.cmdline }),
});

const identityOf = (snapshot: PreferredHostPortSnapshot): OccupancyHolderIdentity => ({
  ...(snapshot.comm === undefined ? {} : { comm: snapshot.comm }),
  ...(snapshot.pid === undefined ? {} : { pid: snapshot.pid }),
});

const occupancyContext = (
  occupied: ReadonlyArray<PreferredHostPortSnapshot>,
  holder: string,
  identity: OccupancyHolderIdentity,
): Record<string, string | ReadonlyArray<string>> => ({
  host: LOOPBACK_HOST,
  ports: occupied.map((item) => String(item.port)),
  holder,
  ...(identity.comm === undefined ? {} : { comm: identity.comm }),
  ...(identity.pid === undefined ? {} : { pid: String(identity.pid) }),
});

export const makePreferredHostPortsCheck = (
  readers: PreferredHostPortReaders = systemReaders,
): PluginDoctorCheckContribution => ({
  id: "preferred-host-ports",
  run: Effect.fnUntraced(function* (input) {
    const claim = yield* resolveClaim(input);
    const runtimeBinDir = yield* Effect.promise(() =>
      resolveRuntimeBinDir(input.userDataRoot, input.platform),
    );
    const snapshots = yield* Effect.forEach(
      PREFERRED_PORTS,
      (port) =>
        Effect.promise(() =>
          readers.readPort(port, input.platform, runtimeBinDir).catch(() => idleSnapshot(port)),
        ),
      { concurrency: "unbounded" },
    );

    const occupied = snapshots.filter(
      (item) => item.listening && !claimsPort(claim, item.port) && !isLeftoverRootlessport(item),
    );
    const peerSnapshots = occupied.filter(isOtherDataRootRouter);
    const otherSnapshots = occupied.filter((item) => !isOtherDataRootRouter(item));
    const reports: Array<PluginDoctorReport> = [];

    if (otherSnapshots.length > 0) {
      const classified = otherSnapshots.find((item) => item.port === DESIRED_HTTP_PORT) ?? otherSnapshots[0];
      if (classified !== undefined) {
        const identity = identityOf(classified);
        const kind = classifyOccupancyHolder(holderInputOf(classified));
        reports.push({
          name: "preferred-host-ports",
          status: "warn",
          severity: "warn",
          runtimeStatus: "preferred-port-occupied",
          runtime: { running: false },
          context: occupancyContext(otherSnapshots, kind, identity),
          solutions: [...solutionsForOccupancyHolder(kind, identity)],
        } satisfies PluginDoctorReport);
      }
    }

    const peer = peerSnapshots[0];
    if (peer !== undefined) {
      const identity = identityOf(peer);
      const ownerBin =
        peer.ownerRuntimeBinDir ?? (peer.exe === undefined ? undefined : runtimeBinDirOfExe(peer.exe));
      const dataRoot =
        ownerBin === undefined ? undefined : runtimeDataRootOf(ownerBin, runtimeBinDir, input.userDataRoot);
      reports.push({
        name: "preferred-host-ports",
        status: "warn",
        severity: "warn",
        runtimeStatus: "other-data-root-router",
        runtime: { running: true },
        context: {
          ...occupancyContext(peerSnapshots, "lando-router", identity),
          ...(ownerBin === undefined ? {} : { ownerRuntimeBinDir: ownerBin }),
          ...(dataRoot === undefined ? {} : { ownerDataRoot: dataRoot }),
        },
        solutions: peerRouterSolutions(dataRoot),
      } satisfies PluginDoctorReport);
    }

    return reports;
  }),
});

export const preferredHostPortsCheck = makePreferredHostPortsCheck();
