import type { AppPlacementError, FileIoError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { ExecutableCommandStdio } from "@lando/sdk/plugins";
import type { AbsolutePath, AppPlanBase, ServiceDataVersion } from "@lando/sdk/schema";
import type {
  CommandConfirmation,
  EnvironmentValueResolver,
  ProviderError,
  RuntimeProvider,
  ServiceRuntimeInfo,
} from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import type { Context, Effect } from "effect";
import type { SqlConcreteExec, SqlMover } from "./actions.ts";
import type { SqlPublisher } from "./progress.ts";
import type { SqlRecoveryDeps } from "./recovery.ts";
import type { SqliteSnapshotDeps } from "./sqlite-snapshot.ts";
import type { SqlLandofile, SqlPlan } from "./views.ts";

export type DbAction =
  | "import"
  | "export"
  | "snapshot"
  | "snapshots"
  | "prune"
  | "restore"
  | "reset"
  | "seed";

export type DbCommandInput = {
  readonly action: DbAction;
  readonly service?: string;
  readonly file?: string;
  readonly snapshotId?: string;
  readonly anySeries?: boolean;
  readonly label?: string;
  readonly compression?: "gzip" | "zstd" | "none";
  readonly compressionLevel?: number;
  readonly fromApp?: string;
  readonly fromPath?: string;
  readonly fromService?: string;
  readonly keepLatest?: number;
  readonly preview?: boolean;
  readonly recovery?: boolean;
  readonly stdio?: ExecutableCommandStdio;
};

/** The image that decides a service's database version could not be read. */
export interface UnreadImage {
  readonly contract: ServiceDataVersion;
  readonly ref: string;
  readonly cause: ProviderError;
}

export type SqlCommandDeps = SqlMover &
  Omit<SqlRecoveryDeps, "exec"> & {
    readonly landofile: SqlLandofile;
    readonly plan: SqlPlan;
    readonly planSource: "applied" | "desired";
    readonly invocationDirectory: Effect.Effect<AbsolutePath, FileIoError>;
    readonly hostEnvironment: Readonly<Record<string, string | undefined>>;
    readonly exec: SqlConcreteExec;
    readonly environmentResolver: EnvironmentValueResolver["Service"];
    readonly providerId: string;
    /**
     * The version contract of the image the Landofile selects, read from that image. `missing` may pull
     * it; `never` reads only a local copy. A Dockerfile's version is known only once it is built, so its
     * service has the version it last ran. Fails when the image is needed to tell the version and can't
     * be read.
     */
    readonly desiredDataVersion?: (
      service: string,
      policy: "missing" | "never",
    ) => Effect.Effect<ServiceDataVersion | undefined, UnreadImage>;
    readonly desiredImageRef?: (service: string) => Effect.Effect<string | undefined>;
    readonly failedSeedResetTarget?: (service: string, store: string) => Effect.Effect<string | undefined>;
    /** Without a service it waits for nothing, and only fails when a wait would not be allowed. */
    readonly waitForReady: (...services: readonly string[]) => Effect.Effect<void, unknown>;
    readonly findAppliedSource?: (
      selector: { readonly id: string } | { readonly root: AbsolutePath },
    ) => Effect.Effect<
      AppPlanBase | undefined,
      ProviderError | import("@lando/sdk/errors").NoProviderInstalledError
    >;
    readonly inspectSource: (
      target: Parameters<RuntimeProvider["Service"]["inspect"]>[0],
    ) => Effect.Effect<ServiceRuntimeInfo, ProviderError | AppPlacementError>;
    readonly execSource: (applied: AppPlanBase) => SqlConcreteExec;
    readonly canonicalizeSourcePath: (
      path: string,
    ) => Effect.Effect<AbsolutePath, SqlRecoveryUnavailableError>;
    readonly confirm: Context.Service.Shape<typeof CommandConfirmation>["require"];
    readonly publish: SqlPublisher;
    readonly sqlite?: SqliteSnapshotDeps;
    /** Host directory for staging stdin and compressed dumps before import or seed. */
    readonly stagingDir: string;
    readonly privateFileAccess: PrivateFileAccess;
  };
