import type {
  ComposeKeyRejectedError,
  ConfigExpressionError,
  HostApprovalRequiredError,
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileIncludeError,
  LandofileLoadError,
  LandofileLoadFailure,
  LandofileLockMismatchError,
  LandofileParseError,
  LandofileValidationError,
  ManagedFileTransactionError,
  NotImplementedError,
} from "@lando/sdk/errors";
import type { IncludeEntry, ParsedPendingSite } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import type {
  ArchiveTransport,
  GitTransport,
  NpmRegistryTransport,
  SourceAcquisitionError,
  SourceCacheReader,
  SourceKey,
  SourceSession,
} from "@lando/source-acquisition";
import { Effect } from "effect";
import { includeError } from "./include-guard.ts";
import type { ResolveLandofileLoadExpressionError } from "./load-expression.ts";
import type { LandofileLoadPolicy } from "./load-expression-file.ts";
import type { LoadFailureRecorder } from "./load-failures.ts";
import type { LandofileLoadScope } from "./pipeline/materialize.ts";
import type { LandofileRuntimePorts } from "./ports.ts";
import type { AuthoredDocument, AuthoredOrigin, LandofileProvenance } from "./provenance.ts";
import type { LandofileSourceDigest, SourceFileSnapshot } from "./source-file.ts";
import type { VersionConstraintEntry } from "./version-constraint.ts";

/** Test-seam transport overrides merged over `ports.sources`. */
export interface LandofileIncludeDeps {
  readonly git?: GitTransport;
  readonly archive?: ArchiveTransport;
  readonly npmRegistry?: NpmRegistryTransport;
}

export interface LandofileRelaxedRead {
  readonly sourcePath: string;
  readonly authoredPath: string;
  readonly absolutePath: string;
  readonly appRoot: string;
}

export interface ResolveLandofileIncludesOptions {
  readonly recorder?: LoadFailureRecorder | undefined;
  readonly pendingSites?: ParsedPendingSite[] | undefined;
  readonly loadScope?: LandofileLoadScope;
  readonly landofile: Record<string, unknown>;
  readonly provenance?: LandofileProvenance | undefined;
  readonly appRoot: string;
  readonly sourcePath?: string;
  readonly cacheRoot?: string;
  readonly lockfilePath?: string;
  readonly now?: () => number;
  readonly deps?: LandofileIncludeDeps;
  readonly maxDepth?: number;
  readonly layer?: VersionConstraintEntry["layer"];
  readonly order?: VersionConstraintEntry["order"];
  readonly resolveTooling?: boolean;
  readonly loadPolicy?: LandofileLoadPolicy;
  readonly ports?: LandofileRuntimePorts;
  readonly stateStore?: StateStoreShape;
  readonly onRelaxedRead?: (read: LandofileRelaxedRead) => Effect.Effect<void>;
}

export interface NormalizedInclude {
  readonly source: string;
  readonly path?: string;
  readonly version?: string;
}

export interface LockEntry {
  readonly source: string;
  readonly version?: string;
  readonly resolved: string;
  readonly checksum: string;
}

/** Remote parent identity; children open `key` directly (R3 physical binding). */
export interface RemoteIncludeOrigin {
  readonly kind: "git" | "npm";
  readonly identity: string;
  readonly acquisitionSource: string;
  readonly authorizeHostAccess?: import("@lando/source-acquisition").GitHostAccessApproval;
  readonly beforeRemoteAcquire?: ResolveContext["beforeRemoteAcquire"];
  readonly resolved: string;
  readonly snapshotRoot: string;
  readonly key: SourceKey;
}

