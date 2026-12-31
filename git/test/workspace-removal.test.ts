import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { leavesLfsContent, linkedWorktrees, reflogOnlyCommits } from "@lando/git/workspace-removal";
import {
  createWorkspaceRepository,
  hiddenWorkspaceFolders,
  locateWorkspaceRepository,
  restoreWorkspaceRepository,
} from "@lando/git/workspace-repository";
import { inspectGitWorktree } from "@lando/git/worktree-inspection";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { Effect } from "effect";
import { hiddenFolderPath } from "../src/placement.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

const token = "ws_7d1b2e60";
type Fixture = Parameters<Parameters<typeof withGitFixture>[0]>[0];

const withWorkspace = (
  use: (w: { readonly root: string; readonly pin: GitWorktreePin; readonly f: Fixture }) => Promise<void>,
) =>
  withGitFixture(async (f) => {
    const source = await f.init("source");
    await f.file(source, "file", "base\n");
    const commit = f.commit(source);
    await mkdir(join(f.root, "spaces"));
    const pin = await Effect.runPromise(
      Effect.flatMap(pinGitWorktree(f.host, source), (pinned) =>
        createWorkspaceRepository({
          host: f.host,
          source: pinned,
          path: join(f.root, "spaces", "fix-cart"),
          branch: "fix-cart",
          commit,
          token,
        }),
      ),
    );
    await use({ root: pin.root, pin, f });
  });

const removalName = (root: string) => hiddenFolderPath(root, JSON.stringify(["removal", token]));

