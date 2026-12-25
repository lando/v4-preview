import { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, unlink } from "node:fs/promises";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { ensurePrivateDirectoryChain, permissionBits } from "@lando/paths/private-write";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { Effect, Redacted } from "effect";
import { writeFileAtomic } from "./atomic.ts";
import {
  type DatabaseAdminSeedFailure,
  databaseAdminSeedRemedy,
  evaluateDatabaseAdminSeedAncestry,
  evaluateDatabaseAdminSeedRoot,
  privateDirectoryRefusal,
  privateFileRefusal,
  resolveDatabaseAdminSeedLocation,
  seedRefusal,
  seedRefusalOf,
} from "./database-admin-seed-policy.ts";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "./lock.ts";
import {
  type PrivateFileAccess,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "./private-file-access.ts";

const windows = process.platform === "win32";

class SeedFailureError extends Error {
  readonly failure: DatabaseAdminSeedFailure;

  constructor(failure: DatabaseAdminSeedFailure) {
    super(`Database administrator seed refused at ${failure.path}.`);
    this.name = "SeedFailureError";
    this.failure = failure;
  }
}

const createRoot = async (root: string) => {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) throw error;
  }
};

const verifyCreateAncestry = async (root: string, host?: PrivateGroupHost) => {
  const refusal = await evaluateDatabaseAdminSeedAncestry({
    userDataRoot: root,
    ...(host === undefined ? {} : { host }),
  });
  if (refusal !== undefined) throw new SeedFailureError(refusal);
};

const verifyRoot = async (root: string, host?: PrivateGroupHost) => {
  const refusal = await evaluateDatabaseAdminSeedRoot({
    userDataRoot: root,
    mode: "read",
    ...(host === undefined ? {} : { host }),
  });
  if (refusal !== undefined) throw new SeedFailureError(refusal);
};

/** Verify the root plus the ancestry of the exact spelling the lock, directory, and write use. */
const verifyCreateRoot = async (root: string, host?: PrivateGroupHost) => {
  const refusal = await evaluateDatabaseAdminSeedRoot({
    userDataRoot: root,
    mode: "create",
    ...(host === undefined ? {} : { host }),
  });
  if (refusal !== undefined) throw new SeedFailureError(refusal);
};

const seedFileExists = async (file: string): Promise<boolean> => {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    return !isErrnoCode(error, "ENOENT");
  }
};

const seedFilePresent = async (file: string): Promise<boolean> => {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
};

const prepareDirectory = async (directory: string, access: PrivateFileAccess) => {
  try {
    await mkdir(directory, { mode: 0o700 });
    if (windows) {
      try {
        await access.enforce(directory);
      } catch {
        throw new SeedFailureError(seedRefusal("acl-unverified", directory));
      }
    } else await chmod(directory, 0o700);
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) throw error;
  }
  await verifyDirectory(directory, access);
};

const verifyDirectory = async (directory: string, access: PrivateFileAccess) => {
  const stat = await lstat(directory);
  const refusal = privateDirectoryRefusal(stat, directory, process.platform, process.geteuid?.());
  if (refusal !== undefined) throw new SeedFailureError(refusal);
  if (windows) {
    try {
      await access.verify(directory);
    } catch {
      throw new SeedFailureError(seedRefusal("acl-unverified", directory, permissionBits(stat.mode)));
    }
  }
};

const readSeed = async (file: string, access: PrivateFileAccess, beforeOpen?: () => Promise<void> | void) => {
  const named = await lstat(file).catch((error: unknown) => {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    return undefined;
  });
  if (named === undefined) return undefined;
  const namedRefusal = privateFileRefusal(named, file, process.platform, process.geteuid?.());
  if (namedRefusal !== undefined) throw new SeedFailureError(namedRefusal);
  await beforeOpen?.();
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (handle === undefined) return undefined;
  try {
    if (windows) {
      try {
        await access.verify(file);
      } catch {
        throw new SeedFailureError(seedRefusal("acl-unverified", file, permissionBits(named.mode)));
      }
    }
    const observed = await handle.stat();
    const current = await lstat(file).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (current === undefined) return undefined;
    const observedRefusal = privateFileRefusal(observed, file, process.platform, process.geteuid?.());
    if (observedRefusal !== undefined) throw new SeedFailureError(observedRefusal);
    const currentRefusal = privateFileRefusal(current, file, process.platform, process.geteuid?.());
    if (currentRefusal !== undefined) throw new SeedFailureError(currentRefusal);
    if (observed.size !== 44 || current.dev !== observed.dev || current.ino !== observed.ino) {
      throw new PrivateFileAccessError(file);
    }
    const encoded = Buffer.alloc(45);
    const { bytesRead } = await handle.read(encoded, 0, encoded.length, 0);
    const seed = Buffer.from(encoded.subarray(0, 43).toString("utf8"), "base64url");
    if (
      bytesRead !== 44 ||
      seed.length !== 32 ||
      !encoded.subarray(0, bytesRead).equals(Buffer.from(`${seed.toString("base64url")}\n`))
    ) {
      throw new PrivateFileAccessError(file);
    }
    return seed;
  } finally {
    await handle.close();
  }
};

