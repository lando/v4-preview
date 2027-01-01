import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type BringDownOutcome,
  ProviderId,
  type ResourceOwnership,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { retireGlobalReplacement } from "../../src/operations/global-retained-plan.ts";
import { byTag, makeHarness, plan } from "./start-progress-topology-support.ts";

const root = AbsolutePath.make("/tmp/lando-global-retained-volumes/global");
const nextRoot = AbsolutePath.make("/tmp/lando-global-retained-volumes/next");
const dataRoot = AbsolutePath.make("/tmp/lando-global-retained-volumes/data");

const globalPlan = (at: AbsolutePath, stores: AppPlan["stores"], identityRoot?: AbsolutePath): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    id: AppId.make("global"),
    name: "global",
    slug: "global",
    root: at,
    provider: ProviderId.make("lando"),
    services: {},
    routes: [],
    stores,
    fileSync: [],
    ...(identityRoot === undefined
      ? {}
      : { identity: { appRoot: at, ownerKey: appIdentityKey("owner", at), dataRoot: identityRoot } }),
    primaryService: plan.primaryService,
  });

const dataStore = { name: "old-data", kind: "data" as const, scope: "app" as const };

const ownership: ResourceOwnership = {
  appRoot: root,
  ownerKey: appIdentityKey("owner", root),
  providerId: ProviderId.make("lando"),
  appIds: [AppId.make("global")],
  members: [
    {
      kind: "volume",
      nativeName: dataStore.name,
      appId: AppId.make("global"),
      dataRoot,
      volumeInstance: "volume-instance",
    },
  ],
};

const noOp: BringDownOutcome = { kind: "stopped", containers: [], shutdownObservations: [] };

const provider = (adoptDataRoot?: RuntimeProviderShape["adoptDataRoot"]): RuntimeProviderShape => ({
  ...TestRuntimeProvider,
  id: ownership.providerId,
  ...(adoptDataRoot === undefined ? {} : { adoptDataRoot }),
  bringDown: () => Effect.succeed(noOp),
});

const retire = async (input: {
  readonly prior: AppPlan;
  readonly next: AppPlan;
  readonly adoptDataRoot?: RuntimeProviderShape["adoptDataRoot"];
  readonly resourceOwnership?: ResourceOwnership;
}) => {
  const harness = makeHarness({
    ...(input.resourceOwnership === undefined
      ? {}
      : { resourceOwnership: () => Effect.succeed(input.resourceOwnership) }),
  });
  try {
    await Effect.runPromise(
      retireGlobalReplacement(provider(input.adoptDataRoot), input.prior, input.next).pipe(
        Effect.provide(harness.layer),
      ),
    );
    return byTag(harness.events, "message.warn");
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
};

test("a retained global volume with verified ownership names the scope of global:destroy --volumes", async () => {
  // When retiring a store with a receipt proving ownership
  const warnings = await retire({
    prior: globalPlan(root, [dataStore]),
    next: globalPlan(nextRoot, [], dataRoot),
    adoptDataRoot: () => Effect.void,
    resourceOwnership: ownership,
  });

  // Then the warning offers whole-app destruction only
  expect(warnings).toMatchObject([
    {
      code: "LANDO_GLOBAL_VOLUMES_RETAINED",
      context: { retained: "old-data", unverified: "" },
      remediation:
        "If you want the global app's containers, networks, and global service- and app-scoped data volumes destroyed, run `lando global:destroy --volumes`.",
    },
  ]);
  expect(warnings[0]?.body).toContain(
    "Persisted global mounts changed; replacement stores do not inherit their data.",
  );
  expect(warnings[0]?.body).toContain("Retained volumes: old-data.");
  expect(warnings[0]?.body).not.toContain("To delete them");
  expect(warnings[0]?.body).not.toContain("Retained without verified ownership");
});

test("a retained global volume without verified ownership offers no command", async () => {
  // When retiring a store without an ownership receipt
  const warnings = await retire({
    prior: globalPlan(root, [dataStore]),
    next: globalPlan(nextRoot, []),
  });

  // Then the warning offers no deletion command
  expect(warnings).toMatchObject([
    { code: "LANDO_GLOBAL_VOLUMES_RETAINED", context: { retained: "", unverified: "old-data" } },
  ]);
  expect(warnings[0]?.body).toContain(
    "Retained without verified ownership: old-data. Lando will not automatically delete them.",
  );
  expect(warnings[0]).not.toHaveProperty("remediation");
});
