import { basename, dirname, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import { type AbsolutePath, ProviderId } from "@lando/sdk/schema";
import {
  type LandoRoots,
  type StateBucket,
  type StateBucketSpec,
  StateLockOptions,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { Clock, DateTime, Effect, Layer, Option, Schema } from "effect";

import { type StateBucketBackend, buildStateBucket } from "./bucket.ts";
import { ADVISORY_LOCK_SUFFIX, lockTimeout, lockWaitBudget } from "./lock.ts";
import { makeObservedLockGate } from "./lock-gate.ts";
import { makeLockReentryGuard } from "./lock-reentry.ts";
import { StatePathEscape, validateStatePathSegments } from "./path-resolution.ts";
import { resolveStatePath } from "./paths.ts";
import { validateBucketSpec } from "./spec.ts";
import { requireExclusiveVolumeLock, withPhysicalVolumeLock } from "./volume-lock.ts";
import { type VolumePublicationBeginInput, volumePublication } from "./volume-publication.ts";
import { type StateWriterOptions, resolveStateWriter } from "./writer.ts";

type TestStateStoreOptions = StateWriterOptions & { readonly roots?: LandoRoots };

const textEncoder = new TextEncoder();

const toBytes = (bytes: Uint8Array | string): Uint8Array =>
  typeof bytes === "string" ? textEncoder.encode(bytes) : new Uint8Array(bytes);

// The same FIFO, writer-preferring gate production uses in-process, one per store.
const makeMemoryLocks = () => {
  const enter = makeLockReentryGuard();
  const gate = makeObservedLockGate();
  return <A, E, R>(file: string, body: Effect.Effect<A, E, R>, options: StateLockOptions = {}) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* enter(file);
        const timeoutMs = lockWaitBudget(options);
        const ticket = yield* gate.enqueue(file, options.mode ?? "exclusive");
        if (!ticket.granted) {
          const event = yield* gate.awaitNext(file, ticket, "grant-only", timeoutMs);
          if (Option.isNone(event))
            return yield* Effect.fail(
              lockTimeout(
                {
                  path: file,
                  operation: "withLock",
                  resource: options.resource ?? file,
                  timeoutMs,
                  wait: options.wait ?? "brief",
                  subject: "resource",
                },
                null,
                yield* Clock.currentTimeMillis,
                { waitingFor: "in-process-gate" },
              ),
            );
        }
        return yield* body;
      }),
    );
};

const makeMemoryBucketBackend = (
  files: Map<string, Uint8Array>,
  withInMemoryAdvisoryLock: ReturnType<typeof makeMemoryLocks>,
): StateBucketBackend => ({
  readBytes: (file) =>
    Effect.sync(() => {
      const bytes = files.get(file);
      return bytes === undefined ? null : new Uint8Array(bytes);
    }),
  writeBytes: (file, body) =>
    Effect.sync(() => {
      files.set(file, toBytes(body));
    }),
  remove: (file) => Effect.sync(() => void files.delete(file)),
  exists: (file) => Effect.sync(() => files.has(file)),
  quarantine: (file, now) =>
    Effect.sync(() => {
      const bytes = files.get(file);
      if (bytes === undefined) return;
      files.delete(file);
      files.set(`${file}.corrupt-${now}`, new Uint8Array(bytes));
    }),
  withLock: (file, _operation, body) => withInMemoryAdvisoryLock(`${file}${ADVISORY_LOCK_SUFFIX}`, body),
});

const makeInMemoryStateStore = (
  files: Map<string, Uint8Array>,
  options: TestStateStoreOptions,
): StateStoreShape => {
  const withInMemoryAdvisoryLock = makeMemoryLocks();
  return StateStore.of({
    open: Effect.fn("StateStore.open")(
      <A, I>(spec: StateBucketSpec<A, I>): Effect.Effect<StateBucket<A>, StateStoreError> =>
        resolveStatePath(spec.root, spec.namespace, spec.key, "open", options.roots, "bucket").pipe(
          Effect.tap(() => validateBucketSpec(spec)),
          Effect.flatMap((resolved) =>
            Effect.map(resolveStateWriter(options), (writer) =>
              buildStateBucket(
                spec,
                resolved.file,
                makeMemoryBucketBackend(files, withInMemoryAdvisoryLock),
                writer,
              ),
            ),
          ),
        ),
    ),
    withLock: Effect.fn("StateStore.withLock")(
      <A, E, R>(key: string, body: Effect.Effect<A, E, R>, lockOptions?: StateLockOptions) => {
        if (lockOptions !== undefined && !Schema.is(StateLockOptions)(lockOptions)) {
          return Effect.fail(
            new StateStoreError({
              reason: "lock",
              lockFailure: "invalid",
              operation: "withLock",
              remediation:
                "Use a finite lock wait from 0 to 600000 milliseconds and, if setting a mode, use exclusive or shared.",
            }),
          );
        }
        const baseDir = resolve(options.roots?.userDataRoot ?? "memory");
        let lockFile: string;
        try {
          const segments = validateStatePathSegments(baseDir, "operation-locks", key, "lock");
          const locksDir = resolve(baseDir, "operation-locks");
          const target = resolve(baseDir, ...segments);
          if (target === locksDir || !isPathWithin(locksDir, target)) {
            throw new StatePathEscape(target);
          }
          lockFile = `${target}${ADVISORY_LOCK_SUFFIX}`;
        } catch (cause) {
          const detail = cause instanceof StatePathEscape ? cause.detail : undefined;
          return Effect.fail(
            new StateStoreError({
              reason: "path",
              operation: "withLock",
              path: cause instanceof StatePathEscape ? cause.path : baseDir,
              ...(detail === undefined ? {} : { message: detail }),
              remediation:
                detail === undefined
                  ? "State paths must stay inside the resolved state root."
                  : `${detail} Use a shorter single-segment key inside the resolved state root.`,
            }),
          );
        }
        return withInMemoryAdvisoryLock(lockFile, body, {
          resource: key,
          ...lockOptions,
        });
      },
    ),
  });
};

