import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { Effect } from "effect";
import { artifactBuildStoreKey } from "../src/services/build-artifact-name.ts";
import {
  TEMP_ROOT_DIRECTORY_MARKER,
  markTempRootDirectory,
  retireTempRoots,
  tempPodmanRootEnv,
} from "../src/testing/temp-root-retirement.ts";

const endpoint = "/unused-fake.sock";
const completed = { dryRun: false, refused: false, failed: false, mode: "purge", steps: [] };
const success = {
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({
    apiVersion: "v4",
    command: "meta:uninstall",
    ok: true,
    result: completed,
    warnings: [],
    deprecations: [],
  }),
};

async function fixture<T>(
  run: (value: {
    readonly directory: string;
    readonly endpoint: string;
    readonly command: readonly [string];
    readonly env: ReturnType<typeof tempPodmanRootEnv>;
  }) => Promise<T>,
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "temp-root-retirement-test-")));
  await markTempRootDirectory(directory);
  try {
    return await run({
      directory,
      endpoint,
      command: ["/fake/lando"],
      env: tempPodmanRootEnv(directory, endpoint),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const readOnlyEngine = (
  respond: (url: URL) => { readonly body: unknown; readonly status?: number },
): EngineHttpApi => ({
  request: ({ method, path }) =>
    Effect.sync(() => {
      expect(method).toBe("GET");
      const { body, status = 200 } = respond(new URL(path, "http://fake"));
      return { status, body: JSON.stringify(body) };
    }),
});

test("purge can remove the roots before verification; only verified retirement removes the parent", async () => {
  await fixture(async (input) => {
    const { directory, env } = input;
    const data = join(directory, "canonical-data");
    const cache = join(directory, "canonical-cache");
    await mkdir(data);
    await mkdir(cache);
    await symlink(data, env.LANDO_USER_DATA_ROOT, "junction");
    await symlink(cache, env.LANDO_USER_CACHE_ROOT, "junction");
    const store = await Effect.runPromise(artifactBuildStoreKey(cache));
    const checked: string[] = [];
    const result = await retireTempRoots(input, {
      runCli: async ({ cmd, args, env: childEnv, replaceEnv }) => {
        expect(cmd).toBe(input.command[0]);
        expect(args).toEqual(["uninstall", "--purge", "--yes", "--format=json"]);
        expect(replaceEnv).toBe(true);
        expect(childEnv?.LANDO_SHELL_PROFILE).toBe(join(directory, "shell-profile"));
        expect(childEnv?.LANDO_USER_DATA_ROOT).toBe(data);
        expect(childEnv?.LANDO_CONFIG__TELEMETRY__ENABLED).toBe("0");
        expect(childEnv?.LANDO_TEST_DOCKER_SOCKET).toBe(`unix://${endpoint}`);
        await Promise.all(
          [data, cache, env.LANDO_USER_DATA_ROOT, env.LANDO_USER_CACHE_ROOT].map((root) =>
            rm(root, { recursive: true, force: true }),
          ),
        );
        return success;
      },
      engineApi: readOnlyEngine((url) => {
        expect(existsSync(data)).toBe(false);
        expect(existsSync(cache)).toBe(false);
        expect(existsSync(directory)).toBe(true);
        checked.push(url.pathname);
        const label =
          url.pathname === "/images/json"
            ? `dev.lando.build-store=${store}`
            : `${LANDO_DATA_ROOT_LABEL}=${data}`;
        expect(url.searchParams.get("filters")).toBe(JSON.stringify({ label: [label] }));
        return { body: url.pathname === "/volumes" ? { Volumes: null } : [] };
      }),
    });
    expect(checked.sort()).toEqual(["/containers/json", "/images/json", "/networks", "/volumes"]);
    expect(result).toEqual({ removed: [directory], retained: [], failed: [] });
    expect(existsSync(directory)).toBe(false);
  });
});

test.each([
  { ...success, exitCode: 1, stdout: "Partial failure report: /fixture/uninstall-report.json" },
  { ...success, stdout: "not an uninstall result" },
])("reports an unsuccessful purge without verification or deleting remaining roots: %j", async (purge) => {
  await fixture(async (input) => {
    await mkdir(input.env.LANDO_USER_DATA_ROOT);
    const result = await retireTempRoots(input, {
      runCli: async () => purge,
      engineApi: readOnlyEngine(() => {
        throw new Error("Verification ran despite a failed purge");
      }),
    });
    expect(result.failed).toEqual([
      expect.objectContaining({
        target: "uninstall --purge",
        _tag: "TempRootRetirementError",
        reason: `Exit ${purge.exitCode}. Missing or invalid uninstall JSON result.`,
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain(purge.stdout);
    expect(result.removed).toEqual([]);
    expect(existsSync(input.env.LANDO_USER_DATA_ROOT)).toBe(true);
  });
});

test("reports every labeled leftover after purge, without retaining a class-owned cache", async () => {
  await fixture(async (input) => {
    const Labels = { [LANDO_DATA_ROOT_LABEL]: input.env.LANDO_USER_DATA_ROOT };
    const responses = new Map<string, unknown>([
      ["/containers/json", [{ Id: "stopped-container", Labels }]],
      ["/networks", [{ Id: "test-network-id", Name: "test-network", Labels }]],
      ["/volumes", { Volumes: [{ Name: "owned-volume", Labels }, { Name: "class-cache" }] }],
      ["/images/json", [{ Id: "store-image" }]],
    ]);
    const result = await retireTempRoots(input, {
      runCli: async () => success,
      engineApi: readOnlyEngine((url) => ({ body: responses.get(url.pathname) })),
    });
    expect(result.failed).toEqual([]);
    expect(result.retained.map(({ target }) => target).sort()).toEqual([
      "owned-volume",
      "stopped-container",
      "store-image",
      "test-network-id",
    ]);
    expect(existsSync(input.directory)).toBe(true);
  });
});

test("keeps the directory if verification cannot read the endpoint", async () => {
  await fixture(async (input) => {
    const result = await retireTempRoots(input, {
      runCli: async () => success,
      engineApi: readOnlyEngine((url) =>
        url.pathname === "/volumes" ? { status: 503, body: {} } : { body: [] },
      ),
    });
    expect(result.failed).toEqual([expect.objectContaining({ target: "volume verification" })]);
    expect(existsSync(input.directory)).toBe(true);
  });
});

test.each([
  {
    name: "captures the last stdout line as the purge result",
    script: `printf 'progress\\n%s\\n' '${success.stdout}'; echo noise >&2`,
    expected: (directory: string) => ({ removed: [directory], retained: [], failed: [] }),
  },
  {
    name: "reports the exit status without copying raw stderr from a failed purge",
    script: "echo private-fixture-sentinel >&2; exit 3",
    expected: () => ({
      removed: [],
      retained: [],
      failed: [
        expect.objectContaining({
          target: "uninstall --purge",
          reason: "Exit 3. Missing or invalid uninstall JSON result.",
        }),
      ],
    }),
  },
])("runs purge through the process runner without a CLI double: $name", async ({ script, expected }) => {
  await fixture(async (input) => {
    const result = await retireTempRoots(
      { ...input, command: ["/bin/sh", "-c", script, "purge"] },
      {
        engineApi: readOnlyEngine((url) => ({ body: url.pathname === "/volumes" ? { Volumes: null } : [] })),
      },
    );
    expect(result).toEqual(expected(input.directory));
  });
});

test.each([endpoint, `unix://${endpoint}`])(
  "accepts a Docker test socket that names the endpoint as %s",
  async (socket) => {
    await fixture(async (input) => {
      const result = await retireTempRoots(
        { ...input, env: { ...input.env, LANDO_TEST_DOCKER_SOCKET: socket } },
        {
          runCli: async ({ env: childEnv }) => {
            expect(childEnv?.LANDO_TEST_DOCKER_SOCKET).toBe(`unix://${endpoint}`);
            return success;
          },
          engineApi: readOnlyEngine((url) => ({
            body: url.pathname === "/volumes" ? { Volumes: null } : [],
          })),
        },
      );
      expect(result).toEqual({ removed: [input.directory], retained: [], failed: [] });
    });
  },
);

test.each(["LANDO_TEST_PODMAN_SOCKET", "DOCKER_HOST", "LANDO_TEST_DOCKER_SOCKET"])(
  "rejects mismatched %s before running purge or verification",
  async (key) => {
    await fixture(async (input) => {
      const result = await retireTempRoots(
        { ...input, env: { ...input.env, [key]: "/wrong.sock" } },
        {
          runCli: async () => {
            throw new Error("Purge must not run");
          },
          engineApi: readOnlyEngine(() => {
            throw new Error("Verification must not run");
          }),
        },
      );
      expect(result.failed).toEqual([
        expect.objectContaining({
          target: input.directory,
          reason: expect.stringContaining("endpoint does not match"),
        }),
      ]);
      expect(existsSync(input.directory)).toBe(true);
    });
  },
);

const emptyEngine = readOnlyEngine((url) => ({ body: url.pathname === "/volumes" ? { Volumes: null } : [] }));

test.each([
  { name: "an empty directory", prepare: async (_directory: string) => undefined },
  {
    name: "a directory with only unexpected files",
    prepare: async (directory: string) => writeFile(join(directory, "keep.txt"), "keep"),
  },
  {
    name: "a directory with an invalid marker",
    prepare: async (directory: string) =>
      writeFile(join(directory, TEMP_ROOT_DIRECTORY_MARKER), "not a Lando marker"),
  },
])("refuses $name before purge or verification", async ({ prepare }) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "temp-root-retirement-unsafe-")));
  try {
    await prepare(directory);
    const result = await retireTempRoots(
      { directory, endpoint, command: ["/fake/lando"], env: tempPodmanRootEnv(directory, endpoint) },
      {
        runCli: async () => {
          throw new Error("Purge must not run");
        },
        engineApi: readOnlyEngine(() => {
          throw new Error("Verification must not run");
        }),
      },
    );
    expect(result.failed).toEqual([
      expect.objectContaining({
        target: directory,
        reason: expect.stringContaining("neither a recognized Lando temp root nor a valid temp-root marker"),
      }),
    ]);
    expect(existsSync(directory)).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepts a recognized root directory without a marker", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "temp-root-retirement-root-")));
  const env = tempPodmanRootEnv(directory, endpoint);
  await mkdir(env.LANDO_USER_DATA_ROOT);
  const result = await retireTempRoots(
    { directory, endpoint, command: ["/fake/lando"], env },
    { runCli: async () => success, engineApi: emptyEngine },
  );
  expect(result).toEqual({ removed: [directory], retained: [], failed: [] });
  expect(existsSync(directory)).toBe(false);
});

test.each([
  { name: "a Git worktree", reason: "Git repository or worktree" },
  { name: "strict contents with an unexpected file", reason: "unexpected entries (keep.txt)" },
])("refuses $name even when marked", async ({ name, reason }) => {
  await fixture(async (input) => {
    if (name === "a Git worktree") await mkdir(join(input.directory, ".git"));
    else await writeFile(join(input.directory, "keep.txt"), "keep");
    const result = await retireTempRoots(
      { ...input, requireOnlyRecognizedContents: name !== "a Git worktree" },
      {
        runCli: async () => {
          throw new Error("Purge must not run");
        },
        engineApi: readOnlyEngine(() => {
          throw new Error("Verification must not run");
        }),
      },
    );
    expect(result.failed).toEqual([
      expect.objectContaining({ target: input.directory, reason: expect.stringContaining(reason) }),
    ]);
    expect(existsSync(input.directory)).toBe(true);
  });
});

test.each([
  { name: "the filesystem root", directory: () => parse(process.cwd()).root, reason: "filesystem root" },
  { name: "the home directory", directory: () => homedir(), reason: "home directory" },
  {
    name: "the current working directory",
    directory: () => process.cwd(),
    reason: "current working directory",
  },
  {
    name: "an ancestor of the current working directory",
    directory: () => dirname(process.cwd()),
    reason: "current working directory",
  },
  { name: "a relative path", directory: () => ".", reason: "path must be absolute" },
  { name: "an empty path", directory: () => "", reason: "path must be absolute" },
])("refuses $name before purge or verification", async ({ directory: chooseDirectory, reason }) => {
  const directory = chooseDirectory();
  const result = await retireTempRoots(
    {
      directory,
      endpoint,
      command: ["/fake/lando"],
      env: tempPodmanRootEnv(directory === "" ? process.cwd() : directory, endpoint),
    },
    {
      runCli: async () => {
        throw new Error("Purge must not run");
      },
      engineApi: readOnlyEngine(() => {
        throw new Error("Verification must not run");
      }),
    },
  );
  expect(result.failed).toEqual([
    expect.objectContaining({ target: directory, reason: expect.stringContaining(reason) }),
  ]);
});

test.each(["preflight", "sweep"] as const)(
  "reports only safe %s proof diagnostics and keeps strict recovery possible",
  async (phase) => {
    await fixture(async (input) => {
      const proofFailure = { provider: "docker", probe: "identity", reason: "timeout" } as const;
      const unsafe = "sensitive-fixture-value";
      const result = {
        apiVersion: "v4",
        command: "meta:uninstall",
        ok: false,
        deprecations: [],
        ...(phase === "preflight"
          ? {
              error: {
                _tag: "UninstallUnverifiedEnginesError",
                message: unsafe,
                remediation: unsafe,
                claims: [{ proofFailure }, { proofFailure }],
              },
            }
          : {
              result: {
                ...completed,
                failed: true,
                engines: [
                  {
                    provider: "docker",
                    endpoint: unsafe,
                    scope: "data-root",
                    inspection: {
                      status: "reachable",
                      counts: { container: 2, network: 1, volume: 1, image: 0 },
                    },
                    result: { action: "swept", removed: [], retained: [unsafe], failed: [], proofFailure },
                  },
                ],
              },
            }),
        warnings: [{ code: "fixture", message: "x".repeat(5000) + unsafe }],
      };
      const owned = { ...input, requireOnlyRecognizedContents: true };
      const xdg = input.env.XDG_CONFIG_HOME;
      await mkdir(join(xdg, "ca"), { recursive: true });
      await mkdir(join(xdg, "home"));
      let calls = 0;
      const failed = await retireTempRoots(owned, {
        runCli: async () => {
          calls++;
          return { exitCode: 1, stdout: JSON.stringify(result), stderr: unsafe };
        },
        engineApi: readOnlyEngine(() => {
          throw new Error("unexpected cleanup");
        }),
      });
      expect(calls).toBe(1);
      expect(failed.failed[0]).toMatchObject({
        target: "uninstall --purge",
        proofFailures: [{ ...proofFailure, phase }],
      });
      expect(JSON.stringify(failed)).not.toContain(unsafe);
      expect(existsSync(input.directory)).toBe(true);
      const recovered = await retireTempRoots(owned, {
        runCli: async () => success,
        engineApi: readOnlyEngine((url) => ({ body: url.pathname === "/volumes" ? { Volumes: null } : [] })),
      });
      expect(recovered).toEqual({ removed: [input.directory], retained: [], failed: [] });
      expect(existsSync(input.directory)).toBe(false);
    });
  },
);

test.each([
  { command: "meta:info" },
  { result: {} },
  { result: { ...completed, failed: true } },
  { result: { ...completed, dryRun: true } },
  { result: { ...completed, refused: true } },
  { result: { ...completed, mode: "keep-data" } },
  {
    result: {
      ...completed,
      forgottenEngines: [{ engine: "id", endpoint: "fixture", appRoots: [], resources: ["volume"] }],
    },
  },
  {
    result: {
      ...completed,
      unverifiedEngines: [
        { engine: "id", id: "a", endpoint: "fixture", kind: "inventory", appRoots: [], resources: 1 },
      ],
    },
  },
  {
    result: {
      ...completed,
      engines: [
        {
          provider: "docker",
          endpoint: "fixture",
          scope: "data-root",
          inspection: { status: "reachable", counts: { container: 1, network: 0, volume: 0, image: 0 } },
          result: { action: "swept", removed: [], retained: ["container"], failed: [] },
        },
      ],
    },
  },
])("does not accept unrelated or incomplete purge proof %j", async (change) => {
  await fixture(async (input) => {
    const result = await retireTempRoots(input, {
      runCli: async () => ({
        ...success,
        stdout: JSON.stringify({ ...JSON.parse(success.stdout), ...change }),
      }),
      engineApi: readOnlyEngine(() => {
        throw new Error("Unexpected verification");
      }),
    });
    expect(result.removed).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(existsSync(input.directory)).toBe(true);
  });
});

test("strict retirement removes an identity alias without touching its target", async () =>
  fixture(async (external) => {
    await fixture(async (input) => {
      await mkdir(input.env.XDG_CONFIG_HOME);
      await symlink(external.directory, join(input.env.XDG_CONFIG_HOME, "engine.sock"), "junction");
      const retired = await retireTempRoots(
        { ...input, requireOnlyRecognizedContents: true },
        {
          runCli: async () => success,
          engineApi: readOnlyEngine((url) => ({
            body: url.pathname === "/volumes" ? { Volumes: null } : [],
          })),
        },
      );
      expect(retired.removed).toEqual([input.directory]);
      expect(existsSync(join(external.directory, TEMP_ROOT_DIRECTORY_MARKER))).toBe(true);
    });
  }));

test("reports failed cleanup stages without reflecting untrusted step or engine text", async () => {
  await fixture(async (input) => {
    const unsafe = "private-fixture";
    const result = {
      ...completed,
      failed: true,
      steps: [
        {
          id: unsafe,
          label: unsafe,
          target: unsafe,
          destructive: true,
          detail: unsafe,
          status: "owned",
          outcome: "failed",
          error: unsafe,
        },
      ],
      engines: [
        {
          provider: "docker",
          endpoint: unsafe,
          scope: "data-root",
          inspection: { status: "skipped", reason: unsafe },
          result: { action: "failed", attempted: "sweep", error: unsafe },
        },
      ],
    };
    const report = await retireTempRoots(input, {
      runCli: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ ...JSON.parse(success.stdout), ok: false, result }),
        stderr: unsafe,
      }),
      engineApi: readOnlyEngine(() => {
        throw new Error("Unexpected verification");
      }),
    });
    expect(report.failed[0]?.reason).toContain("failed owned step");
    expect(report.failed[0]?.reason).toContain("failed engine sweep");
    expect(JSON.stringify(report)).not.toContain(unsafe);
    expect(existsSync(input.directory)).toBe(true);
  });
});
