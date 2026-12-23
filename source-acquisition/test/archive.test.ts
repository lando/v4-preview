import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { makeGitTransport } from "@lando/git/transport";
import { Effect } from "effect";
import { extractArchive } from "../src/archive.ts";
import { archiveRecords } from "../src/archive-records.ts";
import { makeTestProcessRunner, withTestSources } from "../src/testing.ts";
import { makeBareGitRepo, makeFakeArchiveTransport, makeTar, makeTarGz, sha256Of } from "./support.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const pax = (key: string, value: string): string => {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body);
  while (String(length).length + Buffer.byteLength(body) !== length)
    length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
};
const extracted = <A>(bytes: Uint8Array, body: (tree: string, parent: string) => Promise<A>): Promise<A> =>
  withTestSources({}, ({ root }) =>
    Effect.promise(async () => {
      const parent = join(root, "extraction");
      const tree = join(parent, "tree");
      await extractArchive(bytes, tree).catch(async (error: unknown) => {
        expect(await readdir(parent)).toEqual(["tree"]);
        throw error;
      });
      return body(tree, parent);
    }),
  );
const LINK = 0x32;

describe("source-acquisition archive", () => {
  test("delivers ordered archive records and extracts the same bytes and directories", async () => {
    const first = Uint8Array.of(0, 127, 255);
    const second = Uint8Array.of(42, 10);
    const bytes = makeTarGz([
      { name: "z.bin", bytes: first },
      { name: "empty/", bytes: new Uint8Array(), typeflag: 0x35 },
      { name: "nested/a.bin", bytes: second },
    ]);
    expect([...archiveRecords(bytes)]).toEqual([
      { kind: "file", path: "z.bin", executable: false, bytes: Buffer.from(first) },
      { kind: "directory", path: "empty" },
      { kind: "file", path: "nested/a.bin", executable: false, bytes: Buffer.from(second) },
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
          expect(file.mode & 0o777).toBe(0o644 & ~process.umask());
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

  test.skipIf(process.platform === "win32")(
    "an archive and a git source of the same tree have the same tree digest",
    async () => {
      const long = `deep/${"n".repeat(180)}.txt`;
      const repo = await makeBareGitRepo(
        { "bin/run.sh": "#!/bin/sh\n", "plain.txt": "plain\n", [long]: "long\n" },
        async (work) => {
          await chmod(join(work, "bin/run.sh"), 0o755);
          await symlink("../bin/run.sh", join(work, "deep/link.sh"));
          await symlink("not-yet-built", join(work, "dangling"));
        },
      );
      const archive = makeFakeArchiveTransport();
      try {
        for (const format of ["tar", "tar.gz"]) {
          const packed = Bun.spawnSync(["git", "-C", repo.bare, "archive", `--format=${format}`, "HEAD"]);
          expect(packed.exitCode).toBe(0);
          archive.set(`https://example.test/tree.${format}`, new Uint8Array(packed.stdout));
        }
        await withTestSources(
          { archive: archive.transport, git: makeGitTransport(makeTestProcessRunner()) },
          ({ session }) =>
            Effect.gen(function* () {
              const git = yield* session.acquireGit({ url: repo.bare, ref: "main" });
              for (const format of ["tar", "tar.gz"]) {
                const url = `https://example.test/tree.${format}`;
                expect((yield* session.acquireArchive({ url })).treeDigest).toBe(git.treeDigest);
              }
            }),
        );
      } finally {
        await repo.cleanup();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "files carry only the owner's executable bit, the last duplicate winning",
    async () => {
      const previousUmask = process.umask(0o002);
      try {
        await extracted(
          makeTar([
            { name: "owner", mode: 0o6777 },
            { name: "group-only", mode: 0o675 },
            { name: "twice", mode: 0o644, bytes: text("old") },
            { name: "twice", mode: 0o755, bytes: text("new") },
          ]),
          async (tree) => {
            const mode = async (name: string) => (await stat(join(tree, name))).mode & 0o7777;
            expect(await mode("owner")).toBe(0o755);
            expect(await mode("group-only")).toBe(0o644);
            expect(await mode("twice")).toBe(0o755);
            expect(await readFile(join(tree, "twice"), "utf8")).toBe("new");
          },
        );
      } finally {
        process.umask(previousUmask);
      }
    },
  );

  test.skipIf(process.platform === "win32").each([
    { label: "parent", members: [{ name: "a", typeflag: LINK, link: "../outside" }] },
    { label: "absolute", members: [{ name: "a", typeflag: LINK, link: "/etc/hostname" }] },
    {
      label: "chained",
      members: [
        { name: "a", typeflag: LINK, link: "." },
        { name: "b", typeflag: LINK, link: "a/../outside" },
      ],
    },
    {
      label: "chained to a later link",
      members: [
        { name: "b", typeflag: LINK, link: "a/../outside" },
        { name: "a", typeflag: LINK, link: "." },
      ],
    },
    {
      label: "looping",
      members: [{ name: "a", typeflag: LINK, link: "a" }],
    },
    {
      label: "PAX linkpath",
      members: [
        { name: "pax", typeflag: 0x78, bytes: text(pax("linkpath", "../outside")) },
        { name: "a", typeflag: LINK, link: "safe" },
      ],
    },
    {
      label: "written-through",
      members: [
        { name: "a", typeflag: LINK, link: "../outside" },
        { name: "a/file", bytes: text("escaped") },
      ],
    },
    {
      label: "linked-through",
      members: [
        { name: "a", typeflag: LINK, link: ".." },
        { name: "a/outside", typeflag: LINK, link: "x" },
      ],
    },
  ])("refuses a $label link without touching anything outside the tree", async ({ members }) => {
    await expect(extracted(makeTar(members), async () => {})).rejects.toMatchObject({
      _tag: "SourceAcquisitionError",
      kind: "extract-failed",
    });
  });

  test.skipIf(process.platform === "win32")(
    "a later entry replaces a link instead of following it",
    async () => {
      await extracted(
        makeTar([
          { name: "kept", bytes: text("kept") },
          { name: "a", typeflag: LINK, link: "kept" },
          { name: "a", bytes: text("replacement") },
          { name: "b", bytes: text("replaced") },
          { name: "b", typeflag: LINK, link: "kept" },
        ]),
        async (tree) => {
          expect((await lstat(join(tree, "a"))).isFile()).toBe(true);
          expect(await readFile(join(tree, "a"), "utf8")).toBe("replacement");
          expect(await readFile(join(tree, "kept"), "utf8")).toBe("kept");
          expect(await readlink(join(tree, "b"))).toBe("kept");
        },
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "honors PAX and GNU overrides for exactly the entries they cover",
    async () => {
      const long = "l".repeat(150);
      await extracted(
        makeTar([
          { name: "g", typeflag: 0x67, bytes: text(pax("linkpath", "global") + pax("comment", "é = x")) },
          { name: "x", typeflag: 0x78, bytes: text(pax("path", `${long}.pax`) + pax("mtime", "1.5")) },
          { name: "truncated", bytes: text("pax") },
          { name: "L", typeflag: 0x4c, bytes: text(`${long}.gnu\0`) },
          { name: "K", typeflag: 0x4b, bytes: text(`${long}.pax\0`) },
          { name: "truncated", typeflag: LINK, link: "truncated" },
          { name: "from-global", typeflag: LINK, link: "header" },
          { name: "x", typeflag: 0x78, bytes: text(pax("linkpath", "")) },
          { name: "from-header", typeflag: LINK, link: "header" },
          { name: "plain", bytes: text("plain") },
        ]),
        async (tree) => {
          expect((await readdir(tree)).sort()).toEqual(
            ["from-global", "from-header", `${long}.gnu`, `${long}.pax`, "plain"].sort(),
          );
          expect(await readFile(join(tree, `${long}.gnu`), "utf8")).toBe("pax");
          expect(await readlink(join(tree, "from-global"))).toBe("global");
          expect(await readlink(join(tree, "from-header"))).toBe("header");
        },
      );
    },
  );

  test("a PAX size replaces the header size", async () => {
    const bytes = makeTar([
      { name: "x", typeflag: 0x78, bytes: text(pax("size", "3")) },
      { name: "sized", bytes: text("abc") },
      { name: "after", bytes: text("after") },
    ]);
    bytes.set(text("00000000000 "), 2 * 512 + 124);
    await extracted(bytes, async (tree) => {
      expect(await readFile(join(tree, "sized"), "utf8")).toBe("abc");
      expect(await readFile(join(tree, "after"), "utf8")).toBe("after");
    });
  });

  test.each([
    { label: "a PAX length past the header", type: 0x78, body: "99 path=x\n" },
    { label: "a PAX record without a length", type: 0x78, body: "path=x\n" },
    { label: "a PAX record without a value", type: 0x67, body: "7 path\n" },
    { label: "a negative PAX size", type: 0x78, body: pax("size", "-1") },
    { label: "a PAX size past the archive", type: 0x78, body: pax("size", "999999") },
    { label: "an escaping PAX path", type: 0x78, body: pax("path", "../escape") },
    { label: "an escaping global PAX path", type: 0x67, body: pax("path", "../escape") },
  ])("refuses $label", async ({ type, body }) => {
    const bytes = makeTar([{ name: "x", typeflag: type, bytes: text(body) }, { name: "file" }]);
    await expect(extracted(bytes, async () => {})).rejects.toMatchObject({ kind: "extract-failed" });
  });

  test.each([
    { label: "hard link", typeflag: 0x31 },
    { label: "fifo", typeflag: 0x36 },
  ])("refuses a $label instead of dropping it", async ({ typeflag }) => {
    const bytes = makeTar([{ name: "file" }, { name: "other", typeflag, link: "file" }]);
    await expect(extracted(bytes, async () => {})).rejects.toMatchObject({
      kind: "extract-failed",
      message: expect.stringContaining("other"),
    });
  });

  test("names the link and the Windows setting when the host refuses to create one", async () => {
    const archive = makeFakeArchiveTransport();
    const url = "https://example.test/refused.tar";
    archive.set(url, makeTar([{ name: "bin/run", typeflag: LINK, link: "run.sh" }]));
    const refused = spyOn(fs, "symlink").mockRejectedValueOnce(
      Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" }),
    );
    try {
      await withTestSources({ archive: archive.transport }, ({ session }) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(session.acquireArchive({ url }))).toMatchObject({
            _tag: "SourceAcquisitionError",
            kind: "extract-failed",
            message: expect.stringContaining(`${join("bin", "run")} -> run.sh`),
            remediation: expect.stringContaining("Developer Mode"),
          });
        }),
      );
    } finally {
      refused.mockRestore();
    }
  });

  test("a tree extracted before modes and links were kept is acquired again", async () => {
    const archive = makeFakeArchiveTransport();
    const bytes = makeTarGz([{ name: "run.sh", mode: 0o755, bytes: text("#!/bin/sh\n") }]);
    const sha256 = sha256Of(bytes);
    const url = "https://example.test/stale.tgz";
    archive.set(url, bytes);
    await withTestSources({ archive: archive.transport }, ({ session, root }) =>
      Effect.gen(function* () {
        const entry = join(root, "archive", sha256);
        yield* Effect.promise(async () => {
          await mkdir(join(entry, "tree"), { recursive: true });
          await writeFile(join(entry, "tree/run.sh"), "#!/bin/sh\n", { mode: 0o644 });
          await writeFile(
            join(entry, "entry.json"),
            JSON.stringify({
              version: 1,
              format: 1,
              kind: "archive",
              id: sha256,
              treeDigest: "a".repeat(64),
              provenance: { source: url },
            }),
          );
        });
        const snapshot = yield* session.acquireArchive({ url, sha256 });
        expect(archive.calls).toEqual([url]);
        if (process.platform !== "win32")
          expect((yield* Effect.promise(() => stat(join(snapshot.root, "run.sh")))).mode & 0o100).toBe(0o100);
        yield* session.acquireArchive({ url, sha256 });
        expect(archive.calls).toEqual([url]);
      }),
    );
  });
});
