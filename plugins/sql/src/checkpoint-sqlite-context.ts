import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipantTarget } from "@lando/sdk/plugins";
import { isIdleRunStatus, planAppIdentity } from "@lando/sdk/schema";
import { PathsService, RuntimeProvider, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import type { SqliteCheckpointMember } from "./checkpoint-target.ts";
import { requireSqliteCoveringMount } from "./sqlite-mount.ts";

type SqliteCheckpointMode = "capture" | "restore" | "seed";

export const sqliteCheckpointRefusal =
  ({ service, target }: SqliteCheckpointMember, mode: SqliteCheckpointMode) =>
  (reason: string) =>
    new SqlRecoveryUnavailableError({
      message: `Cannot ${mode} checkpoint database ${target.path} on ${service}.`,
      service,
      reason,
      remediation: "Use a private, writable SQLite path declared on the target service.",
    });

export const admitSqliteCheckpoint = Effect.fnUntraced(function* (
  { plan }: SnapshotParticipantTarget,
  member: SqliteCheckpointMember,
  mode: SqliteCheckpointMode,
) {
  const { plannedService, target } = member;
  const owner = planAppIdentity(plan);
  const refuse = sqliteCheckpointRefusal(member, mode);
  const covering = requireSqliteCoveringMount(plannedService, target, mode !== "capture");
  if (covering instanceof SqlRecoveryUnavailableError) return yield* covering;
  const appBind = plannedService.mounts.find(
    (mount) =>
      mount.type === "bind" &&
      mount.role === "app" &&
      mount.target === covering.target &&
      mount.fileMode === undefined,
  );
  const directBind =
    covering.kind === "bind" && appBind?.type === "bind" && appBind.realization === "passthrough";
  if (covering.kind === "bind") {
    if (
      covering.source !== owner.appRoot ||
      appBind?.type !== "bind" ||
      (mode === "seed" && appBind.realization === "accelerated")
    )
      return yield* refuse("The SQLite path is not on the checkout's direct app bind.");
  } else {
    const volume = plannedService.storage.find((mount) => mount.target === covering.target);
    if (
      mode === "seed" ||
      volume === undefined ||
      !plan.stores.some(
        (store) => store.name === volume.store && store.scope !== "global" && store.kind === "data",
      )
    )
      return yield* refuse("The SQLite file is not on private storage available for this operation.");
  }
  return { owner, refuse, directBind };
});

export const sqliteCheckpointContext = Effect.fn("Sql.checkpointSqliteContext")(function* (
  input: SnapshotParticipantTarget,
  member: SqliteCheckpointMember,
  mode: SqliteCheckpointMode,
) {
  const { plan, service } = input;
  const { owner, refuse, directBind } = yield* admitSqliteCheckpoint(input, member, mode);
  const paths = yield* PathsService;
  const stateStore = yield* StateStore;
  const provider = yield* RuntimeProvider;
  const access = yield* Effect.serviceOption(PrivateFileAccessService);
  const privateFileAccess = Option.isSome(access)
    ? access.value
    : yield* PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer));
  const selector = { app: plan.id, service, plan };
  const deps = {
    applied: plan,
    paths,
    stateStore,
    privateFileAccess,
    run: (spec: Parameters<typeof provider.run>[0]) => Effect.scoped(provider.run(spec)),
    pullArtifact: provider.pullArtifact,
    inspect: () =>
      provider.inspect(selector).pipe(
        Effect.flatMap((runtime) =>
          runtime.status === "running" || isIdleRunStatus(runtime.status)
            ? Effect.succeed({
                status:
                  runtime.containerId === undefined
                    ? ("missing" as const)
                    : runtime.status === "running"
                      ? ("running" as const)
                      : ("stopped" as const),
                running: runtime.status === "running",
                ...(runtime.containerId === undefined ? {} : { containerId: runtime.containerId }),
              })
            : Effect.fail(refuse("The provider did not prove an idle or running SQLite container.")),
        ),
      ),
  };
  return { owner, deps, refuse, directBind };
});
