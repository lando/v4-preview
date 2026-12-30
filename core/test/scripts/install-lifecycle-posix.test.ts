import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeInstallRecord } from "@lando/engine/install/record";
import { Effect, Schema } from "effect";
import { prepareLifecycleDistribution } from "../../../scripts/install-lifecycle-journey-install.ts";
import {
  assertLifecycleExecutable,
  buildLifecycleCandidate,
  exerciseLifecycleReplacement,
} from "../../../scripts/install-lifecycle-journey-update.ts";
import { compileCliTo } from "../_support/compiled-cli.ts";
import {
  makeTempRoot,
  runLifecycleChild,
  sandboxUninstallIo,
  tempRoots,
  uninstall,
} from "./install-lifecycle-support.ts";

const DryRunEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.Struct({
      dryRun: Schema.Boolean,
      mode: Schema.String,
      steps: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          status: Schema.String,
          target: Schema.String,
        }),
      ),
    }),
  }),
);

afterAll(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("hostile Lando 3 lifecycle", () => {
  const initialVersion = "4.0.0-lifecycle.1";
  let binary: string;
  let build: Awaited<ReturnType<typeof buildLifecycleCandidate>>;
  beforeAll(async () => {
    const root = await makeTempRoot();
    binary = join(root, "lando");
    await compileCliTo(binary, { ...process.env, LANDO_RELEASE_VERSION: initialVersion });
    build = await buildLifecycleCandidate(
      async (id, argv) => {
        const result = await runLifecycleChild(argv, process.env);
        expect(result.exitCode, `${id}: ${result.stderr}`).toBe(0);
        return result.stdout;
      },
      root,
      initialVersion,
    );
  }, 120_000);

  test.each(["regular", "symlink"] as const)(
    "preserves a %s Lando 3 install across the Lando 4 lifecycle",
    async (kind) => {
      // Given (phase 0) one hostile installation, retained throughout every phase.
      const root = await makeTempRoot();
      const legacyDir = join(root, "legacy-bin");
      const installDir = join(root, "bin");
      const dataRoot = join(root, "data");
      const cacheRoot = join(root, "cache");
      const confRoot = join(root, "conf");
      const legacyPath = join(legacyDir, "lando");
      const destination = join(installDir, "lando");
      const recordPath = join(dataRoot, "install", "record.json");
      const legacyState = join(legacyDir, ".lando");
      const profilePath = join(root, ".profile");
      const profileBytes = Buffer.from(
        '# >>> LANDO shellenv >>>\nexport PATH="/legacy/lando/bin:$PATH"\n# <<< LANDO shellenv <<<\nexport USER_AUTHORED=keep\n',
      );
      await mkdir(legacyDir);
      switch (kind) {
        case "regular":
          await writeFile(legacyPath, "distinctive Lando 3 bytes", { mode: 0o700 });
          break;
        case "symlink": {
          const target = join(root, "legacy-target");
          await writeFile(target, "distinctive Lando 3 bytes", { mode: 0o700 });
          await symlink(target, legacyPath);
          break;
        }
        default: {
          const exhaustive: never = kind;
          throw new Error(`Unexpected legacy kind: ${exhaustive}`);
        }
      }
      await mkdir(legacyState, { mode: 0o700 });
      await writeFile(join(legacyState, "state"), "lando3 state", { mode: 0o600 });
      await writeFile(profilePath, profileBytes);
      const snapshotLegacy = async () => {
        const entry = await lstat(legacyPath);
        const link = entry.isSymbolicLink() ? await readlink(legacyPath) : undefined;
        return {
          mode: entry.mode & 0o777,
          isFile: entry.isFile(),
          isSymbolicLink: entry.isSymbolicLink(),
          link,
          bytes: await readFile(link ?? legacyPath),
          targetMode: (await lstat(link ?? legacyPath)).mode & 0o777,
          directoryMode: (await lstat(legacyState)).mode & 0o777,
          stateMode: (await lstat(join(legacyState, "state"))).mode & 0o777,
          stateBytes: await readFile(join(legacyState, "state")),
          profileBytes: await readFile(profilePath),
        };
      };
      const assertLegacyUnchanged = async (
        before: Awaited<ReturnType<typeof snapshotLegacy>>,
        phase: string,
      ) => {
        expect(await snapshotLegacy(), `Lando 3 preservation: ${phase}`).toEqual(before);
      };
      const before = await snapshotLegacy();
      const env = {
        HOME: root,
        LANDO_USER_DATA_ROOT: dataRoot,
        LANDO_USER_CACHE_ROOT: cacheRoot,
        LANDO_USER_CONF_ROOT: confRoot,
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        LANDO_SHELL_PROFILE: profilePath,
        PATH: join(root, "no-host-runtimes"),
        // shellenv prints the syntax of $SHELL; this journey reads POSIX.
        SHELL: "/bin/sh",
      };
      const shellenvCmd = [process.execPath, join(import.meta.dirname, "../../bin/lando.ts"), "shellenv"];

      // When (phase 1) installing in a separate directory through the real POSIX installer.
      const fixture = await prepareLifecycleDistribution(binary, root, initialVersion);
      const installed = await runLifecycleChild(fixture.argv, {
        ...env,
        ...fixture.env,
        LANDO_INSTALL_DIR: installDir,
        PATH: `${legacyDir}:${process.env.PATH ?? ""}`,
      });
      // Then only the recorded Lando 4 executable is published.
      expect(installed.exitCode, installed.stderr).toBe(0);
      assertLifecycleExecutable(recordPath, destination, fixture.sha256);
      expect((await lstat(destination)).isFile()).toBe(true);
      expect((await lstat(destination)).mode & 0o777).toBe(0o755);
      const record = await Effect.runPromise(
        decodeInstallRecord(await readFile(recordPath, "utf8"), recordPath),
      );
      expect(record.data.executable).toEqual({
        path: destination,
        builds: [{ version: initialVersion, sha256: fixture.sha256, size: Bun.file(binary).size }],
      });
      expect((await lstat(recordPath)).mode & 0o777).toBe(0o600);
      await assertLegacyUnchanged(before, "install");

      // When (phase 2) shellenv reads the real install record.
      const shellenv = await runLifecycleChild(shellenvCmd, env);
      // Then PATH uses the recorded directory, not the default.
      expect(shellenv.exitCode).toBe(0);
      expect(shellenv.stdout).toContain("export LANDO_USER_DATA_ROOT=");
      expect(shellenv.stdout).toContain(installDir);
      expect(shellenv.stdout).not.toContain(join(dataRoot, "bin"));
      await assertLegacyUnchanged(before, "shellenv");

      // When (phase 3) the real CLI plans a dry-run without host runtimes on PATH.
      const dryRun = await runLifecycleChild([destination, "uninstall", "--dry-run", "--format=json"], env);
      // Then the machine envelope names only the owned binary.
      expect(dryRun.exitCode, dryRun.stderr || dryRun.stdout).toBe(0);
      const envelope = Schema.decodeUnknownSync(DryRunEnvelope)(dryRun.stdout);
      expect(envelope.ok).toBe(true);
      expect(envelope.result).toMatchObject({ dryRun: true, mode: "keep-data" });
      expect(envelope.result.steps.find((step) => step.id === "installed-binary")).toMatchObject({
        status: "owned",
        target: destination,
      });
      expect(envelope.result.steps.some((step) => step.id === "install-record")).toBe(true);
      expect(envelope.result.steps.some((step) => step.target === legacyPath)).toBe(false);
      await assertLegacyUnchanged(before, "dry-run");

      // When (phase 4) the replacement is interrupted, retried, rolled back, and reapplied.
      const foreignBackup = join(installDir, "lando.bak");
      await writeFile(foreignBackup, "unmanaged backup");
      await exerciseLifecycleReplacement(
        async (id, argv, expected) => {
          const result = await runLifecycleChild(argv, env);
          if (expected === "killed") expect(result.signal, result.stderr).toBe("SIGKILL");
          else expect(result.exitCode, `${id}: ${result.stderr}`).toBe(0);
          await assertLegacyUnchanged(before, id);
          return result.stdout;
        },
        { installed: destination, recordFile: recordPath },
        build,
      );
      await expect(lstat(join(legacyDir, "lando.bak"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(recordPath)).mode & 0o777).toBe(0o600);

      // When (phase 5) shellenv consults the refreshed proof.
      const afterUpdate = await runLifecycleChild(shellenvCmd, env);
      // Then it still exports the recorded directory.
      expect(afterUpdate.exitCode).toBe(0);
      expect(afterUpdate.stdout).toContain("export LANDO_USER_DATA_ROOT=");
      expect(afterUpdate.stdout).toContain(installDir);
      expect(afterUpdate.stdout).not.toContain(join(dataRoot, "bin"));
      await assertLegacyUnchanged(before, "shellenv-after-update");

      {
        const options = {
          yes: true,
          userDataRoot: dataRoot,
          userCacheRoot: cacheRoot,
          userConfRoot: confRoot,
          ...sandboxUninstallIo(root),
          reportFallbackDir: root,
        };
        // When (phase 6) uninstall executes with every host teardown seam inert.
        const removed = await Effect.runPromise(uninstall(options));
        // Then ownership bounds deletion and the record is retired last.
        expect(removed).toMatchObject({ failed: false, mode: "keep-data" });
        expect(removed.steps.find((step) => step.id === "installed-binary")).toMatchObject({
          status: "owned",
          outcome: "completed",
          target: destination,
        });
        expect(removed.steps.find((step) => step.id === "install-record")).toMatchObject({
          outcome: "completed",
        });
        expect(removed.steps.filter((step) => step.outcome === "completed").at(-1)?.id).toBe(
          "install-record",
        );
        await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(lstat(recordPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(foreignBackup, "utf8")).toBe("unmanaged backup");
        const remaining = ["lando.bak"];
        expect((await readdir(installDir)).sort()).toEqual(remaining);
        expect(await readFile(profilePath)).toEqual(profileBytes);
        await assertLegacyUnchanged(before, "uninstall");

        // When (phase 7) the exact same uninstall runs again.
        const again = await Effect.runPromise(uninstall(options));
        // Then absent ownership is skipped, without touching the legacy installation.
        expect(again.failed).toBe(false);
        expect(again.steps.find((step) => step.id === "installed-binary")?.status).toBe("skipped");
        expect(again.steps.find((step) => step.id === "install-record")?.status).toBe("skipped");
        expect((await readdir(installDir)).sort()).toEqual(remaining);
        await assertLegacyUnchanged(before, "uninstall-again");
      }

      // When (phase 8) shellenv runs without an install record.
      const fallback = await runLifecycleChild(shellenvCmd, env);
      // Then it stops exporting the formerly recorded directory.
      expect(fallback.exitCode).toBe(0);
      expect(fallback.stdout).not.toContain(installDir);
      expect(fallback.stdout).toContain(join(dataRoot, "bin"));
      await assertLegacyUnchanged(before, "shellenv-after-uninstall");
    },
    120_000,
  );
});
