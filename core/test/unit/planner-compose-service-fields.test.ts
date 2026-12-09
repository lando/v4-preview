import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileShape, type ProviderCapabilities, ServiceName } from "@lando/core/schema";
import { PathsService } from "@lando/core/services";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { literalLandofile } from "../_support/value-contracts.ts";

const composeServiceFieldCapabilities: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composeKnobs: {
    supported: [...(TestRuntimeProvider.capabilities.composeKnobs?.supported ?? []), "shm_size"],
  },
  composeServiceFields: {
    supported: ["configs", "secrets", "profiles", "labels"],
  },
};

const withTempCwd = async <A>(run: () => Promise<A>): Promise<A> => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "lando-compose-service-fields-")));
  const previousCwd = process.cwd();
  try {
    process.chdir(directory);
    return await run();
  } finally {
    process.chdir(previousCwd);
    await rm(directory, { recursive: true, force: true });
  }
};

const plan = (landofile: typeof LandofileShape.Type) =>
  Effect.runPromise(
    planWithCapabilities(literalLandofile(landofile, process.cwd()), composeServiceFieldCapabilities).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              BunFileSystem.layer,
              PluginRegistryLayer.layer,
              Layer.succeed(PathsService, makeLandoPaths()),
            ),
          ),
        ),
      ),
    ),
  );

describe("Compose service field preservation", () => {
  test("Given all service fields and labels, when planning, then canonical vendor values and prior labels survive", async () => {
    // Given
    const nestedExtension = {
      nested: {
        list: [1, "two", { enabled: true }],
        scalar: null,
      },
    } as const;
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-fields",
      runtime: 4,
      networks: { frontend: {} },
      configs: {
        "app-config": { file: "./app.conf" },
        "site-config": { file: "./site.conf" },
      },
      services: {
        web: {
          image: "node:lts",
          home: false,
          labels: { "io.lando.role": "web" },
          networks: ["frontend"],
          configs: [
            "app-config",
            {
              source: "site-config",
              target: "/etc/site.conf",
              uid: "1000",
              gid: "1000",
              mode: 288,
              "x-config": { strategy: "copy" },
            },
          ],
          secrets: ["api-token"],
          profiles: ["dev"],
          "x-foo": nestedExtension,
        },
      },
    });

    await withTempCwd(async () => {
      await writeFile(join(process.cwd(), "app.conf"), "app=true\n");
      await writeFile(join(process.cwd(), "site.conf"), "site=true\n");
      // When
      const appPlan = await plan(landofile);
      const compose = appPlan.services[ServiceName.make("web")]?.extensions.compose;

      // Then
      const expectedCompose = {
        labels: { "io.lando.role": "web" },
        configs: [
          { source: "app-config" },
          {
            source: "site-config",
            target: "/etc/site.conf",
            uid: "1000",
            gid: "1000",
            mode: 288,
            "x-config": { strategy: "copy" },
          },
        ],
        secrets: [{ source: "api-token" }],
        profiles: ["dev"],
        "x-foo": nestedExtension,
      };
      expect(compose).toEqual(expectedCompose);
      expect(JSON.stringify(compose)).toBe(JSON.stringify(expectedCompose));
    });
  });

  test("Given a service carrying only an x-prefixed extension, when planning, then the extension is preserved", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "x-only",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          "x-foo": { enabled: true },
        },
      },
    });

    await withTempCwd(async () => {
      // When
      const appPlan = await plan(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("web")]?.extensions.compose).toEqual({
        "x-foo": { enabled: true },
      });
    });
  });

  test("Given a runtime knob and a service field, when planning, then the knob merge preserves the service field", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "knob-and-field",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          profiles: ["dev"],
          shm_size: "64m",
        },
      },
    });

    await withTempCwd(async () => {
      // When
      const appPlan = await plan(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("web")]?.extensions.compose).toEqual({
        profiles: ["dev"],
        shm_size: 67_108_864,
      });
    });
  });
});
