import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { sqliteFileMount } from "@lando/data-mover/sqlite-mount";
import { causeRemediation } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipantStore, SnapshotParticipantTarget } from "@lando/sdk/plugins";
import { type AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { Effect, absurd } from "effect";
import { type SqlTarget, sqlCandidates } from "./target.ts";
import { type SqlPlan, type SqlPlanService, toSqlPlan } from "./views.ts";
import { databaseMount } from "./volume-target.ts";

export const checkpointSqlFailure = (service: string, cause: unknown): SqlRecoveryUnavailableError =>
  cause instanceof SqlRecoveryUnavailableError
    ? cause
    : new SqlRecoveryUnavailableError({
        message: `Database checkpoint operation failed for ${service}.`,
        service,
        reason: cause instanceof Error ? cause.message : "The database operation did not complete.",
        remediation: causeRemediation(cause) ?? "Inspect the database and container runtime, then retry.",
        cause,
      });

type MemberBase = SnapshotParticipantStore & {
  readonly sqlPlan: SqlPlan;
  readonly plannedService: SqlPlanService;
};

type Member =
  | (MemberBase & {
      readonly kind: "sql";
      readonly target: Extract<SqlTarget, { readonly kind: "server" }>;
      readonly mount: { readonly store: string; readonly target: string };
    })
  | (MemberBase & {
      readonly kind: "sqlite";
      readonly target: Extract<SqlTarget, { readonly kind: "file" }>;
    });

const members = (plan: AppPlanBase): readonly Member[] => {
  const sqlPlan = toSqlPlan(plan);
  return sqlCandidates(sqlPlan).flatMap((target): readonly Member[] => {
    const service = ServiceName.make(target.name);
    const plannedService = sqlPlan.services[service];
    if (plannedService === undefined) return [];
    const base = { service, sqlPlan, plannedService };
    switch (target.kind) {
      case "server": {
        const mount = databaseMount(plannedService);
        return mount === undefined ? [] : [{ ...base, kind: "sql", store: mount.store, target, mount }];
      }
      case "file": {
        return [{ ...base, kind: "sqlite", store: sqliteSnapshotStore(target.path), target }];
      }
      default:
        return absurd(target);
    }
  });
};

export const checkpointSqlStores = (plan: AppPlanBase) =>
  Effect.sync(() =>
    members(plan).map(({ service, store, kind, target, plannedService }): SnapshotParticipantStore => {
      if (target.kind === "file") {
        // A subpath the file helper cannot borrow still puts the database on the volume.
        const covering = sqliteFileMount(plannedService, target);
        if (covering?.type === "volume") return { service, store, kind, backingStore: covering.store };
      }
      return { service, store, kind };
    }),
  );

export const checkpointMember = (input: SnapshotParticipantTarget) =>
  Effect.fromNullishOr(
    members(input.plan).find(({ service, store }) => service === input.service && store === input.store),
  ).pipe(
    Effect.catch(() =>
      Effect.fail(
        new SqlRecoveryUnavailableError({
          message: `No database checkpoint target matches ${input.service}/${input.store}.`,
          service: input.service,
          reason: "The plan does not declare this database store.",
          remediation: "Use a checkpoint of the same database service and data destination.",
        }),
      ),
    ),
  );

export type SqlCheckpointMember = Extract<Member, { readonly kind: "sql" }>;
export type SqliteCheckpointMember = Extract<Member, { readonly kind: "sqlite" }>;
