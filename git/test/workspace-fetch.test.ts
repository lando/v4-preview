import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchWorkspaceCommits, workspaceHistoryProblem } from "@lando/git/workspace-fetch";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { Effect } from "effect";
import { countingHost, withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(60_000);

const ref = "refs/lando/workspaces/fix-cart-01jd8z4k";
const formatFlag = "--ref-format";
const layouts = Bun.spawnSync(["git", "init", "-h"]).stdout.toString().includes(formatFlag)
  ? (["files", "reftable"] as const)
  : (["files"] as const);

const damages = ["empty", "garbage", "truncated"] as const;
type Damage = (typeof damages)[number];

/** A project with one commit, and a workspace on its own branch at that commit. */
const withWorkspace = (
  body: (context: Awaited<ReturnType<typeof openWorkspace>>) => Promise<void>,
  options: { readonly layout?: string; readonly depth?: number } = {},
) => withGitFixture(async (f) => body(await openWorkspace(f, options)));

const openWorkspace = async (
  f: Parameters<Parameters<typeof withGitFixture>[0]>[0],
  { layout = "files", depth }: { readonly layout?: string; readonly depth?: number },
) => {
  const format = layout === "files" ? [] : [`${formatFlag}=${layout}`];
  const project = join(f.root, "project");
  const folder = join(f.root, "fix-cart");
  f.git(f.root, "init", "-q", "--initial-branch=main", ...format, project);
  await f.file(project, "file", "old\n");
  f.commit(project);
  await f.file(project, "file", "base\n");
  const base = f.commit(project);
  const shallow = depth === undefined ? [] : [`--depth=${depth}`];
  f.git(f.root, "clone", "-q", "--no-local", ...shallow, ...format, pathToFileURL(project).href, folder);
  f.git(folder, "switch", "-qc", "fix-cart");
  const work = async (content: string) => {
    await f.file(folder, "file", content);
    return f.commit(folder, content);
  };
  /** Commits on the workspace's base that differ from each other in nothing but their message. */
  const tips = (count: number) => {
    const tree = f.git(folder, "rev-parse", `${base}^{tree}`);
    return Array.from({ length: count }, (_, at) =>
      f.git(folder, "commit-tree", tree, "-p", base, "-m", `tip ${at}`),
    );
  };
  /** A branch whose commit Git reads but its strict check rejects, because the author has no email. */
  const rejected = async (name: string, parent: string) => {
    const good = f.git(folder, "cat-file", "commit", parent);
    const path = await f.file(f.root, "rejected", `${good.replace(/^author .*$/mu, "author Me 1 +0000")}\n`);
    const commit = f.git(folder, "hash-object", "-t", "commit", "-w", "--literally", path);
    f.git(folder, "update-ref", `refs/heads/${name}`, commit);
    return commit;
  };
  const objectPath = (id: string, repository = folder) =>
    join(repository, ".git", "objects", id.slice(0, 2), id.slice(2));
  const loseObject = async (id: string, left?: string | Uint8Array, repository = folder) => {
    const path = objectPath(id, repository);
    await rm(path);
    if (left !== undefined) await writeFile(path, left);
  };
  const damageObject = async (id: string, damage: Damage, repository = folder) => {
    const bytes = await readFile(objectPath(id, repository));
    const left = { empty: "", garbage: "garbage", truncated: bytes.subarray(0, bytes.length / 2) };
    await loseObject(id, left[damage], repository);
  };
  const fetch = async (host = f.host) => {
    const input = {
      host,
      workspace: await Effect.runPromise(pinGitWorktree(f.host, folder)),
      project: await Effect.runPromise(pinGitWorktree(f.host, project)),
      ref,
      base,
    };
    const fetched = await Effect.runPromise(fetchWorkspaceCommits(input));
    if (fetched === undefined) throw new Error("Expected the fetch to win the ref");
    return fetched;
  };
  const refs = () =>
    f.git(project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/lando").split("\n");
  return {
    f,
    project,
    folder,
    base,
    work,
    tips,
    rejected,
    objectPath,
    loseObject,
    damageObject,
    fetch,
    refs,
  };
};

describe.skipIf(Bun.which("git") === null)("fetching a workspace's commits", () => {
  test("a conflicting project ref is left alone without recommending its deletion", () =>
    withWorkspace(async ({ f, project, folder, base, work, fetch }) => {
      const side = await work("work only on side");
      f.git(folder, "branch", "side");
      f.git(folder, "reset", "-q", "--hard", base);
      const taken = `${ref}.${side}`;
      f.git(project, "update-ref", taken, base);

      const { failed } = await fetch();
      expect(failed).toMatchObject([{ name: "refs/heads/side", commit: side }]);
      expect(failed[0]?.reason).toContain("Check what that ref keeps");
      expect(f.git(project, "rev-parse", taken)).toBe(base);
    }));

  test.each(layouts)("follows HEAD forward, through a rebase and behind the base with %s refs", (layout) =>
    withWorkspace(
      async ({ f, project, folder, base, work, fetch, refs }) => {
        await f.file(project, "mine", "uncommitted\n");
        f.git(project, "add", "mine");
        const untouched = () => [
          f.git(project, "rev-parse", "HEAD"),
          f.git(project, "status", "--porcelain"),
          f.git(project, "for-each-ref", "refs/heads", "refs/tags", "refs/remotes"),
        ];
        const before = untouched();
        await work("one");
        const two = await work("two");

        const forward = await fetch();
        expect(forward).toMatchObject({ headCommit: two, commits: 2, kept: [], failed: [], left: 0 });
        expect(forward.bytes).toBeGreaterThan(0);
        expect(forward.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(forward.previousCommit).toBeUndefined();
        expect(await fetch()).toEqual({
          headCommit: two,
          previousCommit: two,
          commits: 0,
          kept: [],
          failed: [],
          left: 0,
        });

        f.git(folder, "reset", "-q", "--hard", base);
        const rebased = await work("rebased");
        expect(await fetch()).toMatchObject({ headCommit: rebased, commits: 1, kept: [] });
        f.git(folder, "reset", "-q", "--hard", `${base}~1`);
        const behind = f.git(folder, "rev-parse", "HEAD");
        expect(await fetch()).toEqual({
          headCommit: behind,
          previousCommit: rebased,
          commits: 0,
          kept: [],
          failed: [],
          left: 0,
        });

        const last = await work("last");
        const assertInert = [await f.hostile(folder), await f.hostile(project)];
        expect(await fetch()).toMatchObject({ headCommit: last, commits: 1 });
        for (const assert of assertInert) await assert();

        expect(refs()).toEqual([`${ref} ${last}`]);
        expect(f.git(project, "log", "--walk-reflogs", "--format=%H", ref)).toBe(
          [last, behind, rebased, two].join("\n"),
        );
        expect(untouched()).toEqual(before);
        expect(await readFile(join(project, "file"), "utf8")).toBe("base\n");
      },
      { layout },
    ),
  );

  test.each(layouts)("keeps branches, tags, notes and every stash with %s refs", (layout) =>
    withWorkspace(
      async ({ f, project, folder, base, fetch, tips, refs }) => {
        const [spike, older, tagged, custom] = tips(4) as [string, string, string, string];
        f.git(folder, "update-ref", "refs/custom/same", spike);
        f.git(folder, "branch", "spike", spike);
        f.git(folder, "tag", "-a", "-m", "tag", "v1", tagged);
        f.git(folder, "update-ref", "refs/custom/mine", custom);
        f.git(folder, "update-ref", "refs/remotes/origin/other", older);
        f.git(folder, "notes", "add", "-m", "note", base);
        const note = f.git(folder, "rev-parse", "refs/notes/commits");
        for (const content of ["stash 1", "stash 2", "stash 3"]) {
          await f.file(folder, "file", content);
          f.git(folder, "stash", "-q");
        }
        const stashes = f.git(folder, "rev-list", "--walk-reflogs", "refs/stash").split("\n");

        const { kept, left, commits } = await fetch();

        const expected = [
          { name: "refs/heads/spike", commit: spike },
          { name: "refs/custom/mine", commit: custom },
          { name: "refs/notes/commits", commit: note },
          { name: "refs/tags/v1", commit: tagged },
          ...stashes.map((commit, at) => ({ name: `stash@{${at}}`, commit })),
        ].map((tip) => ({ ...tip, ref: `${ref}.${tip.commit}` }));
        const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
        expect({ left, commits, stashes: stashes.length }).toEqual({ left: 0, commits: 0, stashes: 3 });
        expect(kept.toSorted(byName)).toEqual(expected.toSorted(byName));
        expect(refs().toSorted()).toEqual(
          [`${ref} ${base}`, ...expected.map((tip) => `${tip.ref} ${tip.commit}`)].toSorted(),
        );
        f.git(project, "stash", "apply", "-q", `${ref}.${stashes[2]}`);
        expect(await readFile(join(project, "file"), "utf8")).toBe("stash 1");
        expect(await fetch()).toMatchObject({ kept: [], failed: [], left: 0 });
      },
      { layout },
    ),
  );

  test("gives a commit its own ref when only the ref's previous value kept it", () =>
    withWorkspace(async ({ f, folder, base, work, fetch, refs }) => {
      const first = await work("first");
      expect(await fetch()).toMatchObject({ kept: [] });
      f.git(folder, "switch", "-qc", "other", base);
      const second = await work("second");

      expect(await fetch()).toMatchObject({
        headCommit: second,
        kept: [{ name: "refs/heads/fix-cart", commit: first, ref: `${ref}.${first}` }],
      });
      expect(refs()).toEqual([`${ref} ${second}`, `${ref}.${first} ${first}`]);
    }));

  test.each(layouts)("brings what it can and says why the rest did not come with %s refs", (layout) =>
    withWorkspace(
      async ({ f, project, folder, base, work, tips, rejected, loseObject, fetch }) => {
        const [below, taken, parent, emptied, absent, sound] = tips(6) as [
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const tree = f.git(folder, "rev-parse", `${base}^{tree}`);
        const orphaned = f.git(folder, "commit-tree", tree, "-p", parent, "-m", "orphaned");
        const cut = f.git(folder, "commit-tree", tree, "-p", emptied, "-m", "cut");
        await f.file(folder, "only-here", "contents");
        const damaged = f.commit(folder);
        const contents = f.git(folder, "rev-parse", "HEAD:only-here");
        f.git(folder, "reset", "-q", "--hard", base);
        const branches = { absent, below, cut, damaged, orphaned, sound, taken };
        for (const [name, commit] of Object.entries(branches)) f.git(folder, "branch", name, commit);
        const bad = f.git(folder, "commit-tree", tree, "-p", below, "-m", "bad");
        const rejectedCommit = await rejected("rejected", bad);
        await f.file(folder, "file", "stashed");
        f.git(folder, "stash", "-q");
        const stash = f.git(folder, "rev-parse", "refs/stash");
        await loseObject(stash);
        await loseObject(parent);
        await loseObject(emptied, "");
        await loseObject(contents, "garbage");
        await loseObject(absent);
        f.git(project, "update-ref", `${ref}.${taken}`, base);
        const head = await work("head");

        const first = await fetch();
        const again = await fetch();

        expect(first).toMatchObject({ headCommit: head, commits: 1, left: 0 });
        expect(first.kept.map(({ name }) => name).toSorted()).toEqual([
          "refs/heads/below",
          "refs/heads/sound",
        ]);
        expect(first.failed.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: "refs/heads/absent", commit: absent, reason: "The workspace has lost part of it." },
          { name: "refs/heads/cut", commit: cut, reason: expect.stringContaining(emptied) },
          {
            name: "refs/heads/damaged",
            commit: damaged,
            reason: expect.stringContaining(`objects/${contents.slice(0, 2)}/`),
          },
          { name: "refs/heads/orphaned", commit: orphaned, reason: expect.stringContaining(parent) },
          { name: "refs/heads/rejected", commit: rejectedCommit, reason: expect.stringContaining("Email") },
          { name: "refs/heads/taken", commit: taken, reason: expect.stringContaining("another commit") },
          { name: "stash@{0}", commit: stash, reason: "The workspace has lost part of it." },
        ]);
        const reported = JSON.stringify(first.failed);
        for (const root of [f.root, f.root.replaceAll("\\", "/"), JSON.stringify(f.root).slice(1, -1)])
          expect(reported).not.toContain(root);
        expect(again).toMatchObject({ commits: 0, kept: [], failed: first.failed, left: 0 });
        expect(f.git(project, "rev-parse", `${ref}.${taken}`)).toBe(base);
      },
      { layout },
    ),
  );

  test("brings eight tips with about as many Git processes as two", () =>
    withWorkspace(async ({ f, folder, tips, fetch }) => {
      const commits = tips(10);
      const count = async (names: readonly string[]) => {
        for (const name of names) f.git(folder, "tag", name, commits.pop() ?? "");
        const { host, processes } = countingHost(f.host);
        const { kept, failed, left } = await fetch(host);
        expect([kept.map(({ name }) => name), failed, left]).toEqual([
          names.map((name) => `refs/tags/${name}`),
          [],
          0,
        ]);
        return processes();
      };
      const two = await count(["a", "b"]);
      const eight = await count(["1", "2", "3", "4", "5", "6", "7", "8"]);
      expect(eight).toBeLessThanOrEqual(two + 6);
    }));

  test("sets no allocation limit that Git for Windows cannot read", () =>
    withWorkspace(async ({ f, work, fetch }) => {
      await work("mine");
      const { host, allocationLimits } = countingHost(f.host);
      await fetch(host);
      expect(allocationLimits.filter((limit) => Number(limit) >= 2 ** 32)).toEqual([]);
    }));

  test.each(damages)("brings everything beside branches, tags and stashes with %s objects", (damage) =>
    withWorkspace(async ({ f, folder, base, tips, damageObject, fetch }) => {
      const tree = f.git(folder, "rev-parse", `${base}^{tree}`);
      const [own, tagged, parent, sound] = tips(4) as [string, string, string, string];
      const child = f.git(folder, "commit-tree", tree, "-p", parent, "-m", "child");
      await f.file(folder, "folder/a", "in a lost tree");
      const noTree = f.commit(folder);
      f.git(folder, "reset", "-q", "--hard", base);
      await f.file(folder, "b", "a lost file");
      const noFile = f.commit(folder);
      const lostTree = f.git(folder, "rev-parse", `${noTree}:folder`);
      const lostFile = f.git(folder, "rev-parse", `${noFile}:b`);
      f.git(folder, "reset", "-q", "--hard", base);
      for (const [name, commit] of Object.entries({ own, "own-too": own, child, noTree, noFile, sound }))
        f.git(folder, "branch", name, commit);
      f.git(folder, "tag", "-a", "-m", "tag", "tagged", tagged);
      const tag = f.git(folder, "rev-parse", "refs/tags/tagged");
      await f.file(folder, "file", "stashed");
      f.git(folder, "stash", "-q");
      const stash = f.git(folder, "rev-parse", "refs/stash");
      for (const id of [own, tag, parent, lostTree, lostFile, stash]) await damageObject(id, damage);

      const { kept, failed, left } = await fetch();

      expect(kept.map(({ name }) => name)).toEqual(["refs/heads/sound"]);
      expect(left).toBe(0);
      const lost = (id: string) =>
        expect.stringMatching(`^The workspace has lost part of it: .*${id.slice(2)}`);
      expect(failed.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
        { name: "refs/heads/child", commit: child, reason: lost(parent) },
        { name: "refs/heads/noFile", commit: noFile, reason: lost(lostFile) },
        { name: "refs/heads/noTree", commit: noTree, reason: lost(lostTree) },
        { name: "refs/heads/own", commit: own, reason: lost(own) },
        { name: "refs/heads/own-too", commit: own, reason: lost(own) },
        { name: "refs/tags/tagged", commit: tag, reason: lost(tag) },
        { name: "stash@{0}", commit: stash, reason: lost(stash) },
      ]);
    }),
  );

  test.each(damages)("does not take a commit whose object in the project is %s for a kept one", (damage) =>
    withWorkspace(async ({ f, project, folder, tips, damageObject, fetch }) => {
      const [tip = ""] = tips(1);
      f.git(folder, "branch", "other", tip);
      f.git(project, "fetch", "-q", folder, "other");
      await damageObject(tip, damage, project);

      const { kept, failed, left } = await fetch();

      expect({ kept, failed, left }).toEqual({
        kept: [],
        failed: [
          {
            name: "refs/heads/other",
            commit: tip,
            reason: expect.stringMatching(`^The project has lost part of it: .*${tip}`),
          },
        ],
        left: 0,
      });
    }),
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names the file when it may not read an object",
    () =>
      withWorkspace(async ({ f, folder, tips, objectPath, fetch }) => {
        const [tip = ""] = tips(1);
        f.git(folder, "branch", "other", tip);
        await chmod(objectPath(tip), 0);
        await expect(fetch()).rejects.toMatchObject({
          reason: "git-failed",
          message: expect.stringContaining(`${objectPath(tip)}: Permission denied`),
        });
      }),
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not take a stash list it may not read for an empty one",
    () =>
      withWorkspace(async ({ f, folder, fetch }) => {
        await f.file(folder, "file", "stashed");
        f.git(folder, "stash", "-q");
        const log = join(folder, ".git", "logs", "refs", "stash");
        await chmod(log, 0);
        await expect(fetch()).rejects.toMatchObject({ message: expect.stringContaining(log) });
      }),
  );

  test.each(layouts)("gives every stash its own number when some are lost with %s refs", (layout) =>
    withWorkspace(
      async ({ f, folder, loseObject, fetch }) => {
        for (const content of ["1", "2", "3", "4"]) {
          await f.file(folder, "file", content);
          f.git(folder, "stash", "-q");
        }
        const [first, second, third, fourth] = f
          .git(folder, "rev-list", "--walk-reflogs", "refs/stash")
          .split("\n") as [string, string, string, string];
        await loseObject(first);
        await loseObject(third, "");

        const { kept, failed, left } = await fetch();

        expect(kept.map(({ name, commit }) => [name, commit])).toEqual([
          ["stash@{1}", second],
          ["stash@{3}", fourth],
        ]);
        expect(failed.map(({ name, commit }) => [name, commit])).toEqual([
          ["stash@{0}", first],
          ["stash@{2}", third],
        ]);
        expect(left).toBe(0);
      },
      { layout },
    ),
  );

  test("names the project when it is the one that lost a commit", () =>
    withWorkspace(async ({ f, project, folder, tips, fetch }) => {
      const [tip = ""] = tips(1);
      f.git(folder, "branch", "other", tip);
      const { runner } = f.host;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) =>
            runner
              .run(request)
              .pipe(
                Effect.tap(() =>
                  request.args.includes("update-ref") && String(request.stdin).includes(`${ref}.${tip}`)
                    ? Effect.promise(() =>
                        rm(join(project, ".git", "objects", "pack"), { recursive: true, force: true }),
                      )
                    : Effect.void,
                ),
              ),
        },
      };
      expect((await fetch(host)).failed).toEqual([
        {
          name: "refs/heads/other",
          commit: tip,
          reason: expect.stringMatching(/^The project has lost part of it/u),
        },
      ]);
    }));

  test("says that a broken branch is the project's", () =>
    withWorkspace(async ({ f, project, folder, tips, fetch }) => {
      await fetch();
      f.git(folder, "branch", "other", tips(1)[0] ?? "");
      await writeFile(join(project, ".git", "refs", "heads", "broken"), `${"1".repeat(40)}\n`);
      await expect(fetch()).rejects.toMatchObject({
        side: "project",
        message: expect.stringMatching(/^In the project's repository: .*refs\/heads\/broken/u),
      });
    }));

  test("lists a rejected commit under all its names, and brings the rest once HEAD is elsewhere", () =>
    withWorkspace(async ({ f, folder, base, tips, rejected, fetch, refs }) => {
      const [tip = ""] = tips(1);
      const bad = await rejected("bad", base);
      f.git(folder, "tag", "bad-tag", bad);
      f.git(folder, "branch", "other", tip);
      f.git(folder, "switch", "-q", "bad");
      await expect(fetch()).rejects.toMatchObject({
        reason: "invalid-bundle",
        message: expect.stringMatching(`^Git rejects it: .*${bad}.*Email`),
      });
      expect(refs()).toEqual([""]);

      f.git(folder, "switch", "-q", "fix-cart");
      const { headCommit, kept, failed, left } = await fetch();

      expect({ headCommit, left }).toEqual({ headCommit: base, left: 0 });
      expect(kept.map(({ name }) => name)).toEqual(["refs/heads/other"]);
      expect(failed.map(({ name, commit }) => [name, commit])).toEqual([
        ["refs/heads/bad", bad],
        ["refs/tags/bad-tag", bad],
      ]);
    }));

  test("follows HEAD when a tag has that name", () =>
    withWorkspace(async ({ f, folder, base, work, fetch }) => {
      const head = await work("mine");
      f.git(folder, "update-ref", "refs/tags/HEAD", base);
      expect(await fetch()).toMatchObject({ headCommit: head });
    }));

  test.each(["shallow", "orphaned base"])(
    "sends the whole history to a project that has lost part of it: %s",
    (kind) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        const commits: string[] = [];
        for (const content of ["one", "two", "three"]) {
          await f.file(source, "file", content);
          commits.push(f.commit(source));
        }
        const [, parent = "", base = ""] = commits;
        f.git(source, "tag", "old", parent);
        const folder = join(f.root, "workspace");
        f.git(f.root, "clone", "-q", "--no-local", source, folder);
        f.git(folder, "tag", "-d", "old");
        const project = join(f.root, "project");
        if (kind === "shallow") {
          f.git(f.root, "init", "-q", "--initial-branch=main", project);
          await f.file(project, "other", "unrelated");
          f.commit(project);
          f.git(project, "fetch", "-q", "--depth=1", source, "main:refs/heads/shallow");
          // A later depth moves the boundary and leaves this commit behind it.
          f.git(project, "update-ref", "-d", "refs/heads/shallow");
          await rm(join(project, ".git", "shallow"));
          await f.file(source, "file", "four");
          f.commit(source);
          f.git(project, "fetch", "-q", "--depth=1", source, "main:refs/heads/shallow");
        } else {
          f.git(f.root, "init", "-q", "--initial-branch=main", project);
          await f.file(project, "other", "unrelated");
          f.commit(project);
          f.git(project, "fetch", "-q", "--depth=1", source, "main");
          await rm(join(project, ".git", "shallow"));
        }
        expect(f.git(project, "cat-file", "-t", base)).toBe("commit");
        expect(() => f.git(project, "cat-file", "-e", parent)).toThrow();
        await f.file(folder, "file", "mine");
        f.git(
          folder,
          "branch",
          "other",
          f.git(folder, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "t"),
        );
        const head = f.commit(folder);
        const input = {
          host: f.host,
          workspace: await Effect.runPromise(pinGitWorktree(f.host, folder)),
          project: await Effect.runPromise(pinGitWorktree(f.host, project)),
          ref,
          base,
        };

        const fetched = await Effect.runPromise(fetchWorkspaceCommits(input));

        expect(fetched).toMatchObject({ headCommit: head, kept: [{ name: "refs/heads/other" }], failed: [] });
        expect(f.git(project, "rev-list", ref).split("\n")).toEqual([head, ...commits.toReversed()]);
      }),
  );

  test("brings commits to a partial project that lacks files of the base", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base");
      await f.file(source, "same", "promised");
      const base = f.commit(source);
      f.git(source, "config", "uploadpack.allowFilter", "true");
      const folder = join(f.root, "workspace");
      const project = join(f.root, "project");
      const url = pathToFileURL(source).href;
      f.git(f.root, "clone", "-q", "--no-local", source, folder);
      f.git(f.root, "clone", "-q", "--filter=blob:none", "--no-checkout", url, project);
      await f.file(folder, "file", "mine");
      f.commit(folder);
      const fetch = async () =>
        Effect.runPromise(
          fetchWorkspaceCommits({
            host: f.host,
            workspace: await Effect.runPromise(pinGitWorktree(f.host, folder)),
            project: await Effect.runPromise(pinGitWorktree(f.host, project)),
            ref,
            base,
          }),
        );
      expect(await fetch()).toMatchObject({ commits: 1, kept: [], failed: [], left: 0 });
      expect(f.git(project, "show", `${ref}:file`)).toBe("mine");

      for (const name of ["tagged", "branched", "newer"]) {
        await f.file(folder, "file", name);
        f.commit(folder);
        if (name === "tagged") f.git(folder, "tag", "-a", "-m", "tag", name);
        if (name === "branched") f.git(folder, "branch", name);
        if (name !== "newer") f.git(folder, "reset", "-q", "--hard", "HEAD~1");
      }
      const head = f.git(folder, "rev-parse", "HEAD");

      expect(await fetch()).toMatchObject({
        headCommit: head,
        commits: 1,
        kept: [{ name: "refs/heads/branched" }, { name: "refs/tags/tagged" }],
        failed: [],
        left: 0,
      });
      expect(f.git(project, "show", `${ref}:file`)).toBe("newer");
      expect(await fetch()).toMatchObject({ commits: 0, kept: [], failed: [], left: 0 });
    }));

  test("sends history that several branches share only once", () =>
    withWorkspace(async ({ f, project, folder, base, fetch }) => {
      await f.file(folder, "large", crypto.getRandomValues(new Uint8Array(4096)));
      const shared = f.commit(folder);
      f.git(folder, "reset", "-q", "--hard", base);
      for (const name of ["a", "b", "c"])
        f.git(
          folder,
          "branch",
          name,
          f.git(folder, "commit-tree", `${shared}^{tree}`, "-p", shared, "-m", name),
        );

      expect(await fetch()).toMatchObject({ kept: [{}, {}, {}] });

      // One tree, one file and one commit that are shared, and the three commits on top.
      expect(f.git(project, "count-objects", "-v")).toContain("in-pack: 6\n");
    }));

  test(
    "brings 64 separate tips in one run and the rest in the next",
    () =>
      withWorkspace(async ({ f, project, folder, base, tips, rejected, fetch, refs }) => {
        await rejected("rejected", base);
        const commits = tips(66);
        for (const [at, commit] of commits.entries()) f.git(folder, "update-ref", `refs/tags/t${at}`, commit);

        const runs = [await fetch(), await fetch(), await fetch()];

        expect(runs.map(({ kept, failed, left }) => [kept.length, failed.length, left])).toEqual([
          [64, 1, 2],
          [2, 1, 0],
          [0, 1, 0],
        ]);
        expect(refs()).toHaveLength(67);
        expect(f.git(project, "fsck", "--full", "--no-dangling")).toBe("");
      }),
    180_000,
  );

  test("says why a workspace has no commits to give", () =>
    withWorkspace(
      async ({ f, project, folder, base, work, tips, loseObject, fetch }) => {
        const problem = async () =>
          Effect.runPromise(
            workspaceHistoryProblem(
              f.host,
              await Effect.runPromise(pinGitWorktree(f.host, folder)),
              "fix-cart",
            ),
          );
        expect(await fetch()).toMatchObject({ headCommit: base });
        f.git(folder, "branch", "other", tips(1)[0] ?? "");
        await expect(fetch()).rejects.toMatchObject({ reason: "incomplete-history" });
        f.git(folder, "branch", "-D", "other");
        const head = await work("mine");
        f.git(folder, "remote", "add", "a.b", "file:///nowhere");
        f.git(folder, "config", "remote.$(id).url", "file:///nowhere");

        await expect(fetch()).rejects.toMatchObject({ reason: "incomplete-history" });
        expect(await problem()).toEqual({ kind: "shallow", remote: "origin" });
        f.git(folder, "remote", "rename", "origin", "z");
        expect(await problem()).toEqual({ kind: "shallow", remote: "z" });
        f.git(folder, "remote", "remove", "a.b");
        f.git(folder, "remote", "remove", "z");
        expect(await problem()).toEqual({ kind: "shallow", remote: undefined });
        f.git(folder, "remote", "add", "origin", pathToFileURL(project).href);
        f.git(folder, "fetch", "-q", "--unshallow");
        expect(await fetch()).toMatchObject({ headCommit: head, commits: 1 });
        f.git(folder, "switch", "-q", "--orphan", "scratch");
        await expect(fetch()).rejects.toMatchObject({ reason: "commit-missing" });
        const unborn = await problem();
        f.git(folder, "symbolic-ref", "HEAD", "refs/heads/fix-cart");
        await loseObject(head, "");
        await expect(fetch()).rejects.toMatchObject({ reason: "commit-missing" });
        expect(await problem()).toEqual({ kind: "unreadable" });
        expect(unborn).toEqual({
          kind: "unborn",
          branch: "scratch",
          hasOwnBranch: true,
        });
      },
      { depth: 1 },
    ));
});
