import { dirname } from "node:path";
import type { RootOverrides } from "@lando/paths";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { HostProxyTransportUnavailableError, causeMessage } from "@lando/sdk/errors";
import { AppPlanBase, type AppRef } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Schema } from "effect";
import { hostProxyWorkerEntry } from "../../composition.ts";
import { acquireWorker, terminateWorker, workerSessionLifetime } from "../detached-worker/lifecycle.ts";
import { DetachedWorkerLogError } from "../detached-worker/log.ts";
import {
  DetachedWorkerExitedBeforeReadyError,
  DetachedWorkerStartupError,
} from "../detached-worker/process.ts";
import { isOwnerOnlyRecordFile } from "../detached-worker/state-file.ts";
import { hostProxyContainerGeneration, resetHostProxyRunDirectory } from "./run-directory.ts";
import type { HostProxyRunLandoSession, HostProxyTransportKind } from "./transport.ts";
import { checkHostProxySocketPath, sessionPaths } from "./transport-session.ts";
import type { HostProxyShimTarget } from "./transport-shim.ts";
import {
  type HostProxyWorkerSpawner,
  defaultSpawnWorker,
  hostProxyExecutableIdentity,
  hostProxyWorkerArgv,
} from "./worker-process.ts";
import { HOST_PROXY_WORKER_PROTOCOL_VERSION } from "./worker-records.ts";
import { registerHostProxyCredentials, reuseHostProxyWorker } from "./worker-reuse.ts";
import { hostProxyEligibleServices } from "./worker-service-plan.ts";
import {
  readWorkerRecord,
  removeOwnedHostProxyWorkerState,
  replaceExistingHostProxyWorker,
  withWorkerRecordLock,
  workerStatePath,
} from "./worker-state.ts";
import { publishWorkerRecord } from "./worker-state-file.ts";

export interface DetachedHostProxyWorkerOptions {
  readonly app: AppRef;
  readonly plan: AppPlanBase;
  readonly paths?: RootOverrides;
  readonly shimArtifactPath: string;
  /** Content digest of the helper, so a rebuilt helper at the same path replaces the worker. */
  readonly shimDigest?: string;
  readonly shimTarget?: HostProxyShimTarget;
  readonly hostGatewayName?: string;
  readonly spawnWorker?: HostProxyWorkerSpawner;
  readonly terminateProcess?: (pid: number, signal: NodeJS.Signals) => Promise<void>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly reusePolicy?: "exact" | "adopt";
  /** Takes ownership in the same uninterruptible step that keeps the worker. */
  readonly publish?: (
    session: HostProxyRunLandoSession & { readonly reused?: boolean },
  ) => Effect.Effect<void>;
}

