import type { HostChangeApplier } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import {
  type ForwarderHost,
  inspectForwarder,
  unloadOwnedForwarderJobs,
  withForwarderLock,
} from "./loopback-forwarder-host.ts";
import { ForwarderInstallHops, LOOPBACK_FORWARDER_CHANGE } from "./loopback-forwarder-plan.ts";
import { FORWARDER_PORTS } from "./loopback-forwarder-plist.ts";
import { publishForwarderHops } from "./loopback-forwarder-publication.ts";
import {
  checkForwarderResponse,
  ownsForwarderHops,
  waitForForwarderResponse,
} from "./loopback-forwarder-readiness.ts";
import { removeForwarderScript } from "./loopback-forwarder-script.ts";
import type { AcquisitionDecision, EngineVerdict } from "./port-acquisition.ts";
import { fingerprintsEqual, pinDiffers, resolveTryLists } from "./port-acquisition-helpers.ts";
import type { HelperNotice } from "./port-acquisition-notices.ts";
import {
  type AcquisitionState,
  readAcquisitionState,
  writeAcquisitionState,
} from "./port-acquisition-record.ts";
import { samePublishEngine } from "./port-engine-verdicts.ts";
import { acquisitionStateFile } from "./proxy-paths.ts";
import type { PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { ensureAdvertisedPorts } from "./try-router-publication.ts";

const SETUP_NEEDED: HelperNotice = {
  kind: "helper",
  reason: "setup-needed",
  message:
    "Ports 80 and 443 need Lando's port forwarder on macOS. Lando keeps its fallback ports until then.",
  remediation:
    "Only `lando setup` or `lando doctor --fix` installs it, after asking. It needs no administrator access.",
};
const FORWARD_FAILED: HelperNotice = {
  ...SETUP_NEEDED,
  reason: "forward-failed",
  message:
    "Lando's macOS port forwarder did not reach Traefik on both ports, so Lando keeps its fallback ports.",
};

const fallbackWithNotice = (fallback: AcquisitionDecision | undefined, notice: HelperNotice) =>
  fallback === undefined
    ? undefined
    : {
        ...fallback,
        notices: [
          notice,
          ...fallback.notices.filter(({ kind }) => kind !== "info" || fallback.refusedBy !== undefined),
        ],
      };

const notifyMissingForwarder = (fallback: AcquisitionDecision | undefined) =>
  fallback?.mode === "fallback" &&
  [fallback.fallbackReasons.http, fallback.fallbackReasons.https].some(
    (reason) => reason === "permission-denied",
  ) &&
  fallback.notices.every(({ kind }) => kind !== "occupied")
    ? fallbackWithNotice(fallback, SETUP_NEEDED)
    : fallback;

type ForwarderSetup = {
  readonly dependencies: TraefikProxyDependencies;
  readonly host: ForwarderHost;
  readonly root: string;
  readonly previous: AcquisitionState | undefined;
  readonly fallback?: AcquisitionDecision;
  readonly approval?: HostChangeApplier;
  readonly engine?: PublishEngine;
  readonly verdicts: Map<number, EngineVerdict>;
};

export const configureLoopbackForwarder = Effect.fn("LoopbackForwarder.configure")(function* ({
  dependencies,
  host,
  root,
  previous,
  fallback,
  approval,
  engine,
  verdicts,
}: ForwarderSetup) {
  const lists = resolveTryLists(dependencies);
  const approved = approval?.approved(LOOPBACK_FORWARDER_CHANGE);
  if (approved === undefined) {
    const active = yield* inspectForwarder(host, root).pipe(Effect.option);
    if (active._tag === "Some" && (active.value.ownership !== "owned" || active.value.hops === undefined)) {
      return { decision: notifyMissingForwarder(fallback), reuseSafe: true };
    }
  }
  const original = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const restoreAcquisition =
    original === undefined
      ? dependencies.fileSystem.remove(acquisitionStateFile(dependencies.paths))
      : writeAcquisitionState(dependencies.fileSystem, dependencies.paths, original);
  const publication = { dependencies, engine, verdicts };
  const installed =
    approval === undefined || approved === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const hops = yield* publishForwarderHops(publication, { approved });
          if (hops === undefined) return undefined;
          const applied = yield* approval
            .apply(LOOPBACK_FORWARDER_CHANGE)
            .pipe(Effect.provideService(ForwarderInstallHops, hops));
          return applied.outcome === "applied" ? hops : undefined;
        }).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
          Effect.onExit((exit) =>
            exit._tag === "Success" && exit.value !== undefined ? Effect.void : restoreAcquisition,
          ),
        );
  if (approved !== undefined && installed === undefined)
    return { decision: fallbackWithNotice(fallback, FORWARD_FAILED), reuseSafe: false };
  const attempt = yield* withForwarderLock(
    host,
    Effect.gen(function* () {
      const snapshot = yield* inspectForwarder(host, root);
      const { hops } = snapshot;
      if (snapshot.ownership !== "owned" || hops === undefined) {
        if (installed !== undefined) yield* restoreAcquisition;
        return notifyMissingForwarder(fallback);
      }
      const bootstrapAttempts = new Set<string>();
      let cleanupComplete = true;
      const restore = Effect.gen(function* () {
        const current = yield* inspectForwarder(host, root);
        if (installed !== undefined) {
          const entries = current.entries.filter(
            ({ agent, plist }) => plist?.root === current.root && plist.hop === installed[agent.scheme],
          );
          cleanupComplete =
            (yield* host.shell(removeForwarderScript(host, { ...current, entries }))).exitCode === 0;
        } else {
          cleanupComplete = yield* unloadOwnedForwarderJobs(host, {
            ...current,
            entries: current.entries.filter(({ agent }) => bootstrapAttempts.has(agent.label)),
          });
        }
      }).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            cleanupComplete = false;
          }),
        ),
        Effect.andThen(restoreAcquisition),
      );
      const serve = Effect.gen(function* () {
        const recorded =
          installed === undefined &&
          previous?.mode === "socket-helper" &&
          previous.bindHttpPort === hops.http &&
          previous.bindHttpsPort === hops.https &&
          previous.httpPort === FORWARDER_PORTS.http &&
          previous.httpsPort === FORWARDER_PORTS.https &&
          fingerprintsEqual(previous.fingerprint, lists.fingerprint) &&
          samePublishEngine(previous.engine, engine)
            ? previous
            : undefined;
        if (installed === undefined) {
          if ((yield* publishForwarderHops(publication, { installed: hops, recorded })) === undefined)
            return undefined;
        } else if (installed.http !== hops.http || installed.https !== hops.https) return undefined;
        for (const { agent, job } of snapshot.entries) {
          if (job === "absent") {
            bootstrapAttempts.add(agent.label);
            const started = yield* host.run(["bootstrap", host.domain, agent.path]);
            if (started.exitCode !== 0) return undefined;
          }
        }
        const selection = {
          httpPort: FORWARDER_PORTS.http,
          httpsPort: FORWARDER_PORTS.https,
          fingerprint: lists.fingerprint,
        };
        const live = yield* inspectForwarder(host, root);
        if (
          live.ownership !== "owned" ||
          !live.loaded ||
          !(yield* ownsForwarderHops(dependencies, hops)) ||
          !(yield* waitForForwarderResponse(dependencies.probeForward))
        )
          return undefined;
        yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
          ...selection,
          mode: "socket-helper",
          helperInstalled: true,
          socketsActive: true,
          bindHttpPort: hops.http,
          bindHttpsPort: hops.https,
          ...(original?.appliedFingerprint === undefined
            ? {}
            : { appliedFingerprint: original.appliedFingerprint }),
          ...(engine === undefined ? {} : { engine }),
        });
        const advertised = recorded ?? { httpPort: hops.http, httpsPort: hops.https };
        yield* ensureAdvertisedPorts(dependencies, advertised, selection);
        return { ...selection, mode: "socket-helper" as const, notices: [] };
      }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.onExit((exit) =>
          exit._tag === "Success" && exit.value !== undefined ? Effect.void : restore,
        ),
      );
      const serving = yield* serve;
      return (
        serving ??
        fallbackWithNotice(
          fallback,
          cleanupComplete
            ? FORWARD_FAILED
            : {
                ...FORWARD_FAILED,
                reason: "cleanup-incomplete",
                message: `${FORWARD_FAILED.message} Lando could not unload all jobs from this attempt.`,
                remediation: "Run `lando doctor` to inspect the forwarder, then `lando setup` to repair it.",
              },
        )
      );
    }),
  ).pipe(Effect.result);
  if (Result.isSuccess(attempt)) return { decision: attempt.success, reuseSafe: false };
  yield* restoreAcquisition;
  return { decision: fallbackWithNotice(fallback, FORWARD_FAILED), reuseSafe: false };
});

