import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../src/runtime/engine-composition.ts";

import { selectStartWarnings } from "@lando/engine/operations/start-warnings";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { HostProviderOverride } from "@lando/engine/providers/host-provider";
import { bundledFirstGlobalServiceLoader } from "@lando/engine/services/bundled-global-service-loader";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { materializeGlobalServices } from "@lando/engine/services/global-services";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { type LandoPaths, makeLandoPaths } from "@lando/paths";
import { dockerCapabilitiesForPlatform } from "@lando/provider-docker";
import { providerLandoCapabilitiesForPlatform } from "@lando/provider-lando";
import { podmanCapabilitiesForPlatform } from "@lando/provider-podman";
import {
  GlobalConfig,
  type HostPlatform,
  LandofileShape,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import { ConfigService, PathsService, PluginRegistry } from "@lando/sdk/services";
import { planWithCapabilities, testCaPem } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";

const bundledProviders: ReadonlyArray<readonly [string, (platform: HostPlatform) => ProviderCapabilities]> = [
  ["lando", (platform) => providerLandoCapabilitiesForPlatform(platform)],
  ["docker", dockerCapabilitiesForPlatform],
  ["podman", (platform) => podmanCapabilitiesForPlatform(platform)],
];
const platforms: ReadonlyArray<HostPlatform> = ["linux", "darwin", "win32"];
const cases = bundledProviders.flatMap(([id, capabilitiesFor]) =>
  platforms.map((platform) => [id, platform, capabilitiesFor(platform)] as const),
);

/** Plans every contributed global service the way the global app does, under `config`. */
const planGlobalServices = (
  providerId: ProviderId,
  capabilities: ProviderCapabilities,
  paths: LandoPaths,
  config: GlobalConfig = Schema.decodeUnknownSync(GlobalConfig)({}),
) =>
  Effect.gen(function* () {
    const manifests = yield* (yield* PluginRegistry).list;
    const services = yield* materializeGlobalServices({
      manifests,
      providerCapabilities: capabilities,
      providerId,
      loadServiceConfig: bundledFirstGlobalServiceLoader.load,
    });
    const landofile = Schema.encodeSync(LandofileShape)({
      name: "global",
      provider: providerId,
      services,
    });
    const contributed = manifests.flatMap(
      (manifest) => manifest.contributes?.globalServices?.map((service) => service.id) ?? [],
    );
    const root = process.cwd();
    const compiled = yield* loadAuthoredDocuments([{ file: `${root}/.lando.yml`, value: landofile }], {
      appRoot: root,
      file: `${root}/.lando.yml`,
    });
    const plan = yield* planWithCapabilities(compiled, capabilities);
    return { contributed, planned: Object.keys(plan.services), plan };
  }).pipe(
    // The global app is always planned on the host provider.
    Effect.provideService(HostProviderOverride, providerId),
    Effect.provide(
      AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PathsService, paths),
            BunFileSystem.layer,
            Layer.succeed(
              ConfigService,
              ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
            ),
          ),
        ),
      ),
    ),
    Effect.provide(PluginRegistryLayer.layer),
  );

// The global app follows the host provider, so every bundled global service must plan on every bundled provider.
describe("bundled global services on bundled providers", () => {
  test.each(cases)(
    "plan every contributed global service on %s (%s)",
    async (id, _platform, capabilities) => {
      // Given
      const providerId = ProviderId.make(id);
      const paths = makeLandoPaths();
      // When
      const { contributed, planned, plan } = await Effect.runPromise(
        planGlobalServices(providerId, capabilities, paths),
      );

      // Then
      expect(contributed).toEqual(
        expect.arrayContaining(["traefik", "traefik-diagnostics", "ssh-agent", "mailpit"]),
      );
      expect([...planned].sort()).toEqual([...contributed].sort());
      // Stock global services earn no start warnings, so every app start that ensures them stays quiet.
      expect(selectStartWarnings(plan)).toEqual([]);
      expect(plan.networking?.perAppBridge).toBeNull();
      expect(plan.networking?.sharedNetworkMembership?.name).toBe(
        landoSharedCrossAppNetworkName(paths.roots.userDataRoot),
      );
      for (const name of planned) {
        expect(plan.networking?.sharedNetworkMembership?.aliases[ServiceName.make(name)]).toContain(
          `${name}.global.internal`,
        );
      }
    },
  );

  test("the SSH agent sidecar trusts the global CAs before it downloads its packages", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-sidecar-ca-"));
    try {
      const ca = join(root, "corporate.pem");
      await writeFile(ca, testCaPem(0));
      // When
      const { plan } = await Effect.runPromise(
        planGlobalServices(
          ProviderId.make("lando"),
          providerLandoCapabilitiesForPlatform("linux"),
          makeLandoPaths({ platform: "linux", userCacheRoot: join(root, "cache"), env: {} }),
          Schema.decodeUnknownSync(GlobalConfig)({ tls: { ca: { certs: [ca] } } }),
        ),
      );
      // Then
      expect(
        plan.services[ServiceName.make("ssh-agent")]?.extensions["@lando/core/service-features"],
      ).toMatchObject({
        buildSteps: [
          { id: "lando.security:trust-store", caFiles: [{ path: ca }] },
          { command: ["sh", "-c", expect.stringContaining("apk add")] },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
