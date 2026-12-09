import { expect, test } from "bun:test";
import { buildProviderCapabilities } from "@lando/container-runtime/capabilities";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";

import { assertParkedServicesSupported } from "../../src/planner/resource-capabilities.ts";

const shared = buildProviderCapabilities({
  bindMounts: true,
  serviceHealth: "native",
  bindMountPerformance: "native",
  tlsCertificates: "lando",
  rootless: true,
  composeSpec: "native",
  providerExtensions: [],
});
const { parkedServices: _parkedServices, ...undeclared } = shared;
const provider = ProviderId.make("third-party");

const admit = (capabilities: ProviderCapabilities, services: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.flip(assertParkedServicesSupported(provider, capabilities, services)).pipe(Effect.option),
  );

test("the shared container bring-up declares parked services", async () => {
  expect(shared.parkedServices).toBe(true);
  expect(await admit(shared, ["web"])).toMatchObject({ _tag: "None" });
});

test.each([
  ["omits", undeclared],
  ["denies", { ...undeclared, parkedServices: false }],
] as const)("a provider that %s the capability refuses a parked service", async (_label, capabilities) => {
  expect(await admit(capabilities, ["web", "worker"])).toMatchObject({
    _tag: "Some",
    value: {
      _tag: "CapabilityError",
      capability: "parkedServices",
      service: "web",
      providerId: "third-party",
    },
  });
  expect(await admit(capabilities, [])).toMatchObject({ _tag: "None" });
});