export const reuseLoopbackForwarder = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  { host, root, state }: { host: ForwarderHost; root: string; state: AcquisitionState | undefined },
): Effect.fn.Return<AcquisitionDecision | undefined> {
  if (state?.mode !== "socket-helper") return undefined;
  if (dependencies.routerPin !== undefined && pinDiffers(state, dependencies.routerPin)) return undefined;
  return (yield* verifyLoopbackForwarder(dependencies, { host, root, state }))
    ? { ...state, notices: [] }
    : undefined;
});

type RecordedForwarder = {
  readonly host: ForwarderHost;
  readonly root: string;
  readonly state: { readonly bindHttpPort: number; readonly bindHttpsPort: number };
};

export const matchingLoopbackForwarder = (input: RecordedForwarder) =>
  inspectForwarder(input.host, input.root).pipe(
    Effect.map((snapshot) =>
      snapshot.ownership === "owned" &&
      snapshot.loaded &&
      snapshot.hops?.http === input.state.bindHttpPort &&
      snapshot.hops.https === input.state.bindHttpsPort
        ? snapshot.hops
        : undefined,
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );

const verifyLoopbackForwarder = (dependencies: TraefikProxyDependencies, input: RecordedForwarder) =>
  matchingLoopbackForwarder(input).pipe(
    Effect.flatMap((hops) =>
      hops !== undefined
        ? ownsForwarderHops(dependencies, hops).pipe(
            Effect.flatMap((owned) =>
              owned ? checkForwarderResponse(dependencies.probeForward) : Effect.succeed(false),
            ),
          )
        : Effect.succeed(false),
    ),
  );
