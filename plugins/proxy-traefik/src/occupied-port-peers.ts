import { Effect } from "effect";

import {
  commLooksLikeRootlessport,
  normalizeProcExe,
  resolveRuntimeBinDir,
  runtimeBinDirOfExe,
  runtimeDataRootOf,
} from "./leftover-proxy-ports-linux.ts";
import type { OccupiedPeerHolder } from "./occupied-port-warning.ts";
import { describePortSelection } from "./port-acquisition.ts";
import { bestEffortInspection, boundedProcInspection } from "./port-acquisition-holders.ts";
import { dataRootStateOf } from "@lando/container-runtime/data-root-state";
import type {
  AcquisitionFingerprint,
  DirectOrFallback,
  SchemeProbe,
  SelectionProbes,
} from "./port-acquisition-types.ts";
import { boundedHolderText, diagnosticRedactor, optionalHolderText } from "./port-holder-text.ts";
import { type ProcWalk, systemProcWalk } from "./proc-walk.ts";
import type { ContainerPortHolder, PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";

type PortScheme = "http" | "https";
type Redact = (text: string) => string;

const containerPeer = (redact: Redact, holder: ContainerPortHolder): OccupiedPeerHolder => {
  const containerName = boundedHolderText(redact, holder.containerName);
  const dataRoot = optionalHolderText(redact, holder.dataRoot);
  return {
    kind: "container",
    containerName: containerName.length === 0 ? "unknown container" : containerName,
    ...(dataRoot === undefined ? {} : { dataRoot }),
    dataRootState: holder.dataRootState,
  };
};

const readContainerHolders = (
  dependencies: Pick<TraefikProxyDependencies, "readPublishPortHolders">,
  input: {
    readonly engine: PublishEngine | undefined;
    readonly ports: ReadonlyArray<number>;
    readonly bindAddress: string;
  },
): Effect.Effect<ReadonlyArray<ContainerPortHolder>, never> => {
  const reader = dependencies.readPublishPortHolders;
  if (reader === undefined || input.ports.length === 0) return Effect.succeed([]);
  return reader({
    ...(input.engine === undefined ? {} : { engine: input.engine }),
    ports: input.ports,
    bindAddress: input.bindAddress,
  }).pipe(
    bestEffortInspection,
    Effect.map((holders) => holders ?? []),
  );
};

const readExe = (walk: ProcWalk, pid: number): Effect.Effect<string | undefined, never> =>
  boundedProcInspection(
    Effect.tryPromise({
      try: () => walk.link(`/proc/${String(pid)}/exe`),
      catch: (error) => error,
    }),
  );

const peerRuntimeDataRoot = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  probe: SchemeProbe,
): Effect.fn.Return<string | undefined, never> {
  if (dependencies.paths.platform !== "linux" && dependencies.paths.platform !== "wsl") return undefined;
  const holder = probe.holder;
  const pid = probe.holderPid;
  if (probe.bind.kind !== "EADDRINUSE" || holder === undefined || pid === undefined) return undefined;
  if (!commLooksLikeRootlessport(holder)) return undefined;
  const rawExe = yield* readExe(dependencies.procWalk ?? systemProcWalk, pid);
  if (rawExe === undefined) return undefined;
  const ownerBin = runtimeBinDirOfExe(normalizeProcExe(rawExe));
  if (ownerBin === undefined) return undefined;
  const thisBin = yield* bestEffortInspection(
    Effect.tryPromise({
      try: () => resolveRuntimeBinDir(dependencies.paths.userDataRoot, dependencies.paths.platform),
      catch: (error) => error,
    }),
  );
  if (thisBin !== undefined && ownerBin === thisBin) return undefined;
  return runtimeDataRootOf(ownerBin, thisBin, dependencies.paths.userDataRoot);
});

const runtimePeer = (
  redact: Redact,
  input: {
    readonly dataRoot: string | undefined;
    readonly dataRootState: OccupiedPeerHolder["dataRootState"];
  },
): OccupiedPeerHolder => {
  const dataRoot = optionalHolderText(redact, input.dataRoot);
  return {
    kind: "runtime",
    ...(dataRoot === undefined ? {} : { dataRoot }),
    dataRootState: input.dataRootState,
  };
};

export const enrichOccupiedFallbackSelection = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  input: {
    readonly engine?: PublishEngine;
    readonly bindAddress: string;
    readonly fingerprint: AcquisitionFingerprint;
    readonly preferred: { readonly http: number; readonly https: number };
    readonly probes: SelectionProbes;
    readonly decision: DirectOrFallback;
  },
): Effect.fn.Return<DirectOrFallback, never> {
  if (input.decision.mode !== "fallback") return input.decision;
  const occupied = (["http", "https"] as const).flatMap((scheme) => {
    const preferred = input.preferred[scheme];
    const chosen = scheme === "http" ? input.decision.httpPort : input.decision.httpsPort;
    const reason = input.decision.fallbackReasons?.[scheme];
    return chosen !== preferred && reason === "occupied"
      ? [{ scheme, preferred, probe: input.probes[scheme] }]
      : [];
  });
  if (occupied.length === 0) return input.decision;

  const containers = yield* readContainerHolders(dependencies, {
    engine: input.engine,
    ports: [...new Set(occupied.map(({ preferred }) => preferred))],
    bindAddress: input.bindAddress,
  });
  const peers = new Map<PortScheme, OccupiedPeerHolder>();
  let redact: Redact | undefined;
  const redactor = (): Redact => (redact ??= diagnosticRedactor(dependencies));
  for (const { scheme, preferred, probe } of occupied) {
    const container = containers.find((holder) => holder.port === preferred);
    if (container !== undefined) {
      peers.set(scheme, containerPeer(redactor(), container));
      continue;
    }
    const dataRoot = yield* peerRuntimeDataRoot(dependencies, probe);
    if (dataRoot === undefined) continue;
    const dataRootState = yield* dataRootStateOf(dataRoot, dependencies.paths.platform);
    peers.set(scheme, runtimePeer(redactor(), { dataRoot, dataRootState }));
  }
  if (peers.size === 0) return input.decision;

  const httpPeer = peers.get("http");
  const httpsPeer = peers.get("https");
  const probes: SelectionProbes = {
    ...input.probes,
    ...(httpPeer === undefined ? {} : { http: { ...input.probes.http, peer: httpPeer } }),
    ...(httpsPeer === undefined ? {} : { https: { ...input.probes.https, peer: httpsPeer } }),
  };
  return describePortSelection(
    { httpPort: input.decision.httpPort, httpsPort: input.decision.httpsPort },
    input.fingerprint,
    probes,
  );
});
