import { type RouterPortHolder, RouterPortsExhausted } from "@lando/sdk/errors";
import { Effect } from "effect";

import {
  type ExhaustedProcHolder,
  MAX_PORT_HOLDERS,
  PROC_EXHAUSTION_BUDGET_MS,
  bestEffortInspection,
  boundedProcInspection,
  identifyExhaustedProcHolder,
} from "./port-acquisition-holders.ts";
import { boundedHolderText, diagnosticRedactor, optionalHolderText } from "./port-holder-text.ts";
import { systemProcWalk } from "./proc-walk.ts";
import type { ContainerPortHolder, PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { routerExhaustionCopy } from "./router-exhaustion-copy.ts";

type PortScheme = "http" | "https";

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

const schemeLists = (
  failure: RouterPortsExhausted,
): ReadonlyArray<{ readonly scheme: PortScheme; readonly ports: ReadonlyArray<number> }> => {
  switch (failure.exhausted) {
    case "http":
      return [{ scheme: "http", ports: failure.httpTried }];
    case "https":
      return [{ scheme: "https", ports: failure.httpsTried }];
    case "both":
      return [
        { scheme: "http", ports: failure.httpTried },
        { scheme: "https", ports: failure.httpsTried },
      ];
    default:
      return assertNever(failure.exhausted);
  }
};

const uniquePorts = (
  lists: ReadonlyArray<{ readonly ports: ReadonlyArray<number> }>,
): ReadonlyArray<number> => [...new Set(lists.flatMap(({ ports }) => ports))];

const pushHolder = (holders: Array<RouterPortHolder>, holder: RouterPortHolder): void => {
  if (holders.length < MAX_PORT_HOLDERS) holders.push(holder);
};

const containerHolder = (
  candidate: ContainerPortHolder,
  scheme: PortScheme,
  redact: (text: string) => string,
): RouterPortHolder => {
  const containerName = boundedHolderText(redact, candidate.containerName);
  const containerId = optionalHolderText(redact, candidate.containerId);
  const app = optionalHolderText(redact, candidate.app);
  const service = optionalHolderText(redact, candidate.service);
  const bindAddress = optionalHolderText(redact, candidate.bindAddress);
  const dataRoot = optionalHolderText(redact, candidate.dataRoot);
  return {
    kind: "lando-container",
    port: candidate.port,
    scheme,
    containerName: containerName.length === 0 ? "unknown container" : containerName,
    ...(containerId === undefined ? {} : { containerId }),
    ...(app === undefined ? {} : { app }),
    ...(service === undefined ? {} : { service }),
    ...(bindAddress === undefined ? {} : { bindAddress }),
    ...(dataRoot === undefined ? {} : { dataRoot }),
    dataRootState: candidate.dataRootState,
  };
};

const procHolder = (
  found: ExhaustedProcHolder,
  port: number,
  scheme: PortScheme,
  redact: (text: string) => string,
): RouterPortHolder | undefined => {
  switch (found.kind) {
    case "lando-socket-proxy": {
      const systemdUnit = boundedHolderText(redact, found.systemdUnit);
      if (systemdUnit.length === 0) return undefined;
      const dataRoot = optionalHolderText(redact, found.dataRoot);
      return {
        kind: "lando-socket-proxy",
        port,
        scheme,
        systemdUnit,
        ...(dataRoot === undefined ? {} : { dataRoot }),
        ...(found.dataRootState === undefined ? {} : { dataRootState: found.dataRootState }),
      };
    }
    case "lando-runtime": {
      const process = boundedHolderText(redact, found.process);
      const dataRoot = optionalHolderText(redact, found.dataRoot);
      return {
        kind: "lando-runtime",
        port,
        scheme,
        process: process.length === 0 ? "rootlessport" : process,
        pid: found.pid,
        ...(dataRoot === undefined ? {} : { dataRoot }),
        dataRootState: found.dataRootState,
      };
    }
    case "process": {
      const process = optionalHolderText(redact, found.process);
      const systemdUnit = optionalHolderText(redact, found.systemdUnit);
      return {
        kind: "process",
        port,
        scheme,
        ...(found.label === undefined ? {} : { label: found.label }),
        ...(process === undefined ? {} : { process }),
        pid: found.pid,
        ...(systemdUnit === undefined ? {} : { systemdUnit }),
      };
    }
    default:
      return assertNever(found);
  }
};

const procEligiblePorts = (
  failure: RouterPortsExhausted,
  ports: ReadonlyArray<number>,
  containerPorts: ReadonlySet<number>,
): ReadonlyArray<number> => {
  const reasons = failure.portReasons ?? [];
  if (reasons.length === 0) return ports.filter((port) => !containerPorts.has(port));
  return ports.filter(
    (port) =>
      !containerPorts.has(port) &&
      reasons.some(
        (entry) =>
          entry.port === port &&
          (entry.reason === "occupied" ||
            entry.reason === "permission-denied" ||
            entry.hostBind === "occupied" ||
            entry.hostBind === "permission-denied"),
      ),
  );
};

const readContainerHolders = (
  dependencies: TraefikProxyDependencies,
  failure: RouterPortsExhausted,
  ports: ReadonlyArray<number>,
  engine: PublishEngine | undefined,
): Effect.Effect<ReadonlyArray<ContainerPortHolder>, unknown> => {
  const reader = dependencies.readPublishPortHolders;
  if (reader === undefined || ports.length === 0) return Effect.succeed([]);
  return reader({
    ...(engine === undefined ? {} : { engine }),
    ports,
    bindAddress: failure.bindAddress,
  }).pipe(
    bestEffortInspection,
    Effect.map((holders) =>
      (holders ?? []).filter((holder) => ports.includes(holder.port)).slice(0, MAX_PORT_HOLDERS),
    ),
  );
};

export const enrichRouterPortsExhausted = Effect.fn("TraefikRouter.enrichPortsExhausted")(function* (
  dependencies: TraefikProxyDependencies,
  failure: RouterPortsExhausted,
  options: { readonly engine?: PublishEngine } = {},
): Effect.fn.Return<RouterPortsExhausted, unknown> {
  if (failure.holders !== undefined) return failure;
  const lists = schemeLists(failure);
  const ports = uniquePorts(lists);
  if (ports.length === 0) return failure;
  const redact = diagnosticRedactor(dependencies);
  const containerHolders = yield* readContainerHolders(dependencies, failure, ports, options.engine);
  const holders: Array<RouterPortHolder> = [];
  for (const { scheme, ports: schemePorts } of lists) {
    for (const candidate of containerHolders) {
      if (schemePorts.includes(candidate.port)) {
        pushHolder(holders, containerHolder(candidate, scheme, redact));
      }
    }
  }
  const platform = dependencies.paths.platform;
  if (platform === "linux" || platform === "wsl") {
    const collected = yield* Effect.gen(function* () {
      const foundHolders: Array<RouterPortHolder> = [];
      const walk = dependencies.procWalk ?? systemProcWalk;
      const now = () => (walk.now ?? Date.now)();
      const deadline = now() + PROC_EXHAUSTION_BUDGET_MS;
      const containerPorts = new Set(containerHolders.map((holder) => holder.port));
      for (const port of procEligiblePorts(failure, ports, containerPorts)) {
        const remaining = deadline - now();
        if (remaining <= 0) break;
        const found = yield* identifyExhaustedProcHolder({
          target: { address: failure.bindAddress, port },
          walk,
          platform,
          ...(dependencies.paths.userDataRoot === undefined
            ? {}
            : { userDataRoot: dependencies.paths.userDataRoot }),
          budgetMs: remaining,
        });
        if (found === undefined) continue;
        for (const { scheme, ports: schemePorts } of lists) {
          if (!schemePorts.includes(port)) continue;
          const holder = procHolder(found, port, scheme, redact);
          if (holder !== undefined && foundHolders.length < MAX_PORT_HOLDERS) {
            foundHolders.push(holder);
          }
        }
      }
      return foundHolders;
    }).pipe(boundedProcInspection);
    if (collected === undefined) return failure;
    for (const holder of collected) pushHolder(holders, holder);
  }
  if (holders.length === 0) return failure;
  const copy = routerExhaustionCopy(failure, holders);
  return new RouterPortsExhausted({
    message: copy.message,
    proxyId: failure.proxyId,
    bindAddress: failure.bindAddress,
    httpTried: [...failure.httpTried],
    httpsTried: [...failure.httpsTried],
    exhausted: failure.exhausted,
    holders,
    ...(failure.portReasons === undefined ? {} : { portReasons: failure.portReasons }),
    remediation: copy.remediation,
  });
});
