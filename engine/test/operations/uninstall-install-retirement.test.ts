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
