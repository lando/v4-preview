import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { withTestSession, withTestSources } from "../src/testing.ts";
import { treeDigest } from "../src/tree.ts";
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

  test.each([0, 131073])(
    "a %d-byte file keeps its tree digest and is reused across mirrors",
    async (size) => {
      const fixture = await makeGcFixture();
      try {
        const payload = Uint8Array.from({ length: size }, (_, i) => i % 251);
        const digest = sha256Of(payload);
        const mirror = "https://mirror.test/tool.phar";
        fixture.archive.set(url, payload);
        const acquire = (source: string) =>
          Effect.runPromise(
            withTestSession(fixture.store, (session) => session.acquireFile({ url: source, sha256: digest })),
          );
        const first = await acquire(url);
        expect(first.treeDigest).toBe(await treeDigest(first.root));

        const warm = await acquire(mirror);
        expect(warm.pin).toEqual({ kind: "file", url: mirror, sha256: digest });
        expect(warm.path).toBe(first.path);
        expect(warm.treeDigest).toBe(first.treeDigest);
        expect(new Uint8Array(await readFile(warm.path))).toEqual(payload);
        expect(fixture.archive.calls).toEqual([url]);
      } finally {
        await disposeGcFixture(fixture);
      }
    },
  );

  test("repairs a competing publisher's corrupted winner after a cold miss", async () => {
    const fixture = await makeGcFixture();
    try {
      const mirror = "https://mirror.test/tool.phar";
      fixture.archive.set(mirror, bytes);
      const archive = {
        fetch: async () => {
          // The first request missed. Publish through a second session before its transfer returns.
          const winner = await Effect.runPromise(
            withTestSession(fixture.store, (session) => session.acquireFile({ url: mirror, sha256 })),
          );
          await writeFile(winner.path, new Uint8Array(bytes.length));
          return bytes;
        },
      };
      const content = await withTestSources(
        { root: fixture.root, stateStore: fixture.stateStore, archive },
        ({ session }) =>
          session
            .acquireFile({ url, sha256 })
            .pipe(Effect.flatMap((snapshot) => Effect.promise(() => readFile(snapshot.path)))),
      );
      expect(fixture.archive.calls).toEqual([mirror]);
      expect(new Uint8Array(content)).toEqual(bytes);
    } finally {
      await disposeGcFixture(fixture);
    }
  });

  test.each(["directory", "extra file", "symlink", "hard link"] as const)(
    "repairs a malformed file tree (%s)",
    async (kind) => {
      const fixture = await makeGcFixture();
      try {
        fixture.archive.set(url, bytes);
        const acquire = () =>
          Effect.runPromise(
            withTestSession(fixture.store, (session) => session.acquireFile({ url, sha256 })),
          );
        const first = await acquire();
        if (kind === "directory") {
          await rm(first.path);
          await mkdir(first.path);
        } else if (kind === "extra file") {
          await writeFile(join(first.root, "extra"), "unrelated");
        } else {
          const outside = join(fixture.root, "original");
          await fs.rename(first.path, outside);
          if (kind === "symlink") await fs.symlink(outside, first.path, "file");
          else await fs.link(outside, first.path);
        }
        const repaired = await acquire();
        expect(await readdir(repaired.root)).toEqual(["file"]);
        expect(new Uint8Array(await readFile(repaired.path))).toEqual(bytes);
        expect(repaired.treeDigest).toBe(first.treeDigest);
        expect(fixture.archive.calls).toEqual([url, url]);
      } finally {
        await disposeGcFixture(fixture);
      }
    },
  );

  test.each(["replaced", "grown", "truncated"] as const)(
    "refetches when a warm file is %s between observation and open",
    async (change) => {
      const fixture = await makeGcFixture();
      try {
        fixture.archive.set(url, bytes);
        const acquire = () =>
          Effect.runPromise(
            withTestSession(fixture.store, (session) => session.acquireFile({ url, sha256 })),
          );
        const first = await acquire();
        const original = fs.open;
        let changed = false;
        using _open = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
          if (!changed && path === first.path) {
            changed = true;
            if (change === "replaced") {
              await fs.rename(first.path, join(fixture.root, "previous"));
              await writeFile(first.path, bytes);
            } else if (change === "grown") await fs.appendFile(first.path, "extra");
            else await fs.truncate(first.path, 1);
          }
          return original(path, flags, mode);
        });
        const repaired = await acquire();
        expect(changed).toBe(true);
        expect(fixture.archive.calls).toEqual([url, url]);
        expect(new Uint8Array(await readFile(repaired.path))).toEqual(bytes);
      } finally {
        await disposeGcFixture(fixture);
      }
    },
  );

  test("refuses bytes changed at the publication rename before returning a snapshot", async () => {
    const fixture = await makeGcFixture();
    try {
      fixture.archive.set(url, bytes);
      const original = fs.rename;
      const target = entryDirPath(await fs.realpath(fixture.root), "file", sha256);
      let changed = false;
      using _rename = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        await original(from, to);
        if (to === target) {
          changed = true;
          await writeFile(join(target, "tree", "file"), "different");
        }
      });
      const result = await Effect.runPromise(
        withTestSession(fixture.store, (session) => Effect.result(session.acquireFile({ url, sha256 }))),
      );
      expect(changed).toBe(true);
      expect(result._tag === "Failure" && result.failure.kind).toBe("cache");
      expect(await readdir(join(fixture.root, ".leases"))).toEqual([]);
    } finally {
      await disposeGcFixture(fixture);
    }
  });

  test("refuses a staged file without a usable identity", async () => {
    const archive = makeFakeArchiveTransport();
    archive.set(url, bytes);
    const original = fs.lstat;
    using _lstat = spyOn(fs, "lstat").mockImplementation((async (path, options) => {
      const stats = await original(path, options);
      if (typeof path === "string" && path.endsWith(join("tree", "file")) && stats.isFile()) stats.ino = 0n;
      return stats;
    }) as typeof fs.lstat);
    const result = await withTestSources({ archive: archive.transport }, ({ session }) =>
      Effect.result(session.acquireFile({ url, sha256 })),
    );
    expect(result._tag === "Failure" && result.failure.kind).toBe("cache");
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

      const prune = () =>
        runGc(fixture.store, {
          prune: true,
          olderThanMs: 60_000,
          readLockKeys: statusLockKeys({ status: "missing" }),
        });
      // When
      const repaired = await Effect.runPromise(
        withTestSession(fixture.store, (session) =>
          session.acquireFile({ url, sha256 }).pipe(
            Effect.flatMap((snapshot) =>
              Effect.promise(async () => {
                await ageEntryRelativeToClock(fixture.root, "file", sha256, 120_000);
                const during = await prune();
                return { during, content: await readFile(snapshot.path) };
              }),
            ),
          ),
        ),
      );

      // Then
      expect(new Uint8Array(repaired.content)).toEqual(bytes);
      expect(fixture.archive.calls).toEqual([url, url]);
      expect(findEntry(repaired.during, "file", sha256)).toMatchObject({ leased: true, outcome: "busy" });
      expect(findEntry(await prune(), "file", sha256)).toMatchObject({ leased: false, outcome: "removed" });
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
