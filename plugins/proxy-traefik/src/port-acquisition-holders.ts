import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute as hostAbsolute, posix, win32 } from "node:path";
import { errnoCode } from "@lando/sdk/errors";
import { LANDO_DATA_ROOT_LABEL, canonicalBindAddress } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";

import {
  commLooksLikeRootlessport,
  normalizeProcExe,
  resolveRuntimeBinDir,
  runtimeBinDirOfExe,
  runtimeDataRootOf,
} from "./leftover-proxy-ports-linux.ts";
import { type OccupiedPortHolderFields, fieldsFromPortHolder } from "./occupied-port-warning.ts";
import type { BindOutcome } from "./port-acquisition.ts";
import { type OccupancyHolderKind, classifyOccupancyHolder } from "./preferred-host-ports-holders.ts";
import { identifyAnyPortHolder, systemdUnitForPid } from "./preferred-host-ports-linux.ts";
import type { ListenTarget, ProcWalk } from "./proc-walk.ts";
import type { ContainerPortHolder, DataRootState, ProxyPaths } from "./proxy-types.ts";
import {
  isLandoSocketProxyUnit,
  isMarkedSocketProxyUnit,
  socketProxyOwnerRoot,
} from "./socket-proxy-helper.ts";

// Which failed preferred binds get their holder named by a `/proc` walk, which can cost tens of
// milliseconds. Only occupancy diagnostics read the holder of an `EADDRINUSE` port; helper planning
// also names the holder of an `EACCES` port, because an unprivileged bind to a port Lando's helper
// already listens on fails with `EACCES`.
export type HolderLookup = "occupied" | "any-failure";

export const MAX_PORT_HOLDERS = 32;
export const PROC_EXHAUSTION_BUDGET_MS = 500;

const HOLDER_LABELS = {
  apache: "Apache",
  caddy: "Caddy",
  ddev: "DDEV",
  docksal: "Docksal",
  iis: "IIS",
  lando3: "Lando v3",
  nginx: "nginx",
} as const satisfies Record<Exclude<OccupancyHolderKind, "unknown">, string>;

type ContainerPublishCandidate = Omit<ContainerPortHolder, "dataRootState">;

export type ExhaustedProcHolder =
  | {
      readonly kind: "lando-socket-proxy";
      readonly systemdUnit: string;
      readonly dataRoot?: string;
      readonly dataRootState?: DataRootState;
    }
  | {
      readonly kind: "lando-runtime";
      readonly process: string;
      readonly pid: number;
      readonly dataRoot?: string;
      readonly dataRootState: DataRootState;
    }
  | {
      readonly kind: "process";
      readonly label?: string;
      readonly process: string;
      readonly pid: number;
      readonly systemdUnit?: string;
    };

export interface ExhaustedProcLookup {
  readonly target: ListenTarget;
  readonly walk: ProcWalk;
  readonly platform: ProxyPaths["platform"];
  readonly userDataRoot?: string;
  readonly budgetMs: number;
}

// Best-effort inspection: failures become undefined, while fiber interruption still propagates.
export const bestEffortInspection = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<A | undefined> =>
  Effect.flatMap(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) return Effect.succeed<A | undefined>(exit.value);
    if (Cause.hasInterrupts(exit.cause)) return Effect.interrupt;
    return Effect.succeed<A | undefined>(undefined);
  });

/** Bounds a `/proc` inspection with a real Effect timeout and preserves interruption. */
export const boundedProcInspection = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A | undefined> =>
  effect.pipe(Effect.timeout("1 second"), bestEffortInspection);

const bestEffortPromise = <A>(run: () => Promise<A>): Effect.Effect<A | undefined> =>
  bestEffortInspection(
    Effect.tryPromise({
      try: run,
      catch: (error) => error,
    }),
  );

