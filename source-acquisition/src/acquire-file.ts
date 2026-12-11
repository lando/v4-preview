import { lstat, readFile, writeFile } from "node:fs/promises";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { archiveTransport } from "./acquire-archive.ts";
import { SourceAcquisitionError, displaySource } from "./errors.ts";
import { type Storage, io } from "./storage.ts";
import { acquireTransport } from "./transport.ts";
import { containedPath } from "./tree.ts";
import type { FilePin, FileSnapshot, SourceKey, SourceSnapshot, SourceStoreOptions } from "./types.ts";

const BLOB = "file";

const withPath = (snapshot: SourceSnapshot<FilePin>): FileSnapshot => ({
  ...snapshot,
  path: containedPath(snapshot.root, BLOB),
});

const blobDigest = async (path: string): Promise<string | undefined> => {
  try {
    const stats = await lstat(path);
    return stats.isFile() ? sha256Hex(await readFile(path)) : undefined;
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

export const fileAcquisition = (options: SourceStoreOptions, storage: Storage) => ({
  acquireFile: Effect.fn("SourceSession.acquireFile")(function* (locator: {
    readonly url: string;
    readonly sha256: string;
  }) {
    const source = displaySource(locator.url);
    if (!/^[a-f\d]{64}$/u.test(locator.sha256))
      return yield* Effect.fail(
        new SourceAcquisitionError({
          message: `Pinned file SHA-256 must be 64 lowercase hex characters: ${locator.sha256}`,
          source,
          kind: "invalid-locator",
          remediation: "Pin the file by its lowercase hex SHA-256 digest.",
        }),
      );
    const key: SourceKey = { kind: "file", sha256: locator.sha256 };
    const pin: FilePin = { kind: "file", url: locator.url, sha256: locator.sha256 };
    const cached = yield* storage.open(key, pin);
    if (cached !== undefined) {
      const snapshot = withPath(cached);
      if ((yield* io(source, () => blobDigest(snapshot.path))) === locator.sha256) return snapshot;
    }
    const transport = yield* archiveTransport(options, locator.url);
    const bytes = yield* acquireTransport(locator.url, (signal) => transport.fetch(locator.url, { signal }));
    const actual = sha256Hex(bytes);
    if (actual !== locator.sha256)
      return yield* Effect.fail(
        new SourceAcquisitionError({
          message: `Pinned file SHA-256 mismatch for ${source}: expected ${locator.sha256}, got ${actual}.`,
          source,
          kind: "checksum-mismatch",
          expected: locator.sha256,
          actual,
          remediation:
            "The download did not match its pinned SHA-256 and was not stored; retry to refetch it.",
        }),
      );
    const published = yield* storage.stage((stage) =>
      io(source, () => writeFile(containedPath(stage, "tree", BLOB), bytes, { mode: 0o644 })).pipe(
        Effect.andThen(
          storage.publish({ key, pin, stage, source: locator.url, repair: cached !== undefined }),
        ),
      ),
    );
    return withPath(published);
  }),
});
