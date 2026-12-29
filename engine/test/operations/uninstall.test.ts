import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { privateRuntimeDirName } from "@lando/container-runtime/podman/managed-invocation";
import { UninstallRuntimeDirError } from "@lando/sdk/errors";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import {
  LANDO_SHELLENV_BEGIN,
  LANDO_SHELLENV_END,
  defaultShellProfilePath,
} from "../../src/host/shell-profile.ts";
import { installWorkspace } from "../../src/install/previous-builds";
import {
  type RemoveRuntimeDirDeps,
  buildUninstallPlan,
  chmodTreeUserWritable,
  defaultRemoveRuntimeDir,
  formatUninstallRuntimeDirStepError,
  leftoverUninstallRuntimeDirError,
  managedPodmanUnshareRmInvocation,
  uninstall as uninstallEffect,
  uninstallRuntimeDirRemediation,
} from "../../src/operations/uninstall.ts";
import {
  installLando,
  makeDarwinDefaultUninstallRoots,
  makeUninstallRoots,
  privateRuntimeTestDeps,
  sandboxUninstallOptions,
  writeFakeManagedPodman,
  writeManagedVolumeTree,
} from "./uninstall-support.ts";

const uninstall = (options: Parameters<typeof uninstallEffect>[0]) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

describe("record-backed uninstall", () => {
  for (const scenario of [
    "owned",
    "no-record",
    "foreign-basename",
    "digest-mismatch",
    "missing",
    "invalid",
    "changed-before-remove",
  ] as const) {
    for (const purge of [false, true]) {
      if (scenario === "changed-before-remove" && !purge) continue;
      for (const dryRun of [false, true]) {
        test(`${scenario} preserves foreign files when dryRun=${dryRun}, purge=${purge}`, async () => {
          // Given: a real install record and a hostile neighboring Lando 3 installation.
          const roots = makeUninstallRoots("lando-uninstall-record-");
          const bin =
            scenario === "no-record" ? join(roots.userDataRoot, "bin") : join(roots.root, "external");
          mkdirSync(bin, { recursive: true });
          const legacy = join(bin, "legacy-cli");
          const state = join(roots.root, ".lando");
          mkdirSync(state, { mode: 0o700 });
          writeFileSync(join(state, "state"), "legacy state", { mode: 0o600 });
          writeFileSync(legacy, "legacy executable", { mode: 0o755 });
          const binary = scenario === "foreign-basename" ? legacy : join(bin, "lando");
          if (binary !== legacy) writeFileSync(binary, "v4 executable", { mode: 0o755 });
          const bytes = readFileSync(binary);
          const record = join(roots.userDataRoot, "install", "record.json");
          mkdirSync(join(roots.userDataRoot, "install"), { recursive: true });
          if (scenario !== "no-record")
            writeFileSync(
              record,
              JSON.stringify({
                version: 1,
                data: {
                  executable: {
                    path: binary,
                    builds: [
                      {
                        sha256: createHash("sha256").update(bytes).digest("hex"),
                        size: bytes.length,
                        version: "4.2.0",
                      },
                    ],
                  },
                  shellProfiles: [],
                },
              }),
            );
          if (scenario === "digest-mismatch") writeFileSync(binary, "v4 drifted!!!");
          if (scenario === "missing") rmSync(binary);
          if (scenario === "invalid") writeFileSync(record, "not json");
          const before = existsSync(binary) ? readFileSync(binary) : undefined;
          const removals: string[] = [];
          if (scenario === "changed-before-remove")
            mkdirSync(join(roots.userDataRoot, "runtime"), { recursive: true });
          try {
            // When: uninstall plans from the install record and has no running-executable target.
            const result = await Effect.runPromise(
              uninstall(
                sandboxUninstallOptions(roots, {
                  yes: true,
                  dryRun,
                  purge,
                  listDiscoveredApps: async () => [],
                  teardownRuntimeService: async () => {
                    writeFileSync(binary, "v4 drifted!!!");
                    return { stopped: [], notStopped: [] };
                  },
                  remove: async (path) => {
                    removals.push(path);
                    rmSync(path, { recursive: true, force: true });
                  },
                }),
              ),
            );
            // Then: only proven ownership permits deletion; refusals retain repair evidence.
            const step = result.steps.find((entry) => entry.id === "installed-binary");
            const status =
              scenario === "owned" || scenario === "changed-before-remove"
                ? "owned"
                : scenario === "invalid"
                  ? "manual"
                  : scenario === "no-record" || scenario === "missing"
                    ? "skipped"
                    : "user-owned";
            expect(step?.status).toBe(status);
            if (scenario === "changed-before-remove" && !dryRun) expect(step?.outcome).toBe("manual");
            expect(result.failed).toBe(
              !dryRun &&
                ["foreign-basename", "digest-mismatch", "invalid", "changed-before-remove"].includes(
                  scenario,
                ),
            );
            if (scenario === "foreign-basename" || scenario === "digest-mismatch")
              expect(step?.detail).toContain(scenario);
            if (!dryRun && scenario === "changed-before-remove") {
              const { reportPath } = result;
              if (reportPath === undefined) throw new Error("Expected an incomplete uninstall report.");
              expect(JSON.parse(readFileSync(reportPath, "utf8"))).toMatchObject({ status: "failed" });
            }
            expect(result.steps.at(-1)?.id).toBe(purge ? "user-conf-root" : "install-record");
            if (dryRun) {
              expect(removals).toEqual([]);
              if (before !== undefined) expect(readFileSync(binary)).toEqual(before);
            } else if (scenario === "owned" || scenario === "missing") {
              expect(existsSync(binary)).toBe(false);
              expect(existsSync(record)).toBe(false);
              if (scenario === "owned") {
                expect(removals).toEqual([binary, record]);
                if (purge) expect(existsSync(roots.userDataRoot)).toBe(false);
              }
              removals.length = 0;
              const repeated = await Effect.runPromise(
                uninstall(
                  sandboxUninstallOptions(roots, {
                    yes: true,
                    purge,
                    listDiscoveredApps: async () => [],
                    remove: async (path) => {
                      removals.push(path);
                      rmSync(path, { recursive: true, force: true });
                    },
                  }),
                ),
              );
              expect(repeated.failed).toBe(false);
              expect(repeated.steps.find((entry) => entry.id === "installed-binary")).toMatchObject({
                status: "skipped",
                outcome: "skipped",
              });
              expect(repeated.steps.find((entry) => entry.id === "install-record")).toMatchObject({
                status: "skipped",
                outcome: "skipped",
              });
              expect(removals).toEqual([]);
            } else {
              expect(removals).not.toContain(binary);
              expect(existsSync(record)).toBe(scenario !== "no-record");
              if (scenario !== "changed-before-remove" && before !== undefined)
                expect(readFileSync(binary)).toEqual(before);
            }
            expect(readFileSync(legacy, "utf8")).toBe("legacy executable");
            expect(statSync(legacy).mode & 0o777).toBe(0o755);
            expect(statSync(state).mode & 0o777).toBe(0o700);
            expect(readFileSync(join(state, "state"), "utf8")).toBe("legacy state");
            expect(statSync(join(state, "state")).mode & 0o777).toBe(0o600);
          } finally {
            rmSync(roots.root, { recursive: true, force: true });
          }
        });
      }
    }
  }
});

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
};

