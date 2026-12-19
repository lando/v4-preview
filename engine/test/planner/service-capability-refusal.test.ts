import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityError, LandofileValidationError, ServiceTypeError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { PluginRegistry, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";
import { withAppRoot } from "../provenance-support.ts";

const refusal = (service: string) =>
  new CapabilityError({
    message: `Service ${service} needs emulation.`,
    service,
    key: "type",
    capability: "architectureEmulation",
    providerId: "test",
    remediation: "Use a provider with architecture emulation.",
  });

const serviceTypes: Readonly<Record<string, ServiceType>> = {
  emulated: {
    id: "emulated",
    name: "emulated",
    base: "l337",
    schema: Schema.Unknown,
    resolve: (input) => Effect.fail(refusal(input.name)),
  },
  invalid: {
    id: "invalid",
    name: "invalid",
    base: "l337",
    schema: Schema.Unknown,
    resolve: () =>
      Effect.fail(
        new ServiceTypeError({
          message: "Broken option.",
          serviceType: "invalid",
          issues: [{ path: ["option"], message: "Broken option.", suggestion: "Remove option." }],
          remediation: "Remove option.",
        }),
      ),
  },
};

const plan = async (services: Readonly<Record<string, "emulated" | "invalid">>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-capability-refusal-"));
  const landofile = withAppRoot(
    {
      name: "refusals",
      services: Object.fromEntries(
        Object.entries(services).map(([name, type]) => [
          ServiceName.make(name),
          { type, image: "alpine:3.22", home: false as const },
        ]),
      ),
    },
    root,
  );
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* PluginRegistry;
        return yield* planApp(
          {
            purpose: "create",
            landofile: yield* compileTestLandofile(landofile, root),
            providerCapabilities: TestRuntimeProvider.capabilities,
          },
          Layer.succeed(PluginRegistry, {
            ...registry,
            loadServiceType: (id) => {
              const type = serviceTypes[id];
              return type === undefined ? registry.loadServiceType(id) : Effect.succeed(type);
            },
          }),
        );
      }).pipe(Effect.provide(PluginRegistryLayer.layer), Effect.flip),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("service type capability refusals", () => {
  test("a refusal that is the only problem keeps its CapabilityError, first in declaration order", async () => {
    const failure = await plan({ zeta: "emulated", alpha: "emulated" });

    expect(failure).toBeInstanceOf(CapabilityError);
    expect(failure).toMatchObject({ service: "zeta", capability: "architectureEmulation" });
  });

  test("a refusal beside an unrelated invalid service is reported with it in one validation error", async () => {
    const failure = await plan({ database: "emulated", web: "invalid" });

    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (!(failure instanceof LandofileValidationError)) throw new Error("expected LandofileValidationError");
    expect(failure.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["services", "database", "type"],
          rule: "landofile.capability",
          message: "Service database needs emulation.",
          suggestion: "Use a provider with architecture emulation.",
        }),
        expect.objectContaining({ path: ["services", "web", "option"], message: "Broken option." }),
      ]),
    );
  });
});
