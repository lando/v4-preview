import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { createGitBundle, quarantineGitBundle } from "../src/bundle.ts";
import { hasCompleteCommit } from "../src/commits.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const chunks = (bytes: Uint8Array): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    for (let offset = 0; offset < bytes.length; offset += 19) yield bytes.subarray(offset, offset + 19);
  },
});

describe.skipIf(Bun.which("git") === null)("inert Git bundles", () => {
  test.each(["sha1", "sha256", "shallow", "long prerequisite subject"])(
    "imports a thin bundle: %s",
    (targetKind) =>
      withGitFixture(async (f) => {
        const shallow = targetKind === "shallow";
        const source = await f.init("source", targetKind === "sha256" ? "sha256" : "sha1");
        await f.file(source, "file", "ancestor\n");
        const ancestor = f.commit(source);
        await f.file(source, "file", `${"common data\n".repeat(4096)}before\n`);
        const longSubject = targetKind === "long prerequisite subject";
        if (longSubject) {
          const message = await f.file(f.root, "long-subject", `${"a".repeat(66_000)}\n`);
          f.git(source, "add", "-A");
          f.git(source, "commit", "-qF", message);
        }
        const base = longSubject ? f.git(source, "rev-parse", "HEAD") : f.commit(source);
        const target = join(f.root, "target");
        f.git(f.root, "clone", "-q", "--no-local", ...(shallow ? ["--depth=1"] : []), source, target);
        if (shallow) {
          expect(f.git(target, "rev-parse", "--is-shallow-repository")).toBe("true");
          expect(() => f.git(target, "cat-file", "-e", ancestor)).toThrow();
        }
        await f.file(source, "file", `${"common data\n".repeat(4096)}after\n`);
        await f.file(source, ".Lando/Plugins/file", "new file\n");
        const commit = f.commit(source);
        await f.file(target, "foreign", "keep me\n");
        const assertSourceInert = await f.hostile(source);
        const assertTargetInert = await f.hostile(target);
        const from = await run(pinGitWorktree(f.host, source));
        const to = await run(pinGitWorktree(f.host, target));
        const ref = "refs/lando/workspaces/example";

        const outcome = await run(
          Effect.scoped(
            Effect.gen(function* () {
              const bundle = yield* createGitBundle(f.host, from, {
                commits: [commit],
                have: [base],
                maxBytes: 1024 * 1024,
              });
              if (bundle.transfer !== "bundle") throw new Error("Expected a bundle");
              const bytes = yield* Effect.promise(() => readFile(bundle.path));
              const verified = yield* quarantineGitBundle({
                host: f.host,
                pin: to,
                bundle: chunks(bytes),
                commits: [commit],
                sha256: bundle.sha256,
                maxBytes: bundle.bytes,
                maxExpandedBytes: 1024 * 1024,
              });
              const before = yield* hasCompleteCommit(f.host, to, commit);
              const contains = yield* verified.containsPath(commit, ".lando/plugins");
              yield* verified.import([{ ref, commit, expected: undefined }]);
              return { before, contains, after: yield* hasCompleteCommit(f.host, to, commit) };
            }),
          ),
        );
        expect(outcome).toEqual({ before: false, contains: true, after: true });
        expect(f.git(target, "rev-parse", ref, "HEAD")).toBe(`${commit}\n${base}`);
        expect(await readFile(join(target, "foreign"), "utf8")).toBe("keep me\n");
        expect(
          await run(
            Effect.scoped(createGitBundle(f.host, from, { commits: [base], have: [commit], maxBytes: 1 })),
          ),
        ).toEqual({ transfer: "none" });
        await assertSourceInert();
        await assertTargetInert();
      }),
  );

  test("rejects malformed, oversized and incomplete bundles before a target ref can be written", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "base", "prerequisite\n");
      const base = f.commit(source);
      const target = await f.init("target");
      await f.file(target, "own", "kept\n");
      const own = f.commit(target);
      await f.file(source, "expanded", "compressible\n".repeat(4096));
      const commit = f.commit(source);
      const blob = f.git(source, "rev-parse", "HEAD:expanded");
      const stopSource = await f.hostile(source);
      const stopTarget = await f.hostile(target);
      const from = await run(pinGitWorktree(f.host, source));
      const to = await run(pinGitWorktree(f.host, target));
      const readBundle = (have: readonly string[]) =>
        run(
          Effect.scoped(
            Effect.gen(function* () {
              const bundle = yield* createGitBundle(f.host, from, {
                commits: [commit],
                have,
                maxBytes: 1024 * 1024,
              });
              if (bundle.transfer !== "bundle") throw new Error("Expected a bundle");
              return yield* Effect.promise(() => readFile(bundle.path));
            }),
          ),
        );
      const full = await readBundle([]);
      const thin = await readBundle([base]);
      const boundary = full.indexOf("\n\n") + 2;
      const body = full.subarray(boundary);
      const header = full.subarray(0, boundary).toString("ascii");
      const corrupt = Buffer.from(full);
      corrupt[boundary + 25] = (corrupt[boundary + 25] ?? 0) ^ 0xff;
      const alteredPack = corrupt.subarray(boundary, -20);
      corrupt.set(new Bun.CryptoHasher("sha1").update(alteredPack).digest(), corrupt.length - 20);
      const cases = [
        {
          name: "advertised object is a blob, not a commit",
          bytes: Buffer.concat([Buffer.from(header.replace(commit, blob)), body]),
          expectedCommit: blob,
          reason: "invalid-bundle",
        },
        {
          name: "extra ref",
          bytes: Buffer.concat([
            Buffer.from(header.replace("\n\n", `\n${commit} refs/heads/extra\n\n`)),
            body,
          ]),
          reason: "invalid-bundle",
        },
        {
          name: "wrong ref",
          bytes: Buffer.concat([Buffer.from(header.replace("refs/lando/transfer", "refs/heads/main")), body]),
          reason: "invalid-bundle",
        },
        { name: "truncated", bytes: full.subarray(0, full.length - 23), reason: "invalid-bundle" },
        { name: "corrupt object/pack", bytes: corrupt, reason: "invalid-bundle" },
        { name: "wrong digest", bytes: full, reason: "invalid-bundle", digest: "a".repeat(64) },
        { name: "missing base", bytes: thin, reason: "base-missing" },
        { name: "compressed ceiling", bytes: full, reason: "too-large", maxBytes: full.length - 1 },
        { name: "expanded ceiling", bytes: full, reason: "too-large", maxExpandedBytes: 100 },
      ] as const;
      for (const entry of cases) {
        await expect(
          run(
            Effect.scoped(
              quarantineGitBundle({
                host: f.host,
                pin: to,
                bundle: chunks(entry.bytes),
                commits: ["expectedCommit" in entry ? entry.expectedCommit : commit],
                sha256: "digest" in entry ? entry.digest : sha256(entry.bytes),
                maxBytes: "maxBytes" in entry ? entry.maxBytes : 1024 * 1024,
                maxExpandedBytes: "maxExpandedBytes" in entry ? entry.maxExpandedBytes : 1024 * 1024,
              }),
            ),
          ),
          entry.name,
        ).rejects.toMatchObject({ reason: entry.reason });
        expect(await readdir(f.stage)).toEqual([]);
      }
      expect(f.git(target, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
        `refs/heads/main ${own}`,
      );
      expect(await run(hasCompleteCommit(f.host, to, commit))).toBe(false);
      await stopSource();
      await stopTarget();
    }));
});
