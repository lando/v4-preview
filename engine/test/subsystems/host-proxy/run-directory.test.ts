import { expect, spyOn, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { applyEarlierDirectoryRule, windowsAccessRules } from "@lando/state-store/testing";
import { Effect } from "effect";
import { writeHostProxyCredentials } from "../../../src/subsystems/host-proxy/credentials-file.ts";
import {
  ensureHostProxyContainerDirectory,
  hostProxyContainerGeneration,
  removeHostProxyRunDirectory,
  resetHostProxyRunDirectory,
} from "../../../src/subsystems/host-proxy/run-directory.ts";
import { installHostProxyShim } from "../../../src/subsystems/host-proxy/transport-shim.ts";

const access: PrivateFileAccess = { enforce: async () => undefined, verify: async () => undefined };

test.skipIf(process.platform === "win32")(
  "clearing a run directory keeps what containers bind and removes the socket and credentials",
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
      // Then only what a stopped container binds survives: the shim, and the same container-facing
      // directory holding only its unchanged generation.
      expect((await readdir(runDir)).sort()).toEqual(["container", "lando"]);
      expect(await readFile(join(runDir, "lando"), "utf8")).toBe("shim");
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

test("the shim replaces a directory an engine made in its place", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
  try {
    const shim = join(root, "run/lando");
    await mkdir(shim, { recursive: true });
    await writeFile(join(root, "helper"), "helper");
    await Effect.runPromise(installHostProxyShim(join(root, "helper"), shim));
    expect(await readFile(shim, "utf8")).toBe("helper");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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

/** A Windows access worker that times out once: it says nothing about the directory. */
const failingOnce = (operation: "enforce" | "verify"): PrivateFileAccess => {
  let failed = false;
  const fail = async () => {
    if (failed) return;
    failed = true;
    throw new Error("access worker timed out");
  };
  return { ...access, [operation]: fail };
};

for (const operation of ["enforce", "verify"] as const) {
  test.skipIf(process.platform === "win32")(
    `an access ${operation} that fails once keeps the container-facing directory running containers bind`,
    async () => {
      // Given a sound run directory with a dead session's files.
      const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
      const runDir = join(root, "run");
      try {
        const containerDir = await ensureHostProxyContainerDirectory(runDir);
        const { ino } = await lstat(containerDir);
        const generation = await hostProxyContainerGeneration(runDir);
        await writeFile(join(runDir, "worker.json"), "{}");
        await writeFile(join(containerDir, "sock"), "dead socket");
        await writeFile(join(containerDir, "credentials"), "{}");
        // When it is cleared while the access check itself breaks.
        await resetHostProxyRunDirectory(runDir, failingOnce(operation));
        // Then the session is gone, and the bind source and its generation are unchanged.
        expect(await readdir(runDir)).toEqual(["container"]);
        expect(await readdir(containerDir)).toEqual([".generation"]);
        expect((await lstat(containerDir)).ino).toBe(ino);
        expect(await hostProxyContainerGeneration(runDir)).toBe(generation);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

for (const damage of ["symlinked", "foreign-owned"] as const) {
  test.skipIf(process.platform === "win32")(
    `a ${damage} container-facing directory is removed even when the access check fails`,
    async () => {
      // Given a container-facing directory that is not ours to keep, and no working access check.
      const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
      const runDir = join(root, "run");
      const outside = join(root, "outside");
      const uid = process.getuid?.() ?? 0;
      const owner = damage === "foreign-owned" ? spyOn(process, "getuid") : undefined;
      try {
        const containerDir = await ensureHostProxyContainerDirectory(runDir);
        await hostProxyContainerGeneration(runDir);
        switch (damage) {
          case "symlinked":
            await rename(containerDir, outside);
            await symlink(outside, containerDir);
            break;
          case "foreign-owned":
            owner?.mockReturnValue(uid + 1);
            break;
          default:
            return damage satisfies never;
        }
        // When the run directory is cleared.
        await resetHostProxyRunDirectory(runDir, failingOnce("enforce"));
        // Then it is removed whole, without following a link out of it.
        expect(await readdir(root)).toEqual(damage === "symlinked" ? ["outside"] : []);
        if (damage === "symlinked") expect(await readdir(outside)).toEqual([".generation"]);
      } finally {
        owner?.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test.skipIf(process.platform === "win32")(
  "a container-facing directory that stays unreadable is never reported as cleared",
  async () => {
    // Given a container-facing directory its owner cannot read, and a repair that fails.
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
    const runDir = join(root, "run");
    const containerDir = await ensureHostProxyContainerDirectory(runDir);
    try {
      await writeFile(join(containerDir, "credentials"), "{}");
      await chmod(containerDir, 0);
      // When the run directory is cleared, then removing it is attempted and its failure surfaces.
      await expect(resetHostProxyRunDirectory(runDir, failingOnce("enforce"))).rejects.toThrow("EACCES");
    } finally {
      await chmod(containerDir, 0o711);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a session is not published into a run directory whose access cannot be enforced", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
  const runDir = join(root, "run");
  const credentials = { app: "demo", session: "session", token: "secret" };
  const publish = (privateFileAccess: PrivateFileAccess) =>
    Effect.runPromise(
      writeHostProxyCredentials(runDir, credentials).pipe(
        Effect.provideService(PrivateFileAccessService, privateFileAccess),
        Effect.result,
      ),
    );
  try {
    // Given a run directory a reset kept although its access check failed.
    await ensureHostProxyContainerDirectory(runDir);
    await resetHostProxyRunDirectory(runDir, failingOnce("enforce"));
    // When the next session publishes while access still cannot be verified, then once it can.
    const refused = await publish(failingOnce("verify"));
    const written = await Bun.file(join(runDir, "container", "credentials")).exists();
    const accepted = await publish(access);
    // Then nothing was written until the directory was proven private.
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "HostProxyTransportUnavailableError" },
    });
    expect(written).toBe(false);
    expect(accepted._tag).toBe("Success");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")(
  "a session publishes again into a Windows run directory whose rule was not inherited",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-run-"));
    const runDir = join(root, "run");
    const credentials = (token: string) => ({ app: "demo", session: "session", token });
    const read = () => Bun.file(join(runDir, "container", "credentials")).json();
    const rules = () => ({
      run: windowsAccessRules(runDir),
      container: windowsAccessRules(join(runDir, "container")),
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const native = yield* PrivateFileAccessService;
          // Given the rule an earlier Lando gave the directory.
          yield* Effect.promise(() => ensureHostProxyContainerDirectory(runDir));
          applyEarlierDirectoryRule(runDir);
          expect(rules()).toEqual({ run: [":(F)"], container: [] });
          // When the next start clears the directory and publishes, twice.
          for (const token of ["first", "second"]) {
            yield* Effect.promise(() => resetHostProxyRunDirectory(runDir, native));
            yield* writeHostProxyCredentials(runDir, credentials(token));
            expect(yield* Effect.promise(read)).toMatchObject({ token });
            expect(rules()).toEqual({
              run: [":(OI)(CI)(F)"],
              container: [":(I)(OI)(CI)(F)"],
            });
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