const cleanAbsolutePath = (value: string, platform: ProxyPaths["platform"]): boolean => {
  if (value.length === 0 || value.includes("\0") || !hostAbsolute(value)) return false;
  if (/^[\\/]{2}/u.test(value)) return false;
  if (value.split(/[\\/]/u).some((segment) => segment === "." || segment === "..")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:[\\/]/u.test(value) && win32.isAbsolute(value)
    : posix.isAbsolute(value) && value.startsWith("/");
};

// Classifies a recorded Lando data root as present, missing, or unknown. Only verified `ENOENT`
// or `ENOTDIR` on a clean local absolute path proves `missing`; malformed, non-local, or
// inaccessible paths stay `unknown`.
export const dataRootStateOf = (
  dataRoot: string | undefined,
  platform: ProxyPaths["platform"],
): Effect.Effect<DataRootState> => {
  if (dataRoot === undefined || !cleanAbsolutePath(dataRoot, platform)) return Effect.succeed("unknown");
  return Effect.tryPromise({
    try: async () => (await stat(dataRoot)).isDirectory(),
    catch: (error) => errnoCode(error),
  }).pipe(
    Effect.map((directory): DataRootState => (directory ? "present" : "unknown")),
    Effect.catch((code) =>
      Effect.succeed<DataRootState>(code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown"),
    ),
  );
};

const isIpv4 = (value: string): boolean => isIP(value) === 4;

// Whether two host bind addresses could have conflicted on the same port.
export const bindAddressesOverlap = (left: string, right: string): boolean => {
  const a = canonicalBindAddress(left);
  const b = canonicalBindAddress(right);
  if (a === "::" || b === "::") return true;
  if (a === "0.0.0.0" || b === "0.0.0.0") return isIpv4(a) && isIpv4(b);
  return a === b;
};

// Running containers whose TCP publications overlap the requested ports and bind address.
export const containerPublishCandidates = (input: {
  readonly rows: ReadonlyArray<ServiceRuntimeInfo>;
  readonly ports: ReadonlyArray<number>;
  readonly bindAddress: string;
}): ReadonlyArray<ContainerPublishCandidate> => {
  const ports = new Set(input.ports);
  const seen = new Set<string>();
  const candidates: ContainerPublishCandidate[] = [];
  for (const row of input.rows) {
    if (row.status !== "running" || row.publications.status !== "present") continue;
    const containerId =
      row.containerId !== undefined && row.containerId.length > 0 ? row.containerId : undefined;
    const containerName =
      row.nativeName !== undefined && row.nativeName.length > 0
        ? row.nativeName
        : (containerId?.slice(0, 12) ?? `${String(row.app)}--${String(row.service)}`);
    const dataRoot = row.labels?.[LANDO_DATA_ROOT_LABEL];
    for (const binding of row.publications.bindings) {
      if (binding.transport !== "tcp" || !ports.has(binding.hostPort)) continue;
      if (!bindAddressesOverlap(binding.bindAddress, input.bindAddress)) continue;
      const key = `${containerId ?? containerName}:${String(binding.hostPort)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        port: binding.hostPort,
        containerName,
        ...(containerId === undefined ? {} : { containerId }),
        app: String(row.app),
        service: String(row.service),
        bindAddress: binding.bindAddress,
        ...(dataRoot === undefined || dataRoot.length === 0 ? {} : { dataRoot }),
      });
      if (candidates.length >= MAX_PORT_HOLDERS) return candidates;
    }
  }
  return candidates;
};

// Identifies a host listener on `target`, including Lando peers and the marked port helper.
export const identifyExhaustedProcHolder = Effect.fnUntraced(function* (
  input: ExhaustedProcLookup,
): Effect.fn.Return<ExhaustedProcHolder | undefined, never> {
  const found = yield* bestEffortPromise(() =>
    identifyAnyPortHolder(input.target, input.walk, input.budgetMs),
  );
  if (found === undefined) return undefined;
  const unit = yield* bestEffortPromise(() => systemdUnitForPid(found.pid, input.walk));
  if (unit !== undefined && isLandoSocketProxyUnit(unit)) {
    const unitText = yield* bestEffortPromise(() => input.walk.text(`/etc/systemd/system/${unit}.service`));
    if (unitText !== undefined && isMarkedSocketProxyUnit(unitText)) {
      const ownerRoot = socketProxyOwnerRoot(unitText);
      const dataRootState =
        ownerRoot === undefined ? undefined : yield* dataRootStateOf(ownerRoot, input.platform);
      return {
        kind: "lando-socket-proxy",
        systemdUnit: unit,
        ...(ownerRoot === undefined ? {} : { dataRoot: ownerRoot }),
        ...(dataRootState === undefined ? {} : { dataRootState }),
      };
    }
  }
  const exeRaw = yield* bestEffortPromise(() => input.walk.link(`/proc/${String(found.pid)}/exe`));
  const exe = exeRaw === undefined ? undefined : normalizeProcExe(exeRaw);
  const ownerBin = exe === undefined ? undefined : runtimeBinDirOfExe(exe);
  if (ownerBin !== undefined && commLooksLikeRootlessport(found.comm)) {
    const thisBin = yield* bestEffortPromise(() => resolveRuntimeBinDir(input.userDataRoot, input.platform));
    const dataRoot = runtimeDataRootOf(ownerBin, thisBin, input.userDataRoot);
    if (dataRoot !== undefined) {
      const dataRootState = yield* dataRootStateOf(dataRoot, input.platform);
      return {
        kind: "lando-runtime",
        process: found.comm,
        pid: found.pid,
        dataRoot,
        dataRootState,
      };
    }
  }
  const occupancyKind = classifyOccupancyHolder({
    comm: found.comm,
    ...(found.cmdline === undefined ? {} : { cmdline: found.cmdline }),
  });
  const label = occupancyKind === "unknown" ? undefined : HOLDER_LABELS[occupancyKind];
  return {
    kind: "process",
    ...(label === undefined ? {} : { label }),
    process: found.comm,
    pid: found.pid,
    ...(unit === undefined ? {} : { systemdUnit: unit }),
  };
});

const identifyPortHolder = Effect.fn("TraefikRouter.identifyPortHolder")(function* (
  walk: ProcWalk,
  target: ListenTarget,
): Effect.fn.Return<OccupiedPortHolderFields | undefined> {
  const fields = yield* Effect.promise(async () => {
    const found = await identifyAnyPortHolder(target, walk);
    if (found === undefined) return undefined;
    return fieldsFromPortHolder(found, await systemdUnitForPid(found.pid, walk));
  });
  yield* Effect.annotateCurrentSpan({
    port: target.port,
    bindAddress: target.address,
    outcome: fields === undefined ? "unidentified" : "identified",
  });
  return fields;
});

// The holder of the listener that refused `attempt.bind`, when `lookup` names holders for that failure.
export const holderOfFailedBind = (
  walk: ProcWalk,
  lookup: HolderLookup,
  attempt: ListenTarget & { readonly bind: BindOutcome },
): Effect.Effect<OccupiedPortHolderFields | undefined> => {
  const named = lookup === "occupied" ? attempt.bind.kind === "EADDRINUSE" : attempt.bind.kind !== "success";
  return named ? identifyPortHolder(walk, attempt) : Effect.succeed(undefined);
};
