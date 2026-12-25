import { type SnapshotBoundary, makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import type { ManagedFileTransactionError } from "@lando/sdk/errors";
import type { CompilationContext, LandofileLayer, ParsedPendingSite } from "@lando/sdk/schema";
import { ConfigService, Logger, PathsService } from "@lando/sdk/services";
import {
  type PrivateFileAccess,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "@lando/state-store/private-file-access";
import { type Context, Effect } from "effect";
import { captureCompilationContext } from "./compilation.ts";
import { type EnvironmentRecorder, recordEnvironment } from "./environment-dependencies.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY, type LandofileLoadPolicy } from "./load-expression-file.ts";
import { type LoadFailureRecorder, createLoadFailureRecorder } from "./load-failures.ts";
import type { LandofileRuntimeInputs } from "./ports.ts";
import { hostExpressionEnvironment } from "./recipe-expressions.ts";

export interface LandofileLoadContext {
  readonly recorder?: LoadFailureRecorder;
  readonly validCanonicalFile?: string;
  readonly contained?: boolean;
  readonly pendingSites?: ParsedPendingSite[];
  readonly compilationContext?: CompilationContext;
  readonly environmentRecorder?: EnvironmentRecorder;
  readonly appRoot: string;
  readonly layer: LandofileLayer;
  readonly policy: LandofileLoadPolicy;
  readonly logger?: Context.Service.Shape<typeof Logger> | undefined;
}

const defaultPrivateFileAccess: PrivateFileAccess =
  process.platform === "win32"
    ? {
        enforce: async (path) => {
          throw new PrivateFileAccessError(path);
        },
        verify: async (path) => {
          throw new PrivateFileAccessError(path);
        },
      }
    : { enforce: async () => undefined, verify: async () => undefined };
const boundaryCache = new WeakMap<object, Map<string, SnapshotBoundary>>();
const defaultBoundaryByRoot = new Map<string, SnapshotBoundary>();

const cachedBoundaryFor = (userDataRoot: string, privateFileAccess: PrivateFileAccess): SnapshotBoundary => {
  if (privateFileAccess === defaultPrivateFileAccess) {
    const existing = defaultBoundaryByRoot.get(userDataRoot);
    if (existing !== undefined) return existing;
    const created = makeSnapshotBoundary({ journalRoot: () => userDataRoot, privateFileAccess });
    defaultBoundaryByRoot.set(userDataRoot, created);
    return created;
  }
  let perAccess = boundaryCache.get(privateFileAccess);
  if (perAccess === undefined) {
    perAccess = new Map();
    boundaryCache.set(privateFileAccess, perAccess);
  }
  const existing = perAccess.get(userDataRoot);
  if (existing !== undefined) return existing;
  const created = makeSnapshotBoundary({ journalRoot: () => userDataRoot, privateFileAccess });
  perAccess.set(userDataRoot, created);
  return created;
};

const resolveSnapshotBoundary = Effect.fnUntraced(function* (
  inputs?: Pick<LandofileRuntimeInputs, "snapshotBoundary">,
): Effect.fn.Return<SnapshotBoundary | undefined> {
  if (inputs?.snapshotBoundary !== undefined) return inputs.snapshotBoundary;
  const paths = yield* Effect.serviceOption(PathsService);
  if (paths._tag === "None") return undefined;
  const accessOpt = yield* Effect.serviceOption(PrivateFileAccessService);
  const privateFileAccess = accessOpt._tag === "Some" ? accessOpt.value : defaultPrivateFileAccess;
  return cachedBoundaryFor(paths.value.roots.userDataRoot, privateFileAccess);
});

export const ensureConsistentRoot = Effect.fnUntraced(function* (
  appRoot: string,
  inputs?: Pick<LandofileRuntimeInputs, "snapshotBoundary" | "readOnly">,
): Effect.fn.Return<void, ManagedFileTransactionError> {
  const boundary = yield* resolveSnapshotBoundary(inputs);
  if (boundary === undefined) return;
  yield* inputs?.readOnly ? boundary.assertReadable(appRoot) : boundary.ensureConsistent(appRoot);
});

export const assertReadableRoot = Effect.fnUntraced(function* (
  appRoot: string,
  inputs?: Pick<LandofileRuntimeInputs, "snapshotBoundary">,
): Effect.fn.Return<void, ManagedFileTransactionError> {
  const boundary = yield* resolveSnapshotBoundary(inputs);
  if (boundary === undefined) return;
  yield* boundary.assertReadable(appRoot);
});

/** Bracket a multi-layer Landofile read with publication-generation checks. */
export const withConsistentRootRead = <A, E, R>(
  appRoot: string,
  inputs: Pick<LandofileRuntimeInputs, "snapshotBoundary" | "readOnly"> | undefined,
  read: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ManagedFileTransactionError, R> =>
  resolveSnapshotBoundary(inputs).pipe(
    Effect.flatMap((boundary) =>
      boundary === undefined
        ? read()
        : boundary.withConsistentRead(appRoot, inputs?.readOnly ? "read-only" : "recover", read),
    ),
  );

export const loadContext = Effect.fnUntraced(function* (
  appRoot: string,
  env?: Readonly<Record<string, string | undefined>>,
): Effect.fn.Return<Omit<LandofileLoadContext, "layer">> {
  const config = yield* Effect.serviceOption(ConfigService);
  const logger = yield* Effect.serviceOption(Logger);
  const policy =
    config._tag === "None"
      ? DEFAULT_LANDOFILE_LOAD_POLICY
      : yield* config.value.load.pipe(
          Effect.map((value) => ({
            allowOutsideRoot: value.allowLoadOutsideRoot,
            maxFileBytes: value.loadMaxFileBytes,
            maxFilesPerExpression: value.loadMaxFilesPerExpression,
            maxRecursionDepth: value.loadMaxRecursionDepth,
          })),
        );
  const captured = hostExpressionEnvironment(env);
  const environmentRecorder = recordEnvironment(captured);
  return {
    appRoot,
    policy,
    pendingSites: [],
    recorder: createLoadFailureRecorder(),
    compilationContext: captureCompilationContext(appRoot, captured),
    environmentRecorder,
    ...(logger._tag === "Some" ? { logger: logger.value } : {}),
  };
});
