import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  ProviderId,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { assembleContainerRuntimeProvider } from "../../src/container-provider.ts";
import { dockerPullDialect, libpodWaitDialect } from "../../src/dialect.ts";
import type { EngineHttpApi } from "../../src/engine-api.ts";
import { serviceContainerName } from "../../src/plan.ts";
import { podmanVolumeCreationLabels } from "../../src/podman/bring-up.ts";
import { noPlanErrorFactory } from "../../src/provider-assembly.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "../../src/tar.ts";
import { ownedNetworkInspection } from "../network-inspection-fixture.ts";
import { FakeEngine } from "./fake-engine.ts";
import { replacementStorageUuid, storageMarker } from "./fake-engine-assets.ts";
import { json } from "./fake-engine-state.ts";
import { tarFiles } from "./secret-file-archives.ts";
import { commonContainerLabels } from "./service-creation.ts";

const preserveTransportFailure = (error: ProviderError) =>
  error instanceof ProviderUnavailableError || error instanceof ProviderInternalError
    ? error
    : new ProviderInternalError({
        providerId: "lando",
        operation: "fake-engine",
        message: error.message,
        remediation: "Fix the test engine fixture.",
        cause: error,
      });

const tarOf = (path: string, content: string): Uint8Array => {
  const bytes = new TextEncoder().encode(content);
  return Buffer.concat([
    encodeUstarHeader({ name: path.slice(1), typeflag: "0", size: bytes.byteLength, mode: 0o444 }),
    bytes,
    new Uint8Array(padToBlock(bytes.byteLength)),
    endOfArchive(),
  ]);
};

/** A container the engine already has, created from `service`. */
export interface Seed {
  readonly service: ServicePlan;
  readonly status?: "running" | "exited" | "created";
  readonly exitCode?: number;
  readonly held?: string;
  readonly without?: string;
  readonly image?: string;
  /** The id of the image it runs. */
  readonly imageId?: string;
}

/** A fake engine that already has containers of `plan`. */
export const seededEngine = (plan: AppPlan, seeds: ReadonlyArray<Seed>) => {
  const engine = new FakeEngine();
  const jobs = new Set(
    Object.values(plan.services)
      .filter(({ extensions }) => extensions[BUILD_PREPARE_JOB_EXTENSION_KEY] !== undefined)
      .map(({ name }) => serviceContainerName(plan, name)),
  );
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  for (const { service: seeded, status = "running", exitCode, held, without, image, imageId } of seeds) {
    const name = serviceContainerName(plan, seeded.name);
    const { [without ?? ""]: _omitted, ...labels } = commonContainerLabels(plan, seeded);
    engine.seedContainer(name, { Image: image ?? "fixture", Labels: labels });
    const container = engine.containers.get(name);
    if (container === undefined) throw new TypeError(`Missing ${name}`);
    container.status = status;
    if (imageId !== undefined) container.imageId = imageId;
    if (exitCode !== undefined) Object.assign(container.behavior, { exitCode });
    if (held !== undefined)
      container.archives.set("//seeded", tarOf(seeded.secretFiles?.[0]?.target ?? "", held));
  }
  const api: EngineHttpApi = {
    request: (input) => {
      if (input.method === "HEAD") return Effect.succeed(json(200, {}));
      if (input.method === "GET" && input.path.startsWith("/networks/"))
        return Effect.succeed(
          json(200, ownedNetworkInspection(plan, decodeURIComponent(input.path.slice("/networks/".length)))),
        );
      if (input.method === "POST" && input.path.endsWith("/stop")) return Effect.succeed(json(204, {}));
      return engine.request(input).pipe(
        mapFailures(preserveTransportFailure),
        Effect.tap(() =>
          Effect.sync(() => {
            const started = /^\/containers\/([^/]+)\/start$/u.exec(input.path)?.[1];
            const container =
              started === undefined ? undefined : engine.containers.get(decodeURIComponent(started));
            if (container !== undefined && jobs.has(container.name)) container.status = "exited";
          }),
        ),
      );
    },
    stream: (input) =>
      Stream.suspend(() => {
        const url = new URL(input.path, "http://engine");
        const container = engine.containers.get(decodeURIComponent(url.pathname.split("/")[2] ?? ""));
        const held = [...(container?.archives.values() ?? [])]
          .flatMap(tarFiles)
          .findLast(({ path }) => path === url.searchParams.get("path"));
        return held === undefined ? Stream.empty : Stream.make(held.archive);
      }),
  };
  return { engine, api };
};

/** Replace the Podman store without changing the socket, and record writes after the switch. */
export const switchableEngine = (engine = new FakeEngine()) => {
  let changed = false;
  const change = () => {
    changed = true;
    engine.assets.storageIdentity = storageMarker(replacementStorageUuid);
  };
  const foreign: string[] = [];
  engine.onRequest = ({ method, path }) => {
    if (changed && method !== "GET") foreign.push(`${method} ${path.split("?")[0]}`);
  };
  const info = engine.request({ method: "GET", path: "/info" }).pipe(
    Effect.map(() => ({
      host: { hostname: "fake-engine" },
      store: { graphRoot: "/storage" },
    })),
  );
  return { engine, info, change, foreign, changed: () => changed };
};

/** Native operations on one socket, including the real missing-only helper pull and service inspect. */
export const nativeEngineProvider = (
  current: () => FakeEngine,
  info: Effect.Effect<unknown, ProviderError>,
  endpointNamespace = "/test.sock",
) => {
  const providerId = ProviderId.make("lando");
  const ctx = { providerId, env: {}, remediation: "Run `lando doctor`." };
  const api = {
    info,
    request: (input) =>
      Effect.suspend(() => current().request(input)).pipe(mapFailures(preserveTransportFailure)),
    stream: (input) => Stream.suspend(() => current().stream(input)).pipe(Stream.orDie),
  } satisfies EngineHttpApi & { readonly info: typeof info };
  const { operations, capabilities } = assembleContainerRuntimeProvider({
    providerId,
    providerName: providerId,
    platform: "linux",
    endpointNamespace,
    api,
    ctx,
    capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native", artifactPull: true },
    dialect: {
      pull: dockerPullDialect,
      wait: libpodWaitDialect,
      volumeCreationLabels: podmanVolumeCreationLabels,
    },
    appliedState: {
      load: () => Effect.succeed(undefined),
      persist: () => Effect.void,
      remove: () => Effect.void,
      noPlanError: noPlanErrorFactory({ ...ctx, implementer: providerId }),
    },
  });
  return {
    ...TestRuntimeProvider,
    id: providerId,
    capabilities,
    locateVolume: operations.locateVolume,
    listVolumes: operations.listVolumes,
    removeVolume: operations.removeVolume,
    snapshotVolume: operations.snapshotVolume,
    restoreVolume: operations.restoreVolume,
    volumeHolders: operations.volumeHolders,
    inspect: operations.inspect,
    pullArtifact: operations.pullArtifact,
    run: operations.run,
  };
};
