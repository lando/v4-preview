import { describe, expect, test } from "bun:test";
import { access, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { extractArchive } from "../src/archive.ts";
import { archiveRecords } from "../src/archive-records.ts";
import { checkNpmPackageDistIntegrity } from "../src/integrity.ts";
import { withTestSources } from "../src/testing.ts";
import {
  makeFakeArchiveTransport,
  makeTar,
  makeTarGz,
  packageTarball,
  sha256Of,
  sriSha512,
} from "./support.ts";

describe("source-acquisition archive", () => {
  test("delivers bounded declared records from an integrity-verified npm buffer", () => {
    const manifest = '{"name":"fixture","version":"1.0.0","template":"starter.yml"}';
    const template = "id: fixture\n";
    const bytes = packageTarball({
      "package.json": manifest,
      "starter.yml": template,
      "README.md": "Not selected",
    });
    const dist = { tarball: "https://registry.test/fixture.tgz", integrity: sriSha512(bytes) };
    expect(checkNpmPackageDistIntegrity(bytes, dist)).toEqual({ status: "verified" });

    const selected = new Map<string, string>();
    let remaining = 128;
    for (const record of archiveRecords(bytes, { maxDecompressedBytes: 4096 })) {
      if (record.kind !== "file" || !["package/package.json", "package/starter.yml"].includes(record.path))
        continue;
      remaining -= record.bytes.byteLength;
      expect(remaining).toBeGreaterThanOrEqual(0);
      selected.set(record.path, new TextDecoder().decode(record.bytes));
    }
    expect([...selected]).toEqual([
      ["package/package.json", manifest],
      ["package/starter.yml", template],
    ]);
  });

  test("delivers ordered archive records and extracts the same bytes and directories", async () => {
    const first = Uint8Array.of(0, 127, 255);
    const second = Uint8Array.of(42, 10);
    const bytes = makeTarGz([
      { name: "z.bin", bytes: first },
      { name: "empty/", bytes: new Uint8Array(), typeflag: 0x35 },
      { name: "nested/a.bin", bytes: second },
    ]);
    expect([...archiveRecords(bytes)]).toEqual([
      { kind: "file", path: "z.bin", bytes: Buffer.from(first) },
      { kind: "directory", path: "empty" },
      { kind: "file", path: "nested/a.bin", bytes: Buffer.from(second) },
    ]);

    await withTestSources({}, ({ root }) =>
      Effect.promise(async () => {
        const destination = join(root, "parity");
        await extractArchive(bytes, destination);
        expect((await readdir(destination)).sort()).toEqual(["empty", "nested", "z.bin"]);
        expect(await readdir(join(destination, "empty"))).toEqual([]);
        expect(await readFile(join(destination, "z.bin"))).toEqual(Buffer.from(first));
        expect(await readFile(join(destination, "nested/a.bin"))).toEqual(Buffer.from(second));
        if (process.platform === "linux" || process.platform === "darwin") {
          const file = await stat(join(destination, "z.bin"));
          const directory = await stat(join(destination, "empty"));
          expect(file.mode & 0o777).toBe(0o666 & ~process.umask());
          expect(directory.mode & 0o777).toBe(0o755 & ~process.umask());
        }
      }),
    );
  });

  test("checksum hit skips download on second acquire", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "hello.txt", bytes: new TextEncoder().encode("hello\n") }]);
    const sha256 = sha256Of(bytes);
    const url = "https://example.test/hello.tgz";
    archive.set(url, bytes);

    await withTestSources({ archive: archive.transport }, ({ session }) =>
      Effect.gen(function* () {
        const first = yield* session.acquireArchive({ url, sha256 });
        expect(first.key).toEqual({ kind: "archive", sha256 });
        expect(archive.calls).toEqual([url]);
        expect(yield* Effect.promise(() => readFile(join(first.root, "hello.txt"), "utf8"))).toBe("hello\n");

        const second = yield* session.materializeArchive({ kind: "archive", url, sha256 });
        expect(second.root).toBe(first.root);
        expect(archive.calls).toEqual([url]);
      }),
    );
  });

  test("checksum mismatch fails before extraction", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "a.txt", bytes: new TextEncoder().encode("a") }]);
    const url = "https://example.test/a.tgz";
    archive.set(url, bytes);
    const wrong = "0".repeat(64);

    await withTestSources({ archive: archive.transport }, ({ session, root }) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(session.acquireArchive({ url, sha256: wrong }));
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.kind).toBe("checksum-mismatch");
        }
        const entries = yield* Effect.promise(() => readdir(root));
        expect(entries.includes("archive")).toBe(false);
      }),
    );
  });

  test("onUnverified receives computed sha256 when locator has no checksum", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "u.txt", bytes: new TextEncoder().encode("u") }]);
    const url = "https://example.test/u.tgz";
    archive.set(url, bytes);
    const expected = sha256Of(bytes);
    const seen: string[] = [];

    await withTestSources({ archive: archive.transport }, ({ session }) =>
      Effect.gen(function* () {
        const snap = yield* session.acquireArchive({ url }, { onUnverified: (sha) => void seen.push(sha) });
        expect(snap.pin.sha256).toBe(expected);
        expect(seen).toEqual([expected]);
      }),
    );
  });

  test("openArchive returns published entry and registers lease", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "l.txt", bytes: new TextEncoder().encode("lease") }]);
    const sha256 = sha256Of(bytes);
    const url = "https://example.test/l.tgz";
    archive.set(url, bytes);

    await withTestSources({ archive: archive.transport }, ({ session, root }) =>
      Effect.gen(function* () {
        yield* session.acquireArchive({ url, sha256 });
        const hit = yield* session.openArchive(sha256);
        expect(hit?.key).toEqual({ kind: "archive", sha256 });
        const leases = yield* Effect.promise(() => readdir(join(root, ".leases")));
        expect(leases.length).toBe(1);
        const [leaseFile] = leases;
        if (leaseFile === undefined || hit === undefined) throw new Error("Expected a leased snapshot");
        const lease: unknown = JSON.parse(
          yield* Effect.promise(() => readFile(join(root, ".leases", leaseFile), "utf8")),
        );
        expect(lease).toMatchObject({ pid: process.pid, keys: [{ kind: "archive", sha256 }] });
        yield* Effect.promise(() => access(join(hit.root, "l.txt")));
      }),
    );
  });

  test("traversal entries fail extract-failed", async () => {
    const archive = makeFakeArchiveTransport();
    const evil = makeTar([{ name: "../escape.txt", bytes: new TextEncoder().encode("nope") }]);
    const url = "https://example.test/evil.tar";
    archive.set(url, evil);

    await withTestSources({ archive: archive.transport }, ({ session }) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(session.acquireArchive({ url }));
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.kind).toBe("extract-failed");
      }),
    );
  });

  test("repair re-fetches archive bytes only when the cached tree changed", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "r.txt", bytes: new TextEncoder().encode("r1") }]);
    const sha256 = sha256Of(bytes);
    const url = "https://example.test/r.tgz";
    archive.set(url, bytes);

    await withTestSources({ archive: archive.transport }, ({ session }) =>
      Effect.gen(function* () {
        const first = yield* session.acquireArchive({ url, sha256 });
        expect(archive.calls).toHaveLength(1);
        yield* session.acquireArchive({ url, sha256 }, { repair: true });
        expect(archive.calls).toHaveLength(1);
        yield* Effect.promise(() => writeFile(join(first.root, "r.txt"), "tampered"));
        const repaired = yield* session.acquireArchive({ url, sha256 }, { repair: true });
        expect(archive.calls).toHaveLength(2);
        expect(yield* Effect.promise(() => readFile(join(repaired.root, "r.txt"), "utf8"))).toBe("r1");
      }),
    );
  });

  test("strips quoted credentials from checksum-mismatch errors and published entry.json (#2997)", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "q.txt", bytes: new TextEncoder().encode("ok\n") }]);
    const sha256 = sha256Of(bytes);
    const url = "https://deploy:s3cr'et@files.example.test/recipe.tgz";
    archive.set(url, bytes);

    await withTestSources({ archive: archive.transport }, ({ session, root }) =>
      Effect.gen(function* () {
        const mismatch = yield* Effect.result(session.acquireArchive({ url, sha256: "0".repeat(64) }));
        expect(mismatch._tag).toBe("Failure");
        if (mismatch._tag === "Failure") {
          expect(mismatch.failure.kind).toBe("checksum-mismatch");
          expect(mismatch.failure.source).toBe("https://files.example.test/recipe.tgz");
          expect(mismatch.failure.message).not.toContain("s3cr");
        }

        yield* session.acquireArchive({ url, sha256 });
        const entryRaw = yield* Effect.promise(() =>
          readFile(join(root, "archive", sha256, "entry.json"), "utf8"),
        );
        expect(entryRaw).not.toContain("s3cr");
        expect(entryRaw).not.toContain("deploy");
        const entry = JSON.parse(entryRaw) as { provenance: { source: string } };
        expect(entry.provenance.source).toBe("https://files.example.test/recipe.tgz");
      }),
    );
  });

  test.skipIf(process.platform === "win32")(
    "extracted member directories carry no group or other write under a permissive umask",
    async () => {
      const archive = makeFakeArchiveTransport();
      const bytes = makeTarGz([
        { name: "explicit/", bytes: new Uint8Array(), typeflag: 53 },
        { name: "implied/nested/file.txt", bytes: new TextEncoder().encode("x") },
      ]);
      const sha256 = sha256Of(bytes);
      const url = "https://example.test/modes.tgz";
      archive.set(url, bytes);
      const previousUmask = process.umask(0o002);
      try {
        await withTestSources({ archive: archive.transport }, ({ session }) =>
          Effect.gen(function* () {
            const { root } = yield* session.acquireArchive({ url, sha256 });
            for (const directory of ["explicit", "implied", "implied/nested"]) {
              const info = yield* Effect.promise(() => stat(join(root, directory)));
              expect(info.isDirectory()).toBe(true);
              expect(info.mode & 0o022).toBe(0);
            }
          }),
        );
      } finally {
        process.umask(previousUmask);
      }
    },
  );
});
