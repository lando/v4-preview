import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import type { EngineIdentity, ResourceOwnership } from "@lando/sdk/schema";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  assertDestroyCommandsPairProviders,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { prepareOwnedResourceCleanupFrom } from "../../src/operations/owned-resource-teardown.ts";
import { validateForgetEngines } from "../../src/operations/uninstall-purge-claims.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";

const recordedEngine: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///recorded.sock" };
const currentEngine: EngineIdentity = { fingerprint: "c".repeat(64), endpoint: "unix:///current.sock" };

const records = [
  { providerId: "docker", kind: "applied-plan" as const, appRoots: ["/apps/a"], resources: 1 },
  { providerId: "podman", kind: "inventory" as const, appRoots: ["/apps/b"], resources: 1 },
];
const ownership = [
  { providerId: "docker", roots: ["/apps/a"] },
  { providerId: "podman", roots: ["/apps/b"] },
];

test("the unattributable refusal keeps every root with the provider that recorded it", async () => {
  const error = await Effect.runPromise(Effect.flip(validateForgetEngines([], [], "purge", records)));
  expect(error).toMatchObject({ _tag: "UninstallUnattributableRecordsError" });
  const remediation = (error as { readonly remediation: string }).remediation;
  assertDestroyCommandsPairProviders(remediation, ownership);
  expect(remediation).toContain("`lando destroy --provider=docker --keep-data --yes` from /apps/a");
  expect(remediation).toContain("`lando destroy --provider=podman --keep-data --yes` from /apps/b");
  expect(remediation).not.toContain("--provider=docker --yes` from /apps/b");
  expect(remediation).not.toContain("--provider=podman --yes` from /apps/a");
});

const layerFor = () => {
  const providerFor = (providerId: ProviderId) => ({
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: currentEngine,
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
  });
  return Layer.mergeAll(
    Layer.succeed(
      EngineRecords,
      EngineRecords.of({
        groups: (providerId) =>
          Effect.succeed([
            {
              engine: recordedEngine,
              resources: [
                {
                  kind: "container" as const,
                  nativeName: `lando-${providerId}-app--web`,
                  service: "web" as never,
                  appId: AppId.make(`${providerId}-app`),
                  appRoot: AbsolutePath.make(providerId === "docker" ? "/apps/a" : "/apps/b"),
                  ownerKey: appIdentityKey(
                    "owner",
                    AbsolutePath.make(providerId === "docker" ? "/apps/a" : "/apps/b"),
                  ),
                  providerId,
                  identityDigest: "digest",
                },
              ],
            },
          ]),
        forget: () => Effect.succeed([]),
        observe: Effect.die("observe is not used by teardown preparation"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("docker"), ProviderId.make("podman")]),
        select: (target) => Effect.succeed(providerFor(ProviderId.make(String(target ?? "docker")))),
      }),
    ),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp", env: {}, platform: "linux" })),
    PrivateFileAccessService.layer,
  );
};

test("the teardown refusal names the provider whose records the root holds", async () => {
  const layer = layerFor();
  for (const entry of ownership) {
    const root = AbsolutePath.make(entry.roots[0] ?? "/apps/a");
    const hints: ResourceOwnership = {
      appRoot: root,
      ownerKey: appIdentityKey("owner", root),
      providerId: ProviderId.make(entry.providerId),
      appIds: [AppId.make(`${entry.providerId}-app`)],
    };
    const failure = await Effect.runPromise(
      Effect.flip(
        prepareOwnedResourceCleanupFrom(
          [hints],
          root,
          { volumes: true },
          {
            owner: { kind: "user", id: "app" },
            rootExists: false,
          },
        ).pipe(Effect.provide(layer)),
      ),
    );
    const remediation = (failure as { readonly remediation: string }).remediation;
    assertDestroyCommandsPairProviders(remediation, ownership);
    expect(remediation).toContain(`--provider=${entry.providerId}`);
  }
});