export interface ResolveContext {
  readonly projectFiles?: ProjectIncludeReader;
  readonly onSkipNonLocalInclude?: () => void;
  readonly observeInclude?: (
    request: { readonly entry: IncludeEntry; readonly origin: AuthoredOrigin; readonly source: string },
    acquired: { readonly fragment: FragmentResult; readonly parsed: AuthoredDocument } | undefined,
    context: Pick<ResolveContext, "remoteOrigin" | "sourceRoot">,
  ) => Effect.Effect<void>;
  readonly recorder?: LoadFailureRecorder | undefined;
  readonly pendingSites?: ParsedPendingSite[] | undefined;
  readonly ancestors?: ReadonlyArray<string>;
  readonly remoteOrigin?: RemoteIncludeOrigin | undefined;
  readonly beforeRemoteAcquire?: ((signal: AbortSignal) => Promise<void>) | undefined;
  readonly loadScope: LandofileLoadScope | undefined;
  readonly appRoot: string;
  readonly sourceRoot: string;
  readonly userOwned: boolean;
  readonly cacheRoot: string;
  readonly lockfilePath: string;
  readonly deps: LandofileIncludeDeps;
  readonly maxDepth: number;
  readonly mode: "pin" | "refresh" | "verify";
  readonly walk: {
    readonly selectors: Map<string, string | undefined>;
    readonly issues: Map<
      string,
      { readonly status: "missing" | "mismatch"; readonly expected: string | null; readonly actual: string }
    >;
    complete: boolean;
    rootRegistered?: boolean;
  };
  readonly lockEntries: ReadonlyMap<string, LockEntry>;
  readonly lockAvailable?: boolean;
  readonly stagedLocks: Map<string, LockEntry>;
  readonly networkPolicy: "online" | "read-only" | "--no-network";
  readonly loadPolicy: LandofileLoadPolicy;
  readonly ports?: LandofileRuntimePorts;
  readonly sourceSession?: SourceSession;
  readonly readOnlyCache?: Effect.Effect<SourceCacheReader, SourceAcquisitionError>;
  readonly onRelaxedRead?: ResolveLandofileIncludesOptions["onRelaxedRead"];
}

type ProjectIncludeFile = SourceFileSnapshot & { readonly filePath: string };

export type ProjectIncludeReader = (
  sourceRoot: string,
  source: string,
) => ProjectIncludeFile | Effect.Effect<ProjectIncludeFile, unknown>;

export interface FragmentResult {
  readonly remoteOrigin?: RemoteIncludeOrigin;
  readonly sourceId: string;
  readonly inventoryId: string;
  readonly authoredSource: string;
  readonly resolved?: string;
  readonly version?: string;
  readonly content: string;
  /** SHA-256 of the exact bytes `content` was decoded from. */
  readonly digest: LandofileSourceDigest;
  readonly filePath: string;
  readonly root: string;
  readonly userOwned: boolean;
  readonly locked: boolean;
}

export const LOCK_REMEDIATION =
  "Run lando app:includes:update to refresh .lando.lock.yml after reviewing the include change.";
export const NO_NETWORK_REMEDIATION =
  "Run lando app:includes:update with network access to populate the include cache before retrying with --no-network.";
export const READ_ONLY_REMEDIATION =
  "Run lando app:includes:update with network access to populate the include cache, then retry the command.";
export const missingRuntimeInput = (input: string): LandofileIncludeError =>
  includeError({
    message: `Landofile include resolution requires an injected ${input}.`,
    source: "Landofile includes",
    kind: "source-unresolved",
    remediation: "Construct the Landofile runtime with the host-provided acquisition and cache ports.",
  });
export const requiredPorts = (ctx: ResolveContext): LandofileRuntimePorts => {
  if (ctx.ports !== undefined) return ctx.ports;
  throw missingRuntimeInput("runtime port set");
};
export const resolveCacheRoot = (
  cacheRoot: string | undefined,
  ports: LandofileRuntimePorts | undefined,
): Effect.Effect<string, LandofileIncludeError> => {
  if (cacheRoot !== undefined) return Effect.succeed(cacheRoot);
  if (ports !== undefined) return Effect.sync(ports.resolveUserCacheRoot);
  return Effect.fail(missingRuntimeInput("cache root"));
};
export type ResolveIncludesError =
  | HostApprovalRequiredError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | LandofileLoadFailure
  | ConfigExpressionError
  | ComposeKeyRejectedError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileParseError
  | LandofileValidationError
  | ManagedFileTransactionError
  | ResolveLandofileLoadExpressionError
  | NotImplementedError;
