import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  applyLinuxRuntimeGenerationState,
  readLinuxRuntimeGenerationState,
} from "../src/linux-runtime-generation.ts";
import { installManagedNftLayout } from "../src/nft-provision.ts";
import { buildPodmanServiceArgs, makeSystemPodmanServiceRunner } from "../src/podman-service-runner.ts";
import { writeManagedRuntimeContainersConf } from "../src/runtime-config.ts";
import { installRuntimeBundle } from "../src/runtime-extract.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

let root = "";
let umask = 0;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-runtime-access-"));
  umask = process.umask(0o002);
});
afterEach(async () => {
  process.umask(umask);
  await rm(root, { recursive: true, force: true });
});

const sharedWrite = async () => {
  const entries = await readdir(root, { recursive: true });
  const writable: string[] = [];
  for (const entry of entries) if (((await modeOf(join(root, entry))) & 0o022) !== 0) writable.push(entry);
  expect(entries.length).toBeGreaterThan(0);
  return writable;
};

test.skipIf(process.platform === "win32")(
  "the installed runtime is not writable by other users",
  async () => {
    const runtimeBinDir = join(root, "data", "runtime", "bin");
    await Effect.runPromise(
      installRuntimeBundle({
        archiveBytes: bytes("archive"),
        version: "0.0.1",
        runtimeBinDir,
        platform: "linux",
        extractImpl: () => [
          { path: "podman", bytes: bytes("podman"), mode: 0o775 },
          { path: "licenses/podman/COPYING", bytes: bytes("license"), mode: 0o664 },
        ],
      }),
    );
    await Effect.runPromise(
      writeManagedRuntimeContainersConf({
        runtimeBinDir,
        runtimeConfigDir: join(root, "data", "runtime", "config"),
      }),
    );
    expect(await sharedWrite()).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "the runtime config creates its own folders without shared write",
  async () => {
    await Effect.runPromise(
      writeManagedRuntimeContainersConf({
        runtimeBinDir: join(root, "bin-parent", "bin"),
        runtimeConfigDir: join(root, "config-parent", "config"),
      }),
    );
    expect(await sharedWrite()).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")("the nft helper is not writable by other users", async () => {
  await installManagedNftLayout(join(root, "runtime", "bin"), {
    nft: bytes("nft"),
    libs: [{ name: "libnftables.so.1", bytes: bytes("lib") }],
  });
  expect(await sharedWrite()).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "the Podman run directory is private when launch creates it",
  async () => {
    const runRoot = join(root, "run");
    const runner = makeSystemPodmanServiceRunner(
      () => ({ pid: 4321 }),
      () => Effect.succeed("/private/test-runtime"),
    );
    await Effect.runPromise(
      runner.launch(
        buildPodmanServiceArgs({
          podmanBin: join(root, "podman"),
          storageDir: join(root, "storage"),
          runRoot,
          configDir: join(root, "config"),
          socketPath: join(runRoot, "podman.sock"),
          privateRuntimeDir: "/private/test-runtime",
        }),
      ),
    );
    expect(await modeOf(runRoot)).toBe(0o700);
    expect(await sharedWrite()).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "a reset after a host restart leaves a private Podman run directory",
  async () => {
    const runtime = join(root, "runtime");
    const runRoot = join(runtime, "run");
    const deps = {
      runRoot,
      storageDir: join(runtime, "storage"),
      configDir: join(runtime, "config"),
      socketPath: join(runRoot, "podman.sock"),
      pidPath: join(runRoot, "podman.pid"),
      generationStore: { get: Effect.succeed("previous boot"), set: () => Effect.void },
      bootIdReader: () => Effect.succeed("boot"),
      pidNamespaceReader: () => Effect.succeed("pid:[1]"),
    };
    await Effect.runPromise(
      readLinuxRuntimeGenerationState(deps).pipe(
        Effect.flatMap((state) => applyLinuxRuntimeGenerationState(deps, state)),
      ),
    );
    expect(await modeOf(runRoot)).toBe(0o700);
  },
);
