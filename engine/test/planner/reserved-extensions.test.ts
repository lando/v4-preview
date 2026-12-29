import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const web = ServiceName.make("web");

const planProgram = (service: Readonly<Record<string, unknown>>, appRoot: string) =>
  Effect.gen(function* () {
    const landofile = yield* compileTestLandofile(
      { name: "reserved-extensions", services: { [web]: service } },
      appRoot,
    );
    const result = yield* planApp(
      { purpose: "create", landofile, appRoot, providerCapabilities: TestRuntimeProvider.capabilities },
      Layer.mergeAll(
        Registry.layerWith({ app: false, user: false }, bundledPluginModules()),
        BunFileSystem.layer,
      ),
    );
    return result.services;
  });

const withAppRoot = async <A>(run: (appRoot: string) => Promise<A>): Promise<A> => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-reserved-extensions-"));
  try {
    return await run(appRoot);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

const planResult = (service: Readonly<Record<string, unknown>>): Promise<unknown> =>
  withAppRoot((appRoot) => Effect.runPromise(Effect.result(planProgram(service, appRoot))));

test.each([
  "@lando/core/service-features",
  "@lando/core/command-supervision",
  "@lando/core/certs",
  "@lando/core/project-user-mapping",
  "@lando/core/ssh-agent",
  "@lando/core/future-marker",
])("authored providers cannot set the reserved Lando extension %s", async (key) => {
  // Given a Compose service whose provider extension config names a private key.
  // When the planner admits the authored input.
  const result = await planResult({
    type: "compose",
    image: "nginx:alpine",
    providers: { [key]: { injected: true } },
  });

  // Then it refuses at that authored key instead of copying the value into the plan.
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileValidationError",
      issues: [expect.objectContaining({ path: ["services", "web", "providers", key] })],
    },
  });
});

test("Compose settings go on the service, where they are checked, not under providers", async () => {
  const result = await planResult({
    type: "compose",
    image: "nginx:alpine",
    providers: { compose: { privileged: true } },
  });

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "web", "providers", "compose"],
          suggestion: "Set them on the service itself.",
        }),
      ],
    },
  });
});

test("authored providers still carry a provider namespace into the plan", async () => {
  // Given a Compose service with provider-specific configuration for its provider.
  const services = await withAppRoot((appRoot) =>
    Effect.runPromise(
      planProgram(
        { type: "compose", image: "nginx:alpine", providers: { "example-provider": { flag: true } } },
        appRoot,
      ),
    ),
  );

  // Then the provider namespace reaches the plan unchanged.
  const planned: ServicePlan | undefined = services[web];
  expect(planned?.extensions["example-provider"]).toEqual({ flag: true });
});
