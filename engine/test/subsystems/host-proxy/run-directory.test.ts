import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { writeHostProxyCredentials } from "../../../src/subsystems/host-proxy/credentials-file.ts";
import {
  ensureHostProxyContainerDirectory,
  hostProxyContainerGeneration,
  removeHostProxyRunDirectory,
  resetHostProxyRunDirectory,
} from "../../../src/subsystems/host-proxy/run-directory.ts";

const access: PrivateFileAccess = { enforce: async () => undefined, verify: async () => undefined };

test.skipIf(process.platform === "win32")(
  "replacing a worker keeps the container-facing directory running containers bind, and its generation",
  async () => {
    // Given a run directory holding worker state and a dead session's container-facing files.
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
    const runDir = join(root, "run");
    try {
      const containerDir = await ensureHostProxyContainerDirectory(runDir);
      const before = await lstat(containerDir);
      const generation = await hostProxyContainerGeneration(runDir);
      await writeFile(join(runDir, "worker.json"), "{}");
      await writeFile(join(runDir, "lando"), "shim");
      await writeFile(join(containerDir, "sock"), "dead socket");
      await writeFile(join(containerDir, "credentials"), "{}");
      // When the successor clears the run directory.
      await resetHostProxyRunDirectory(runDir, access);
      // Then only the same container-facing directory survives, holding only its unchanged generation.
      expect(await readdir(runDir)).toEqual(["container"]);
      expect((await lstat(containerDir)).ino).toBe(before.ino);
      expect(await readdir(containerDir)).toEqual([".generation"]);
      expect(await ensureHostProxyContainerDirectory(runDir)).toBe(containerDir);
      expect((await lstat(containerDir)).ino).toBe(before.ino);
      expect(await hostProxyContainerGeneration(runDir)).toBe(generation);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a container-facing directory gets one read-only generation when it is created",
  async () => {
    // Given a fresh run directory.
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
    const runDir = join(root, "run");
    try {
      // When sessions ensure its container-facing directory, concurrently and again later.
      const [first, second] = await Promise.all([
        hostProxyContainerGeneration(runDir),
        hostProxyContainerGeneration(runDir),
      ]);
      await ensureHostProxyContainerDirectory(runDir);
      // Then every caller sees one generation, published once as a read-only file with no staging left.
      expect(second).toBe(first);
      expect(first).toMatch(/^[0-9a-f]{32}$/u);
      expect(await hostProxyContainerGeneration(runDir)).toBe(first);
      expect(await readdir(join(runDir, "container"))).toEqual([".generation"]);
      expect((await lstat(join(runDir, "container", ".generation"))).mode & 0o777).toBe(0o444);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

for (const damage of ["permissive directory", "tampered generation"] as const) {
  test.skipIf(process.platform === "win32")(
    `a run directory with a ${damage} is removed whole and recreated under a new generation`,
    async () => {
      // Given a container-facing directory another user could change, or whose generation was rewritten.
      const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
      const runDir = join(root, "run");
      try {
        const containerDir = await ensureHostProxyContainerDirectory(runDir);
        const generation = await hostProxyContainerGeneration(runDir);
        switch (damage) {
          case "permissive directory":
            await chmod(containerDir, 0o777);
            break;
          case "tampered generation":
            await chmod(join(containerDir, ".generation"), 0o644);
            await writeFile(join(containerDir, ".generation"), "not a generation");
            break;
          default:
            return damage satisfies never;
        }
        // When the successor clears the run directory.
        await resetHostProxyRunDirectory(runDir, access);
        // Then nothing is kept, and the next session's directory is a new generation.
        expect(await readdir(root)).toEqual([]);
        expect(await hostProxyContainerGeneration(runDir)).not.toBe(generation);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

/** What re-applying the directory rule does on Windows to a container-facing directory left without access. */
const restoringAccess = (runDir: string): PrivateFileAccess => ({
  enforce: async (path, kind) => {
    if (path === runDir && kind === "directory") await chmod(join(runDir, "container"), 0o711);
  },
  verify: async () => undefined,
});

for (const [action, clear] of [
  ["resets", resetHostProxyRunDirectory],
  ["removes", removeHostProxyRunDirectory],
] as const) {
  test.skipIf(process.platform === "win32")(
    `${action} a run directory whose container-facing directory denies its own owner`,
    async () => {
      // Given a container-facing directory its owner cannot read, as an earlier Lando left on Windows.
      const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
      const runDir = join(root, "run");
      try {
        const containerDir = await ensureHostProxyContainerDirectory(runDir);
        const generation = await hostProxyContainerGeneration(runDir);
        await writeFile(join(containerDir, "credentials"), "{}");
        await chmod(containerDir, 0);
        // When the run directory is cleared.
        await clear(runDir, restoringAccess(runDir));
        // Then access is restored first, so nothing is left for the user to delete.
        if (action === "removes") expect(await readdir(root)).toEqual([]);
        else {
          expect(await readdir(containerDir)).toEqual([".generation"]);
          expect(await hostProxyContainerGeneration(runDir)).toBe(generation);
        }
      } finally {
        await chmod(join(runDir, "container"), 0o711).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test.skipIf(process.platform !== "win32")(
  "a session publishes again into a Windows run directory whose rule was not inherited",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
    const runDir = join(root, "run");
    const credentials = (token: string) => ({ app: "demo", session: "session", token });
    const read = () => Bun.file(join(runDir, "container", "credentials")).json();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const native = yield* PrivateFileAccessService;
          // Given the rule an earlier Lando applied: this user only, not inherited.
          yield* Effect.promise(() => ensureHostProxyContainerDirectory(runDir));
          const legacy = Bun.spawnSync([
            "icacls",
            runDir,
            "/inheritance:r",
            "/grant:r",
            `${process.env.USERDOMAIN}\\${process.env.USERNAME}:F`,
          ]);
          expect(legacy.exitCode, legacy.stderr.toString()).toBe(0);
          yield* Effect.promise(() => expect(readdir(join(runDir, "container"))).rejects.toThrow("EPERM"));
          // When the next start clears the directory and publishes, twice.
          for (const token of ["first", "second"]) {
            yield* Effect.promise(() => resetHostProxyRunDirectory(runDir, native));
            yield* writeHostProxyCredentials(runDir, credentials(token));
            expect(yield* Effect.promise(read)).toMatchObject({ token });
          }
          yield* Effect.promise(() => removeHostProxyRunDirectory(runDir, native));
          expect(yield* Effect.promise(() => readdir(root))).toEqual([]);
        }).pipe(Effect.provide(PrivateFileAccessService.layer), Effect.scoped),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
