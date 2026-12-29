import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeLandoPaths, networkCaCertificatePath } from "@lando/paths";
import { withLandoInUse } from "@lando/state-store/in-use-lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { installWorkspace } from "../../src/install/previous-builds";
import { buildUninstallPlan, uninstall as operation } from "../../src/operations/uninstall";
import { installLando, makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support";

const uninstall = (options: Parameters<typeof operation>[0]) =>
  Effect.runPromise(operation(options).pipe(Effect.provide(PrivateFileAccessService.layer)));

const configSelectedInstall = (configRoot?: (fallback: string) => string) => {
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
  const { userDataRoot: _explicit, ...base } = sandboxUninstallOptions(roots, {
    yes: true,
    purge: true,
    env,
  });
  const fallback = makeLandoPaths({ ...base, sources: { user: false, env: true } }).roots.userDataRoot;
  const userConfRoot = configRoot?.(fallback) ?? roots.userConfRoot;
  const options = { ...base, userConfRoot };
  const conf = join(userConfRoot, "config.yml");
  mkdirSync(userConfRoot, { recursive: true });
  writeFileSync(conf, `userDataRoot: ${JSON.stringify(roots.userDataRoot)}\n`);
  return { binary, record, conf, options, fallback };
};

test.each([
  ["is", (fallback: string) => fallback],
  ["holds", dirname],
  ["is inside", (fallback: string) => join(fallback, "config")],
] as const)("purge keeps a config folder that %s another installation's data root", async (_, configRoot) => {
  const { binary, record, conf, options, fallback } = configSelectedInstall(configRoot);
  const other = installLando({ ...makeUninstallRoots(), userDataRoot: fallback });
  const appData = join(fallback, "old-app-data");
  writeFileSync(appData, "another installation's data");
  const kept = [other.binary, other.record, appData, conf];
  const original = kept.map((path) => readFileSync(path));

  const preview = await uninstall({ ...options, dryRun: true });
  const result = await uninstall(options);

  expect(kept.filter(existsSync)).toEqual(kept);
  expect(kept.map((path) => readFileSync(path))).toEqual(original);
  expect([binary, record].filter(existsSync)).toEqual([]);
  expect(result.failed).toBe(false);
  expect(preview.steps.find(({ id }) => id === "user-conf-root")).toMatchObject({
    status: "manual",
    detail: expect.stringContaining(conf),
  });
  expect(result.steps.find(({ id }) => id === "user-conf-root")).toMatchObject({
    status: "manual",
    outcome: "manual",
  });
});

test.each(["providers", "volume-initialization", "notes.txt"])(
  "purge keeps a shared config folder that also holds %s",
  async (entry) => {
    const { options, fallback } = configSelectedInstall((path) => path);
    writeFileSync(join(fallback, entry), "not a Lando setting");

    const result = await uninstall(options);

    expect(result.failed).toBe(false);
    expect(result.steps.find(({ id }) => id === "user-conf-root")).toMatchObject({
      outcome: "manual",
      detail: expect.stringContaining(entry),
    });
    expect(readFileSync(join(fallback, entry), "utf8")).toBe("not a Lando setting");
  },
);

test.each([
  ["shared with", (fallback: string) => fallback],
  ["containing", dirname],
] as const)("purge fully removes a config-only folder %s the fallback data root", async (_, configRoot) => {
  const { conf, options, fallback } = configSelectedInstall(configRoot);
  const ca = networkCaCertificatePath(dirname(conf), "fixture");
  mkdirSync(dirname(ca), { recursive: true });
  writeFileSync(ca, "configuration certificate");
  writeFileSync(join(dirname(ca), ".DS_Store"), "");
  for (const name of ["config.d", "includes", "operation-locks"]) mkdirSync(join(dirname(conf), name));
  for (const name of [
    "global.config.yml",
    "plugin-trust.yml",
    "host-approvals.json",
    "template-consents.json",
    "template-consents.json.corrupt-1",
    ".DS_Store",
  ])
    writeFileSync(join(dirname(conf), name), "");

  const preview = await uninstall({ ...options, dryRun: true });
  const result = await uninstall(options);

  expect([fallback, dirname(conf)].filter(existsSync)).toEqual([]);
  expect(preview.steps.find(({ id }) => id === "user-conf-root")).toMatchObject({ status: "owned" });
  expect(result.steps.find(({ id }) => id === "user-conf-root")).toMatchObject({ outcome: "completed" });
  expect(result.failed).toBe(false);
});

test("purge fully removes a shared config folder whose only data is the installation being purged", async () => {
  const { conf, options, fallback } = configSelectedInstall((path) => path);
  const selected = { ...makeUninstallRoots(), userDataRoot: join(fallback, "data") };
  installLando(selected);
  writeFileSync(conf, `userDataRoot: ${JSON.stringify(selected.userDataRoot)}\n`);

  const result = await uninstall(options);

  expect(result.failed).toBe(false);
  expect(existsSync(fallback)).toBe(false);
});

test("purge protects fallback runtime state even when the cache root aliases it", async () => {
  const { conf, options, fallback } = configSelectedInstall((path) => join(path, "config"));
  const runtimeState = join(makeLandoPaths({ userDataRoot: fallback }).runtimeDir, "state");
  mkdirSync(dirname(runtimeState), { recursive: true });
  writeFileSync(runtimeState, "other runtime state");

  const result = await uninstall({ ...options, userCacheRoot: fallback });

  expect(result.failed).toBe(false);
  expect(result.steps.find(({ id }) => id === "user-conf-root")?.outcome).toBe("manual");
  expect(readFileSync(runtimeState, "utf8")).toBe("other runtime state");
  expect(existsSync(conf)).toBe(true);
});

test("purge can remove the selected data root nested inside the other installation", async () => {
  const { conf, options, fallback } = configSelectedInstall((path) => path);
  const other = installLando({ ...makeUninstallRoots(), userDataRoot: fallback });
  const selected = { ...makeUninstallRoots(), userDataRoot: join(fallback, "selected") };
  const { binary } = installLando(selected);
  writeFileSync(conf, `userDataRoot: ${JSON.stringify(selected.userDataRoot)}\n`);

  const result = await uninstall({ ...options, userCacheRoot: fallback });

  expect(result.failed).toBe(false);
  expect(existsSync(binary)).toBe(false);
  expect([other.binary, other.record, conf].filter(existsSync)).toEqual([other.binary, other.record, conf]);
});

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
    expect(result.reportPath).toBe(join(roots.userDataRoot, "uninstall", "report.json"));
    if (kind === "workspace") await rm(workspace);
    const retry = await uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }));
    expect(retry.failed).toBe(false);
    expect(existsSync(roots.userDataRoot)).toBe(false);
  },
);

test("a config cleanup failure after the installation is gone reports outside the removed data root", async () => {
  const roots = makeUninstallRoots();
  installLando(roots);
  mkdirSync(roots.userConfRoot);

  const result = await uninstall(
    sandboxUninstallOptions(roots, {
      yes: true,
      purge: true,
      remove: async (path) => {
        if (path === roots.userConfRoot) throw new Error("cannot remove this fixture");
        await rm(path, { recursive: true, force: true });
      },
    }),
  );

  expect(result.failed).toBe(true);
  expect(existsSync(roots.userDataRoot)).toBe(false);
  expect(result.reportPath).toBe(join(roots.root, "lando-uninstall-report.json"));
});