interface SeedLocation {
  readonly root: string;
  readonly host: PrivateGroupHost | undefined;
  readonly file: string;
  readonly directory: string;
  readonly access: PrivateFileAccess;
  /** Test seam invoked after the seed's named check and before opening it. */
  readonly beforeSeedOpen?: () => Promise<void> | void;
  /** Test seam invoked after the walk and before creating a missing seed directory. */
  readonly beforeMkdir?: (path: string, mode: number) => Promise<void> | void;
}

const seedFailureError = (file: string, cause: unknown, seedExists: boolean): StateStoreError => {
  if (cause instanceof StateStoreError) return cause;
  const rawFailure: DatabaseAdminSeedFailure =
    cause instanceof SeedFailureError
      ? cause.failure
      : {
          _tag: "DatabaseAdminSeedUnavailable",
          path: cause instanceof PrivateFileAccessError ? cause.path : file,
        };
  const failure = withSeedPresence(rawFailure, seedExists);
  const remediation =
    failure._tag === "DatabaseAdminSeedRefusal"
      ? `${databaseAdminSeedRemedy(failure)}${seedExists ? " Do not replace an existing seed." : ""}`
      : seedExists
        ? "Check ownership and permissions or restore the original private database admin seed. Do not replace it with a new seed."
        : "Check ownership and permissions on the private database admin seed path, then rerun; Lando creates the seed when it is missing.";
  return new StateStoreError({
    reason: "io",
    operation: "database admin seed",
    path: failure.path,
    cause: failure,
    remediation,
  });
};

const withSeedPresence = (
  failure: DatabaseAdminSeedFailure,
  seedExists: boolean,
): DatabaseAdminSeedFailure => {
  switch (failure._tag) {
    case "DatabaseAdminSeedRefusal":
      return { ...failure, seedExists };
    case "DatabaseAdminSeedMissing":
      return { ...failure, seedExists };
    case "DatabaseAdminSeedUnavailable":
      return { ...failure, seedExists };
    default:
      return failure satisfies never;
  }
};

const withSeedFailure = async <A>(file: string, run: () => Promise<A>): Promise<A> => {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof StateStoreError) throw cause;
    throw seedFailureError(file, cause, await seedFileExists(file));
  }
};

const readStoredSeed = async ({
  root,
  host,
  file,
  directory,
  access,
  beforeSeedOpen,
}: SeedLocation): Promise<Buffer> => {
  await verifyRoot(root, host);
  try {
    await verifyDirectory(directory, access);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT"))
      throw new SeedFailureError({ _tag: "DatabaseAdminSeedMissing", path: file });
    throw error;
  }
  const stored = await readSeed(file, access, beforeSeedOpen);
  if (stored === undefined) throw new SeedFailureError({ _tag: "DatabaseAdminSeedMissing", path: file });
  return stored;
};

const readPresentSeed = async (location: SeedLocation): Promise<Buffer | undefined> => {
  if (!(await seedFilePresent(location.file))) return undefined;
  return withSeedFailure(location.file, async () => {
    // Adopting stored seed material proves full ancestry first; a refusal never regenerates.
    const ancestry = await evaluateDatabaseAdminSeedRoot({
      userDataRoot: location.root,
      mode: "adopt",
      ...(location.host === undefined ? {} : { host: location.host }),
    });
    if (ancestry !== undefined) throw new SeedFailureError(ancestry);
    try {
      return await readStoredSeed(location);
    } catch (cause) {
      if (cause instanceof SeedFailureError && cause.failure._tag === "DatabaseAdminSeedMissing")
        return undefined;
      throw cause;
    }
  });
};

const prepareNewSeedRoot = async ({ root, host, directory, beforeMkdir }: SeedLocation): Promise<void> => {
  if (windows) {
    await verifyCreateAncestry(root, host);
    await createRoot(root);
    await verifyCreateRoot(root, host);
    return;
  }
  const user = process.geteuid?.();
  if (user === undefined) throw new SeedFailureError(seedRefusal("unreadable", root));
  const chain = {
    user,
    lstat,
    ...(host === undefined ? {} : { host }),
    ...(beforeMkdir === undefined ? {} : { beforeMkdir }),
  };
  const provenRoot = await ensurePrivateDirectoryChain(root, { ...chain, mode: 0o700 });
  if (typeof provenRoot !== "string") throw new SeedFailureError(seedRefusalOf(provenRoot));
  const provenDirectory = await ensurePrivateDirectoryChain(directory, {
    ...chain,
    mode: 0o700,
    finalMode: 0o700,
  });
  if (typeof provenDirectory !== "string") throw new SeedFailureError(seedRefusalOf(provenDirectory));
  await verifyCreateRoot(root, host);
};

