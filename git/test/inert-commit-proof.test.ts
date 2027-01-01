import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProcessTimeoutError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";
import {
  commitContainsPath,
  hasCompleteCommit,
  recentCommits,
  resolveGitCommit,
  unpreservedCommits,
} from "../src/commits.ts";
import type { InertGitHost } from "../src/inert-git.ts";
import { setWorkspaceRefs } from "../src/ref-mutation.ts";
import { type GitWorktreePin, pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

const run = Effect.runPromise;
const ref = "refs/lando/workspaces/fetched";
const isKept = async (host: InertGitHost, pin: GitWorktreePin, commit: string) =>
  (await run(unpreservedCommits(host, pin, { commits: [commit], ref }))).size === 0;

describe.skipIf(Bun.which("git") === null)("Git commit proof", () => {
  test("resolves complete commits and only durable refs retain them", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, ".Lando/Plugins/file", "fixture\n");
      const base = f.commit(repo);
      await f.file(repo, "second", "second\n");
      const tip = f.commit(repo);
      const pin = await run(pinGitWorktree(f.host, repo));
      expect(await isKept(f.host, pin, base)).toBe(true);
      f.git(repo, "checkout", "--detach", "-q", base);
      f.git(repo, "branch", "-D", "main");
      f.git(repo, "update-ref", "refs/original/tip", tip);
      const assertInert = await f.hostile(repo);

      expect(await run(resolveGitCommit(f.host, pin, "HEAD"))).toBe(base);
      expect(await run(hasCompleteCommit(f.host, pin, tip))).toBe(true);
      expect(await run(commitContainsPath(f.host, pin, tip, ".lando/plugins"))).toBe(true);
      expect(await isKept(f.host, pin, tip)).toBe(false);
      expect(await run(recentCommits(f.host, pin, { include: [tip], limit: 1 }))).toEqual([tip]);
      await assertInert();
      await run(
        setWorkspaceRefs(f.host, pin, [
          {
            ref,
            commit: tip,
            expected: undefined,
          },
        ]),
      );
      expect(await isKept(f.host, pin, tip)).toBe(true);
    }));

  test("does not treat a symbolic remote HEAD targeting a worktree ref as preservation", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const base = f.commit(source);
      const tree = f.git(source, "rev-parse", `${base}^{tree}`);
      const commit = f.git(source, "commit-tree", tree, "-m", "ephemeral");
      f.git(source, "update-ref", "refs/worktree/local", commit);
      f.git(source, "symbolic-ref", "refs/remotes/x/HEAD", "refs/worktree/local");
      const pin = await run(pinGitWorktree(f.host, source));

      expect(await isKept(f.host, pin, commit)).toBe(false);
    }));

  test.each(["timeout", "disk I/O"] as const)(
    "does not turn a Git %s failure into a missing commit",
    (failure) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        const pin = await run(pinGitWorktree(f.host, source));
        const runner = f.host.runner;
        const host = {
          ...f.host,
          runner: {
            ...runner,
            streamWithExit: (request: Parameters<typeof runner.streamWithExit>[0]) => {
              if (!request.args.includes("rev-list")) return runner.streamWithExit(request);
              return failure === "timeout"
                ? Stream.fail(
                    new ProcessTimeoutError({
                      message: "Git timed out.",
                      cmd: request.cmd,
                      elapsedMs: 10,
                      remediation: "Retry.",
                    }),
                  )
                : Stream.make(
                    {
                      kind: "stderr" as const,
                      chunk: Buffer.from(
                        `error: unable to read object: Input/output error\nerror: Could not read ${commit}\n`,
                      ),
                    },
                    { exitCode: 128 },
                  );
            },
          },
        };

        await expect(run(hasCompleteCommit(host, pin, commit))).rejects.toMatchObject({
          reason: "git-failed",
          message:
            failure === "timeout"
              ? expect.stringMatching(/time/iu)
              : expect.stringMatching(/input\/output/iu),
        });
      }),
  );

  test.each(["--filter=blob:none", "--filter=tree:0", "--depth=1"])(
    "reports commits a clone made with %s does not hold as incomplete",
    (option) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        for (const setting of ["allowFilter", "allowAnySHA1InWant"])
          f.git(source, "config", `uploadpack.${setting}`, "true");
        await f.file(source, "dir/file", "old\n");
        const old = f.commit(source);
        await f.file(source, "dir/file", "tip\n");
        const tip = f.commit(source);
        f.git(f.root, "clone", "-q", option, pathToFileURL(source).href, "clone");
        const pin = await run(pinGitWorktree(f.host, join(f.root, "clone")));

        expect(await run(hasCompleteCommit(f.host, pin, tip))).toBe(true);
        expect(await run(hasCompleteCommit(f.host, pin, old))).toBe(false);
        expect(await run(hasCompleteCommit(f.host, pin, "a".repeat(40)))).toBe(false);
      }),
  );

  test.each([
    { object: "blob", damaged: false },
    { object: "subtree", damaged: false },
    { object: "root tree", damaged: false },
    { object: "commit", damaged: false },
    { object: "blob", damaged: true },
    { object: "subtree", damaged: true },
    { object: "root tree", damaged: true },
    { object: "commit", damaged: true },
  ] as const)("reports an unavailable $object as incomplete (damaged: $damaged)", ({ object, damaged }) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "dir/file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const id =
        object === "commit"
          ? commit
          : f.git(
              source,
              "rev-parse",
              object === "root tree"
                ? `${commit}^{tree}`
                : object === "subtree"
                  ? `${commit}:dir`
                  : `${commit}:dir/file`,
            );
      const loose = join(pin.commonDir, "objects", id.slice(0, 2), id.slice(2));
      await chmod(loose, 0o600);
      if (damaged) await writeFile(loose, "not a compressed Git object\n");
      else await rm(loose);

      expect(await run(hasCompleteCommit(f.host, pin, commit))).toBe(false);
    }),
  );

  test("finds symlink and gitlink ancestors without confusing them with ordinary files or neighbors", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "target\n");
      const base = f.commit(repo);
      const blob = f.git(repo, "rev-parse", "HEAD:file");
      f.git(repo, "update-index", "--add", "--cacheinfo", `120000,${blob},Symlink`);
      f.git(repo, "update-index", "--add", "--cacheinfo", `160000,${base},Gitlink`);
      f.git(repo, "commit", "-qm", "record links");
      const head = f.git(repo, "rev-parse", "HEAD");
      const pin = await run(pinGitWorktree(f.host, repo));

      const contains = (path: string) => run(commitContainsPath(f.host, pin, head, path));
      expect(await contains("symlink/plugins")).toBe(true);
      expect(await contains("gitLINK/plugins")).toBe(true);
      expect(await contains("symlink-other/plugins")).toBe(false);
      expect(await contains("file/plugins")).toBe(false);
    }));
});