describe.skipIf(Bun.which("git") === null)("what a workspace removal looks at", () => {
  test.each(["pinned", "without a pin"] as const)("finds the workspace %s, or says what is there", (mode) =>
    withWorkspace(async ({ root, pin, f }) => {
      const workspace = { path: root, token, ...(mode === "pinned" ? { pin } : {}) };
      const locate = () => Effect.runPromise(locateWorkspaceRepository(f.host, workspace));
      expect(await locate()).toEqual({ state: "created", pin });

      const record = join(root, ".git", "lando-workspace");
      await writeFile(record, "another\n");
      expect(await locate()).toEqual({ state: mode === "pinned" ? "replaced" : "foreign" });

      await rename(root, `${root}.kept`);
      expect(await locate()).toEqual({ state: "absent" });

      await mkdir(join(root, ".git"), { recursive: true });
      expect(await locate()).toEqual({ state: "foreign" });
      if (mode === "without a pin") return;
      await writeFile(record, `${token}\n`);
      expect(await locate()).toEqual({ state: "replaced" });
    }),
  );

  test.each(["pinned", "without a pin"] as const)(
    "puts back a folder that a killed removal left at its hidden name (%s)",
    (mode) =>
      withWorkspace(async ({ root, pin }) => {
        const workspace = { path: root, token, ...(mode === "pinned" ? { pin } : {}) };
        const hidden = () => Effect.runPromise(hiddenWorkspaceFolders(workspace));
        await Effect.runPromise(restoreWorkspaceRepository(workspace));
        expect(await readdir(dirname(root))).toEqual([basename(root)]);
        expect(await hidden()).toEqual({ removal: false, disposable: false });

        await rename(root, removalName(root));
        expect(await hidden()).toEqual({ removal: true, disposable: false });
        await Effect.runPromise(restoreWorkspaceRepository(workspace));
        expect(await readdir(dirname(root))).toEqual([basename(root)]);
      }),
  );

  test("never puts back a hidden folder that is not the workspace, or over another folder", () =>
    withWorkspace(async ({ root, pin }) => {
      const restore = (workspace: { readonly pin?: GitWorktreePin }) =>
        Effect.runPromise(Effect.flip(restoreWorkspaceRepository({ path: root, token, ...workspace })));
      await rename(root, removalName(root));
      await mkdir(root);
      expect(await restore({ pin })).toMatchObject({ reason: "path-conflict", paths: [removalName(root)] });
      await rm(root, { recursive: true });
      await rm(removalName(root), { recursive: true });
      await mkdir(removalName(root));
      for (const workspace of [{ pin }, {}])
        expect(await restore(workspace)).toMatchObject({ reason: "path-conflict" });
      expect(await readdir(dirname(root))).toEqual([basename(removalName(root))]);
    }));

  test("lists linked worktrees, with the folder only while it exists on this host", () =>
    withWorkspace(async ({ root, pin, f }) => {
      const list = () => Effect.runPromise(linkedWorktrees(pin));
      expect(await list()).toEqual([]);
      const linked = join(f.root, "linked");
      f.git(root, "worktree", "add", "-q", "--detach", linked);
      f.git(root, "worktree", "lock", linked);
      // Git writes forward slashes on Windows too.
      const path = linked.split(sep).join("/");
      expect(await list()).toEqual([{ name: "linked", locked: true, path, present: true }]);
      await rm(linked, { recursive: true });
      expect(await list()).toEqual([{ name: "linked", locked: true, path, present: false }]);
    }));

  test("lists commits that only the reflog names", () =>
    withWorkspace(async ({ root, pin, f }) => {
      const read = async () => (await Effect.runPromise(reflogOnlyCommits(f.host, pin))).toSorted();
      expect(await read()).toEqual([]);
      const lost: string[] = [];
      for (const content of ["one\n", "two\n"]) {
        await f.file(root, "file", content);
        lost.push(f.commit(root));
      }
      f.git(root, "reset", "-q", "--hard", "HEAD~2");
      expect(await read()).toEqual(lost.toSorted());
      f.git(root, "branch", "keep", "HEAD@{1}");
      expect(await read()).toEqual([]);
    }));

  test("notices Git LFS content that the project lacks, once the workspace has commits of its own", () =>
    withWorkspace(async ({ root, pin, f }) => {
      const project = await Effect.runPromise(pinGitWorktree(f.host, join(f.root, "source")));
      const base = f.git(root, "rev-parse", "HEAD");
      const leaves = () =>
        Effect.runPromise(leavesLfsContent(f.host, { workspace: pin, project, base: base.trim() }));
      const store = async (folder: string, name: string) => {
        const place = join(folder, ".git", "lfs", "objects", name.slice(0, 2), name.slice(2, 4));
        await mkdir(place, { recursive: true });
        await writeFile(join(place, name), "content");
      };
      const [downloaded, made] = ["ab".repeat(32), "cd".repeat(32)];
      await store(root, downloaded);
      // Only downloaded for the commit it was created from.
      expect(await leaves()).toBe(false);
      await store(join(f.root, "source"), downloaded);
      await f.file(root, "file", "pointer\n");
      f.commit(root);
      expect(await leaves()).toBe(false);
      await store(root, made);
      expect(await leaves()).toBe(true);
      // The commits are home, the content is not.
      f.git(join(f.root, "source"), "fetch", "-q", root, "HEAD:refs/heads/home");
      expect(await leaves()).toBe(true);
      await store(join(f.root, "source"), made);
      expect(await leaves()).toBe(false);
    }));

  test("says which changed files an index flag or a filter hides, and names an unfinished am", () =>
    withWorkspace(async ({ root, pin, f }) => {
      const inspect = () => Effect.runPromise(inspectGitWorktree(f.host, pin));
      for (const name of ["skipped", "assumed", "same", "secret.env"]) await f.file(root, name, "stored\n");
      await f.file(root, ".gitattributes", "*.env filter=vault\n");
      f.commit(root);
      f.git(root, "config", "filter.vault.clean", "cat");
      f.git(root, "update-index", "--skip-worktree", "skipped", "same");
      f.git(root, "update-index", "--assume-unchanged", "assumed");
      for (const name of ["skipped", "assumed", "secret.env"]) await f.file(root, name, "edited\n");

      expect(await inspect()).toMatchObject({
        changed: ["assumed", "secret.env", "skipped"],
        flagged: ["assumed", "skipped"],
        blockedFilters: [{ path: "secret.env", filter: "vault" }],
      });

      await mkdir(join(root, ".git", "rebase-apply"));
      await writeFile(join(root, ".git", "rebase-apply", "applying"), "");
      expect(await inspect()).toMatchObject({ operation: "am" });
    }));
});
