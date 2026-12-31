import { expect } from "bun:test";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Stream } from "effect";
import { type InertGitHost, makeInertGitHost } from "../src/inert-git.ts";
import { hostGitRunner } from "./support.ts";

const shellWord = (path: string) => `'${path.split(sep).join("/").replaceAll("'", "'\\''")}'`;

/** The same host, counting the Git processes it starts. */
export const countingHost = (host: InertGitHost) => {
  let processes = 0;
  const allocationLimits: string[] = [];
  const { runner } = host;
  const counted: InertGitHost = {
    ...host,
    runner: {
      ...runner,
      run: (request) =>
        Effect.suspend(() => {
          processes++;
          const limit = request.env?.GIT_ALLOC_LIMIT;
          if (limit !== undefined) allocationLimits.push(limit);
          return runner.run(request);
        }),
      streamWithExit: (request) =>
        Stream.suspend(() => {
          processes++;
          return runner.streamWithExit(request);
        }),
    },
  };
  return { host: counted, processes: () => processes, allocationLimits };
};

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
  const git = (cwd: string, ...args: readonly string[]) => gitWith("", cwd, ...args);
  const gitWith = (stdin: string, cwd: string, ...args: readonly string[]) => {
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
      { cwd, env: environment, stdin: Buffer.from(stdin) },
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
    await mkdir(hooks, { recursive: true });
    const writeHook = (name: string, content: string) =>
      writeFile(join(hooks, name), content, { mode: 0o755 });
    const script = join(hooks, "marker");
    await writeHook("marker", `#!/bin/sh\nprintf '%s\\n' invoked >> ${shellWord(marker)}\nexit 1\n`);
    for (const hook of [
      "post-checkout",
      "post-index-change",
      "pre-commit",
      "reference-transaction",
      "pre-auto-gc",
      "post-rewrite",
    ])
      await writeHook(hook, `#!/bin/sh\nsh ${shellWord(script)}\n`);
    const command = `sh ${shellWord(script)}`;
    const configured = join(hooks, "configured-marker");
    await writeHook("configured-marker", `#!/bin/sh\nprintf '%s\\n' invoked >> ${shellWord(marker)}\n`);
    const entries: readonly (readonly [string, string])[] = [
      ...(
        [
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
        ] as const
      ).map((key): readonly [string, string] => [
        key,
        key === "core.fsmonitor" ? script.split(sep).join("/") : command,
      ]),
      ["core.hooksPath", hooks.split(sep).join("/")],
      ["hook.fixture-marker.event", "reference-transaction"],
      ["hook.fixture-marker.command", `sh ${shellWord(configured)}`],
    ];
    const quote = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const configText = entries
      .map(([key, value]) => {
        const parts = key.split(".");
        const section = parts[0] ?? "";
        const name = parts.at(-1) ?? "";
        const subsection = parts.slice(1, -1).join(".");
        const header = subsection === "" ? `[${section}]` : `[${section} "${subsection}"]`;
        return `${header}\n\t${name} = ${quote(value)}`;
      })
      .join("\n");
    const dotgit = join(repo, ".git");
    const info = await lstat(dotgit);
    let gitDir = dotgit;
    if (!info.isDirectory()) {
      const [, target] = /^gitdir: ([^\r\n]+)/u.exec(await readFile(dotgit, "utf8")) ?? [];
      if (target === undefined) throw new Error("Fixture checkout has no Git directory.");
      gitDir = resolve(repo, target);
    }
    await writeFile(join(gitDir, "config"), `\n${configText}\n`, { flag: "a" });
    return async () => {
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    };
  };
  return { root, home, xdg, stage, host, git, gitWith, init, file, commit, hostile };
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