export interface TestStateStore {
  readonly service: StateStoreShape;
  readonly layer: Layer.Layer<StateStore>;
  readonly readRaw: (file: AbsolutePath) => Effect.Effect<Uint8Array | null>;
  readonly list: (dir: AbsolutePath) => Effect.Effect<ReadonlyArray<string>>;
  readonly writeRaw: (file: AbsolutePath, bytes: Uint8Array | string) => Effect.Effect<void>;
  readonly snapshot: () => ReadonlyMap<string, Uint8Array>;
}

export const makeTestStateStore = (options: TestStateStoreOptions = {}): TestStateStore => {
  const files = new Map<string, Uint8Array>();
  const service = makeInMemoryStateStore(files, options);

  const readRaw = (file: AbsolutePath): Effect.Effect<Uint8Array | null> =>
    Effect.sync(() => {
      const bytes = files.get(file);
      return bytes === undefined ? null : new Uint8Array(bytes);
    });

  const writeRaw = (file: AbsolutePath, bytes: Uint8Array | string): Effect.Effect<void> =>
    Effect.sync(() => {
      files.set(file, toBytes(bytes));
    });

  const list = (dir: AbsolutePath): Effect.Effect<ReadonlyArray<string>> =>
    Effect.sync(() => {
      const dirResolved = resolve(dir);
      const names: string[] = [];
      for (const key of files.keys()) {
        if (resolve(dirname(key)) === dirResolved) {
          const base = basename(key);
          if (base.length > 0) names.push(base);
        }
      }
      return names;
    });

  const snapshot = (): ReadonlyMap<string, Uint8Array> =>
    new Map(Array.from(files.entries(), ([k, v]) => [k, new Uint8Array(v)]));

  return {
    service,
    layer: Layer.succeed(StateStore, service),
    readRaw,
    list,
    writeRaw,
    snapshot,
  };
};

/** Records a volume replacement as a process killed in the middle of it would leave it. */
export const recordInterruptedPublication = (
  store: StateStoreShape,
  {
    key,
    ...input
  }: { readonly key: string; readonly nativeName: string } & Partial<VolumePublicationBeginInput>,
) =>
  withPhysicalVolumeLock(
    store,
    { key, name: input.nativeName, mode: "exclusive" },
    Effect.gen(function* () {
      const hold = yield* requireExclusiveVolumeLock(key);
      yield* (yield* volumePublication(store, key)).begin(hold, {
        providerId: ProviderId.make("lando"),
        transactionId: "11111111-1111-4111-8111-111111111111",
        operation: "restore-archive",
        startedAt: DateTime.makeUnsafe(0),
        ...input,
      });
    }),
  );

const EARLIER_DIRECTORY_RULE = [
  "$ErrorActionPreference = 'Stop'",
  "$acl = New-Object Security.AccessControl.DirectorySecurity",
  "$acl.SetAccessRuleProtection($true, $false)",
  "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$acl.SetAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')))",
  "[IO.Directory]::SetAccessControl($env:LANDO_TEST_ACL_DIRECTORY, $acl)",
].join("\n");

/** Gives a Windows directory the rule an earlier Lando gave it: this user only, not inherited by its entries. */
export const applyEarlierDirectoryRule = (path: string): void => {
  const applied = Bun.spawnSync(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", EARLIER_DIRECTORY_RULE],
    { env: { ...process.env, LANDO_TEST_ACL_DIRECTORY: path } },
  );
  if (applied.exitCode !== 0) throw new Error(applied.stderr.toString());
};

/** The access rules `icacls` prints for a Windows path, without the accounts they name. */
export const windowsAccessRules = (path: string): readonly string[] =>
  Bun.spawnSync(["icacls", path])
    .stdout.toString()
    .match(/:\(\S+\)/gu) ?? [];
