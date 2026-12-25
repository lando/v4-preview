import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityError } from "@lando/core/errors";
import { LandofileShape, type ProviderCapabilities, ServiceName } from "@lando/core/schema";
import { PathsService } from "@lando/core/services";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";

const supportedCapabilities: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composePreservedPaths: {
    supported: ["depends_on.*.restart", "healthcheck.start_interval"],
  },
};

const withTempCwd = async <A>(run: () => Promise<A>): Promise<A> => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "lando-compose-path-capability-")));
  const previousCwd = process.cwd();
  try {
    process.chdir(directory);
    return await run();
  } finally {
    process.chdir(previousCwd);
    await rm(directory, { recursive: true, force: true });
  }
};

import { makeLandoPaths } from "@lando/paths";
import { literalLandofile } from "../_support/value-contracts.ts";

const planExit = (landofile: typeof LandofileShape.Type, capabilities: ProviderCapabilities) =>
  Effect.runPromiseExit(
    planWithCapabilities(literalLandofile(landofile, process.cwd()), capabilities).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );

const expectFailure = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected planning to fail");
  const failure = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(failure)).toBe(true);
  if (!Option.isSome(failure)) throw new Error("Expected a typed planning failure");
  return failure.value;
};

const landofileWithBothPaths = () =>
  Schema.decodeUnknownSync(LandofileShape)({
    name: "preserved-paths",
    runtime: 4,
    services: {
      database: { image: "postgres:17", home: false },
      web: {
        image: "node:lts",
        home: false,
        depends_on: {
          database: { condition: "service_started", restart: true },
        },
        healthcheck: { test: ["CMD", "true"], start_interval: "5s" },
      },
    },
  });

describe("Compose preserved path capabilities", () => {
  for (const [field, value] of Object.entries({
    ipv4_address: "172.20.0.10",
    ipv6_address: "fd00::10",
    link_local_ips: ["169.254.1.1"],
    mac_address: "02:42:ac:14:00:0a",
    driver_opts: { mtu: "1400" },
    priority: 1,
    gw_priority: 1,
    interface_name: "eth1",
  }))
    test(`rejects network attachment ${field} during schema validation`, () => {
      expect(() =>
        Schema.decodeUnknownSync(LandofileShape, { onExcessProperty: "error" })({
          name: "network-path",
          runtime: 4,
          networks: { frontend: {} },
          services: { web: { image: "node:lts", home: false, networks: { frontend: { [field]: value } } } },
        }),
      ).toThrow();
    });
  test("preserves both exact paths when the provider declares support", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(landofileWithBothPaths(), supportedCapabilities);

      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.services[ServiceName.make("web")]?.extensions.compose).toMatchObject({
          depends_on: { database: { restart: true } },
          healthcheck: { start_interval: "5s" },
        });
      }
    });
  });

  test("fails closed on depends_on restart when exact support is omitted", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(landofileWithBothPaths(), TestRuntimeProvider.capabilities);

      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      expect(failure).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "depends_on.*.restart",
        feature: "compose preserved path depends_on.*.restart",
        capability: "composeSpec",
        providerId: "lando",
      });
      if (!(failure instanceof CapabilityError)) throw new Error("Expected a CapabilityError");
      expect(failure.remediation?.length ?? 0).toBeGreaterThan(0);
    });
  });

  test("fails closed on healthcheck start_interval when only dependency restart is declared", async () => {
    const capabilities: ProviderCapabilities = {
      ...TestRuntimeProvider.capabilities,
      composePreservedPaths: { supported: ["depends_on.*.restart"] },
    };

    await withTempCwd(async () => {
      const exit = await planExit(landofileWithBothPaths(), capabilities);

      expect(expectFailure(exit)).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "healthcheck.start_interval",
        feature: "compose preserved path healthcheck.start_interval",
        capability: "composeSpec",
        providerId: "lando",
      });
    });
  });

  test("keeps service x-* metadata inert when exact-path support is omitted", async () => {
    const extension = { nested: [1, "two", { enabled: true }] } as const;
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "inert-service-extension",
      runtime: 4,
      services: { web: { image: "node:lts", home: false, "x-foo": extension } },
    });

    await withTempCwd(async () => {
      const exit = await planExit(landofile, TestRuntimeProvider.capabilities);

      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.services[ServiceName.make("web")]?.extensions.compose).toEqual({
          "x-foo": extension,
        });
      }
    });
  });
});
