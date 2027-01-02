import { rename, stat } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import {
  type LandoRoots,
  PathsService,
  type StateBucket,
  type StateBucketSpec,
  StateLockOptions,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { Effect, Layer, Option, Schema, Scope } from "effect";

import { writeFileAtomicScoped } from "./atomic.ts";
import { type StateBucketBackend, buildStateBucket } from "./bucket.ts";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt, withAdvisoryLockUsing } from "./lock.ts";
import { resolveStatePath } from "./paths.ts";
import { type PrivateFileAccess, PrivateFileAccessService } from "./private-file-access.ts";
import { validateBucketSpec } from "./spec.ts";
import { type StateWriterOptions, resolveStateWriter } from "./writer.ts";

const ioError = (operation: string, path: string, cause: unknown): StateStoreError =>
  new StateStoreError({
    reason: "io",
    operation,
    path,
    cause,
    remediation: `Check permissions and free space on state path ${path}, then retry.`,
  });

const invalidLockOptionsError = (operation: string, path?: string): StateStoreError =>
  new StateStoreError({
    reason: "lock",
    lockFailure: "invalid",
    operation,
    ...(path === undefined ? {} : { path }),
    remediation:
      "Use a finite lock wait from 0 to 600000 milliseconds and, if setting a mode, use exclusive or shared.",
  });

const ignoreMissing = (action: Effect.Effect<void, StateStoreError>) =>
  Effect.catchIf(
    action,
    (error) => isErrnoCode(error.cause, "ENOENT"),
    () => Effect.void,
  );

const makeDiskBucketBackend = (privateFileAccess: PrivateFileAccess): StateBucketBackend => ({
  readBytes: (file, operation) =>
    Effect.tryPromise({
      try: () => Bun.file(file).bytes(),
      catch: (cause) => ioError(operation, file, cause),
    }).pipe(
      Effect.catchIf(
        (error) => isErrnoCode(error.cause, "ENOENT"),
        () => Effect.succeed<Uint8Array | null>(null),
      ),
    ),
  writeBytes: (file, body, operation, options) =>
    writeFileAtomicScoped(file, body, {
      ...options,
      privateFileAccess: privateFileAccess.enforce,
    }).pipe(mapFailures((cause) => ioError(operation, file, cause))),
  remove: (file) =>
    Effect.tryPromise({
      try: () => Bun.file(file).delete(),
      catch: (cause) => ioError("remove", file, cause),
    }).pipe(ignoreMissing),
  exists: (file) =>
    Effect.tryPromise({
      try: () => stat(file),
      catch: (cause) => ioError("exists", file, cause),
    }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => isErrnoCode(error.cause, "ENOENT"),
        () => Effect.succeed(false),
      ),
    ),
  quarantine: (file, now) =>
    Effect.tryPromise({
      try: () => rename(file, `${file}.corrupt-${now}`),
      catch: (cause) => ioError("quarantine", file, cause),
    }).pipe(ignoreMissing),
  withLock: (file, operation, body) => withAdvisoryLockUsing(privateFileAccess)(file, operation, body),
});

/**
 * Build the {@link StateStoreShape}: `open` resolves and containment-checks a
 * bucket's path (no read/write IO) and returns a {@link StateBucket} closure.
 */
export const makeStateStore = (
  options: {
    readonly privateFileAccess: PrivateFileAccess;
    readonly roots?: LandoRoots;
  } & StateWriterOptions,
): StateStoreShape => {
  const roots = options.roots;
  return StateStore.of({
    open: Effect.fn("StateStore.open")(
      <A, I>(spec: StateBucketSpec<A, I>): Effect.Effect<StateBucket<A>, StateStoreError> =>
        resolveStatePath(spec.root, spec.namespace, spec.key, "open", roots, "bucket").pipe(
          Effect.tap(() => validateBucketSpec(spec)),
          Effect.flatMap((resolved) =>
            Effect.map(resolveStateWriter(options), (writer) =>
              buildStateBucket(spec, resolved.file, makeDiskBucketBackend(options.privateFileAccess), writer),
            ),
          ),
        ),
    ),
    withLock: Effect.fn("StateStore.withLock")(
      <A, E, R>(key: string, body: Effect.Effect<A, E, R>, lockOptions?: StateLockOptions) => {
        if (lockOptions !== undefined && !Schema.is(StateLockOptions)(lockOptions)) {
          return Effect.fail(invalidLockOptionsError("withLock"));
        }
        return resolveStatePath("userData", "operation-locks", key, "withLock", roots, "lock").pipe(
          Effect.flatMap((resolved) =>
            Effect.scopedWith((scope) =>
              acquireAdvisoryLockAt(`${resolved.file}${ADVISORY_LOCK_SUFFIX}`, "withLock", {
                privateFileAccess: options.privateFileAccess,
                resource: key,
                ...lockOptions,
              }).pipe(Effect.provideService(Scope.Scope, scope), Effect.andThen(body)),
            ),
          ),
        );
      },
    ),
  });
};

export const layerWithPrivateFileAccessOptions = (
  options: StateWriterOptions,
): Layer.Layer<StateStore, never, PrivateFileAccessService> =>
  Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const privateFileAccess = yield* PrivateFileAccessService;
      const paths = yield* Effect.serviceOption(PathsService);
      return makeStateStore({
        ...options,
        privateFileAccess,
        ...(Option.isSome(paths) ? { roots: paths.value.roots } : {}),
      });
    }),
  );

export const layerWithPrivateFileAccess = layerWithPrivateFileAccessOptions({});
export const layerWith = (options: StateWriterOptions): Layer.Layer<StateStore> =>
  layerWithPrivateFileAccessOptions(options).pipe(Layer.provide(PrivateFileAccessService.layer));
export const layer = layerWith({});

/** A disk store over roots a caller resolved itself, such as from a CLI invocation's environment. */
export const layerAt = (
  roots: LandoRoots,
  options: StateWriterOptions = {},
  privateFileAccess?: PrivateFileAccess,
): Layer.Layer<StateStore> => {
  const access =
    privateFileAccess === undefined
      ? PrivateFileAccessService.layer
      : Layer.succeed(PrivateFileAccessService, privateFileAccess);
  return Layer.effect(
    StateStore,
    Effect.gen(function* () {
      return makeStateStore({ ...options, privateFileAccess: yield* PrivateFileAccessService, roots });
    }),
  ).pipe(Layer.provide(access));
};
