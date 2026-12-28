import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { withLandoInUse } from "@lando/state-store/in-use-lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { installWorkspace } from "../../src/install/previous-builds";
import { buildUninstallPlan, uninstall as operation } from "../../src/operations/uninstall";
import { installLando, makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support";

const uninstall = (options: Parameters<typeof operation>[0]) =>
  Effect.runPromise(operation(options).pipe(Effect.provide(PrivateFileAccessService.layer)));

const configSelectedInstall = () => {
  const roots = makeUninstallRoots();
  const { binary, record } = installLando(roots);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: roots.root,
    USERPROFILE: roots.root,
    APPDATA: join(roots.root, "appdata"),
    LOCALAPPDATA: join(roots.root, "localappdata"),
    XDG_DATA_HOME: join(roots.root, "xdg"),
    GIT_CONFIG_GLOBAL: join(roots.root, ".gitconfig"),
  };
  const conf = join(roots.userConfRoot, "config.yml");
  mkdirSync(roots.userConfRoot);
  writeFileSync(conf, `userDataRoot: ${JSON.stringify(roots.userDataRoot)}\n`);
  const { userDataRoot: _explicit, ...options } = sandboxUninstallOptions(roots, {
    yes: true,
    purge: true,
    env,
  });
  const fallback = makeLandoPaths({ ...options, sources: { user: false, env: true } }).roots.userDataRoot;
  return { binary, record, conf, options, fallback };
};

test("purge also checks the data root commands will use when user config is gone", async () => {
  const { binary, record, conf, options, fallback } = configSelectedInstall();
  const result = await Effect.runPromise(
    withLandoInUse(
      fallback,
      Effect.result(operation(options).pipe(Effect.provide(PrivateFileAccessService.layer))),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandoInUseError", reason: "command-running" },
  });
  expect([binary, record, conf].every(existsSync)).toBe(true);
});

test("retrying a purge after failed executable removal keeps targeting the config-selected installation", async () => {
  const { binary, record, conf, options, fallback } = configSelectedInstall();
  const other = installLando({ ...makeUninstallRoots(), userDataRoot: fallback });
  const otherBinary = readFileSync(other.binary);
  const otherRecord = readFileSync(other.record);
  let fail = true;
  const purge = () =>
    uninstall({
      ...options,
      remove: async (path) => {
        if (fail && path === binary) throw new Error("fixture executable is busy");
        await rm(path, { recursive: true, force: true });
      },
    });

  const first = await purge();
  fail = false;
  const retry = await purge();

  expect(first.failed).toBe(true);
  expect(first.steps.find(({ id }) => id === "user-conf-root")?.outcome).toBe("manual");
  expect(retry.failed).toBe(false);
  expect(retry.steps.slice(-3).map(({ id }) => id)).toEqual([
    "installed-binary",
    "install-record",
    "user-conf-root",
  ]);
  expect([binary, record, conf].filter(existsSync)).toEqual([]);
  expect(readFileSync(other.binary)).toEqual(otherBinary);
  expect(readFileSync(other.record)).toEqual(otherRecord);
});

test.each(["absent", "populated"] as const)(
  "purge leaves the %s fallback data root as it found it",
  async (before) => {
    const { options, fallback } = configSelectedInstall();
    const unrelated = join(fallback, "another-installation");
    if (before === "populated") {
      mkdirSync(fallback, { recursive: true });
      writeFileSync(unrelated, "leave me");
    }

    expect((await uninstall(options)).failed).toBe(false);

    if (before === "absent") expect(existsSync(fallback)).toBe(false);
    else expect(readFileSync(unrelated, "utf8")).toBe("leave me");
  },
);

test("Windows purge reports a possible interrupted self-uninstall without claiming ownership by name", async () => {
  const roots = makeUninstallRoots();
  const bin = makeLandoPaths(roots).binDir;
  const leftover = join(bin, "lando-uninstall-758a02da-4aca-4a2f-98d8-6bbafb082e9d.exe");
  mkdirSync(bin, { recursive: true });
  writeFileSync(leftover, "ownership not proven");
  writeFileSync(join(bin, "lando.bak"), "foreign file");

  const plan = await buildUninstallPlan(sandboxUninstallOptions(roots), "purge", "win32");

  expect(plan.find(({ target }) => target === leftover)).toMatchObject({
    destructive: false,
    status: "manual",
  });
});

test("purge keeps the data root and installation when a host-proxy worker could not be stopped", async () => {
  const roots = makeUninstallRoots();
  const { binary, record } = installLando(roots);
  const hostProxyRoot = makeLandoPaths(roots).hostProxyRunRoot;
  mkdirSync(hostProxyRoot, { recursive: true });
  const evidence = join(hostProxyRoot, "worker-state");
  writeFileSync(evidence, "needed to retry");

  const result = await uninstall(
    sandboxUninstallOptions(roots, {
      yes: true,
      purge: true,
      teardownHostProxySessions: async () => {
        throw new Error("fixture worker still running");
      },
    }),
  );

  expect(result.failed).toBe(true);
  expect(result.steps.find(({ id }) => id === "host-proxy-sessions")?.outcome).toBe("failed");
  expect(result.steps.find(({ id }) => id === "user-data-root")?.outcome).toBe("failed");
  expect(readFileSync(evidence, "utf8")).toBe("needed to retry");
  expect([binary, record].every(existsSync)).toBe(true);
});

test.skipIf(process.platform === "win32")(
  "record removal leaves no executable stage in an external directory",
  async () => {
    const roots = makeUninstallRoots();
    const { binary, record } = installLando(roots, join(roots.root, "external"));
    let checked = false;
    const result = await uninstall(
      sandboxUninstallOptions(roots, {
        yes: true,
        purge: true,
        remove: async (path) => {
          if (path === record) {
            expect(existsSync(binary)).toBe(false);
            expect(existsSync(installWorkspace(binary))).toBe(false);
            checked = true;
          }
          await rm(path, { recursive: true, force: true });
        },
      }),
    );
    expect(result.failed).toBe(false);
    expect(checked).toBe(true);
  },
);

test.each(["cache", "workspace", "record"] as const)(
  "a %s cleanup failure leaves the executable and record for a retry",
  async (kind) => {
    const roots = makeUninstallRoots();
    const { binary, record } = installLando(roots);
    const original = readFileSync(binary);
    const workspace = installWorkspace(binary);
    mkdirSync(roots.userCacheRoot);
    if (kind === "workspace") writeFileSync(workspace, "not a workspace directory");
    const failure = kind === "cache" ? roots.userCacheRoot : kind === "record" ? record : undefined;

    const result = await uninstall(
      sandboxUninstallOptions(roots, {
        yes: true,
        purge: true,
        remove: async (path) => {
          if (path === failure) throw new Error("cannot remove this fixture");
          await rm(path, { recursive: true, force: true });
        },
      }),
    );

    expect(result.failed).toBe(true);
    expect(existsSync(record)).toBe(true);
    expect(readFileSync(binary)).toEqual(original);
    if (kind === "workspace") await rm(workspace);
    const retry = await uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }));
    expect(retry.failed).toBe(false);
    expect(existsSync(roots.userDataRoot)).toBe(false);
  },
);
