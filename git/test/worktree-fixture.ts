import { test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { type InertGitHost, makeInertGitHost } from "../src/inert-git.ts";
import { hostGitRunner } from "./support.ts";

type Fixture = {
  readonly parent: string;
  readonly root: string;
  readonly head: string;
  readonly host: InertGitHost;
  readonly git: (cwd: string, ...args: readonly string[]) => Promise<string>;
  readonly gitResult: (
    cwd: string,
    ...args: readonly string[]
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, ProcessRunner>,
    wrap?: (runner: ProcessRunner["Service"]) => ProcessRunner["Service"],
  ) => Promise<A>;
};

export const worktreeFixture = (
  name: string,
  body: (fixture: Fixture) => Promise<void>,
  platforms?: readonly NodeJS.Platform[],
  options?: { readonly linkedStage?: boolean },
) =>
  test.skipIf(
    Bun.which("git") === null || (platforms !== undefined && !platforms.includes(process.platform)),
  )(name, async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-")));
    try {
      const root = join(parent, "repo");
      const home = join(parent, "home");
      await mkdir(root);
      await mkdir(home);
      const host = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1" as const,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
      };
      const shell = hostGitRunner(host);
      const gitResult = (cwd: string, ...args: readonly string[]) =>
        Effect.runPromise(shell.run({ cmd: "git", cwd, args }));
      const git = async (cwd: string, ...args: readonly string[]) => {
        const result = await gitResult(cwd, ...args);
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      await git(root, "init", "--quiet", "--initial-branch=trunk", "--template=");
      await git(root, "config", "user.name", "Fixture");
      await git(root, "config", "user.email", "fixture@example.test");
      await writeFile(join(root, "tracked.txt"), "original\n");
      await git(root, "add", ".");
      await git(root, "commit", "--quiet", "-m", "Initial commit");
      const head = await git(root, "rev-parse", "HEAD");
      const runner = hostGitRunner({
        ...host,
        GIT_DIR: join(parent, "missing.git"),
        GIT_WORK_TREE: parent,
        GIT_INDEX_FILE: join(parent, "index"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.worktree",
        GIT_CONFIG_VALUE_0: parent,
      });
      const active = { current: runner };
      const facade: ProcessRunner["Service"] = {
        run: (request) => active.current.run(request),
        stream: (request) => active.current.stream(request),
        streamWithExit: (request) => active.current.streamWithExit(request),
      };
      let stagingDirectory = join(parent, "stage");
      if (options?.linkedStage === true) {
        const linked = join(parent, "linked-stage");
        await mkdir(join(parent, "linked-stage-target"));
        await symlink(join(parent, "linked-stage-target"), linked, "dir");
        stagingDirectory = join(linked, "stage");
      }
      const inertHost = await Effect.runPromise(
        Effect.flatMap(PrivateFileAccessService, (privateFileAccess) =>
          makeInertGitHost({
            runner: facade,
            environment: host,
            stagingDirectory,
            privateFileAccess,
          }),
        ).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      const run: Fixture["run"] = async (effect, wrap) => {
        const previous = active.current;
        active.current = wrap?.(runner) ?? runner;
        try {
          return await Effect.runPromise(effect.pipe(Effect.provideService(ProcessRunner, active.current)));
        } finally {
          active.current = previous;
        }
      };
      await body({ parent, root, head, host: inertHost, git, gitResult, run });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

export const hiddenFoldersIn = async (directory: string) =>
  (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(".lando-"))
    .map((entry) => join(directory, entry.name))
    .sort();

export const onlyHiddenFolder = async (directory: string, fixtureParent: string) => {
  const found = await hiddenFoldersIn(directory);
  if (found.length !== 1)
    throw new Error(`Expected one hidden folder in ${directory}, found ${found.length}: ${found.join(", ")}`);
  const folder = found[0] as string;
  const base = resolve(fixtureParent);
  if (!isAbsolute(folder) || (folder !== base && !folder.startsWith(`${base}${sep}`)))
    throw new Error(`Hidden folder ${folder} is not inside the fixture folder ${base}`);
  return folder;
};
