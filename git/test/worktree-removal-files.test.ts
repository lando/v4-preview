import { expect } from "bun:test";
import { exists, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
    await run(requireRemovableWorktree(host, input));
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
    await expect(run(requireRemovableWorktree(host, current))).rejects.toMatchObject({ reason: "dirty" });
    await expect(run(gitRemoveWorktree(host, current))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(file, "utf8")).toBe("keep me");
    await run(gitRemoveWorktree(host, { ...current, force: true }));
    expect(await Bun.file(file).exists()).toBe(false);
  },
);

for (const kind of ["ignored", "unignored"] as const) {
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
      await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "dirty" });
      const local = await run(readWorktreeLocalForRemoval(path));
      if (local === undefined) throw new Error("Fixture has no regular local override.");
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const proven = { ...input, reviewed, managedLocal: local.proof };
      await run(requireRemovableWorktree(host, proven));
      expect(await readFile(file, "utf8")).toBe("name: generated\n");
      await run(gitRemoveWorktree(host, proven));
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
        if (phase === "removal") await run(requireRemovableWorktree(host, input));

        await writeFile(file, "name: edited\n");

        const operation = phase === "preflight" ? requireRemovableWorktree : gitRemoveWorktree;
        await expect(run(operation(host, input))).rejects.toMatchObject({ reason: "dirty" });
        expect(await readFile(file, "utf8")).toBe("name: edited\n");
      },
    );
  }
}

worktreeFixture(
  "treats a downloaded unedited LFS file as unchanged during removal",
  async ({ parent, root, git, host, run }) => {
    const content = "downloaded content\n";
    const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${Buffer.byteLength(content)}\n`;
    await writeFile(join(root, ".gitattributes"), "asset.bin filter=lfs\n");
    await writeFile(join(root, "asset.bin"), pointer);
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "Store pointer");
    const path = join(parent, "lfs");
    const target = await run(gitAddWorktree(host, { root, path, branch: "lfs" }));
    const marker = join(parent, "filter-ran");
    await git(root, "config", "filter.lfs.clean", `printf ran >> '${marker}'; cat`);
    await git(root, "config", "filter.lfs.smudge", `printf ran >> '${marker}'; cat`);
    await writeFile(join(path, "asset.bin"), content);
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await run(gitRemoveWorktree(host, { root, target, reviewed, force: false }));
    expect(await exists(path)).toBe(false);
    expect(await exists(marker)).toBe(false);
  },
);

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
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(file, "utf8")).toBe("name: modified\n");

    await git(path, "rm", "--cached", "--", ".lando.local.yml");
    await git(path, "commit", "--quiet", "-m", "Make the local override untracked");
    const head = await git(path, "rev-parse", "HEAD");
    await git(root, "merge", "--ff-only", head);
    await writeFile(join(path, "private.txt"), "keep me");
    const reviewed = await run(worktreeIncarnation({ ...target, head }, join(root, ".git")));
    await expect(
      run(gitRemoveWorktree(host, { ...input, target: { ...target, head }, reviewed })),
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
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(join(path, ".lando.local.yml"), "utf8")).toBe("name: user\n");
  },
  ["linux", "darwin"],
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
      run(gitRemoveWorktree(host, { root, target, reviewed, force: false, managedLocal: local.proof })),
    ).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(localFile, "utf8")).toBe("name: generated\n");
  },
);
