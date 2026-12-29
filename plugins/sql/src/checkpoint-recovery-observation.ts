import { RedactionService } from "@lando/redaction/service";
import { databaseClientEnvironment } from "@lando/sdk/database-creds";
import { SqlCommandFailedError } from "@lando/sdk/errors";
import type { SnapshotParticipantTarget } from "@lando/sdk/plugins";
import { PortablePath, planAppIdentity } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type ServiceRuntimeIdentity,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Context, Effect, Stream } from "effect";
import type { SqlCheckpointMember } from "./checkpoint-target.ts";
import { currentAppliedDatabaseConnection, resolveSqlCreds } from "./creds.ts";
import { SqlEnvironmentSession, protectSqlEnvironment } from "./environment.ts";
import { databaseVolumeError, makeDatabaseVolumeDeps } from "./retained-target.ts";
import {
  type SqlRuntimeObservation,
  queryRunningDatabaseVersion,
  recoveryUnavailable,
  requireRunningDatabaseVersion,
  requireRuntimeIdentity,
  verifyRuntimeState,
} from "./runtime-observation.ts";
import { volumeRefForMount } from "./volume-target.ts";

type ObservedRecoveryVersion = {
  readonly runtime: ServiceRuntimeIdentity;
  readonly generation: string;
  readonly version: string | undefined;
};

/** Supplied only to stopped checkpoint captures, never to an ordinary database command. */
export const CheckpointRecoveryObservation = Context.Reference<
  | {
      readonly observed: ObservedRecoveryVersion | undefined;
      readonly recoveryReason: "manual" | "restore";
    }
  | undefined
>("@lando/sql/CheckpointRecoveryObservation", { defaultValue: () => undefined });

const sqlRuntime = (info: ServiceRuntimeInfo): SqlRuntimeObservation => ({
  status: info.status === "running" ? "running" : info.containerId === undefined ? "missing" : "stopped",
  running: info.status === "running",
  ...(info.containerId === undefined ? {} : { containerId: info.containerId }),
  ...(info.imageIdentity === undefined ? {} : { imageIdentity: info.imageIdentity }),
});

export const observeCheckpointRecoveryVersion = Effect.fn("Sql.observeCheckpointRecoveryVersion")(
  function* (
    input: SnapshotParticipantTarget & { readonly runtime?: ServiceRuntimeInfo },
    member: SqlCheckpointMember,
    reason: "manual" | "pre-restore" = "manual",
  ) {
    const { plan, service } = input;
    const provider = yield* RuntimeProvider;
    const registry = yield* RuntimeProviderRegistry;
    const resolver = yield* EnvironmentValueResolver;
    const selector = { app: plan.id, service, plan };
    const inspect = () => provider.inspect(selector).pipe(Effect.map(sqlRuntime));
    const current = input.runtime === undefined ? yield* inspect() : sqlRuntime(input.runtime);
    if (!current.running) return undefined;
    const runtime = yield* requireRuntimeIdentity(service, current);
    const volume = volumeRefForMount(member.sqlPlan, member.store);
    const { identity } = yield* provider.locateVolume(volume);
    if (identity === undefined || identity.ownerRoot !== planAppIdentity(plan).appRoot)
      return yield* recoveryUnavailable(
        service,
        "The database volume's physical identity is unknown.",
        "Inspect the original database volume before retrying.",
      );
    const connection = yield* currentAppliedDatabaseConnection(member.plannedService, {
      app: plan.id,
      providerId: provider.id,
    });
    const creds = resolveSqlCreds(connection);
    const family = member.target.family;
    const env = databaseClientEnvironment(family, creds);
    const { session } = yield* protectSqlEnvironment(yield* resolver.openSession(), member.sqlPlan, [
      family === "mssql" ? (creds.rootPassword ?? creds.password) : creds.password,
    ]);
    const pinned = { ...selector, expectedContainerId: runtime.containerId };
    const query: Parameters<typeof queryRunningDatabaseVersion>[0] = {
      deps: {
        inspect,
        exec: (_service, command, environment) =>
          environment === undefined
            ? provider.execStream(pinned, { command })
            : Stream.unwrap(
                session
                  .resolveEnvironment(environment)
                  .pipe(Effect.map((env) => provider.execStream(pinned, { command, env }))),
              ),
      },
      service,
      family,
      creds,
      env,
      runtime,
    };
    // A broken server can still prove its series on disk. Never waive conflicting family or identity.
    const observe =
      reason === "pre-restore" && member.plannedService.dataVersion?.series !== undefined
        ? queryRunningDatabaseVersion(query).pipe(
            Effect.catch((cause) =>
              cause instanceof SqlCommandFailedError
                ? verifyRuntimeState({ inspect }, service, runtime, true).pipe(Effect.as(undefined))
                : Effect.fail(cause),
            ),
          )
        : requireRunningDatabaseVersion(query);
    const version = yield* observe.pipe(Effect.provideService(SqlEnvironmentSession, session));
    const mounted = yield* makeDatabaseVolumeDeps({ provider, registry, plan }).observeMounted({
      service,
      containerId: runtime.containerId,
      target: PortablePath.make(member.mount.target),
      expected: identity,
    });
    if (mounted.kind !== "matched") return yield* databaseVolumeError(service, mounted);
    return { runtime, generation: identity.generation, version } satisfies ObservedRecoveryVersion;
  },
  Effect.provide(RedactionService.layer),
  Effect.scoped,
);
