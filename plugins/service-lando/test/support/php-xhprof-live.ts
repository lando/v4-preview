import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { dispatchesArtifactBuild } from "@lando/engine/services/build-artifact-runner";
import { buildKeyForService } from "@lando/engine/services/build-key";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { buildArtifactWithSources } from "@lando/engine/testing/build-source-store";
import { makeTestStateStore, recordCreatedVolume } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, exec, layer as providerLayer } from "@lando/provider-lando";
import {
  type AppliedAppPlan,
  type CurrentExecutableAppPlan,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { RuntimeProvider, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { liveBuildLabels, makeLiveBuildApi } from "./live-build-cache.ts";
import { planOwnershipFixture } from "./php-ownership-stack.ts";

export interface ProfiledApp {
  readonly plan: AppliedAppPlan;
  readonly provider: RuntimeProviderShape;
  readonly exec: (
    service: string,
    command: ReadonlyArray<string>,
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  readonly stopService: (service: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

/** Plans the authored services as Lando does, builds each image, and starts them on a private network. */
export const startProfiledApp = async (input: {
  readonly socketPath: string;
  readonly services: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly files: Readonly<Record<string, string>>;
}): Promise<ProfiledApp> => {
  const id = `php-xhprof-${crypto.randomUUID().slice(0, 8)}`;
  const root = await mkdtemp(join(tmpdir(), `lando-${id}-`));
  await chmod(root, 0o755);
  for (const [name, content] of Object.entries(input.files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content, { mode: 0o644 });
  }
  const api = makeLiveBuildApi(input.socketPath);
  const stateStore = makeTestStateStore().layer;
  const provider = await Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        providerLayer({
          platform: "linux",
          socketPath: input.socketPath,
          podmanApi: api,
          sanitizeAppliedPlan: stripHostProxyRunLando,
        }),
      ),
    ),
  );
  const planned = await Effect.runPromise(
    Effect.scoped(planOwnershipFixture(root, { id, services: input.services }, provider.capabilities)),
  );
  // Never create or join a shared network from a test.
  let plan: CurrentExecutableAppPlan = {
    ...planned,
    networking: { perAppBridge: planned.networking?.perAppBridge ?? null },
  };
  const stop = async () => {
    try {
      await Effect.runPromise(
        bringDown(plan, { api, volumes: true, purgeCaches: true }).pipe(Effect.provide(stateStore)),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  let applied: AppliedAppPlan;
  try {
    // Direct bringUp bypasses the provider's apply-time storage binding.
    const engineIdentity = await Effect.runPromise(
      makePodmanStorageIdentity(api, input.socketPath, { providerId: provider.id }).ensure(),
    );
    await Effect.runPromise(acquirePlanImages(plan, api));
    const services: Array<ServicePlan> = [];
    for (const service of Object.values(plan.services)) {
      if (!dispatchesArtifactBuild(service)) {
        services.push(service);
        continue;
      }
      const artifact = await buildArtifactWithSources(provider, {
        labels: liveBuildLabels(),
        app: plan.id,
        service: service.name,
        plan,
        buildKey: await Effect.runPromise(buildKeyForService(provider, service)),
        ref: `lando-build-test-${crypto.randomUUID()}-${service.name}`,
      });
      services.push({ ...service, artifact: { kind: "ref", ref: artifact.ref } });
    }
    const started = {
      ...plan,
      services: Object.fromEntries(services.map((service) => [service.name, service])),
    };
    plan = started;
    await Effect.runPromise(
      bringUp(plan, {
        api,
        endpointNamespace: input.socketPath.startsWith("/") ? `unix://${input.socketPath}` : input.socketPath,
        // Without these two the provider does not prepare a new volume for XHGui's www-data workers.
        locateVolume: provider.locateVolume,
        onVolumeCreated: (fact) =>
          recordCreatedVolume(provider, started, fact).pipe(Effect.provide(stateStore)),
      }).pipe(Effect.provide(stateStore)),
    );
    applied = appliedPlanRecord({ ...started, engineIdentity });
  } catch (error) {
    await stop().catch((cleanup: unknown) => {
      throw new AggregateError([error, cleanup], `${id} failed to start, and its cleanup failed too`);
    });
    throw error;
  }
  return {
    plan: applied,
    provider,
    exec: (service, command) =>
      Effect.runPromise(
        Effect.scoped(
          exec(
            plan,
            { app: plan.id, service: ServiceName.make(service), user: "root" },
            { command: [...command] },
            { api },
          ),
        ),
      ),
    stopService: async (service) => {
      if (api.request === undefined) throw new Error("the live provider has no request client");
      const name = encodeURIComponent(serviceContainerName(plan, ServiceName.make(service)));
      const { status } = await Effect.runPromise(
        api.request({ method: "POST", path: `/containers/${name}/stop?t=5` }),
      );
      if (status !== 204) throw new Error(`stopping ${service} returned HTTP ${status}`);
    },
    stop,
  };
};
