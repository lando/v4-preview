import { expect, test } from "bun:test";
import { type ProviderCapabilities, ProviderId, ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { PluginRegistry, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { contributionId } from "../../src/planner/service-types.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

const provider = ProviderId.make("app-engine");

type BooleanCapability = {
  [K in keyof ProviderCapabilities]-?: ProviderCapabilities[K] extends boolean | undefined ? K : never;
}[keyof ProviderCapabilities];

const isBooleanCapability = (key: string): key is BooleanCapability =>
  typeof Reflect.get(TestRuntimeProvider.capabilities, key) === "boolean";

const withCapability = (
  capabilities: ProviderCapabilities,
  key: BooleanCapability,
  value: boolean,
): ProviderCapabilities => ({ ...capabilities, [key]: value });

const booleanCapabilities = Object.keys(TestRuntimeProvider.capabilities).filter(isBooleanCapability);
/** Every boolean capability granted, so withholding one can only take something away. */
const granted = booleanCapabilities.reduce(
  (capabilities, key) => withCapability(capabilities, key, true),
  TestRuntimeProvider.capabilities,
);

const host = (arch: string) => ({
  os: "linux",
  user: "lando",
  uid: "1000",
  gid: "1000",
  home: "/home/lando",
  arch,
});

const bundledServiceTypes = Effect.gen(function* () {
  const registry = yield* PluginRegistry;
  const ids = (yield* registry.list).flatMap((manifest) =>
    (manifest.contributes?.serviceTypes ?? []).map(contributionId),
  );
  return yield* Effect.forEach(ids, (id) =>
    registry.loadServiceType(id).pipe(Effect.map((serviceType) => ({ id, serviceType }))),
  );
}).pipe(Effect.provide(PluginRegistryLayer.layer));

const resolveWith = (
  serviceType: ServiceType,
  id: string,
  arch: string,
  capabilities: ProviderCapabilities,
) =>
  Effect.runPromise(
    Schema.decodeUnknownEffect(ServiceConfig)({ type: id }).pipe(
      Effect.flatMap((service) =>
        serviceType.resolve({
          name: ServiceName.make("probe"),
          service,
          appRoot: "/srv/app",
          appName: "probe",
          metadata: { resolvedAt: "2026-01-01T00:00:00.000Z", source: "/srv/app/.lando.yml", runtime: 4 },
          host: host(arch),
          placement: { provider, capabilities },
        }),
      ),
      Effect.result,
    ),
  );

test("a bundled service type that needs a withheld capability refuses with it and the plan's provider", async () => {
  const flips: string[] = [];
  const types = await Effect.runPromise(bundledServiceTypes);
  for (const { id, serviceType } of types) {
    for (const arch of ["x64", "arm64"]) {
      const full = await resolveWith(serviceType, id, arch, granted);
      for (const capability of booleanCapabilities) {
        // Given one boolean capability withheld
        // When
        const withheld = await resolveWith(serviceType, id, arch, withCapability(granted, capability, false));
        if (Result.isSuccess(full) === Result.isSuccess(withheld)) continue;
        // Then: only withholding breaks resolution, naming what was withheld and from which provider
        const outcome = `${id}@${arch}:${capability}`;
        flips.push(outcome);
        expect({ outcome, fullResolves: Result.isSuccess(full) }).toEqual({ outcome, fullResolves: true });
        expect({ outcome, failure: Result.isFailure(withheld) ? withheld.failure : undefined }).toMatchObject(
          {
            outcome,
            failure: { _tag: "CapabilityError", capability, providerId: provider },
          },
        );
      }
    }
  }
  // Not vacuous: SQL Server images are amd64-only, so arm64 needs emulation.
  expect(flips).toContain("mssql@arm64:architectureEmulation");
});