const writeNewSeed = async ({ root, host, file, access }: SeedLocation): Promise<Buffer> => {
  await verifyCreateRoot(root, host);
  const fresh = randomBytes(32);
  await writeFileAtomic(file, `${fresh.toString("base64url")}\n`, {
    mode: 0o600,
    privateFileAccess: async (path, kind) => {
      try {
        await access.enforce(path, kind);
      } catch {
        throw new SeedFailureError(seedRefusal("acl-unverified", path));
      }
    },
    // Never overwrite seed material, including a file created by a different writer.
    renameFile: async (source, target) => {
      await link(source, target);
      await unlink(source);
    },
  });
  return fresh;
};

const readExistingSeed = (location: SeedLocation): Effect.Effect<Buffer, StateStoreError> =>
  Effect.tryPromise({
    try: () => withSeedFailure(location.file, () => readStoredSeed(location)),
    catch: (cause) => seedFailureError(location.file, cause, false),
  });

const createNewSeed = (location: SeedLocation): Effect.Effect<Buffer, StateStoreError> =>
  Effect.tryPromise({
    try: () => withSeedFailure(location.file, () => prepareNewSeedRoot(location)),
    catch: (cause) => seedFailureError(location.file, cause, false),
  }).pipe(
    Effect.andThen(
      // Every lexical hop of the original root spelling, symlinks included, was proven private
      // above, so the lock and publication below safely use that original spelling.
      Effect.scoped(
        acquireAdvisoryLockAt(`${location.directory}${ADVISORY_LOCK_SUFFIX}`, "database admin seed", {
          privateFileAccess: location.access,
        }).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                withSeedFailure(location.file, async () => {
                  await prepareDirectory(location.directory, location.access);
                  return readSeed(location.file, location.access, location.beforeSeedOpen);
                }),
              catch: (cause) => seedFailureError(location.file, cause, false),
            }),
          ),
          Effect.flatMap((stored) =>
            stored === undefined
              ? Effect.uninterruptible(
                  Effect.tryPromise({
                    try: () => withSeedFailure(location.file, () => writeNewSeed(location)),
                    catch: (cause) => seedFailureError(location.file, cause, false),
                  }),
                )
              : Effect.succeed(stored),
          ),
        ),
      ),
    ),
  );

const createDatabaseAdminSeed = (location: SeedLocation): Effect.Effect<Buffer, StateStoreError> =>
  Effect.tryPromise({
    try: () => readPresentSeed(location),
    catch: (cause) => seedFailureError(location.file, cause, false),
  }).pipe(
    Effect.flatMap((existing) =>
      existing === undefined ? createNewSeed(location) : Effect.succeed(existing),
    ),
  );

export const deriveDatabaseAdminPassword = Effect.fnUntraced(function* <R>(input: {
  readonly userDataRoot: string;
  readonly family: "mysql" | "mariadb" | "mongodb" | "mssql";
  readonly generation: string;
  readonly mode?: "read";
  /** Test seam for the account-database proof; production uses the host's own database. */
  readonly host?: PrivateGroupHost;
  /** Test seam invoked after the seed's named check and before opening it. */
  readonly beforeSeedOpen?: () => Promise<void> | void;
  /** Test seam invoked after the walk and before creating a missing seed directory. */
  readonly beforeMkdir?: (path: string, mode: number) => Promise<void> | void;
  readonly register: (values: readonly string[]) => Effect.Effect<void, never, R>;
}) {
  const access = yield* PrivateFileAccessService;
  const { root, file, directory } = resolveDatabaseAdminSeedLocation(input.userDataRoot);
  const location: SeedLocation = {
    root,
    host: input.host,
    file,
    directory,
    access,
    ...(input.beforeSeedOpen === undefined ? {} : { beforeSeedOpen: input.beforeSeedOpen }),
    ...(input.beforeMkdir === undefined ? {} : { beforeMkdir: input.beforeMkdir }),
  };
  const seed = yield* input.mode === "read" ? readExistingSeed(location) : createDatabaseAdminSeed(location);

  const password = `L1a!${createHmac("sha256", seed)
    .update(JSON.stringify(["lando-db-admin/v1", input.family, input.generation]))
    .digest("base64url")}`;
  yield* input.register([
    seed.toString("base64url"),
    seed.toString("base64"),
    seed.toString("hex"),
    password,
  ]);
  return Redacted.make(password);
});
