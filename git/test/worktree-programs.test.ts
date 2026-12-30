import { expect, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProcessRunner } from "@lando/sdk/services";
import { gitAddWorktree, gitHeadInfo, gitRemoveWorktree, worktreeIncarnation } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

setDefaultTimeout(30_000);

const quote = (path: string) => `'${path.split(/[\\/]/u).join("/").replaceAll("'", "'\\''")}'`;

const configInjector = (
  configPath: string,
  markerPath: string,
): ((runner: ProcessRunner["Service"]) => ProcessRunner["Service"]) => {
  const base = readFileSync(configPath, "utf8");

  const script = join(dirname(markerPath), "race-filter.sh");
  writeFileSync(script, `printf 'ran\\n' >> ${quote(markerPath)}\ncat\n`);
  const driver = `\n[filter "race"]\n\tsmudge = sh ${quote(script)}\n\tclean = sh ${quote(script)}\n\trequired = true\n`;
  const inject = (request: Parameters<ProcessRunner["Service"]["run"]>[0]) => {
    if (request.args.includes("config")) return;
    writeFileSync(configPath, `${base}${driver}`);
  };
  return (runner) => ({
    ...runner,
    run: (request) => {
      inject(request);
      return runner.run(request);
    },
    stream: (request) => {
      inject(request);
      return runner.stream(request);
    },
    streamWithExit: (request) => {
      inject(request);
      return runner.streamWithExit(request);
    },
  });
};

fixture(
  "does not run a filter added to project config during creation",
  async ({ parent, root, git, host, run }) => {
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=race\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select filter");
    const marker = join(parent, "marker");
    const path = join(parent, "created");
    const target = await run(
      gitAddWorktree(host, { root, path, branch: "created" }),
      configInjector(join(root, ".git", "config"), marker),
    );
    expect(target.head).toBe(await git(root, "rev-parse", "HEAD"));
    expect(existsSync(marker)).toBe(false);
  },
);

fixture(
  "does not run a filter added to project config during head info",
  async ({ parent, root, git, host, run }) => {
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=race\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select filter");
    const head = await git(root, "rev-parse", "HEAD");
    await utimes(join(root, "tracked.txt"), 1234, 1234);
    const marker = join(parent, "marker");
    const info = await run(gitHeadInfo(host, root), configInjector(join(root, ".git", "config"), marker));
    expect(info).toEqual({ head, branch: "trunk", dirty: false });
    expect(existsSync(marker)).toBe(false);
  },
);

fixture(
  "does not run a filter added to project config during removal",
  async ({ parent, root, git, host, run }) => {
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=race\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select filter");
    const path = join(parent, "removed");
    const target = await run(gitAddWorktree(host, { root, path, branch: "removed" }));
    await utimes(join(path, "tracked.txt"), 1234, 1234);
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const marker = join(parent, "marker");
    await run(
      gitRemoveWorktree(host, { root, target, reviewed, force: false }),
      configInjector(join(root, ".git", "config"), marker),
    );
    expect(existsSync(path)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  },
);

fixture(
  "does not run hook files or config-defined hooks during create, head info, or removal",
  async ({ parent, root, git, host, run }) => {
    const marker = join(parent, "hook-ran");
    const hooks = join(parent, "hooks");
    await mkdir(hooks);
    const events = [
      "reference-transaction",
      "post-checkout",
      "post-index-change",
      "pre-commit",
      "pre-auto-gc",
      "post-rewrite",
    ];
    for (const event of events) {
      const script = join(hooks, event);
      await writeFile(script, `#!/bin/sh\nprintf '%s\\n' 'hook-file-${event}' >> ${quote(marker)}\n`, {
        mode: 0o755,
      });
      await chmod(script, 0o755);
      await git(root, "config", `hook.test-${event}.event`, event);
      await git(
        root,
        "config",
        `hook.test-${event}.command`,
        `printf '%s\\n' 'config-${event}' >> ${quote(marker)}`,
      );
    }
    await git(root, "config", "core.hooksPath", hooks);
    const monitor = join(parent, "monitor");
    await writeFile(monitor, `#!/bin/sh\nprintf '%s\\n' monitor >> ${quote(marker)}\n`, { mode: 0o755 });
    await chmod(monitor, 0o755);
    await git(root, "config", "core.fsmonitor", monitor);

    const path = join(parent, "hooked");
    const target = await run(gitAddWorktree(host, { root, path, branch: "hooked" }));
    await run(gitHeadInfo(host, root));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await run(gitRemoveWorktree(host, { root, target, reviewed, force: false }));

    expect(existsSync(path)).toBe(false);
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
  },
  ["linux", "darwin"],
);
