import { describe, expect, test } from "bun:test";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { withTestSession, withTestSources } from "../src/testing.ts";
import {
  GC_CLOCK_NOW_MS,
  ageEntryRelativeToClock,
  disposeGcFixture,
  entryDirPath,
  findEntry,
  makeGcFixture,
  runGc,
  statusLockKeys,
  writeLeaseFile,
} from "./gc-support.ts";
import { makeFakeArchiveTransport, sha256Of } from "./support.ts";

const url = "https://example.test/tool.phar";
const bytes = new TextEncoder().encode("#!/usr/bin/env php\n<?php echo 'tool';\n");
const sha256 = sha256Of(bytes);

describe("source-acquisition pinned file", () => {
  test("a cold acquisition publishes the verified bytes and exposes the blob path", async () => {
    // Given
    const archive = makeFakeArchiveTransport();
    archive.set(url, bytes);

    // When
    const result = await withTestSources({ archive: archive.transport }, ({ session }) =>
      session
        .acquireFile({ url, sha256 })
        .pipe(
          Effect.flatMap((snapshot) =>
            Effect.promise(async () => ({ snapshot, content: await readFile(snapshot.path) })),
          ),
        ),
    );

    // Then
    expect(result.snapshot.key).toEqual({ kind: "file", sha256 });
    expect(new Uint8Array(result.content)).toEqual(bytes);
    expect(archive.calls).toEqual([url]);
  });

  test("a warm acquisition in a later session makes no transport call", async () => {
    // Given
    const fixture = await makeGcFixture();
    try {
      fixture.archive.set(url, bytes);
      await Effect.runPromise(
        withTestSession(fixture.store, (session) => session.acquireFile({ url, sha256 })),
      );

      // When
      const warm = await Effect.runPromise(
        withTestSession(fixture.store, (session) =>
          session
            .acquireFile({ url: "https://mirror.test/tool.phar", sha256 })
            .pipe(Effect.flatMap((snapshot) => Effect.promise(() => readFile(snapshot.path)))),
        ),
      );

      // Then
      expect(new Uint8Array(warm)).toEqual(bytes);
      expect(fixture.archive.calls).toEqual([url]);
    } finally {
      await disposeGcFixture(fixture);
    }
  });

  test("a cold checksum mismatch fails and publishes nothing", async () => {
    // Given
    const archive = makeFakeArchiveTransport();
    archive.set(url, bytes);
    const pinned = "0".repeat(64);

    // When
    const observed = await withTestSources({ archive: archive.transport }, ({ session, root }) =>
      Effect.result(session.acquireFile({ url, sha256: pinned })).pipe(
        Effect.flatMap((result) => Effect.promise(async () => ({ result, names: await readdir(root) }))),
      ),
    );

    // Then
    expect(observed.result._tag === "Failure" ? observed.result.failure.kind : "succeeded").toBe(
      "checksum-mismatch",
    );
    expect(observed.names).not.toContain("file");
  });

  test("a corrupted cached blob is refetched and replaced", async () => {
    // Given
    const fixture = await makeGcFixture();
    try {
      fixture.archive.set(url, bytes);
      const first = await Effect.runPromise(
        withTestSession(fixture.store, (session) => session.acquireFile({ url, sha256 })),
      );
      await writeFile(first.path, "tampered");

      // When
      const repaired = await Effect.runPromise(
        withTestSession(fixture.store, (session) =>
          session
            .acquireFile({ url, sha256 })
            .pipe(Effect.flatMap((snapshot) => Effect.promise(() => readFile(snapshot.path)))),
        ),
      );

      // Then
      expect(new Uint8Array(repaired)).toEqual(bytes);
      expect(fixture.archive.calls).toEqual([url, url]);
    } finally {
      await disposeGcFixture(fixture);
    }
  });

  test("an uncached file without a byte transport fails to fetch", async () => {
    // When
    const result = await withTestSources({}, ({ session }) =>
      Effect.result(session.acquireFile({ url, sha256 })),
    );

    // Then
    expect(result._tag === "Failure" ? result.failure.kind : "succeeded").toBe("fetch-failed");
  });
});

describe("source-acquisition pinned file GC", () => {
  test("an aged file entry is eligible even while lockfile reachability is incomplete, and is pruned", async () => {
    // Given
    const fixture = await makeGcFixture();
    try {
      fixture.archive.set(url, bytes);
      await Effect.runPromise(
        withTestSession(fixture.store, (session) =>
          session
            .acquireFile({ url, sha256 })
            .pipe(Effect.andThen(session.registerRoot("/apps/demo/.lando.lock.yml"))),
        ),
      );
      await ageEntryRelativeToClock(fixture.root, "file", sha256, 120_000);

      // When
      const report = await runGc(fixture.store, {
        prune: true,
        olderThanMs: 60_000,
        readLockKeys: statusLockKeys({ status: "unreadable", detail: "denied" }),
      });

      // Then
      expect(report.reachability).toBe("incomplete");
      expect(findEntry(report, "file", sha256)).toMatchObject({
        valid: true,
        protected: false,
        eligible: true,
        outcome: "removed",
      });
      expect(
        await access(entryDirPath(fixture.root, "file", sha256)).then(
          () => "present",
          () => "absent",
        ),
      ).toBe("absent");
    } finally {
      await disposeGcFixture(fixture);
    }
  });

  test("a leased file entry is kept as busy", async () => {
    // Given
    const fixture = await makeGcFixture();
    try {
      fixture.archive.set(url, bytes);
      await Effect.runPromise(
        withTestSession(fixture.store, (session) => session.acquireFile({ url, sha256 })),
      );
      await ageEntryRelativeToClock(fixture.root, "file", sha256, 120_000);
      await writeLeaseFile(fixture.root, "holder.json", {
        pid: process.pid,
        token: "holder",
        createdAt: GC_CLOCK_NOW_MS,
        keys: [{ kind: "file", sha256 }],
      });

      // When
      const report = await runGc(fixture.store, {
        prune: true,
        olderThanMs: 60_000,
        readLockKeys: statusLockKeys({ status: "missing" }),
      });

      // Then
      expect(findEntry(report, "file", sha256)).toMatchObject({
        leased: true,
        eligible: false,
        outcome: "busy",
      });
      await access(entryDirPath(fixture.root, "file", sha256));
    } finally {
      await disposeGcFixture(fixture);
    }
  });
});