const writeOverlayDiffTree = (runtimeDir: string): string => {
  const diffDir = join(runtimeDir, "storage", "overlay", "l", "abc123", "diff");
  mkdirSync(diffDir, { recursive: true });
  const blob = join(diffDir, "opaque");
  writeFileSync(blob, "overlay-blob");
  chmodSync(blob, 0o444);
  chmodSync(diffDir, 0o555);
  return diffDir;
};

describe("uninstall runtime overlay removal", () => {
  test("purge deletes overlay-like 555 diff dirs without a custom remove", async () => {
    const roots = makeUninstallRoots("lando-uninstall-overlay-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      mkdirSync(roots.userCacheRoot, { recursive: true });
      const runtimeDir = join(roots.userDataRoot, "runtime");
      writeOverlayDiffTree(runtimeDir);

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
          }),
        ),
      );

      expect(existsSync(runtimeDir)).toBe(false);
      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("managed unshare fallback invokes runtimeDir/bin/podman, never PATH podman", () => {
    const runtimeDir = "/tmp/lando-isolated-runtime";
    const privateRuntimeDir = "/tmp/lando-private-runtime";
    const invocation = managedPodmanUnshareRmInvocation(runtimeDir, runtimeDir, {
      privateRuntimeDir,
      hostEnv: { HOME: "/home/fixture" },
    });
    expect(invocation.command).toBe(join(runtimeDir, "bin", "podman"));
    expect(invocation.command).not.toBe("podman");
    expect(invocation.args).toEqual([
      "--root",
      join(runtimeDir, "storage"),
      "--runroot",
      join(runtimeDir, "run"),
      "--config",
      join(runtimeDir, "config"),
      "--storage-opt",
      `overlay.mount_program=${join(runtimeDir, "bin")}/fuse-overlayfs`,
      "unshare",
      "rm",
      "-rf",
      runtimeDir,
    ]);
    expect(invocation.env).toEqual({
      HOME: "/home/fixture",
      CONTAINERS_CONF: join(runtimeDir, "config", "containers.conf"),
      CONTAINERS_REGISTRIES_CONF: join(runtimeDir, "config", "registries.conf"),
      XDG_CONFIG_HOME: join(runtimeDir, "config"),
      DISABLE_HC_SYSTEMD: "true",
      LANDO_MANAGED_CONFIG_REVISION: "2-native-init",
      XDG_RUNTIME_DIR: privateRuntimeDir,
      PATH: join(runtimeDir, "bin"),
    });
    expect(invocation.env).not.toHaveProperty("CONTAINER_HOST");
  });

  test("defaultRemoveRuntimeDir invokes the managed podman unshare binary when present", async () => {
    const roots = makeUninstallRoots("lando-uninstall-unshare-");
    const previousPath = process.env.PATH;
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const binDir = join(runtimeDir, "bin");
      mkdirSync(binDir, { recursive: true });
      writeOverlayDiffTree(runtimeDir);

      const managedLog = join(roots.root, "managed-podman.log");
      const decoyDir = join(roots.root, "decoy-bin");
      mkdirSync(decoyDir, { recursive: true });
      const decoyLog = join(roots.root, "decoy-podman.log");
      writeFileSync(
        join(binDir, "podman"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "CONTAINERS_CONF=$CONTAINERS_CONF" >> "${managedLog}"`,
          `printf '%s\\n' "$0 $*" >> "${managedLog}"`,
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      writeFileSync(
        join(decoyDir, "podman"),
        ["#!/bin/sh", `printf '%s\\n' "$0 $*" >> "${decoyLog}"`, "exit 0", ""].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = decoyDir;

      await defaultRemoveRuntimeDir(runtimeDir, privateRuntimeTestDeps(runtimeDir));

      expect(existsSync(runtimeDir)).toBe(false);
      const managed = existsSync(managedLog) ? readFileSync(managedLog, "utf8") : "";
      expect(managed).toContain(join(binDir, "podman"));
      expect(managed).toContain(`CONTAINERS_CONF=${join(runtimeDir, "config", "containers.conf")}`);
      expect(managed).toContain(`--config ${join(runtimeDir, "config")}`);
      const storageUnshare = `unshare rm -rf ${join(runtimeDir, "storage")}`;
      const runtimeUnshare = `unshare rm -rf ${runtimeDir}`;
      expect(managed).toContain(storageUnshare);
      const storageIdx = managed.indexOf(storageUnshare);
      expect(managed.slice(storageIdx + storageUnshare.length)).toContain(runtimeUnshare);
      expect(existsSync(decoyLog)).toBe(false);
    } finally {
      if (previousPath === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = previousPath;
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("uninstall SIGTERMs a runtime/bin process without requiring system service argv", async () => {
    const roots = makeUninstallRoots("lando-uninstall-sleeper-");
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      mkdirSync(roots.userCacheRoot, { recursive: true });
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const binDir = join(runtimeDir, "bin");
      mkdirSync(binDir, { recursive: true });
      const sleeper = join(binDir, "sleeper");
      const sleepBin = existsSync("/bin/sleep") ? "/bin/sleep" : "/usr/bin/sleep";
      copyFileSync(sleepBin, sleeper);
      chmodSync(sleeper, 0o755);
      child = Bun.spawn([sleeper, "60"], { stdout: "ignore", stderr: "ignore" });
      const pid = child.pid;
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0)).not.toThrow();

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
          }),
        ),
      );

      expect(result.failed).toBe(false);
      expect(existsSync(runtimeDir)).toBe(false);
      await child.exited;
      expect(pidIsGone(pid)).toBe(true);
    } finally {
      if (child !== undefined) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already reaped by SIGTERM.
        }
        await child.exited;
      }
      await removeFixtureRoot(roots.root);
    }
  });

  test("runtime leftovers after the removal attempt fail closed", async () => {
    const roots = makeUninstallRoots("lando-uninstall-leftover-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      const runtimeDir = join(roots.userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(join(runtimeDir, "held"), "still-here");

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            remove: async () => {
              // Pretend success while leaving the runtime tree in place.
            },
          }),
        ),
      );

      expect(existsSync(runtimeDir)).toBe(true);
      expect(result.failed).toBe(true);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "failed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

describe("uninstall managed volume purge", () => {
  test("purge deletes managed volume data without a custom remove", async () => {
    const roots = makeUninstallRoots("lando-uninstall-volume-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      mkdirSync(roots.userCacheRoot, { recursive: true });
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const volumeFile = writeManagedVolumeTree(runtimeDir);
      writeFakeManagedPodman(
        join(runtimeDir, "bin"),
        ["#!/bin/sh", 'target=""', "for arg; do target=$arg; done", 'rm -rf "$target"', "exit 0", ""].join(
          "\n",
        ),
      );

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
          }),
        ),
      );

      expect(existsSync(volumeFile)).toBe(false);
      expect(existsSync(runtimeDir)).toBe(false);
      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge passes the invocation env to managed runtime unshare cleanup", async () => {
    const roots = makeUninstallRoots("lando-uninstall-invocation-env-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const binDir = join(runtimeDir, "bin");
      const runDir = join(runtimeDir, "run");
      const storageDir = join(runtimeDir, "storage");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runDir, { recursive: true });
      mkdirSync(storageDir, { recursive: true });
      mkdirSync(join(runtimeDir, "config"), { recursive: true });
      writeFileSync(join(storageDir, "storage.lock"), "");
      const privateBase = join(roots.root, "xdg-base");
      mkdirSync(privateBase, { mode: 0o700 });
      const privateDir = join(privateBase, privateRuntimeDirName(realpathSync(runtimeDir)));
      mkdirSync(privateDir, { mode: 0o700 });
      writeFileSync(join(runDir, "podman.pid"), "4321");
      writeFileSync(
        join(runDir, "podman.pid.launch.json"),
        JSON.stringify({ pid: 4321, env: { XDG_RUNTIME_DIR: privateDir } }),
      );
      const logPath = join(roots.root, "podman-env.log");
      writeFakeManagedPodman(binDir, `#!/bin/sh\nprintf 'HOME=%s\n' "$HOME" > "${logPath}"\nexit 0\n`);
      const { remove: _remove, ...options } = sandboxUninstallOptions(roots, {
        yes: true,
        purge: true,
        listDiscoveredApps: async () => [],
      });

      const result = await Effect.runPromise(
        uninstall({
          ...options,
          env: { HOME: "/uninstall/invocation-home", PATH: process.env.PATH, XDG_RUNTIME_DIR: privateBase },
        }),
      );

      expect(result.failed).toBe(false);
      expect(readFileSync(logPath, "utf8")).toContain("HOME=/uninstall/invocation-home");
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("defaultRemoveRuntimeDir unshares storage before the runtime tree", async () => {
    const roots = makeUninstallRoots("lando-uninstall-volume-order-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const storageDir = join(runtimeDir, "storage");
      const volumeFile = writeManagedVolumeTree(runtimeDir);
      writeFakeManagedPodman(
        join(runtimeDir, "bin"),
        [
          "#!/bin/sh",
          'target=""',
          "for arg; do target=$arg; done",
          `if [ "$target" = "${storageDir}" ]; then rm -rf "$target"; exit 0; fi`,
          `rm -f "${join(runtimeDir, "bin", "podman")}"`,
          "exit 1",
          "",
        ].join("\n"),
      );

      await defaultRemoveRuntimeDir(runtimeDir, {
        ...privateRuntimeTestDeps(runtimeDir),
        removeTree: async (path) => {
          if (existsSync(volumeFile)) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          await rm(path, { recursive: true, force: true });
        },
      });

      expect(existsSync(volumeFile)).toBe(false);
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("defaultRemoveRuntimeDir terminates private pause and removes private dir after purge", async () => {
    const roots = makeUninstallRoots("lando-uninstall-private-pause-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      mkdirSync(join(runtimeDir, "bin"), { recursive: true });
      mkdirSync(join(runtimeDir, "storage"), { recursive: true });
      writeFileSync(join(runtimeDir, "bin", "podman"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
      const privateRuntimeDir = join(roots.root, "private-runtime");
      mkdirSync(privateRuntimeDir, { recursive: true });
      const pauseCalls: string[] = [];
      const removed: string[] = [];

      await defaultRemoveRuntimeDir(runtimeDir, {
        preparePrivateRuntimeDir: async () => privateRuntimeDir,
        resolvePrivateRuntimeDir: async () => privateRuntimeDir,
        terminatePause: async (dir) => {
          pauseCalls.push(dir);
        },
        removePrivateRuntimeDir: async (dir) => {
          removed.push(dir);
        },
        unshareRm: async () => {},
        terminate: async () => {},
      });

      expect(pauseCalls).toEqual([privateRuntimeDir]);
      expect(removed).toEqual([privateRuntimeDir]);
      expect(existsSync(runtimeDir)).toBe(false);
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("defaultRemoveRuntimeDir reaps runtime/bin processes after the tree is gone", async () => {
    const roots = makeUninstallRoots("lando-uninstall-reap-after-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      mkdirSync(join(runtimeDir, "bin"), { recursive: true });
      mkdirSync(join(runtimeDir, "storage"), { recursive: true });
      writeFileSync(join(runtimeDir, "bin", "podman"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
      const calls: string[] = [];

      await defaultRemoveRuntimeDir(runtimeDir, {
        ...privateRuntimeTestDeps(runtimeDir),
        terminate: async (path) => {
          calls.push(`${existsSync(path) ? "present" : "absent"}:${path}`);
        },
        unshareRm: async () => {
          calls.push("unshare");
        },
        removeTree: async (path) => {
          calls.push("remove");
          await rm(path, { recursive: true, force: true });
        },
      });

      expect(calls[0]?.startsWith("present:")).toBe(true);
      expect(calls).toContain("unshare");
      expect(calls.at(-1)?.startsWith("absent:")).toBe(true);
      expect(existsSync(runtimeDir)).toBe(false);
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("defaultRemoveRuntimeDir leftover is UninstallRuntimeDirError for a held volume", async () => {
    const roots = makeUninstallRoots("lando-uninstall-volume-s2-direct-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const volumeFile = writeManagedVolumeTree(runtimeDir);
      writeFakeManagedPodman(join(runtimeDir, "bin"), "#!/bin/sh\nexit 1\n");
      const heldVolume: RemoveRuntimeDirDeps = {
        ...privateRuntimeTestDeps(runtimeDir),
        unshareRm: async () => {
          throw new Error("unshare failed");
        },
        removeTree: async () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      };

      const thrown = await defaultRemoveRuntimeDir(runtimeDir, heldVolume).then(
        () => {
          throw new Error("expected defaultRemoveRuntimeDir to reject");
        },
        (cause: unknown) => cause,
      );
      expect(thrown).toBeInstanceOf(UninstallRuntimeDirError);
      expect(thrown).toMatchObject({
        _tag: "UninstallRuntimeDirError",
        path: volumeFile,
        remediation: uninstallRuntimeDirRemediation(
          volumeFile,
          true,
          join(runtimeDir, "bin", "podman"),
          "linux",
        ),
      });
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge leftover volume fails runtime-service with UninstallRuntimeDirError", async () => {
    const roots = makeUninstallRoots("lando-uninstall-volume-s2-");
    try {
      mkdirSync(roots.userDataRoot, { recursive: true });
      mkdirSync(roots.userCacheRoot, { recursive: true });
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const volumeFile = writeManagedVolumeTree(runtimeDir);
      writeFakeManagedPodman(join(runtimeDir, "bin"), "#!/bin/sh\nexit 1\n");
      const heldVolume: RemoveRuntimeDirDeps = {
        ...privateRuntimeTestDeps(runtimeDir),
        unshareRm: async () => {
          throw new Error("unshare failed");
        },
        removeTree: async () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      };

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
            remove: (path) => defaultRemoveRuntimeDir(path, heldVolume),
          }),
        ),
      );

      expect(result.failed).toBe(true);
      const step = result.steps.find((entry) => entry.id === "runtime-service");
      expect(step).toMatchObject({ outcome: "failed" });
      const formatted = formatUninstallRuntimeDirStepError(
        leftoverUninstallRuntimeDirError(runtimeDir, existsSync),
      );
      expect(step?.error).toBe(formatted);
      expect(step?.error).toContain(volumeFile);
      expect(step?.error).toContain("lando uninstall --purge --yes");
    } finally {
      await chmodTreeUserWritable(roots.root);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

describe("uninstall keep-data ownership", () => {
  test("preserves the owned machine, its setup state, runtime, and host-proxy sessions", async () => {
    const roots = makeUninstallRoots("lando-uninstall-keep-machine-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      const providerDir = join(roots.userDataRoot, "providers", "provider-lando");
      const hostProxyDir = join(roots.userDataRoot, "run");
      for (const path of [runtimeDir, providerDir, hostProxyDir]) mkdirSync(path, { recursive: true });
      const setupState = join(providerDir, "setup-state.json");
      writeFileSync(setupState, '{"machine":{"name":"lando","createdByLando":true}}');
      const calls: string[] = [];
      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            keepData: true,
            readManagedProviderMachine: () => ({ ownership: "owned", name: "lando" }),
            teardownProviderMachines: async () => {
              calls.push("machine");
              return { removed: true, name: "lando" };
            },
            teardownRuntimeService: async () => {
              calls.push("runtime");
              return { stopped: [], notStopped: [] };
            },
            teardownHostProxySessions: async () => {
              calls.push("host-proxy");
            },
          }),
        ),
      );
      expect(result.failed).toBe(false);
      expect(calls).toEqual([]);
      for (const id of [
        "managed-provider-machines",
        "runtime-service",
        "managed-provider-runtime",
        "host-proxy-sessions",
      ]) {
        expect(result.steps.find((step) => step.id === id)).toMatchObject({
          status: "skipped",
          outcome: "skipped",
        });
      }
      expect(existsSync(setupState)).toBe(true);
      expect(existsSync(runtimeDir)).toBe(true);
      expect(existsSync(hostProxyDir)).toBe(true);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

describe("uninstall machine and runtime ordering", () => {
  test("removes the managed machine before runtime binaries", async () => {
    const roots = makeUninstallRoots("lando-uninstall-machine-order-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const calls: string[] = [];
      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            readManagedProviderMachine: () => ({ ownership: "owned", name: "lando" }),
            teardownProviderMachines: async () => {
              calls.push("machine");
              expect(existsSync(runtimeDir)).toBe(true);
              return { removed: true, name: "lando" };
            },
            teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
            terminateRuntimeBinProcesses: async () => {
              calls.push("processes");
            },
            remove: async (path) => {
              if (path === runtimeDir) calls.push("runtime");
              await rm(path, { recursive: true, force: true });
            },
          }),
        ),
      );
      expect(result.failed).toBe(false);
      expect(calls).toEqual(["machine", "processes", "runtime"]);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("keeps runtime binaries when machine teardown fails", async () => {
    const roots = makeUninstallRoots("lando-uninstall-machine-fail-");
    try {
      const runtimeDir = join(roots.userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            readManagedProviderMachine: () => ({ ownership: "owned", name: "lando" }),
            teardownProviderMachines: async () => {
              throw new Error("machine busy");
            },
          }),
        ),
      );
      expect(result.failed).toBe(true);
      expect(result.steps.find((step) => step.id === "managed-provider-machines")).toMatchObject({
        outcome: "failed",
        error: "machine busy",
      });
      expect(result.steps.some((step) => step.id === "runtime-service")).toBe(false);
      expect(existsSync(runtimeDir)).toBe(true);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});
describe("uninstall managed provider runtime path", () => {
  test("targets providers/provider-lando and does not skip when providers/lando is absent", async () => {
    const roots = makeUninstallRoots("lando-uninstall-provider-path-");
    try {
      const bundle = join(roots.userDataRoot, "providers", "provider-lando");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, "runtime-bundle.json"), "{}");

      const plan = await buildUninstallPlan(
        sandboxUninstallOptions(roots, {
          exists: (path: string) => path === bundle,
        }),
        "purge",
      );

      expect(plan.find((step) => step.id === "managed-provider-runtime")).toMatchObject({
        target: bundle,
        status: "owned",
      });
      expect(plan.find((step) => step.id === "managed-provider-runtime")?.target).toBe(
        join(roots.userDataRoot, "providers", "provider-lando"),
      );
      expect(plan.find((step) => step.id === "managed-provider-runtime")?.target).not.toBe(
        join(roots.userDataRoot, "providers", "lando"),
      );
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

describe("uninstall purge with coinciding roots", () => {
  const layouts: ReadonlyArray<readonly [string, () => ReturnType<typeof makeUninstallRoots>]> = [
    ["separate roots", () => makeUninstallRoots("lando-uninstall-roots-separate-")],
    ["macOS default roots", () => makeDarwinDefaultUninstallRoots()],
    [
      "a cache root equal to the data root",
      () => {
        const roots = makeUninstallRoots("lando-uninstall-roots-cache-");
        return { ...roots, userCacheRoot: roots.userDataRoot };
      },
    ],
    [
      "a data root inside the config root",
      () => {
        const roots = makeUninstallRoots("lando-uninstall-roots-nested-");
        return { ...roots, userDataRoot: join(roots.userConfRoot, "data") };
      },
    ],
  ];

  for (const [layout, makeRoots] of layouts) {
    test(`keeps a user's own file in the data root's bin with ${layout}`, async () => {
      const roots = makeRoots();
      const tool = join(roots.userDataRoot, "bin", "my-own-tool");
      const state = join(roots.userDataRoot, "owned-state");
      try {
        mkdirSync(join(roots.userDataRoot, "bin"), { recursive: true });
        writeFileSync(tool, "mine");
        writeFileSync(state, "purge me");

        const result = await Effect.runPromise(
          uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true })),
        );

        expect(readFileSync(tool, "utf8")).toBe("mine");
        expect(existsSync(state)).toBe(false);
        expect(result.steps.find((step) => step.id === "user-data-root")?.outcome).toBe("completed");
      } finally {
        rmSync(roots.root, { recursive: true, force: true });
      }
    });

    test(`removes every root with ${layout} when nothing preserves the data root`, async () => {
      const roots = makeRoots();
      try {
        mkdirSync(join(roots.userDataRoot, "bin"), { recursive: true });
        writeFileSync(join(roots.userDataRoot, "bin", "mkcert"), "mkcert");
        mkdirSync(roots.userConfRoot, { recursive: true });
        writeFileSync(join(roots.userConfRoot, "config.yml"), "{}\n");
        mkdirSync(roots.userCacheRoot, { recursive: true });

        const result = await Effect.runPromise(
          uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true })),
        );

        expect(result.failed).toBe(false);
        expect([roots.userDataRoot, roots.userConfRoot, roots.userCacheRoot].filter(existsSync)).toEqual([]);
      } finally {
        rmSync(roots.root, { recursive: true, force: true });
      }
    });
  }
});

describe("platform-specific uninstall helpers", () => {
  test("Windows leaves PowerShell profiles to the user", async () => {
    const roots = makeUninstallRoots("lando-uninstall-platform-helpers-");
    try {
      const plan = await buildUninstallPlan(sandboxUninstallOptions(roots), "keep-data", "win32");
      expect(plan.find((step) => step.id === "shell-entries")).toMatchObject({
        target: "PowerShell profiles",
        status: "manual",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

describe("uninstall shellenv profile strip", () => {
  test.skipIf(process.platform === "win32")(
    "purge leaves another installation's shell block but retires this executable",
    async () => {
      const roots = makeUninstallRoots();
      const { binary, record } = installLando(roots);
      const profile = [
        LANDO_SHELLENV_BEGIN,
        `export LANDO_USER_DATA_ROOT='${join(roots.root, "other-install")}'`,
        LANDO_SHELLENV_END,
        "",
      ].join("\n");
      writeFileSync(roots.shellProfilePath, profile);

      const result = await Effect.runPromise(
        uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true })),
      );

      expect(result.failed).toBe(false);
      expect(result.steps.find(({ id }) => id === "shell-entries")).toMatchObject({
        status: "user-owned",
        outcome: "manual",
      });
      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(profile);
      expect([binary, record].some(existsSync)).toBe(false);
    },
  );

  test("purge reports nested markers as manual without removing user text", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-malformed-");
    try {
      const original = [
        "# before",
        LANDO_SHELLENV_BEGIN,
        "# user text",
        LANDO_SHELLENV_BEGIN,
        `export LANDO_USER_DATA_ROOT='${roots.userDataRoot}'`,
        LANDO_SHELLENV_END,
        "# after",
        "",
      ].join("\n");
      writeFileSync(roots.shellProfilePath, original);
      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, { yes: true, purge: true, listDiscoveredApps: async () => [] }),
        ),
      );
      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(original);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "manual",
        outcome: "manual",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge strips the delimited block and keeps user lines", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-purge-");
    try {
      writeFileSync(
        roots.shellProfilePath,
        [
          "export USER_LINE=keep-me",
          LANDO_SHELLENV_BEGIN,
          `export LANDO_USER_DATA_ROOT='${roots.userDataRoot}'`,
          'export PATH="${LANDO_USER_DATA_ROOT}/bin:${PATH}"',
          LANDO_SHELLENV_END,
          "export AFTER=still-here",
          "",
        ].join("\n"),
      );

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
          }),
        ),
      );

      expect(result.failed).toBe(false);
      const rewritten = readFileSync(roots.shellProfilePath, "utf8");
      expect(rewritten).toContain("export USER_LINE=keep-me");
      expect(rewritten).toContain("export AFTER=still-here");
      expect(rewritten).not.toContain(LANDO_SHELLENV_BEGIN);
      expect(rewritten).not.toContain(LANDO_SHELLENV_END);
      expect(rewritten).not.toContain("LANDO_USER_DATA_ROOT");
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "owned",
        outcome: "completed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test.each([
    ["fish", (root: string) => `set -gx LANDO_USER_DATA_ROOT '${root}'`],
    ["csh", (root: string) => `setenv LANDO_USER_DATA_ROOT '${root}';`],
  ])("purge strips this install's %s block and keeps another data root's", async (_shell, assignment) => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-dialect-");
    try {
      const foreign = [LANDO_SHELLENV_BEGIN, assignment("/elsewhere/lando"), LANDO_SHELLENV_END];
      writeFileSync(
        roots.shellProfilePath,
        [
          "# user line",
          LANDO_SHELLENV_BEGIN,
          assignment(roots.userDataRoot),
          LANDO_SHELLENV_END,
          ...foreign,
          "",
        ].join("\n"),
      );

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, { yes: true, purge: true, listDiscoveredApps: async () => [] }),
        ),
      );

      expect(result.failed).toBe(false);
      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(["# user line", ...foreign, ""].join("\n"));
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "owned",
        outcome: "completed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("keep-data leaves the shellenv block in the profile", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-keep-");
    try {
      const original = [
        "export USER_LINE=keep-me",
        LANDO_SHELLENV_BEGIN,
        "export LANDO_USER_DATA_ROOT='/tmp/lando'",
        LANDO_SHELLENV_END,
        "",
      ].join("\n");
      writeFileSync(roots.shellProfilePath, original);

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            keepData: true,
          }),
        ),
      );

      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(original);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "manual",
        outcome: "manual",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge strips readable profiles when another recorded profile is unreadable", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-partial-");
    const binary = join(roots.root, "external", "lando");
    const record = join(roots.userDataRoot, "install", "record.json");
    const unreadable = join(roots.root, "unreadable.rc");
    const block = [
      LANDO_SHELLENV_BEGIN,
      `export LANDO_USER_DATA_ROOT='${roots.userDataRoot}'`,
      LANDO_SHELLENV_END,
      "",
    ].join("\n");
    try {
      mkdirSync(join(roots.root, "external"), { recursive: true });
      mkdirSync(join(roots.userDataRoot, "install"), { recursive: true });
      writeFileSync(binary, "v4 executable", { mode: 0o755 });
      writeFileSync(roots.shellProfilePath, block);
      writeFileSync(unreadable, block);
      const bytes = readFileSync(binary);
      writeFileSync(
        record,
        JSON.stringify({
          version: 1,
          data: {
            executable: {
              path: binary,
              builds: [
                {
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  size: bytes.length,
                  version: "4.2.0",
                },
              ],
            },
            shellProfiles: [
              { path: roots.shellProfilePath, blockSha256: "a".repeat(64) },
              { path: unreadable, blockSha256: "b".repeat(64) },
            ],
          },
        }),
      );

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
            readText: (path) => {
              if (path === unreadable) throw new Error("denied");
              return readFileSync(path, "utf8");
            },
          }),
        ),
      );

      expect(result.failed).toBe(false);
      expect(readFileSync(roots.shellProfilePath, "utf8")).not.toContain(LANDO_SHELLENV_BEGIN);
      expect(readFileSync(unreadable, "utf8")).toContain(LANDO_SHELLENV_BEGIN);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        outcome: "manual",
      });
      for (const id of ["install-record", "user-data-root"]) {
        expect(result.steps.find((step) => step.id === id)).toMatchObject({
          status: "owned",
          outcome: "completed",
        });
      }
      expect(existsSync(record)).toBe(false);
      expect(existsSync(binary)).toBe(false);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge preserves foreign files in the default bin with and without an install record", async () => {
    const roots = makeUninstallRoots("lando-uninstall-purge-bin-");
    const sentinel = join(roots.userDataRoot, "bin", "lando.bak");
    const legacy = join(roots.root, "lando");
    try {
      const { binary, record } = installLando(roots);
      const workspace = installWorkspace(binary);
      const bytes = readFileSync(binary);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const previous = join(workspace, process.platform === "win32" ? `${digest}.exe` : digest);
      const notes = join(workspace, "notes.txt");
      mkdirSync(workspace, { mode: 0o700 });
      writeFileSync(previous, bytes, { mode: 0o700 });
      writeFileSync(notes, "foreign workspace file");
      writeFileSync(sentinel, "previous binary");
      writeFileSync(legacy, "legacy executable", { mode: 0o755 });

      const purge = () =>
        Effect.runPromise(uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true })));
      const result = await purge();

      expect(result.failed).toBe(false);
      expect([binary, record, previous].filter(existsSync)).toEqual([]);
      expect(readFileSync(sentinel, "utf8")).toBe("previous binary");
      expect(readFileSync(notes, "utf8")).toBe("foreign workspace file");
      expect(readFileSync(legacy, "utf8")).toBe("legacy executable");
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        status: "owned",
        outcome: "completed",
      });
      expect(result.steps.filter((step) => step.outcome === "completed").at(-1)?.id).toBe("install-record");

      expect((await purge()).failed).toBe(false);
      expect(readFileSync(sentinel, "utf8")).toBe("previous binary");
      expect(readFileSync(notes, "utf8")).toBe("foreign workspace file");
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge removes a setup data root that has no record and only managed bin tools", async () => {
    const roots = makeUninstallRoots("lando-uninstall-purge-setup-");
    const bin = join(roots.userDataRoot, "bin");
    const legacy = join(roots.root, "lando");
    try {
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "mkcert"), "mkcert", { mode: 0o755 });
      writeFileSync(join(bin, "mkcert.sha256"), "abc");
      writeFileSync(join(bin, ".mkcert.version"), "1.4.4");
      writeFileSync(legacy, "legacy executable", { mode: 0o755 });

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            purge: true,
            listDiscoveredApps: async () => [],
          }),
        ),
      );

      expect(result.failed).toBe(false);
      expect(existsSync(roots.userDataRoot)).toBe(false);
      expect(readFileSync(legacy, "utf8")).toBe("legacy executable");
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        outcome: "completed",
      });
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("keep-data retires the install record while leaving the shellenv block", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-record-");
    const binary = join(roots.root, "external", "lando");
    const record = join(roots.userDataRoot, "install", "record.json");
    const block = [
      "export USER_LINE=keep-me",
      LANDO_SHELLENV_BEGIN,
      "export LANDO_USER_DATA_ROOT='/tmp/lando'",
      LANDO_SHELLENV_END,
      "",
    ].join("\n");
    try {
      mkdirSync(join(roots.root, "external"), { recursive: true });
      mkdirSync(join(roots.userDataRoot, "install"), { recursive: true });
      writeFileSync(binary, "v4 executable", { mode: 0o755 });
      writeFileSync(roots.shellProfilePath, block);
      const bytes = readFileSync(binary);
      writeFileSync(
        record,
        JSON.stringify({
          version: 1,
          data: {
            executable: {
              path: binary,
              builds: [
                {
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  size: bytes.length,
                  version: "4.2.0",
                },
              ],
            },
            shellProfiles: [{ path: roots.shellProfilePath, blockSha256: "a".repeat(64) }],
          },
        }),
      );

      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            keepData: true,
          }),
        ),
      );

      expect(result.failed).toBe(false);
      expect(existsSync(binary)).toBe(false);
      expect(existsSync(record)).toBe(false);
      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(block);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "manual",
        outcome: "manual",
      });
      expect(result.steps.find((step) => step.id === "install-record")).toMatchObject({
        outcome: "completed",
      });

      const repeated = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            yes: true,
            keepData: true,
          }),
        ),
      );
      expect(repeated.failed).toBe(false);
      expect(repeated.steps.find((step) => step.id === "installed-binary")).toMatchObject({
        status: "skipped",
        outcome: "skipped",
      });
      expect(repeated.steps.find((step) => step.id === "install-record")).toMatchObject({
        status: "skipped",
        outcome: "skipped",
      });
      expect(readFileSync(roots.shellProfilePath, "utf8")).toBe(block);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("defaultShellProfilePath prefers LANDO_SHELL_PROFILE when set", () => {
    expect(
      defaultShellProfilePath(
        {
          LANDO_SHELL_PROFILE: "/tmp/custom.rc",
          HOME: "/home/me",
          SHELL: "/bin/bash",
        },
        () => false,
      ),
    ).toBe("/tmp/custom.rc");
  });

  test("defaultShellProfilePath falls back to the shell-specific default profile", () => {
    expect(defaultShellProfilePath({ HOME: "/home/me", SHELL: "/bin/zsh" }, () => false)).toBe(
      "/home/me/.zshrc",
    );
    expect(defaultShellProfilePath({ HOME: "/home/me", SHELL: "/bin/bash" }, () => false)).toBe(
      "/home/me/.bashrc",
    );
    expect(defaultShellProfilePath({ HOME: "/home/me" }, () => false)).toBe("/home/me/.profile");
  });

  test("purge strips LANDO_SHELL_PROFILE when that env is set", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-env-");
    const sandboxHome = join(roots.root, "home");
    const customProfile = join(roots.root, "custom.rc");
    mkdirSync(sandboxHome, { recursive: true });
    const original = [
      "export USER_LINE=keep-me",
      LANDO_SHELLENV_BEGIN,
      `export LANDO_USER_DATA_ROOT='${roots.userDataRoot}'`,
      LANDO_SHELLENV_END,
      "export AFTER=still-here",
      "",
    ].join("\n");
    writeFileSync(customProfile, original);
    writeFileSync(join(sandboxHome, ".bashrc"), original);

    const previousProfile = process.env.LANDO_SHELL_PROFILE;
    const previousHome = process.env.HOME;
    const previousShell = process.env.SHELL;
    try {
      process.env.LANDO_SHELL_PROFILE = customProfile;
      process.env.HOME = sandboxHome;
      process.env.SHELL = "/bin/bash";

      const result = await Effect.runPromise(
        uninstall({
          userDataRoot: roots.userDataRoot,
          userCacheRoot: roots.userCacheRoot,
          userConfRoot: roots.userConfRoot,
          yes: true,
          purge: true,
          listDiscoveredApps: async () => [],
        }),
      );

      expect(result.failed).toBe(false);
      const rewritten = readFileSync(customProfile, "utf8");
      expect(rewritten).toContain("export USER_LINE=keep-me");
      expect(rewritten).toContain("export AFTER=still-here");
      expect(rewritten).not.toContain(LANDO_SHELLENV_BEGIN);
      expect(readFileSync(join(sandboxHome, ".bashrc"), "utf8")).toBe(original);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "owned",
        outcome: "completed",
        target: customProfile,
      });
    } finally {
      restoreEnv("LANDO_SHELL_PROFILE", previousProfile);
      restoreEnv("HOME", previousHome);
      restoreEnv("SHELL", previousShell);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("purge still strips the default POSIX profile when LANDO_SHELL_PROFILE is unset", async () => {
    const roots = makeUninstallRoots("lando-uninstall-shellenv-default-");
    const sandboxHome = join(roots.root, "home");
    const defaultProfile = join(sandboxHome, ".bashrc");
    mkdirSync(sandboxHome, { recursive: true });
    writeFileSync(
      defaultProfile,
      [
        "export USER_LINE=keep-me",
        LANDO_SHELLENV_BEGIN,
        `export LANDO_USER_DATA_ROOT='${roots.userDataRoot}'`,
        LANDO_SHELLENV_END,
        "",
      ].join("\n"),
    );

    const previousProfile = process.env.LANDO_SHELL_PROFILE;
    const previousHome = process.env.HOME;
    const previousShell = process.env.SHELL;
    try {
      Reflect.deleteProperty(process.env, "LANDO_SHELL_PROFILE");
      process.env.HOME = sandboxHome;
      process.env.SHELL = "/bin/bash";

      const result = await Effect.runPromise(
        uninstall({
          userDataRoot: roots.userDataRoot,
          userCacheRoot: roots.userCacheRoot,
          userConfRoot: roots.userConfRoot,
          yes: true,
          purge: true,
          listDiscoveredApps: async () => [],
        }),
      );

      expect(result.failed).toBe(false);
      expect(readFileSync(defaultProfile, "utf8")).not.toContain(LANDO_SHELLENV_BEGIN);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        status: "owned",
        outcome: "completed",
        target: defaultProfile,
      });
    } finally {
      restoreEnv("LANDO_SHELL_PROFILE", previousProfile);
      restoreEnv("HOME", previousHome);
      restoreEnv("SHELL", previousShell);
      rmSync(roots.root, { recursive: true, force: true });
    }
  });

  test("discovery failure detail avoids a doubled period when the error ends with a period", async () => {
    const roots = makeUninstallRoots("lando-uninstall-discovery-period-");
    try {
      const result = await Effect.runPromise(
        uninstall(
          sandboxUninstallOptions(roots, {
            dryRun: true,
            purge: true,
            listDiscoveredApps: async () => {
              throw new Error("Cannot query runtime; retry.");
            },
          }),
        ),
      );
      const step = result.steps.find((entry) => entry.id === "running-apps");
      expect(step?.detail).toBe(
        "Cannot verify whether Lando apps are running; discovery failed: Cannot query runtime; retry. Uninstall cannot proceed safely.",
      );
      expect(step?.detail).not.toContain("retry..");
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
});

const pidIsGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
