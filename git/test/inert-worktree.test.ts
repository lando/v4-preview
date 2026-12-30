import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { access, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { createWorkspaceRepository } from "../src/workspace-repository.ts";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("inert worktrees", () => {
  test("names every commit a checkout could hold alone, older stashes and tagged tags included", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "base\n");
      const base = f.commit(repo);
      f.git(repo, "switch", "-qc", "topic");
      await f.file(repo, "file", "topic\n");
      const topic = f.commit(repo);
      f.git(repo, "tag", "-m", "inner", "inner");
      f.git(repo, "tag", "-m", "outer", "outer", "inner");
      f.git(repo, "tag", "tree", "HEAD^{tree}");
      f.git(repo, "checkout", "-q", "--detach", base);
      f.git(repo, "tag", "-d", "inner");
      const pin = await run(pinGitWorktree(f.host, repo));
      const before = await run(inspectGitWorktree(f.host, pin));
      const stash = async (content: string) => {
        await f.file(repo, "file", content);
        f.git(repo, "stash", "push", "-q");
        return f.git(repo, "rev-parse", "stash@{0}");
      };
      const older = await stash("older\n");
      const newer = await stash("newer\n");
      const assertInert = await f.hostile(repo);

      const state = await run(inspectGitWorktree(f.host, pin));

      expect(before.commits).toEqual([
        { name: "HEAD", commit: base },
        { name: "refs/heads/main", commit: base },
        { name: "refs/heads/topic", commit: topic },
        { name: "refs/tags/outer", commit: topic },
      ]);
      expect(state.commits.filter(({ name }) => name.startsWith("stash@"))).toEqual([
        { name: "stash@{0}", commit: newer },
        { name: "stash@{1}", commit: older },
      ]);
      expect(state.commits).toHaveLength(before.commits.length + 2);
      expect(state.changed).toEqual([]);
      expect(state.identity).not.toBe(before.identity);
      await assertInert();
    }));

  test.each(["merge", "rebase", "cherry-pick", "revert", "bisect"] as const)(
    "reports an unfinished %s in a clean checkout",
    (operation) =>
      withGitFixture(async (f) => {
        const repo = await f.init("source");
        await f.file(repo, "file", "base\n");
        const base = f.commit(repo);
        await f.file(repo, "file", "second\n");
        const second = f.commit(repo);
        f.git(repo, "switch", "-qc", "side", base);
        f.git(repo, "commit", "-q", "--allow-empty", "-m", "side");
        const pin = await run(pinGitWorktree(f.host, repo));
        const before = await run(inspectGitWorktree(f.host, pin));
        const start: Record<typeof operation, readonly string[]> = {
          merge: ["merge", "-q", "--no-ff", "--no-commit", "-s", "ours", second],
          rebase: ["-c", "sequence.editor=echo break >", "rebase", "-q", "-i", "--keep-empty", base],
          "cherry-pick": ["cherry-pick", "--no-commit", second],
          revert: ["revert", "--no-commit", base],
          bisect: ["bisect", "start", "HEAD", base],
        };
        f.git(repo, ...start[operation]);
        if (operation === "cherry-pick" || operation === "revert") {
          f.git(repo, "reset", "-q", "--hard");
          f.git(
            repo,
            "update-ref",
            "--no-deref",
            operation === "revert" ? "REVERT_HEAD" : "CHERRY_PICK_HEAD",
            second,
          );
        }

        const state = await run(inspectGitWorktree(f.host, pin));

        expect(before.operation).toBeUndefined();
        expect(state).toMatchObject({ changed: [], operation });
        expect(state.identity).not.toBe(before.identity);
      }),
  );

  test("inspects and exports tracked edits inside and outside a sparse-index cone", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "inside/file", "inside base\n");
      await f.file(source, "outside/file", "outside base\n");
      await f.file(source, "outside/missing", "still tracked\n");
      const baseCommit = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      f.git(source, "sparse-checkout", "init", "--cone", "--sparse-index");
      f.git(source, "sparse-checkout", "set", "inside");
      expect(f.git(source, "config", "--get", "index.sparse")).toBe("true");
      await expect(access(join(source, "outside", "file"))).rejects.toMatchObject({ code: "ENOENT" });
      await f.file(source, "inside/file", "inside edit\n");
      await f.file(source, "outside/file", "outside edit\n");
      const pin = await run(pinGitWorktree(f.host, source));

      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["inside/file", "outside/file"]);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
            yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "show", ":inside/file")).toBe("inside edit");
      expect(f.git(target, "show", ":outside/file")).toBe("outside edit");
      expect(f.git(target, "show", ":outside/missing")).toBe("still tracked");
    }));

  test("inspects tracked edits, ignored directories and managed overrides without refreshing the user's index", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "one\n");
      await f.file(repo, ".gitignore", "omitted/\n.lando.local.yml\n");
      const head = f.commit(repo);
      f.git(repo, "update-index", "--assume-unchanged", "file");
      await f.file(repo, "file", "two\n");
      await f.file(repo, "omitted/data", "ignored");
      await utimes(join(repo, "omitted/data"), 1234, 1234);
      await f.file(repo, "loose", "untracked");
      await f.file(repo, ".lando.local.yml", "managed\n");
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));
      const original = await readFile(join(repo, ".git", "index"));
      const managed = {
        path: ".lando.local.yml",
        sha256: new Bun.CryptoHasher("sha256").update("managed\n").digest("hex"),
      };
      const inspected = await run(inspectGitWorktree(f.host, pin, { unchanged: [managed] }));
      expect(inspected).toMatchObject({
        headCommit: head,
        changed: ["file"],
        untracked: ["loose"],
        ignored: ["omitted"],
      });
      await f.file(repo, "omitted/data", "updated");
      await utimes(join(repo, "omitted/data"), 1234, 1234);
      expect((await run(inspectGitWorktree(f.host, pin, { unchanged: [managed] }))).identity).not.toBe(
        inspected.identity,
      );
      expect(await readFile(join(repo, ".git", "index"))).toEqual(original);
      await assertInert();
    }));

  test("keeps user-level CRLF checkout clean and exports only the edited line", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(f.xdg, "git/config", "[core]\n autocrlf = false\n");
      await f.file(f.home, ".gitconfig", "[include]\n path = ~/content-settings\n");
      await f.file(f.home, "content-settings", "[core]\n autocrlf = true\n attributesFile = ~/attributes\n");
      await f.file(f.home, "attributes", "file diff=marker\n*.lf text eol=lf filter=marker diff=marker\n");
      await f.file(repo, "file", "same\r\nbefore\r\n");
      await f.file(repo, "other.lf", "always LF\n");
      const commit = f.commit(repo);
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));
      const path = join(f.root, "linked");
      const linked = await run(
        createWorkspaceRepository({
          host: f.host,
          source: pin,
          path,
          branch: "linked",
          commit,
          token: "crlf",
        }),
      );
      expect(linked.root).toBe(path);
      expect(await readFile(join(path, "file"), "utf8")).toBe("same\r\nbefore\r\n");
      expect(await readFile(join(path, "other.lf"), "utf8")).toBe("always LF\n");
      expect((await run(inspectGitWorktree(f.host, linked))).changed).toEqual([]);
      const exportPatch = () =>
        run(
          Effect.scoped(
            Effect.gen(function* () {
              const patch = yield* createGitPatch(f.host, linked, { baseCommit: commit, maxBytes: 8192 });
              return yield* Effect.promise(() => readFile(patch.path, "utf8"));
            }),
          ),
        );
      expect(await exportPatch()).toBe("");
      await writeFile(join(path, "file"), "same\r\nafter\r\n");
      const patch = await exportPatch();
      expect(patch.split("\n").slice(-4)).toEqual([" same", "-before", "+after", ""]);
      await assertInert();
    }));

  test("never reports clean when ignoreCase hides a second file on a case-sensitive disk", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "lower", "original\n");
      f.commit(repo);
      const separate = await access(join(repo, "Lower")).then(
        () => false,
        () => true,
      );
      await f.file(repo, "Lower", "changed\n");
      f.git(repo, "config", "core.ignoreCase", "true");
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));

      const inspected = run(inspectGitWorktree(f.host, pin));
      if (separate) {
        await expect(inspected).rejects.toMatchObject({ reason: "unrepresentable", paths: ["Lower"] });
      } else {
        expect((await inspected).changed).toEqual(["lower"]);
      }
      await assertInert();
    }));

  test("uses enabled worktree content settings after repository and global defaults", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(f.home, ".gitconfig", "[core]\n autocrlf = false\n");
      f.git(repo, "config", "core.autocrlf", "false");
      f.git(repo, "config", "extensions.worktreeConfig", "true");
      f.git(repo, "config", "--worktree", "core.autocrlf", "true");
      await f.file(repo, "file", "line\r\n");
      f.commit(repo);
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));

      expect(f.git(repo, "cat-file", "-s", "HEAD:file")).toBe("5");
      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);
      await assertInert();
    }));
});
