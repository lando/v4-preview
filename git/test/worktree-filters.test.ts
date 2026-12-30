import { expect } from "bun:test";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProcessExecError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { gitAddWorktree } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

fixture(
  "only the selected revision's effective checkout filters count",
  async ({ parent, root, git, run, host }) => {
    await writeFile(join(root, ".gitattributes"), "*.txt filter=lfs\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select LFS");
    const fromRef = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, ".gitattributes"), "*.txt filter=lfs\ntracked.txt filter=upload\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Only filter on check-in");
    await git(root, "config", "--global", "filter.lfs.process", "unused-lfs");
    await git(root, "config", "--global", "filter.upload.smudge", "unused-smudge");
    await git(root, "config", "filter.upload.smudge", "");
    await git(root, "config", "filter.upload.clean", "unused-clean");

    const plain = await run(gitAddWorktree(host, { root, path: join(parent, "plain"), branch: "plain" }));
    expect(plain.checkoutFilters).toBeUndefined();
    const lfs = await run(gitAddWorktree(host, { root, path: join(parent, "lfs"), branch: "lfs", fromRef }));
    expect(lfs.checkoutFilters).toBe("matched");
  },
);

fixture(
  "a symlink alone does not count, but a filtered file with tabs and newlines does",
  async ({ parent, root, git, run, host }) => {
    await symlink("tracked.txt", join(root, "link.bin"));
    await writeFile(join(root, ".gitattributes"), "*.bin filter=store.large\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "Only a symlink");
    const fromRef = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "data\twith\nbreaks.bin"), "pointer\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "Include a regular file");
    await git(root, "config", "filter.store.large.smudge", "unused\ncommand");

    const link = await run(
      gitAddWorktree(host, { root, path: join(parent, "link"), branch: "link", fromRef }),
    );
    expect(link.checkoutFilters).toBeUndefined();
    const data = await run(gitAddWorktree(host, { root, path: join(parent, "data"), branch: "data" }));
    expect(data.checkoutFilters).toBe("matched");
  },
  ["linux", "darwin"],
);

fixture(
  "an unavailable filter probe reports uncertainty without undoing checkout",
  async ({ parent, root, git, run, host }) => {
    await git(root, "config", "filter.lfs.process", "unused-lfs");
    const path = join(parent, "next");
    const target = await run(gitAddWorktree(host, { root, path, branch: "next" }), (runner) => ({
      ...runner,
      run: (request) =>
        request.args.includes("ls-files") && !request.args.includes("--deleted")
          ? Effect.fail(
              new ProcessExecError({ cmd: "git", message: "capture limit", remediation: "fixture" }),
            )
          : runner.run(request),
    }));
    expect(target.checkoutFilters).toBe("unverified");
    expect(await Bun.file(join(path, "tracked.txt")).text()).toBe("original\n");
  },
);
