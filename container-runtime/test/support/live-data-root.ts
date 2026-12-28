import { onTestFinished } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandoPaths, makeLandoPaths } from "@lando/paths";
import { causeMessage } from "@lando/sdk/errors";
import {
  AbsolutePath,
  LANDO_DATA_ROOT_LABEL,
  type NetworkingPlan,
  appIdentityKey,
  landoNetworkingPlan,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { type EngineDataRootResource, makeDataRootResources } from "../../src/data-root-resources.ts";
import type { EngineHttpApi, ProviderErrorContext } from "../../src/engine-api.ts";

export class LiveDataRootCleanupError extends Error {
  readonly dataRoot: string;
  readonly failures: readonly string[];

  constructor(dataRoot: string, failures: readonly string[]) {
    super(`Failed to clean up live data root ${dataRoot}:\n- ${failures.join("\n- ")}`);
    this.name = "LiveDataRootCleanupError";
    this.dataRoot = dataRoot;
    this.failures = failures;
  }
}

export interface LiveDataRoot {
  readonly directory: string;
  readonly dataRoot: AbsolutePath;
  readonly appRoot: AbsolutePath;
  readonly paths: LandoPaths;
  readonly runId: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly uniqueName: (prefix: string) => string;
  readonly identityFor: (appRoot?: AbsolutePath) => {
    readonly appRoot: AbsolutePath;
    readonly ownerKey: string;
    readonly dataRoot: AbsolutePath;
  };
  readonly networkingFor: (
    slug: string,
    serviceNames: readonly string[],
    sharedCrossAppNetwork?: boolean,
  ) => NetworkingPlan;
}

export interface LiveDataRootOptions {
  readonly api: Pick<EngineHttpApi, "request">;
  readonly prefix: string;
  readonly providerId?: string;
  readonly onCleanupFailure?: (error: unknown) => void;
}

// Each container may take its full 10-second stop grace period.
const ABANDONED_CLEANUP_TIMEOUT_MS = 120_000;
const ABANDONED_RUN_GRACE_MS = 30_000;

const cleanupContext = (providerId: string): ProviderErrorContext => ({
  providerId,
  env: {},
  remediation: "Check the live test container engine socket.",
});

const removalOrder = (resource: EngineDataRootResource, sharedNetworkName: string): number => {
  switch (resource.kind) {
    case "container":
      return 0;
    case "network":
      return resource.name === sharedNetworkName ? 2 : 1;
    case "volume":
      return 3;
    default:
      return resource satisfies never;
  }
};

/**
 * Removes every container, network (including `lando_bridge_*`), and volume labeled
 * with `dev.lando.data-root=<dataRoot>`. Never sweeps by name prefix.
 */
export const cleanupLiveDataRoot = (
  api: Pick<EngineHttpApi, "request">,
  dataRoot: string,
  providerId = "lando",
): Effect.Effect<void, LiveDataRootCleanupError> =>
  Effect.gen(function* () {
    const resources = makeDataRootResources(api, cleanupContext(providerId));
    const listed = yield* Effect.result(resources.list(["container", "network", "volume"], { dataRoot }));
    if (Result.isFailure(listed)) {
      return yield* Effect.fail(
        new LiveDataRootCleanupError(dataRoot, [`list resources: ${causeMessage(listed.failure)}`]),
      );
    }
    const sharedNetworkName = landoSharedCrossAppNetworkName(dataRoot);
    const owned = listed.success
      .filter((row) => row.dataRoot === dataRoot)
      .sort((left, right) => removalOrder(left, sharedNetworkName) - removalOrder(right, sharedNetworkName));

    const failures: string[] = [];
    for (const resource of owned) {
      const removed = yield* Effect.result(resources.remove(resource, Effect.succeed(true)));
      if (Result.isFailure(removed)) {
        failures.push(`${resource.kind} ${resource.name} (${resource.id}): ${causeMessage(removed.failure)}`);
      } else if (removed.success === "changed") {
        failures.push(`${resource.kind} ${resource.name} (${resource.id}): ownership changed before removal`);
      }
    }
    if (failures.length > 0) {
      return yield* Effect.fail(new LiveDataRootCleanupError(dataRoot, failures));
    }
  });

const allocateRootDirectories = async (options: LiveDataRootOptions): Promise<LiveDataRoot> => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), options.prefix)));
  try {
    const dataRootPath = join(directory, "data");
    const confRootPath = join(directory, "conf");
    const cacheRootPath = join(directory, "cache");
    const pluginRootPath = join(directory, "plugins");
    const runId = crypto.randomUUID().slice(0, 8);
    // Service types name volumes after the app directory, so its basename must be unique too.
    const appRootPath = join(directory, `app-${runId}`);
    await Promise.all([
      mkdir(dataRootPath, { recursive: true }),
      mkdir(confRootPath, { recursive: true }),
      mkdir(cacheRootPath, { recursive: true }),
      mkdir(pluginRootPath, { recursive: true }),
      mkdir(appRootPath, { recursive: true }),
    ]);
    const dataRoot = AbsolutePath.make(dataRootPath);
    const appRoot = AbsolutePath.make(appRootPath);
    const paths = makeLandoPaths({
      env: {
        LANDO_USER_DATA_ROOT: dataRootPath,
        LANDO_USER_CONF_ROOT: confRootPath,
        LANDO_USER_CACHE_ROOT: cacheRootPath,
        LANDO_SYSTEM_PLUGIN_ROOT: pluginRootPath,
      },
    });
    return {
      directory,
      dataRoot,
      appRoot,
      paths,
      runId,
      labels: { [LANDO_DATA_ROOT_LABEL]: dataRootPath },
      uniqueName: (namePrefix: string) => `${namePrefix}-${runId}`,
      identityFor: (root = appRoot) => ({
        appRoot: root,
        ownerKey: appIdentityKey("owner", root),
        dataRoot,
      }),
      networkingFor: (slug, serviceNames, sharedCrossAppNetwork = true) =>
        landoNetworkingPlan({
          slug,
          identity: { dataRoot },
          serviceNames,
          sharedCrossAppNetwork,
        }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
};

/**
 * Runs `run` with a live data root and, on every exit path, removes what the engine labeled
 * with it plus the temp directory. A cleanup failure fails a passing test, but never hides the
 * error `run` threw. A Bun test timeout abandons this call wherever it is, so the running test also
 * waits for a sweep.
 */
export const withLiveDataRoot = async <A>(
  options: LiveDataRootOptions,
  run: (root: LiveDataRoot) => Promise<A>,
): Promise<A> => {
  const root = await allocateRootDirectories(options);
  // One sweep at a time, but every call sweeps: an abandoned run can create more after the first.
  let lastSweep: Promise<unknown> = Promise.resolve();
  const cleanup = (): Promise<void> => {
    const sweep = lastSweep
      .then(() => Effect.runPromise(cleanupLiveDataRoot(options.api, root.dataRoot, options.providerId)))
      .finally(() => rm(root.directory, { recursive: true, force: true }));
    lastSweep = sweep.catch(() => undefined);
    return sweep;
  };
  const settled = Promise.withResolvers<void>();
  let abandoned = true;
  onTestFinished(async () => {
    if (!abandoned) return;
    // Losing its resources ends most abandoned runs. Sweep again after that, for what the run
    // created meanwhile.
    await cleanup().catch(() => undefined);
    await Promise.race([settled.promise, Bun.sleep(ABANDONED_RUN_GRACE_MS)]);
    await cleanup();
  }, ABANDONED_CLEANUP_TIMEOUT_MS);

  try {
    const outcome = await run(root).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (outcome.ok) {
      await cleanup();
      return outcome.value;
    }
    await cleanup().catch((error: unknown) => {
      if (options.onCleanupFailure === undefined) {
        process.stderr.write(`[live-data-root] ${error instanceof Error ? error.message : String(error)}\n`);
      } else {
        options.onCleanupFailure(error);
      }
    });
    throw outcome.error;
  } finally {
    abandoned = false;
    settled.resolve();
  }
};

/** Allocates an ephemeral free TCP port on `host` (default `127.0.0.1`). */
export const allocateFreePort = (host = "127.0.0.1"): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host, port: 0 }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error(`Expected TCP address when allocating free port on ${host}.`)));
        return;
      }
      const { port } = address;
      server.close((closeError) => {
        if (closeError !== undefined && closeError !== null) reject(closeError);
        else resolve(port);
      });
    });
  });
