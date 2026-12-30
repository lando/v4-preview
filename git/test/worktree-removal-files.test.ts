import { expect } from "bun:test";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import {
  gitAddWorktree,
  gitRemoveWorktree,
  readWorktreeLocalForRemoval,
  requireRemovableWorktree,
  worktreeIncarnation,
} from "../src/worktrees.ts";
import { worktreeFixture } from "./worktree-fixture.ts";

worktreeFixture(
  "refuses ignored user files before teardown and keeps them without force",
  async ({ parent, root, git, run, host }) => {
    const path = join(parent, "preview");
    const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
    const input = { root, target, force: false };
    await run(requireRemovableWorktree(input));
    await writeFile(join(path, ".gitignore"), "private/\n");
    await git(path, "add", ".gitignore");
    await git(path, "commit", "--quiet", "-m", "Ignore local data");
    const head = await git(path, "rev-parse", "HEAD");
    await git(root, "merge", "--ff-only", head);
    const file = join(path, "private", "note.txt");
    await mkdir(join(path, "private"));
    await writeFile(file, "keep me");
    const reviewed = await run(worktreeIncarnation({ ...target, head }, join(root, ".git")));
    const current = { ...input, target: { ...target, head }, reviewed };
    expect(await git(path, "status", "--porcelain")).toBe("");
    await expect(run(requireRemovableWorktree(current))).rejects.toMatchObject({ reason: "dirty" });
    await expect(run(gitRemoveWorktree(current))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(file, "utf8")).toBe("keep me");
    await run(gitRemoveWorktree({ ...current, force: true }));
    expect(await Bun.file(file).exists()).toBe(false);
  },
);

for (const kind of ["ignored", "unignored"] as const) {
  for (const failure of [
    "late-file",
    "status",
    "remove",
    "replacement",
    "changed-head",
    "changed-head-with-replacement",
    "unverified",
  ] as const) {
    const changedHead = failure === "changed-head" || failure === "changed-head-with-replacement";
    const restoreFailed = failure === "changed-head" || failure === "unverified";
    const hasReplacement = failure === "replacement" || failure === "changed-head-with-replacement";
    worktreeFixture(
      `${restoreFailed ? "reports failed recovery" : "preserves local content"} for an ${kind} override (${failure})`,
      async ({ parent, root, git, run, host }) => {
        const path = join(parent, "preview");
        const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
        if (kind === "ignored") {
          const info = join(root, ".git", "info");
          await mkdir(info, { recursive: true });
          await writeFile(join(info, "exclude"), "/.lando.local.yml\n");
        }
        const file = join(path, ".lando.local.yml");
        const content = "\uFEFFname: generated\r\nconfig:\r\n  setting: copied\r\n";
        await writeFile(file, content);
        const local = await run(readWorktreeLocalForRemoval(path));
        if (local === undefined) throw new Error("Fixture has no regular local override.");
        const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
        const input = { root, target, reviewed, force: false, managedLocal: local.proof };
        await run(requireRemovableWorktree(input));

        let checkedStatus = false;
        let attemptedRemoval = false;
        const lateFile = join(path, "late.txt");
        const exit = await run(Effect.exit(gitRemoveWorktree(input)), (runner) => ({
          ...runner,
          run: (request) =>
            Effect.gen(function* () {
              if (request.cwd === path && request.args.includes("status")) {
                if (checkedStatus) {
                  if (failure === "status") return yield* runner.run({ ...request, cwd: parent });
                  if (failure === "late-file") yield* Effect.promise(() => writeFile(lateFile, "keep me"));
                  if (failure === "replacement")
                    yield* Effect.promise(() => writeFile(file, "name: replacement\n"));
                }
                checkedStatus = true;
              }
              if (request.args.includes("remove")) {
                attemptedRemoval = true;
                if (changedHead)
                  yield* Effect.promise(() =>
                    git(path, "commit", "--quiet", "--allow-empty", "-m", "New HEAD"),
                  );
                if (failure === "changed-head-with-replacement")
                  yield* Effect.promise(() => writeFile(file, "name: replacement\n"));
                if (failure === "remove" || changedHead || failure === "unverified")
                  yield* Effect.promise(() => git(root, "worktree", "lock", path));
              }
              if (
                failure === "unverified" &&
                attemptedRemoval &&
                request.cwd === path &&
                request.args.includes("rev-parse")
              )
                return yield* runner.run({ ...request, cwd: parent });
              return yield* runner.run(request);
            }),
        }));
        if (Exit.isSuccess(exit)) throw new Error("Expected Git worktree cleanup to fail.");
        expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
          kind: "typed",
          error: { reason: failure === "late-file" || failure === "replacement" ? "dirty" : "git-failed" },
          additionalErrors: restoreFailed
            ? [{ role: "cleanup", error: { _tag: "AppWorktreeError", reason: "local-restore-failed", path } }]
            : [],
        });
        if (restoreFailed) {
          expect(await Bun.file(file).exists()).toBe(false);
        } else {
          expect(await readFile(file, "utf8")).toBe(hasReplacement ? "name: replacement\n" : content);
        }
        expect(await git(path, "rev-parse", changedHead ? "HEAD^" : "HEAD")).toBe(target.head);
        if (failure === "late-file") expect(await readFile(lateFile, "utf8")).toBe("keep me");
      },
    );
  }

  worktreeFixture(
    `requires fresh ownership proof for an ${kind} local override`,
    async ({ parent, root, run, host }) => {
      const path = join(parent, "preview");
      const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
      if (kind === "ignored") {
        const info = join(root, ".git", "info");
        await mkdir(info, { recursive: true });
        await writeFile(join(info, "exclude"), ".lando.local.yml\n");
      }
      const file = join(path, ".lando.local.yml");
      await writeFile(file, "name: generated\n");
      const input = { root, target, force: false };
      await expect(run(requireRemovableWorktree(input))).rejects.toMatchObject({ reason: "dirty" });
      const local = await run(readWorktreeLocalForRemoval(path));
      if (local === undefined) throw new Error("Fixture has no regular local override.");
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const proven = { ...input, reviewed, managedLocal: local.proof };
      await run(requireRemovableWorktree(proven));
      expect(await readFile(file, "utf8")).toBe("name: generated\n");
      await run(gitRemoveWorktree(proven));
      expect(await Bun.file(file).exists()).toBe(false);
    },
  );

  for (const phase of ["preflight", "removal"] as const) {
    worktreeFixture(
      `refuses ${phase} when an ${kind} override changes after ownership proof`,
      async ({ parent, root, run, host }) => {
        const path = join(parent, "preview");
        const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
        if (kind === "ignored") {
          const info = join(root, ".git", "info");
          await mkdir(info, { recursive: true });
          await writeFile(join(info, "exclude"), ".lando.local.yml\n");
        }
        const file = join(path, ".lando.local.yml");
        await writeFile(file, "name: generated\n");
        const local = await run(readWorktreeLocalForRemoval(path));
        if (local === undefined) throw new Error("Fixture has no regular local override.");
        const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
        const input = { root, target, reviewed, force: false, managedLocal: local.proof };
        if (phase === "removal") await run(requireRemovableWorktree(input));

        await writeFile(file, "name: edited\n");

        const operation = phase === "preflight" ? requireRemovableWorktree : gitRemoveWorktree;
        await expect(run(operation(input))).rejects.toMatchObject({ reason: "dirty" });
        expect(await readFile(file, "utf8")).toBe("name: edited\n");
      },
    );
  }
}

