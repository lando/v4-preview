import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { gitFileStates } from "../src/git-file-states.ts";
import { makeHostGitTransport } from "../src/git-host.ts";
import { gitRepositoryRequest } from "../src/repository-request.ts";
import { hostGitRunner } from "./support.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

describe.skipIf(Bun.which("git") === null)("project configuration with host Git", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lando-git-project-config-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const gitEnv = () => ({
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "empty-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: root,
  });
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv(), stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };

  test("reports file states without looking up a project file monitor", async () => {
    git(root, "init", "-q", "--template=");
    const tracked = join(root, ".lando.yml");
    const untracked = join(root, ".lando.local.yml");
    const ignored = join(root, ".lando.user.yml");
    await Promise.all([
      ...[tracked, untracked, ignored].map((path) => writeFile(path, "name: demo\n")),
      writeFile(join(root, ".gitignore"), ".lando.user.yml\n"),
    ]);
    git(root, "add", ".lando.yml");
    git(root, "config", "core.fsmonitor", ".git/missing-test-monitor");

    const runner = hostGitRunner({ ...gitEnv(), GIT_TRACE2_EVENT: "1" });
    const stderr: string[] = [];
    const observe: typeof runner.run = (request) =>
      runner.run(request).pipe(Effect.tap((result) => Effect.sync(() => void stderr.push(result.stderr))));
    const states = await Effect.runPromise(
      gitFileStates({ ...runner, run: observe })(root, [tracked, untracked, ignored]),
    );

    expect(states).toEqual(
      new Map([
        [tracked, "tracked"],
        [untracked, "untracked"],
        [ignored, "ignored"],
      ]),
    );
    const trace = stderr.join("\n");
    expect(trace).toContain('"event":"cmd_name"');
    expect(trace.includes("missing-test-monitor")).toBe(false);
  });

  test("never fetches a missing object through a transport the project configured", async () => {
    git(root, "init", "-q", "--template=");
    git(root, "config", "extensions.partialClone", "origin");
    git(root, "config", "core.repositoryFormatVersion", "1");
    git(root, "config", "remote.origin.promisor", "true");
    git(root, "config", "remote.origin.url", "ext::missing-test-transport");
    git(root, "config", "protocol.ext.allow", "always");
    const request = gitRepositoryRequest(root, ["cat-file", "-p", "1".repeat(40)], { timeoutMs: 5_000 });
    // Git without lazy-fetch support ignores GIT_NO_LAZY_FETCH, so prove the transport guard without it.
    const { GIT_NO_LAZY_FETCH: _ignored, ...env } = request.env ?? {};

    const result = await Effect.runPromise(
      hostGitRunner(gitEnv()).run({ ...request, env: { ...env, GIT_TRACE2_EVENT: "1" } }),
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("transport 'ext' not allowed");
    expect(result.stderr).not.toContain("remote-ext");
  });

  test.each(["file URL", "relative path"])(
    "resolves a %s from an invoking repository with unreadable config",
    async (source) => {
      const destination = join(root, "source");
      const invoking = join(root, "invoking");
      await Promise.all([mkdir(destination), mkdir(invoking)]);
      git(destination, "init", "-q", "--template=");
      git(
        destination,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-qm",
        "source fixture",
        "--allow-empty",
      );
      const commit = git(destination, "rev-parse", "HEAD");
      git(invoking, "init", "-q", "--template=");
      await writeFile(join(invoking, ".git", "config"), "[malformed\n");

      const runner = hostGitRunner(gitEnv());
      const transport = makeHostGitTransport({
        ...runner,
        run: (request) => runner.run({ ...request, cwd: invoking }),
      });
      const url = source === "file URL" ? pathToFileURL(destination).href : "../source";
      expect(await transport.resolve({ url })).toBe(commit);
    },
  );
});
