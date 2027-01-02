import { lstat, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { errnoCode } from "@lando/sdk/errno";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Context, Effect } from "effect";
import { type WorkerClaim, changeWorkerClaim } from "./claim.ts";
import { isOwnerOnlyRecordFile } from "./state-file.ts";

export type WorkerSession = {
  readonly pid: number;
  readonly sessionId?: string | undefined;
};

export const TemporaryWorkerRetention = Context.Reference<ReadonlyMap<string, string> | undefined>(
  "@lando/engine/TemporaryWorkerRetention",
  { defaultValue: () => undefined },
);

const markPath = (path: string) => join(dirname(path), ".retained-worker");

const sessionKeyAt = async (path: string, { pid, sessionId }: WorkerSession) => {
  if (sessionId !== undefined) return sha256Hex(JSON.stringify([pid, sessionId]));
  // An older host-proxy record has no session ID. Its atomically published inode identifies it.
  const { dev, ino, ctimeNs } = await lstat(path, { bigint: true });
  return sha256Hex(JSON.stringify([pid, String(dev), String(ino), String(ctimeNs)]));
};

/** Only a matching readable mark settles retention; an invalid mark must not authorize cleanup. */
export const readWorkerSessionRetention = <E>(
  path: string,
  read: Effect.Effect<WorkerSession | undefined, E>,
) =>
  Effect.tryPromise(async () => {
    const mark = markPath(path);
    const metadata = await lstat(mark).catch((cause: unknown) => {
      if (errnoCode(cause) === "ENOENT") return undefined;
      throw cause;
    });
    if (metadata === undefined) return undefined;
    if (!metadata.isFile()) throw new TypeError("Worker retention mark is not a regular file.");
    const key = await readFile(mark, "utf8");
    if (!/^[a-f0-9]{64}$/u.test(key)) throw new TypeError("Worker retention mark is invalid.");
    return key;
  }).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (key) {
        if (key === undefined) return false;
        const current = yield* read;
        if (current === undefined)
          return yield* Effect.fail(new TypeError("Worker session could not be read."));
        return yield* Effect.tryPromise(async () => key === (await sessionKeyAt(path, current)));
      }),
    ),
  );

/** Worker disposal fails closed even when a claim or its mark cannot be read. */
export const isWorkerSessionRetained = (path: string, session: WorkerSession | undefined) =>
  Effect.gen(function* () {
    const key = (yield* TemporaryWorkerRetention)?.get(path);
    if (
      key !== undefined &&
      session !== undefined &&
      (yield* Effect.tryPromise(() => sessionKeyAt(path, session))) === key
    )
      return true;
    return yield* readWorkerSessionRetention(path, Effect.succeed(session));
  }).pipe(Effect.catch(() => Effect.succeed(true)));

export const clearWorkerRetention = (path: string) => rm(markPath(path), { force: true });

/** Only a locked, owner-only record can supply a retention key. */
export const readWorkerRetentionKey = Effect.fnUntraced(function* <E>(
  claim: WorkerClaim,
  access: PrivateFileAccess,
  read: Effect.Effect<WorkerSession | undefined, E>,
) {
  const present = yield* Effect.tryPromise(async () => {
    const directory = await lstat(dirname(claim.path));
    const record = await lstat(claim.path);
    if (!directory.isDirectory() || !record.isFile()) throw new TypeError("Unsafe worker record");
    return true;
  }).pipe(
    Effect.catch((error) =>
      errnoCode(error.cause) === "ENOENT" ? Effect.succeed(false) : Effect.fail(error),
    ),
  );
  if (!present) return undefined;
  if (!(yield* isOwnerOnlyRecordFile(claim.path, access)))
    return yield* Effect.fail(new TypeError("Worker record is not owner-only"));
  const session = yield* read;
  return session === undefined
    ? undefined
    : yield* Effect.tryPromise(() => sessionKeyAt(claim.path, session));
});

/** The reader validates ownership without contacting the worker or exposing its payload. */
export const retainWorkerSession = <E>(
  claim: WorkerClaim,
  access: PrivateFileAccess,
  read: Effect.Effect<WorkerSession | undefined, E>,
) =>
  changeWorkerClaim(
    claim,
    "retain",
    readWorkerRetentionKey(claim, access, read).pipe(
      Effect.flatMap((key) =>
        key === undefined
          ? Effect.void
          : writeFileAtomicScoped(markPath(claim.path), key, {
              mode: 0o600,
              privateFileAccess: access.enforce,
            }).pipe(Effect.scoped),
      ),
    ),
  );
