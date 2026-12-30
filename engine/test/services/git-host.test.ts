import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { HostEnvironment, PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../src/services/git-host.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";

const runHost = (parent: string, environment: Readonly<Record<string, string | undefined>>) =>
  Effect.runPromise(
    makeEngineGitHost().pipe(
      Effect.provideService(HostEnvironment, environment),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(parent, "data") })),
      Effect.provide(BunProcessRunner.layer),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.result,
    ),
  );

test("uses the invocation host environment instead of the process environment", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-engine-git-host-")));
  try {
    const scopedHome = join(parent, "scoped-home");
    const scopedConfig = join(scopedHome, "xdg");
    await mkdir(join(scopedConfig, "git"), { recursive: true });
    await writeFile(join(scopedConfig, "git", "config"), "[core]\n\tautocrlf = false\n");
    const result = await runHost(parent, {
      PATH: process.env.PATH ?? "",
      HOME: scopedHome,
      XDG_CONFIG_HOME: scopedConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    });
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success.environment.HOME).toBe(scopedHome);
    expect(result.success.environment.XDG_CONFIG_HOME).toBe(scopedConfig);
    expect(result.success.environment.GIT_CONFIG_NOSYSTEM).toBe("1");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

for (const [variable, environment, value] of [
  ["HOME", "relative-home", "relative-home"],
  ["XDG_CONFIG_HOME", "relative-xdg", "relative-xdg"],
  ["GIT_CONFIG_GLOBAL", "empty-global", ""],
] as const) {
  test(`names ${variable} when the scoped host Git environment is unusable`, async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-engine-git-env-")));
    try {
      const scoped = {
        PATH: process.env.PATH ?? "",
        HOME: join(parent, "home"),
        XDG_CONFIG_HOME: join(parent, "home", "xdg"),
        [variable]: value,
      };
      if (variable !== "HOME") await mkdir(scoped.HOME, { recursive: true });
      const result = await runHost(parent, scoped);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "GitRepositoryError",
          reason: "git-unavailable",
          message: expect.stringContaining(variable),
          remediation: expect.stringContaining(variable),
        },
      });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
}

test("works without HOME or USERPROFILE and without personal Git settings", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-engine-git-no-home-")));
  try {
    const result = await runHost(parent, {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(isAbsolute(result.success.environment.HOME)).toBe(true);
    expect(result.success.environment.HOME).not.toBe(process.env.HOME);
    expect(result.success.environment.XDG_CONFIG_HOME).not.toBe(process.env.XDG_CONFIG_HOME);
    expect(result.success.environment.GIT_CONFIG_NOSYSTEM).toBe("1");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("names PATH when the host PATH is missing", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-engine-git-no-path-")));
  try {
    const result = await runHost(parent, { HOME: join(parent, "home") });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "GitRepositoryError",
        reason: "git-unavailable",
        message: expect.stringContaining("PATH"),
        remediation: expect.stringContaining("PATH"),
      },
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
