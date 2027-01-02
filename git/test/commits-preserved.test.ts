import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { unpreservedCommits } from "../src/commits.ts";
import { namedCommits } from "../src/named-commits.ts";
import { pinGitWorktree, pinnedGit } from "../src/worktree-pin.ts";
import { countingHost, withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const ref = "refs/lando/workspaces/x-01jd8z4k";

describe.skipIf(Bun.which("git") === null)("commits a repository keeps", () => {
  test("checks 700 tags on one history with a fixed number of Git processes", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      const base = f.commit(source);
      const history = Array.from(
        { length: 700 },
        (_, at) =>
          `commit refs/tags/v${at}\ncommitter Me <me@example.test> ${at} +0000\ndata 0\nfrom ${at === 0 ? base : `refs/tags/v${at - 1}`}\n\n`,
      );
      f.gitWith(history.join(""), source, "fast-import", "--quiet");
      const commits = f.git(source, "rev-list", "--reverse", "v699", `^${base}`).split("\n");
      f.git(source, "tag", "-a", "-m", "nested", "nested", "v0");
      f.git(source, "-c", "advice.nestedTag=false", "tag", "-a", "-m", "twice", "twice", "nested");
      const target = join(f.root, "target");
      f.git(f.root, "init", "-q", target);
      f.git(target, "fetch", "-q", source, `${commits[299]}:refs/heads/kept`);
      const from = await run(pinGitWorktree(f.host, source));
      const to = await run(pinGitWorktree(f.host, target));
      const { host, processes } = countingHost(f.host);

      const named = await run(Effect.scoped(Effect.flatMap(pinnedGit(host, from), namedCommits)));
      const unkept = await run(
        unpreservedCommits(host, to, { commits: named.map(({ commit }) => commit), ref }),
      );

      expect(named).toHaveLength(700 + 4);
      expect(named.filter(({ commit }) => commit === commits[0]).map(({ name }) => name)).toEqual([
        "refs/tags/nested",
        "refs/tags/twice",
        "refs/tags/v0",
      ]);
      expect([...unkept].sort()).toEqual(commits.slice(300).sort());
      expect(processes()).toBeLessThanOrEqual(16);
    }));

  test("asks once about a corrupt commit that many tags name", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      f.commit(source);
      await f.file(source, "file", "lost");
      const lost = f.commit(source);
      f.git(source, "switch", "-q", "--detach", "HEAD~1");
      const tags = Array.from({ length: 40 }, (_, at) => `create refs/tags/v${at} ${lost}\n`);
      f.gitWith(tags.join(""), source, "update-ref", "--stdin");
      const path = join(source, ".git", "objects", lost.slice(0, 2), lost.slice(2));
      await rm(path);
      await writeFile(path, "not a compressed Git object\n");
      const pin = await run(pinGitWorktree(f.host, source));
      const { host, processes } = countingHost(f.host);

      const named = await run(Effect.scoped(Effect.flatMap(pinnedGit(host, pin), namedCommits)));

      expect(named.filter((entry) => entry.lost !== undefined)).toHaveLength(41);
      expect(processes()).toBeLessThanOrEqual(8);
    }));

  test("names every ref except remote branches, and every stash", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      const base = f.commit(source);
      f.git(source, "notes", "add", "-m", "note");
      f.git(source, "update-ref", "refs/remotes/origin/main", base);
      f.git(source, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
      f.git(source, "update-ref", "refs/custom/tree", "HEAD^{tree}");
      f.git(source, "update-ref", "refs/custom/mine", base);
      f.git(source, "update-ref", "refs/worktree/mine", base);
      for (const content of ["one", "two"]) {
        await f.file(source, "file", content);
        f.git(source, "stash", "-q");
      }
      const pin = await run(pinGitWorktree(f.host, source));

      const named = await run(Effect.scoped(Effect.flatMap(pinnedGit(f.host, pin), namedCommits)));

      expect(named.map(({ name }) => name).sort()).toEqual([
        "HEAD",
        "refs/custom/mine",
        "refs/heads/main",
        "refs/notes/commits",
        "refs/worktree/mine",
        "stash@{0}",
        "stash@{1}",
      ]);
    }));

  test.each([0, 1])("names every stash after `git reflog delete` of number %d", (deleted) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      f.commit(source);
      for (const content of ["one", "two", "three", "four"]) {
        await f.file(source, "file", content);
        f.git(source, "stash", "-q");
      }
      const stashes = f.git(source, "rev-list", "--walk-reflogs", "refs/stash").split("\n");
      f.git(source, "reflog", "delete", `refs/stash@{${deleted}}`);
      const pin = await run(pinGitWorktree(f.host, source));
      const names = async () =>
        (await run(Effect.scoped(Effect.flatMap(pinnedGit(f.host, pin), namedCommits)))).filter(({ name }) =>
          name.includes("stash"),
        );

      expect(await names()).toEqual([
        ...stashes.toSpliced(deleted, 1).map((commit, at) => ({ name: `stash@{${at}}`, commit })),
        // The ref still names it.
        ...(deleted === 0 ? [{ name: "refs/stash", commit: stashes[0] ?? "" }] : []),
      ]);

      const lost = stashes[deleted + 1] ?? "";
      await rm(join(source, ".git", "objects", lost.slice(0, 2), lost.slice(2)));
      const listed = await names().then(
        (named) => named.some(({ commit }) => commit === lost),
        (error) => String(error).includes("could not list the stashes"),
      );
      expect(listed).toBe(true);
    }),
  );

  test.each([64, 65])("names %d stashes, and not the one before them", (count) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      const base = f.commit(source);
      const stashes: string[] = [];
      for (let at = 0; at <= count; at++) {
        stashes.unshift(f.git(source, "commit-tree", `${base}^{tree}`, "-p", base, "-m", String(at)));
        f.git(source, "update-ref", "--create-reflog", "-m", "stash", "refs/stash", stashes[0] ?? "");
      }
      f.git(source, "reflog", "delete", `refs/stash@{${count}}`);
      const pin = await run(pinGitWorktree(f.host, source));

      const named = await run(Effect.scoped(Effect.flatMap(pinnedGit(f.host, pin), namedCommits)));

      expect(named.filter(({ name }) => name.includes("stash"))).toEqual(
        stashes.slice(0, count).map((commit, at) => ({ name: `stash@{${at}}`, commit })),
      );
    }),
  );

  test("does not count a commit as kept that only a symbolic ref, an uncounted one or another workspace's HEAD reaches", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      const base = f.commit(source);
      const tree = f.git(source, "rev-parse", "HEAD^{tree}");
      const tip = (name: string) => f.git(source, "commit-tree", tree, "-p", base, "-m", name);
      const [symbolic, noted, remote, tagged, fetched, otherHead, otherTip] = [..."abcdefg"].map(tip) as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      f.git(source, "update-ref", "refs/custom/target", symbolic);
      f.git(source, "symbolic-ref", "refs/heads/link", "refs/custom/target");
      f.git(source, "update-ref", "refs/notes/x", noted);
      f.git(source, "update-ref", "refs/remotes/origin/x", remote);
      f.git(source, "tag", "-a", "-m", "tag", "x", tagged);
      f.git(source, "update-ref", ref, fetched);
      f.git(source, "update-ref", "refs/lando/workspaces/y-01jd8z4k", otherHead);
      f.git(source, "update-ref", `refs/lando/workspaces/y-01jd8z4k.${otherTip}`, otherTip);
      const absent = "1".repeat(40);
      const pin = await run(pinGitWorktree(f.host, source));

      const unkept = await run(
        unpreservedCommits(f.host, pin, {
          commits: [base, symbolic, noted, remote, tagged, fetched, otherHead, otherTip, absent],
          ref,
        }),
      );

      expect([...unkept].sort()).toEqual([symbolic, noted, otherHead, absent].sort());
    }));

  test("does not count a commit left over from pruned history as kept", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      const base = f.commit(source);
      const tree = f.git(source, "rev-parse", "HEAD^{tree}");
      const pruned = f.git(source, "commit-tree", tree, "-p", base, "-m", "pruned");
      const left = f.git(source, "commit-tree", tree, "-p", pruned, "-m", "left");
      await rm(join(source, ".git", "objects", pruned.slice(0, 2), pruned.slice(2)));
      const pin = await run(pinGitWorktree(f.host, source));

      expect([...(await run(unpreservedCommits(f.host, pin, { commits: [base, left], ref })))]).toEqual([
        left,
      ]);
    }));

  test("a shallow project keeps its own commits, and a partial one also those it holds without files", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "old");
      const old = f.commit(source);
      await f.file(source, "file", "new");
      const head = f.commit(source);
      f.git(source, "config", "uploadpack.allowFilter", "true");
      const clone = async (name: string, ...args: readonly string[]) => {
        const path = join(f.root, name);
        f.git(f.root, "clone", "-q", "--no-local", ...args, pathToFileURL(source).href, path);
        return run(pinGitWorktree(f.host, path));
      };
      const shallow = await clone("shallow", "--depth=1");
      const partial = await clone("partial", "--filter=blob:none", "--no-checkout");

      expect([...(await run(unpreservedCommits(f.host, shallow, { commits: [old, head], ref })))]).toEqual([
        old,
      ]);
      expect([...(await run(unpreservedCommits(f.host, partial, { commits: [head], ref })))]).toEqual([]);
      f.git(join(f.root, "partial"), "checkout", "-q", "main");
      await rm(source, { recursive: true });
      expect([...(await run(unpreservedCommits(f.host, partial, { commits: [old, head], ref })))]).toEqual(
        [],
      );
    }));
});
