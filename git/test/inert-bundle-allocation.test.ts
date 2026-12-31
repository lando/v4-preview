import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { createGitBundle, quarantineGitBundle } from "../src/bundle.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("Git bundle limits", () => {
  test("limits receiver have entries to 64 before deduplicating", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const request = (count: number) =>
        run(
          Effect.scoped(
            createGitBundle(f.host, pin, {
              commits: [commit],
              have: Array.from({ length: count }, () => commit),
              maxBytes: 1,
            }),
          ),
        );

      expect(await request(64)).toEqual({ transfer: "none" });
      await expect(request(65)).rejects.toMatchObject({ reason: "too-large" });
    }));

  test.each(["exact commit", "descendant"] as const)(
    "sends nothing from a shallow sender when the receiver has the %s",
    (receiver) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "ancestor\n");
        f.commit(source);
        await f.file(source, "file", "base\n");
        const base = f.commit(source);
        await f.file(source, "file", "tip\n");
        const tip = f.commit(source);
        const shallow = join(f.root, "shallow");
        f.git(f.root, "clone", "-q", "--no-local", "--depth=2", source, shallow);
        expect(f.git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");
        const assertInert = await f.hostile(shallow);
        const pin = await run(pinGitWorktree(f.host, shallow));
        const commit = receiver === "exact commit" ? tip : base;

        expect(
          await run(
            Effect.scoped(createGitBundle(f.host, pin, { commits: [commit], have: [tip], maxBytes: 1 })),
          ),
        ).toEqual({ transfer: "none" });
        await assertInert();
      }),
  );

  test.each(["shallow", "partial"] as const)(
    "rejects incomplete source history from a %s sender that must send",
    (kind) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        f.commit(source);
        await f.file(source, "file", "tip\n");
        const commit = f.commit(source);
        const sender = join(f.root, "sender");
        if (kind === "shallow") {
          f.git(f.root, "clone", "-q", "--no-local", "--depth=1", source, sender);
        } else {
          const blob = f.git(source, "rev-parse", "HEAD:file");
          f.git(source, "config", "uploadpack.allowFilter", "true");
          f.git(
            f.root,
            "clone",
            "-q",
            "--no-checkout",
            "--filter=blob:none",
            pathToFileURL(source).href,
            sender,
          );
          expect(f.git(sender, "rev-list", "--objects", "--missing=print", "HEAD").split("\n")).toContain(
            `?${blob}`,
          );
        }
        const assertInert = await f.hostile(sender);
        const pin = await run(pinGitWorktree(f.host, sender));

        await expect(
          run(
            Effect.scoped(
              createGitBundle(f.host, pin, { commits: [commit], have: [], maxBytes: 1024 * 1024 }),
            ),
          ),
        ).rejects.toMatchObject({ reason: "incomplete-history" });
        await assertInert();
      }),
  );

  test("accepts a small bundle under an expanded budget smaller than Git's fixed allocations", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "tiny\n");
      const commit = f.commit(source);
      const target = await f.init("target");
      await f.file(target, "shared", "tiny\n");
      f.commit(target);
      const from = await run(pinGitWorktree(f.host, source));
      const to = await run(pinGitWorktree(f.host, target));
      const contains = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bundle = yield* createGitBundle(f.host, from, {
              commits: [commit],
              have: [],
              maxBytes: 1024,
            });
            if (bundle.transfer !== "bundle") throw new Error("Expected a bundle");
            const quarantined = yield* quarantineGitBundle({
              host: f.host,
              pin: to,
              bundle: Bun.file(bundle.path).stream(),
              commits: [commit],
              sha256: bundle.sha256,
              maxBytes: 1024,
              maxExpandedBytes: 1024,
            });
            return yield* quarantined.containsPath(commit, "file");
          }),
        ),
      );
      expect(contains).toBe(true);
    }));

  test("rejects a compressed delta during quarantine indexing when its result exceeds the byte budget", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      const common = "common data\n".repeat(131_072);
      await f.file(source, "file", common);
      const base = f.commit(source);
      const baseBlob = f.git(source, "rev-parse", "HEAD:file");
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      await f.file(source, "file", `${common}${"different data\n".repeat(32_768)}`);
      const commit = f.commit(source);
      const blob = f.git(source, "rev-parse", "HEAD:file");
      const from = await run(pinGitWorktree(f.host, source));
      const to = await run(pinGitWorktree(f.host, target));
      const { bytes, sha256 } = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bundle = yield* createGitBundle(f.host, from, {
              commits: [commit],
              have: [base],
              maxBytes: 16_384,
            });
            if (bundle.transfer !== "bundle") throw new Error("Expected a thin bundle");
            return { bytes: yield* Effect.promise(() => readFile(bundle.path)), sha256: bundle.sha256 };
          }),
        ),
      );

      const witness = await run(
        f.host.runner.run({
          cmd: "git",
          args: ["index-pack", "--stdin", "--fix-thin"],
          cwd: source,
          env: f.host.environment,
          replaceEnv: true,
          stdin: bytes.subarray(bytes.indexOf("\n\n") + 2),
        }),
      );
      expect(witness.exitCode).toBe(0);
      const id = witness.stdout.trim().split("\t").at(-1);
      const index = join(source, ".git", "objects", "pack", `pack-${id}.idx`);
      const delta = f
        .git(source, "verify-pack", "-v", index)
        .split("\n")
        .find((line) => line.startsWith(`${blob} `));
      expect(delta?.trim().split(/\s+/u).slice(5)).toEqual(["1", baseBlob]);

      const indexExits: number[] = [];
      const host = {
        ...f.host,
        runner: {
          ...f.host.runner,
          run: (request: Parameters<typeof f.host.runner.run>[0]) =>
            f.host.runner.run(request).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  if (request.args.includes("index-pack")) indexExits.push(result.exitCode);
                }),
              ),
            ),
        },
      };
      await expect(
        run(
          Effect.scoped(
            quarantineGitBundle({
              host,
              pin: to,
              bundle: {
                async *[Symbol.asyncIterator]() {
                  yield bytes;
                },
              },
              commits: [commit],
              sha256,
              maxBytes: 16_384,
              maxExpandedBytes: 1_760_003,
            }),
          ),
        ),
      ).rejects.toMatchObject({ reason: "too-large" });
      expect(indexExits).toEqual([128]);
    }));
});