export const startDetachedHostProxyWorker = Effect.fn("HostProxy.startDetachedWorker")(function* (
  options: DetachedHostProxyWorkerOptions,
): Effect.fn.Return<
  HostProxyRunLandoSession & { readonly reused?: boolean },
  HostProxyTransportUnavailableError
> {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const redactorOptions = { sourceEnv: { ...process.env } };
  const redactor =
    redaction._tag === "Some"
      ? yield* redaction.value.forProfile("secrets", redactorOptions)
      : createStandaloneRedactor("secrets", redactorOptions);
  const landoPaths = makeLandoPaths(options.paths);
  const workerPaths = { ...landoPaths.roots, platform: landoPaths.platform };
  // The worker would refuse this path only after the old worker is gone and behind a masked
  // bootstrap failure; refusing it here keeps the running worker and the actionable reason.
  yield* checkHostProxySocketPath(
    sessionPaths({
      app: options.app,
      paths: workerPaths,
      ...(options.hostGatewayName === undefined ? {} : { hostGatewayName: options.hostGatewayName }),
    }),
  );
  return yield* withWorkerRecordLock(
    options.app,
    options.paths,
    Effect.fnUntraced(function* (claim) {
      const publish = options.publish ?? (() => Effect.void);
      const input = {
        app: { kind: options.app.kind, id: options.app.id, root: options.app.root },
        plan: Schema.encodeUnknownSync(AppPlanBase)(options.plan),
        paths: workerPaths,
        shimArtifactPath: options.shimArtifactPath,
        ...(options.shimTarget === undefined ? {} : { shimTarget: options.shimTarget }),
        ...(options.hostGatewayName === undefined ? {} : { hostGatewayName: options.hostGatewayName }),
      };
      const { plan: _plan, ...configuration } = input;
      const configDigest = sha256Hex(
        canonicalJson({
          ...configuration,
          ...(options.shimDigest === undefined ? {} : { shimDigest: options.shimDigest }),
          providerId: options.plan.provider,
          workerEntry: hostProxyWorkerEntry(),
          executableIdentity: yield* Effect.tryPromise(() =>
            hostProxyExecutableIdentity(hostProxyWorkerEntry()),
          ),
        }),
      );
      const session = yield* acquireWorker({
        claim,
        reuse: reuseHostProxyWorker(options, configDigest),
        publish,
        replace: replaceExistingHostProxyWorker(claim, options.app, {
          ...(options.paths === undefined ? {} : { paths: options.paths }),
          ...(options.terminateProcess === undefined ? {} : { terminateProcess: options.terminateProcess }),
          privateFileAccess: options.privateFileAccess,
        }).pipe(Effect.uninterruptible),
        spawn: Effect.tryPromise({
          try: async () =>
            (options.spawnWorker ?? defaultSpawnWorker)({
              redactor,
              argv: hostProxyWorkerArgv({ ...hostProxyWorkerEntry(), appId: options.app.id }),
              app: options.app,
              logsDir: makeLandoPaths(options.paths).logsDir,
              privateFileAccess: options.privateFileAccess,
            }),
          catch: (cause) => cause,
        }),
        prepare: (worker) =>
          Effect.tryPromise({
            try: async () => {
              await worker.writeStdin(`${JSON.stringify({ ...input, configDigest })}\n`);
              return await worker.readReady();
            },
            catch: (cause) =>
              cause instanceof DetachedWorkerExitedBeforeReadyError ||
              cause instanceof DetachedWorkerStartupError
                ? cause
                : new DetachedWorkerStartupError(
                    worker.logPath,
                    "Detached host-proxy worker startup failed.",
                  ),
          }).pipe(
            Effect.flatMap(
              Effect.fnUntraced(function* (ready) {
                yield* registerHostProxyCredentials(ready);
                const transport: HostProxyTransportKind =
                  ready.transport ??
                  (options.hostGatewayName === undefined ? "unix-socket" : "tcp-host-gateway");
                const probeServices = hostProxyEligibleServices(options.plan).map((service) =>
                  String(service.name),
                );
                const session: HostProxyRunLandoSession & { readonly reused: false } = {
                  appId: ready.appId,
                  sessionId: ready.sessionId,
                  token: ready.token,
                  controlToken: ready.controlToken,
                  ...(ready.socketPath === undefined ? {} : { socketPath: ready.socketPath }),
                  ...(ready.url === undefined ? {} : { url: ready.url }),
                  ...(ready.containerUrl === undefined ? {} : { containerUrl: ready.containerUrl }),
                  shimPath: ready.shimPath,
                  transport,
                  reused: false,
                  ...workerSessionLifetime(() =>
                    Effect.runPromise(
                      withWorkerRecordLock(
                        options.app,
                        options.paths,
                        Effect.fnUntraced(function* (closing) {
                          const current = yield* readWorkerRecord(options.app, options.paths);
                          if (current?.sessionId !== ready.sessionId || current.pid !== worker.pid) return;
                          yield* terminateWorker({
                            claim: closing,
                            owned: isOwnerOnlyRecordFile(closing.path, options.privateFileAccess),
                            shutdown: Effect.promise(() => worker.terminate()),
                            // Closing a session leaves its containers running; they keep the
                            // container-facing directory.
                            remove: Effect.promise(() =>
                              resetHostProxyRunDirectory(dirname(closing.path), options.privateFileAccess),
                            ),
                          });
                        }),
                        options.privateFileAccess,
                      ),
                    ),
                  ),
                };
                const startedAt = DateTime.formatIso(yield* DateTime.now);
                return {
                  session,
                  persist: publishWorkerRecord(
                    claim,
                    {
                      appId: options.app.id,
                      appRoot: options.app.root,
                      providerId: String(options.plan.provider),
                      pid: worker.pid,
                      ...(ready.socketPath === undefined ? {} : { socketPath: ready.socketPath }),
                      ...(ready.url === undefined ? {} : { url: ready.url }),
                      ...(ready.containerUrl === undefined ? {} : { containerUrl: ready.containerUrl }),
                      ...(probeServices.length === 0 ? {} : { probeServices }),
                      shimPath: ready.shimPath,
                      transport,
                      protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
                      configDigest,
                      sessionId: ready.sessionId,
                      token: ready.token,
                      startedAt,
                      controlToken: ready.controlToken,
                    },
                    options.privateFileAccess,
                  ),
                };
              }),
            ),
            mapFailures((cause) =>
              cause instanceof HostProxyTransportUnavailableError
                ? cause
                : new HostProxyTransportUnavailableError({
                    message: redactor.redactString(causeMessage(cause)),
                    socketPath: workerStatePath(options.app, options.paths),
                    remediation: `Inspect ${worker.logPath} for the worker crash.`,
                  }),
            ),
          ),
      });
      // Containers bind the container-facing directory itself, so its generation, not its path,
      // decides whether they still reach this session.
      const runDir = dirname(claim.path);
      const containerGeneration = yield* Effect.tryPromise({
        try: () => hostProxyContainerGeneration(runDir),
        catch: () =>
          new HostProxyTransportUnavailableError({
            message: "Cannot read the generation of the host-proxy container directory.",
            socketPath: runDir,
            remediation: "Start the app again so Lando can recreate its host-proxy session.",
          }),
      });
      return { ...session, containerGeneration };
    }),
    options.privateFileAccess,
  ).pipe(
    Effect.catch((cause) =>
      Effect.fail(
        cause instanceof HostProxyTransportUnavailableError
          ? cause
          : new HostProxyTransportUnavailableError({
              message: redactor.redactString(causeMessage(cause)),
              socketPath: workerStatePath(options.app, options.paths),
              remediation:
                cause instanceof DetachedWorkerExitedBeforeReadyError ||
                cause instanceof DetachedWorkerStartupError ||
                cause instanceof DetachedWorkerLogError
                  ? `Inspect ${cause.logPath} for the worker crash.`
                  : "Inspect the detached host-proxy worker startup failure.",
            }),
      ),
    ),
  );
});

export const removeHostProxyWorkerState = (
  app: AppRef,
  paths: RootOverrides | undefined,
  privateFileAccess: PrivateFileAccess,
): Effect.Effect<void, never> => removeOwnedHostProxyWorkerState(app, paths, { privateFileAccess });
