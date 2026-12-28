import type {
  AppIdentity,
  DataEndpoint,
  DataTransferResult,
  DataTransferSpec,
  DatabaseConnection,
  SnapshotFilter,
  SnapshotHandle,
  SnapshotMetadata,
  SnapshotRestoreOptions,
  VolumeRef,
} from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import type { Effect } from "effect";
import type { SqlCommandDeps } from "../../src/run.ts";

export type ExtraSqlService = { readonly name: string; readonly type: string };
export type SqlTestOptions = {
  /** Containers that have the database volume mounted, read again at each check. */
  readonly volumeHolders?: () => ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly idle?: true;
  }>;
  readonly password: string;
  readonly readPayload?: Uint8Array;
  readonly connection?: DatabaseConnection;
  readonly appliedPlans?: import("effect").Effect.Effect<readonly import("@lando/sdk/schema").AppPlan[]>;
  readonly findAppliedSource?: NonNullable<SqlCommandDeps["findAppliedSource"]>;
  readonly inspectSource?: SqlCommandDeps["inspectSource"];
  readonly rootPassword?: string;
  readonly type?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly countStdout?: string;
  readonly countFails?: boolean;
  readonly countFailuresBeforeSuccess?: number;
  readonly execFails?: boolean;
  /** Standard error the fake database client writes for commands other than count and version queries. */
  readonly execStderr?: string;
  readonly restoreFails?: boolean;
  readonly snapshotFails?: boolean;
  readonly startFails?: boolean;
  readonly initiallyRunning?: boolean;
  readonly runtimeExists?: boolean;
  readonly omitImageIdentity?: boolean;
  readonly observedVersion?: string;
  /** What a MySQL or MariaDB server answers when asked for its collations; see `mysql-servers.ts`. */
  readonly serverAnswer?: string;
  readonly containerId?: string;
  readonly extraServices?: ReadonlyArray<ExtraSqlService>;
  readonly storage?: ReadonlyArray<{ readonly store: string; readonly target?: string }>;
  readonly seedStatus?: "fresh" | "in-progress" | "seeded" | "failed";
  readonly snapshotVersion?: string;
  readonly snapshotVolumeInstance?: string;
};
export type RecordedExec = {
  readonly command: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
};
export type RecordedSnapshot = {
  readonly owner: AppIdentity;
  readonly store: string;
  readonly format?: string;
  readonly label?: string;
  readonly repoGroupKey?: string;
  readonly metadata?: SnapshotMetadata;
};
export type SqlLifecycleStep = "lock" | "snapshot" | "stop" | "restore" | "start" | "resume" | "suspend";
export type SqlTestHarness = {
  readonly root: string;
  readonly deps: SqlCommandDeps;
  readonly deliver: (spec: DataTransferSpec) => Effect.Effect<DataTransferResult, unknown>;
  readonly prepareWithDelivery: (
    deliver: SqlTestHarness["deliver"],
  ) => SqlCommandDeps["prepareServiceTransfer"];
  readonly transfers: () => ReadonlyArray<DataTransferSpec>;
  readonly reads: () => ReadonlyArray<DataEndpoint>;
  readonly snapshots: () => ReadonlyArray<RecordedSnapshot>;
  readonly restores: () => ReadonlyArray<{
    readonly id: string;
    readonly handle: SnapshotHandle;
    readonly store: VolumeRef;
    readonly opts?: SnapshotRestoreOptions;
  }>;
  readonly execs: () => ReadonlyArray<RecordedExec>;
  readonly published: () => ReadonlyArray<string>;
  /** Every published event; `published` keeps only their tags. */
  readonly events: () => ReadonlyArray<LandoEvent>;
  readonly lifecycle: () => ReadonlyArray<SqlLifecycleStep>;
  readonly snapshotFilters: () => ReadonlyArray<SnapshotFilter>;
  readonly countAttempts: () => number;
  readonly dispose: () => void;
};

export const fixtureDataDestination = (type: string) => {
  const family = type.split(":")[0];
  switch (family) {
    case "postgres":
      return "/var/lib/postgresql/data";
    case "mongodb":
      return "/data/db";
    case "mssql":
      return "/var/opt/mssql";
    default:
      return "/var/lib/mysql";
  }
};
