import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AbsolutePath, AppId, type AppRef } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import type { WorkerClaim } from "../subsystems/detached-worker/claim.ts";
import {
  TemporaryWorkerRetention,
  type WorkerSession,
  readWorkerRetentionKey,
  retainWorkerSession,
} from "../subsystems/detached-worker/retention.ts";
import { readDetachedWorkerRecord } from "../subsystems/detached-worker/state-file.ts";
import { readWorkerRecordStateAt, withWorkerRecordLock } from "../subsystems/host-proxy/worker-state-file.ts";
import { TerminableAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-protocol.ts";
import { withAgentRelayWorkerLock } from "../subsystems/ssh-agent/worker-state.ts";

const visitAppWorkers = Effect.fnUntraced(function* (
  root: AbsolutePath,
  appIds: readonly AppId[],
  snapshot?: Map<string, string>,
): Effect.fn.Return<void, ProviderUnavailableError> {
  const paths = yield* Effect.serviceOption(PathsService);
  const access = yield* Effect.serviceOption(PrivateFileAccessService);
  if (Option.isNone(paths) || Option.isNone(access)) return;
  const providerId = (yield* TeardownProvider) ?? "unknown";
  const roots = { ...paths.value.roots, platform: paths.value.platform };
  const retain = <E>(claim: WorkerClaim, read: Effect.Effect<WorkerSession | undefined, E>) =>
    snapshot === undefined
      ? retainWorkerSession(claim, access.value, read)
      : readWorkerRetentionKey(claim, access.value, read).pipe(
          Effect.flatMap((key) =>
            key === undefined
              ? Effect.void
              : Effect.sync(() => {
                  snapshot.set(claim.path, key);
                }),
          ),
        );
  for (const id of new Set(appIds)) {
    const app = { id, root };
    const visit = Effect.gen(function* () {
      yield* withWorkerRecordLock(
        app,
        roots,
        (claim) =>
          retain(
            claim,
            Effect.gen(function* () {
              const state = yield* readWorkerRecordStateAt(claim.path);
              switch (state._tag) {
                case "absent":
                  return undefined;
                case "malformed":
                  return yield* Effect.fail(new TypeError("Unreadable host-proxy record"));
                case "legacy":
                  return state.record.appId === id && state.appRoot === root ? state.record : undefined;
                case "current":
                  return state.record.appId === id && state.record.appRoot === root
                    ? state.record
                    : undefined;
              }
            }),
          ),
        access.value,
      );
      for (const kind of ["ssh", "gpg"] as const)
        yield* withAgentRelayWorkerLock(
          app,
          { paths: roots, privateFileAccess: access.value, kind },
          (claim) =>
            retain(
              claim,
              readDetachedWorkerRecord(claim.path, TerminableAgentRelayWorkerRecord).pipe(
                Effect.map((worker) =>
                  worker?.appId === id && worker.appRoot === root && worker.kind === kind
                    ? worker
                    : undefined,
                ),
              ),
            ),
        );
    });
    yield* visit.pipe(
      mapFailures(
        () =>
          new ProviderUnavailableError({
            providerId,
            operation: "retain-app-workers",
            message: `Unable to preserve the recorded workers for ${id} at ${root}.`,
            remediation: "Check access to the app's worker state and retry the same command.",
          }),
      ),
    );
  }
});

/** Keep the sessions an explicit forget must not treat as abandoned on retry. */
export const retainAppWorkers = (root: AbsolutePath, appIds: readonly AppId[]) =>
  visitAppWorkers(root, appIds);

/** Protect only sessions present before the hook bracket, without publishing a durable hold. */
export const withTemporaryAppWorkerRetention = Effect.fnUntraced(function* <A, E, R>(
  app: Pick<AppRef, "id" | "root">,
  body: Effect.Effect<A, E, R>,
) {
  const snapshot = new Map<string, string>();
  yield* visitAppWorkers(app.root, [AppId.make(app.id)], snapshot);
  return yield* body.pipe(Effect.provideService(TemporaryWorkerRetention, snapshot));
});
