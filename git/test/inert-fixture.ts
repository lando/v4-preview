import { expect } from "bun:test";
import { access, chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makeInertGitHost } from "../src/inert-git.ts";
import { hostGitRunner } from "./support.ts";

const shellWord = (path: string) => `'${path.split(sep).join("/").replaceAll("'", "'\\''")}'`;

const fixture = async (root: string) => {
  const home = join(root, "home");
  const stage = join(root, "stage");
  const xdg = join(home, "xdg");
  await mkdir(join(xdg, "git"), { recursive: true });
  const environment = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
  } as const;
  const host = await Effect.runPromise(
    Effect.flatMap(PrivateFileAccessService, (privateFileAccess) =>
      makeInertGitHost({ runner: hostGitRunner(), environment, stagingDirectory: stage, privateFileAccess }),
    ).pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  const git = (cwd: string, ...args: readonly string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd, env: environment },
    );
    if (!result.success) throw new Error(`fixture git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trimEnd();
  };
  const init = async (name: string, format = "sha1") => {
    const repo = join(root, name);
    await mkdir(repo);
    git(repo, "init", "-q", "--initial-branch=main", `--object-format=${format}`);
    return repo;
  };
  const file = async (repo: string, name: string, content: string | Uint8Array) => {
    const path = join(repo, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  };
  const commit = (repo: string, subject = "fixture") => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", subject);
    return git(repo, "rev-parse", "HEAD");
  };
  const hostile = async (repo: string) => {
    const marker = join(root, `marker-${crypto.randomUUID()}`);
    const hooks = join(root, `hooks-${crypto.randomUUID()}`);
    const script = await file(
      hooks,
      "marker",
      `#!/bin/sh\nprintf '%s\\n' invoked >> ${shellWord(marker)}\nexit 1\n`,
    );
    await chmod(script, 0o755);
    for (const hook of [
      "post-checkout",
      "post-index-change",
      "pre-commit",
      "reference-transaction",
      "pre-auto-gc",
      "post-rewrite",
    ]) {
      const target = await file(hooks, hook, `#!/bin/sh\nsh ${shellWord(script)}\n`);
      await chmod(target, 0o755);
    }
    const command = `sh ${shellWord(script)}`;
    for (const key of [
      "core.fsmonitor",
      "core.gitProxy",
      "core.sshCommand",
      "core.alternateRefsCommand",
      "core.editor",
      "core.pager",
      "filter.marker.clean",
      "filter.marker.smudge",
      "filter.marker.process",
      "diff.external",
      "diff.marker.command",
      "diff.marker.textconv",
      "merge.marker.driver",
      "credential.helper",
      "gpg.program",
      "gpg.ssh.program",
      "remote.origin.uploadpack",
      "remote.origin.receivepack",
      "sequence.editor",
      "interactive.diffFilter",
    ])
      git(repo, "config", key, key === "core.fsmonitor" ? script.split(sep).join("/") : command);
    git(repo, "config", "core.hooksPath", hooks.split(sep).join("/"));
    const configured = await file(
      hooks,
      "configured-marker",
      `#!/bin/sh\nprintf '%s\\n' invoked >> ${shellWord(marker)}\n`,
    );
    git(repo, "config", "hook.fixture-marker.event", "reference-transaction");
    git(repo, "config", "hook.fixture-marker.command", `sh ${shellWord(configured)}`);
    return async () => {
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    };
  };
  return { root, home, xdg, stage, host, git, init, file, commit, hostile };
};

export const withGitFixture = async (
  test: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) => {
  const temp = await mkdtemp(join(tmpdir(), "lando-inert-git-"));
  try {
    const context = await fixture(await realpath(temp));
    await test(context);
    expect(await readdir(context.stage)).toEqual([]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};