worktreeFixture(
  "proof never exempts a tracked local modification or additional ignored files",
  async ({ parent, root, git, run, host }) => {
    await writeFile(join(root, ".lando.local.yml"), "name: tracked\n");
    await writeFile(join(root, ".gitignore"), "private.txt\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "Track local override");
    const path = join(parent, "preview");
    const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
    const file = join(path, ".lando.local.yml");
    await writeFile(file, "name: modified\n");
    const local = await run(readWorktreeLocalForRemoval(path));
    if (local === undefined) throw new Error("Fixture has no regular local override.");
    const input = { root, target, force: false, managedLocal: local.proof };
    await expect(run(requireRemovableWorktree(input))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(file, "utf8")).toBe("name: modified\n");

    await git(path, "rm", "--cached", "--", ".lando.local.yml");
    await git(path, "commit", "--quiet", "-m", "Make the local override untracked");
    const head = await git(path, "rev-parse", "HEAD");
    await git(root, "merge", "--ff-only", head);
    await writeFile(join(path, "private.txt"), "keep me");
    const reviewed = await run(worktreeIncarnation({ ...target, head }, join(root, ".git")));
    await expect(
      run(gitRemoveWorktree({ ...input, target: { ...target, head }, reviewed })),
    ).rejects.toMatchObject({
      reason: "dirty",
    });
    expect(await readFile(file, "utf8")).toBe("name: modified\n");
    expect(await readFile(join(path, "private.txt"), "utf8")).toBe("keep me");
  },
);

worktreeFixture(
  "refuses to consume managed-local proof for a symlink",
  async ({ parent, root, run, host }) => {
    const path = join(parent, "preview");
    const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
    const file = join(parent, "user.yml");
    const localFile = join(path, ".lando.local.yml");
    await writeFile(file, "name: user\n");
    await writeFile(localFile, "name: user\n");
    const local = await run(readWorktreeLocalForRemoval(path));
    if (local === undefined) throw new Error("Fixture has no regular local override.");
    await rm(localFile);
    await symlink(file, localFile);
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: false, managedLocal: local.proof };
    await expect(run(gitRemoveWorktree(input))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(join(path, ".lando.local.yml"), "utf8")).toBe("name: user\n");
  },
  true,
);

worktreeFixture(
  "refuses to remove a replacement override even when its bytes match the proof",
  async ({ parent, root, run, host }) => {
    const path = join(parent, "preview");
    const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
    const localFile = join(path, ".lando.local.yml");
    await writeFile(localFile, "name: generated\n");
    const local = await run(readWorktreeLocalForRemoval(path));
    if (local === undefined) throw new Error("Fixture has no regular local override.");
    await rename(localFile, join(parent, "original.yml"));
    await writeFile(localFile, local.content);

    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await expect(
      run(gitRemoveWorktree({ root, target, reviewed, force: false, managedLocal: local.proof })),
    ).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(localFile, "utf8")).toBe("name: generated\n");
  },
);
