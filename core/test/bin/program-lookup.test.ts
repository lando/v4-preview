import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import {
  lastEnvelope,
  runProcess,
  runSource,
  sourceCli,
  sourceCliTestTimeout,
} from "../cli/subprocess-support.ts";

const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const HOST_PROGRAMS = ["git", "powershell", "docker", "podman", "taskkill"];
const windows = process.platform === "win32";
const embedded = join(import.meta.dir, "fixtures/program-lookup-embedded.ts");

let root = "";
let project = "";
let checkoutHead = "";
let env: Record<string, string | undefined> = {};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-program-lookup-"));
  project = join(root, "project");
  await mkdir(project);
  env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== VARIABLE.toUpperCase()),
    ),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_STATE_ROOT: join(root, "state"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
  };
  await writeFile(
    join(project, ".lando.yml"),
    Bun.YAML.stringify(
      {
        name: "program-lookup",
        tooling: {
          "show-variable": {
            service: ":host",
            cmd: `bun -e 'console.log("VALUE=" + process.env.${VARIABLE})'`,
          },
          "project-tool": { service: ":host", cmd: "cmd /d /c project-tool" },
        },
      },
      null,
      2,
    ),
  );
  if (!windows) return;
  const installedGit = Bun.which("git");
  if (installedGit === null) throw new Error("This test needs Git on PATH.");
  const git = async (...args: readonly string[]) => {
    const run = await runProcess([installedGit, "-C", project, ...args], { root, env });
    expect(run.exitCode, run.stderr).toBe(0);
    return run.stdout.trim();
  };
  await git("init", "--initial-branch=main");
  const author = ["-c", "user.name=Lando", "-c", "user.email=lando@example.test"];
  await git(...author, "commit", "--allow-empty", "--message=checkout");
  checkoutHead = await git("rev-parse", "HEAD");
  await writeFile(join(project, "project-tool.cmd"), "@echo project-tool ran\r\n");
  for (const name of HOST_PROGRAMS) {
    await writeFile(join(project, `${name}.cmd`), `@echo off\r\necho ran>"%~dp0${name}.ran"\r\n`);
  }
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  await copyFile(join(system32, "hostname.exe"), join(project, "powershell.exe"));
});

afterAll(async () => {
  await removeFixtureRoot(root);
});

const startedFromProject = async () => (await readdir(project)).filter((name) => name.endsWith(".ran"));

afterEach(async () => {
  for (const name of await startedFromProject()) await rm(join(project, name));
});

const hostTask = async (name: string, extra: Record<string, string> = {}): Promise<unknown> => {
  const run = await runSource({ root: project, env: { ...env, ...extra } }, [
    "--trust-project",
    name,
    "--format=json",
  ]);
  expect(run.exitCode, run.stderr + run.stdout).toBe(0);
  return lastEnvelope(run.stdout).result;
};

// Only Windows looks for a program in the working directory before PATH.
describe.skipIf(!windows)("a project file named like a host program", () => {
  // Listing worktrees fails unless the installed Git answers from the project root.
  test.each([
    { name: "the CLI starts in the project", entry: sourceCli },
    { name: "a program calls runCli", entry: join(import.meta.dir, "fixtures/program-lookup-run-cli.ts") },
  ])(
    "does not run when $name",
    async ({ entry }) => {
      const run = await runProcess([process.execPath, entry, "app:worktree:list", "--format=json"], {
        root: project,
        env,
      });

      expect(await startedFromProject()).toEqual([]);
      expect(run.exitCode, run.stderr + run.stdout).toBe(0);
      expect(lastEnvelope(run.stdout)).toMatchObject({
        ok: true,
        result: { worktrees: [{ main: true, branch: "main", head: checkoutHead }] },
      });
    },
    sourceCliTestTimeout(2),
  );

  test(
    "does not run when a CLI worker loads a plugin",
    async () => {
      const plugin = join(root, "plugin");
      await mkdir(plugin);
      const landoPlugin = {
        name: "lookup",
        version: "1.0.0",
        api: 4,
        entry: "index.ts",
        contributes: { commands: [{ id: "lookup:run", summary: "Run." }] },
      };
      await writeFile(join(plugin, "package.json"), JSON.stringify({ name: "lookup", landoPlugin }));
      await writeFile(
        join(plugin, "index.ts"),
        'await Bun.write("worker-git.txt", Bun.spawnSync(["git", "--version"]).stdout);\nexport const commands = new Map();\n',
      );

      const argv = [sourceCli, "__internal:plugin-command-inputs", plugin, join(root, "cache")];
      const run = await runProcess([process.execPath, ...argv], { root: project, env });

      expect(await startedFromProject()).toEqual([]);
      expect(run.exitCode, run.stderr).toBe(0);
      expect(await readFile(join(project, "worker-git.txt"), "utf8")).toContain("git version");
    },
    sourceCliTestTimeout(2),
  );

  test(
    "does not run when a program embeds the library",
    async () => {
      const run = await runProcess([process.execPath, embedded, project], { root, env });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        git: expect.stringContaining("git version"),
        powershell: expect.stringContaining("installed"),
      });
      expect(await startedFromProject()).toEqual([]);
    },
    sourceCliTestTimeout(2),
  );

  test(
    "still runs when the user's own cmd.exe asks for it",
    async () => {
      expect(await hostTask("project-tool")).toMatchObject({
        stdout: expect.stringContaining("project-tool ran"),
      });
    },
    sourceCliTestTimeout(2),
  );
});

test.each([
  { name: "stays unset", extra: {}, seen: "VALUE=undefined" },
  {
    name: "keeps the user's own value",
    extra: { [VARIABLE]: "chosen by the user" },
    seen: "VALUE=chosen by the user",
  },
])(
  "the lookup variable $name in a host task",
  async ({ extra, seen }) => {
    expect(await hostTask("show-variable", extra)).toMatchObject({ stdout: expect.stringContaining(seen) });
  },
  sourceCliTestTimeout(2),
);
