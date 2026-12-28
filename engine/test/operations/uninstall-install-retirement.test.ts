import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { withLandoInUse } from "@lando/state-store/in-use-lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { installWorkspace } from "../../src/install/previous-builds";
import { uninstall as operation } from "../../src/operations/uninstall";
import { installLando, makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support";

const uninstall = (options: Parameters<typeof operation>[0]) =>
  Effect.runPromise(operation(options).pipe(Effect.provide(PrivateFileAccessService.layer)));

test("purge also checks the data root commands will use when user config is gone", async () => {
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
    home: roots.root,
    env,
  });
  const fallback = makeLandoPaths({ ...options, sources: { user: false, env: true } }).roots.userDataRoot;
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

test("purge removes only the owned executable and builds from the recorded custom install directory", async () => {
  const roots = makeUninstallRoots();
  const directory = join(roots.userDataRoot, "custom");
  const { binary, record } = installLando(roots, directory);
  const workspace = installWorkspace(binary);
  mkdirSync(workspace, { mode: 0o700 });
  const build = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const previous = join(workspace, process.platform === "win32" ? `${build}.exe` : build);
  writeFileSync(previous, readFileSync(binary), { mode: 0o700 });
  const neighbor = join(directory, "lando.bak");
  const foreignWorkspaceFile = join(workspace, "notes.txt");
  const state = join(roots.userDataRoot, "owned-state");
  writeFileSync(neighbor, "other binary");
  writeFileSync(foreignWorkspaceFile, "my notes");
  writeFileSync(state, "purge me");

  const result = await uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }));

  expect(result.failed).toBe(false);
  expect([binary, record, previous, state].filter(existsSync)).toEqual([]);
  expect(readFileSync(neighbor, "utf8")).toBe("other binary");
  expect(readFileSync(foreignWorkspaceFile, "utf8")).toBe("my notes");
});

test("a shared config and install directory keeps foreign entries but loses Lando's config", async () => {
  const base = makeUninstallRoots();
  const roots = { ...base, userConfRoot: base.userDataRoot };
  const { binary, record } = installLando(roots, roots.userDataRoot);
  const conf = join(roots.userConfRoot, "config.yml");
  const neighbor = join(roots.userDataRoot, "lando.bak");
  writeFileSync(conf, "{}\n");
  writeFileSync(neighbor, "other binary");

  const result = await uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true }));
  expect(result.failed).toBe(false);
  expect([binary, record, conf].filter(existsSync)).toEqual([]);
  expect(readFileSync(neighbor, "utf8")).toBe("other binary");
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
