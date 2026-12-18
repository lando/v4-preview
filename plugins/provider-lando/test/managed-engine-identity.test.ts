import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { Effect } from "effect";

test("a managed provider records its engine identity from the status probe for later constructions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-managed-engine-identity-"));
  try {
    const pidPath = join(dir, "run", "podman.pid");
    await mkdir(join(dir, "run"), { recursive: true });
    await writeFile(`${pidPath}.launch.json`, JSON.stringify({ pid: 4321, env: {} }));
    const socketPath = join(dir, "run", "podman.sock");
    const info = {
      host: { hostname: "identity-host", arch: "amd64", security: { rootless: true } },
      store: { graphRoot: join(dir, "storage") },
      version: { Version: "6.0.1" },
    };
    let infoCalls = 0;
    const podmanApiFactory = (): PodmanApiClient => ({
      info: Effect.sync(() => {
        infoCalls++;
        return info;
      }),
      ping: Effect.succeed(undefined),
    });
    const options = {
      sanitizeAppliedPlan: stripHostProxyRunLando,
      platform: "linux" as const,
      podmanApiFactory,
      providerSocketPath: socketPath,
      providerPidPath: pidPath,
      runtimeBinDir: join(dir, "bin"),
      runtimeRunDir: join(dir, "run"),
      runtimeStorageDir: join(dir, "storage"),
      runtimeConfigDir: join(dir, "config"),
    };

    const first = await Effect.runPromise(makeRuntimeProvider(options));
    expect(first.engineIdentity).toBeUndefined();
    expect(infoCalls).toBe(0);

    const status = await Effect.runPromise(first.getStatus);
    expect(status.state).toBe("running");
    expect(infoCalls).toBe(1);
    const recorded = JSON.parse(await readFile(`${pidPath}.launch.json`, "utf8")) as {
      readonly engineIdentity?: { readonly fingerprint: string; readonly endpoint: string };
    };
    expect(recorded.engineIdentity).toMatchObject({ endpoint: socketPath });

    const second = await Effect.runPromise(makeRuntimeProvider(options));
    expect(second.engineIdentity).toEqual(recorded.engineIdentity);
    expect(infoCalls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
