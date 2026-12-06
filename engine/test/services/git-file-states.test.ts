import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessExecError } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { gitFileStates } from "../../src/services/git-file-states.ts";
import { layer as processRunnerLayer } from "../../src/services/process-runner.ts";

const statesWithHostGit = (root: string, files: readonly string[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* gitFileStates(yield* ProcessRunner)(root, files);
    }).pipe(Effect.provide(processRunnerLayer)),
  );

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "git-file-states-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const git = async (...args: string[]) => {
  const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
};

describe.skipIf(Bun.which("git") === null)("with host git", () => {
  test("classifies tracked, untracked, and ignored files, including in subdirectories", async () => {
    await git("init", "-q");
    await mkdir(join(root, "includes"));
    for (const file of [".lando.yml", ".lando.local.yml", ".lando.user.yml", "includes/tools.yml"])
      await writeFile(join(root, file), "name: demo\n");
    await writeFile(join(root, ".gitignore"), ".lando.user.yml\n");
    await git("add", ".lando.yml", "includes/tools.yml");

    const files = [".lando.yml", ".lando.local.yml", ".lando.user.yml", "includes/tools.yml"].map((file) =>
      join(root, file),
    );
    const states = await statesWithHostGit(root, files);

    expect(
      Object.fromEntries([...states].map(([file, state]) => [file.slice(root.length + 1), state])),
    ).toEqual({
      ".lando.yml": "tracked",
      ".lando.local.yml": "untracked",
      ".lando.user.yml": "ignored",
      [join("includes", "tools.yml")]: "tracked",
    });
  });

  test("leaves every file unknown outside a git work tree", async () => {
    await writeFile(join(root, ".lando.yml"), "name: demo\n");
    expect(await statesWithHostGit(root, [join(root, ".lando.yml")])).toEqual(new Map());
  });
});

test("leaves every file unknown when git cannot run", async () => {
  await mkdir(join(root, ".git"));
  const missingGit = {
    run: () =>
      Effect.fail(
        new ProcessExecError({ message: "spawn git ENOENT", cmd: "git", remediation: "Install git." }),
      ),
  } as unknown as ProcessRunner["Service"];
  expect(await Effect.runPromise(gitFileStates(missingGit)(root, [join(root, ".lando.yml")]))).toEqual(
    new Map(),
  );
});
