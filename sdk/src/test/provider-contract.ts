import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration, Effect, Exit, Redacted, Result, Schema, Stream } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import {
  AbsolutePath,
  AppId,
  type AppIdentity,
  type AppPlan,
  type BringDownOutcome,
  ComposePreservedPathKey,
  ComposeProjectFieldKey,
  ComposeServiceFieldKey,
  type EngineIdentity,
  type HostPlatform,
  PortablePath,
  ProviderCapabilities,
  ProviderId,
  type ReclaimableStorageItem,
  ReclaimableStorageRemoval,
  type VolumeIdentity,
  type VolumeRef,
  appIdentityKey,
  landoNetworkingPlan,
  planDataId,
} from "../schema/index.ts";
import { type RuntimeProviderShape, VolumeReceipts } from "../services/index.ts";
import { ProviderStatus } from "../services/provider.ts";
import {
  type ContractFailure,
  REQUIRED_CAPABILITY_KEYS,
  TEST_COPY_SOURCE,
  TEST_SERVICE_NAME,
  TEST_SERVICE_PATH,
  bytesEqual,
  collectByteStream,
  contractFailure,
  isNonEmptyString,
  isStream,
  makeTestAppPlan,
  makeTestServicePlan,
  mapProviderFailure,
  requireContract,
  utf8,
} from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";
import { checkProviderFixtureLogs, waitForProviderFixture } from "./provider-fixture-logs.ts";
import { checkHealthyDependencyContinuation } from "./provider-healthy-continuation.ts";
import { checkHostChangeProposals } from "./provider-host-changes.ts";
import { checkParkedServices } from "./provider-parked-services.ts";
import { checkProviderStartupDns } from "./provider-startup-dns.ts";

export const CONTRACT_MATRIX_PLATFORMS: ReadonlyArray<HostPlatform> = ["darwin", "linux", "win32", "wsl"];

/**
 * Run the `RuntimeProvider` contract assertions. Validates capability decode,
 * lifecycle method types, fixture apply/inspect/bring-down round-trips, provider
 * identity, status, version fields, capability completeness, ApplyResult
 * shape, re-apply idempotency, list shape, both bring-down dispositions for the
 * whole app and for one observed container, volume-preserving removal, and no
 * logs for a planned service whose container was removed, and, for a provider that declares
 * `parkedServices`, that a parked service holds its container without running its own program.
 * Supply a digest-qualified fixture reference to also verify artifact pull integrity.
 *
 * Each run uses its own app id and app root, removes what it created even when an assertion
 * fails, and fails when the provider still lists any of it. Pass `identity` to choose the app root
 * and the data root the fixtures are labeled with.
 */
export const runProviderContract = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  digestQualifiedRef?: string,
  options: {
    readonly privateStorageReclaim?: "verified" | "unverified";
    readonly identity?: AppIdentity;
  } = {},
): Effect.fn.Return<void, ContractFailure> {
  const providerId = ProviderId.make(provider.id);
  const slug = `contract-${randomUUID().slice(0, 8)}`;
  const appId = AppId.make(slug);
  const root = options.identity?.appRoot ?? AbsolutePath.make(`/tmp/lando-sdk-${slug}`);
  const identity = options.identity ?? { appRoot: root, ownerKey: appIdentityKey("owner", root) };
  const store = provider.capabilities.persistentStorage ? `lando-contract-${randomUUID()}` : undefined;
  const testAppPlan = {
    ...makeTestAppPlan(providerId),
    id: appId,
    name: slug,
    slug,
    root,
    identity,
    networking: contractNetworking(provider, slug, identity),
    stores: store === undefined ? [] : [{ name: store, scope: "app" as const, kind: "data" as const }],
    services: {
      [TEST_SERVICE_NAME]: {
        ...makeTestServicePlan(providerId),
        mounts:
          store === undefined
            ? []
            : [
                {
                  type: "volume" as const,
                  store,
                  target: PortablePath.make("/contract-data"),
                  readOnly: false,
                },
              ],
        environment: { REQUESTED: "contract=requested", UNREQUESTED: "contract-unrequested" },
      },
    },
  };
  const capabilities = Schema.decodeUnknownResult(ProviderCapabilities)(provider.capabilities);

  yield* requireContract(isNonEmptyString(provider.id), "provider exposes a non-empty id", provider.id);
  yield* requireContract(
    isNonEmptyString(provider.displayName),
    "provider exposes a non-empty displayName",
    provider.displayName,
  );
  yield* requireContract(
    isNonEmptyString(provider.version),
    "provider exposes a non-empty version",
    provider.version,
  );
  yield* requireContract(
    isNonEmptyString(provider.platform),
    "provider exposes a non-empty platform",
    provider.platform,
  );

  yield* requireContract(Result.isSuccess(capabilities), "capability matrix decodes", capabilities);
  const declaredComposeKnobs = provider.capabilities.composeKnobs?.supported ?? [];
  yield* requireContract(
    declaredComposeKnobs.length === 0 || provider.capabilities.composeSpec === "native",
    "compose knob support requires native composeSpec",
    provider.capabilities,
  );
  const declaredComposeServiceFields = provider.capabilities.composeServiceFields?.supported ?? [];
  yield* requireContract(
    declaredComposeServiceFields.length === 0 || provider.capabilities.composeSpec === "native",
    "compose service field support requires native composeSpec",
    provider.capabilities,
  );
  yield* requireContract(
    declaredComposeServiceFields.every((key) => ComposeServiceFieldKey.literals.includes(key)),
    "compose service field support uses published keys",
    provider.capabilities,
  );
  const declaredComposeProjectFields = provider.capabilities.composeProjectFields?.supported ?? [];
  yield* requireContract(
    declaredComposeProjectFields.length === 0 || provider.capabilities.composeSpec === "native",
    "compose project field support requires native composeSpec",
    provider.capabilities,
  );
  yield* requireContract(
    declaredComposeProjectFields.every((key) => ComposeProjectFieldKey.literals.includes(key)),
    "compose project field support uses published keys",
    provider.capabilities,
  );
  const declaredComposePreservedPaths = provider.capabilities.composePreservedPaths?.supported ?? [];
  yield* requireContract(
    declaredComposePreservedPaths.length === 0 || provider.capabilities.composeSpec === "native",
    "compose preserved path support requires native composeSpec",
    provider.capabilities,
  );
  yield* requireContract(
    declaredComposePreservedPaths.every((key) => ComposePreservedPathKey.literals.includes(key)),
    "compose preserved path support uses published keys",
    provider.capabilities,
  );
  yield* requireContract(
    provider.capabilities.appNetworkAttach !== true || typeof provider.reconcileAppNetworks === "function",
    "appNetworkAttach requires reconcileAppNetworks",
    provider.capabilities,
  );
  const hasDataRootResources =
    provider.listDataRootResources !== undefined && provider.removeDataRootResource !== undefined;
  yield* requireContract(
    (provider.capabilities.dataRootResources === true) === hasDataRootResources &&
      (provider.listDataRootResources !== undefined) === (provider.removeDataRootResource !== undefined),
    "dataRootResources capability is declared exactly when both members are present",
    provider.capabilities,
  );
  const hasPrivateStorageReclaim =
    provider.inspectReclaimableStorage !== undefined && provider.removeReclaimableStorage !== undefined;
  yield* requireContract(
    (provider.capabilities.privateStorageReclaim === true) === hasPrivateStorageReclaim &&
      (provider.inspectReclaimableStorage !== undefined) ===
        (provider.removeReclaimableStorage !== undefined),
    "privateStorageReclaim capability is declared exactly when both members are present",
    provider.capabilities,
  );
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    yield* requireContract(
      (provider.capabilities as Readonly<Record<string, unknown>>)[key] !== undefined,
      `capability ${String(key)} is populated`,
      provider.capabilities,
    );
  }

  yield* requireContract(Effect.isEffect(provider.isAvailable), "isAvailable is Effect-typed");
  yield* requireContract(Effect.isEffect(provider.getStatus), "getStatus is Effect-typed");
  yield* requireContract(Effect.isEffect(provider.getVersions), "getVersions is Effect-typed");
  const beforeApply = yield* provider
    .readAppEnvironment({ app: appId }, { [TEST_SERVICE_NAME]: ["REQUESTED"] })
    .pipe(providerContractStep("readAppEnvironment resolves without creating resources"));
  yield* requireContract(beforeApply.length === 0, "readAppEnvironment returns no values before apply");
  yield* requireContract(
    Effect.isEffect(provider.apply(testAppPlan, { reconcile: true })),
    "apply is Effect-typed",
  );
  yield* requireContract(
    Effect.isEffect(provider.restart({ app: appId, service: TEST_SERVICE_NAME })),
    "restart is Effect-typed",
  );
  yield* requireContract(
    Effect.isEffect(provider.exec({ app: appId, service: TEST_SERVICE_NAME }, { command: ["echo", "ok"] })),
    "exec is Effect-typed",
  );
  yield* requireContract(
    Effect.isEffect(provider.run({ image: "node:22-alpine", command: ["echo", "ok"] })),
    "run is Effect-typed",
  );
  yield* requireContract(
    typeof provider.runStream === "function",
    "runStream is callable",
    provider.runStream,
  );
  yield* requireContract(
    isStream(provider.runStream({ image: "node:22-alpine", command: ["tar", "c"] })),
    "runStream is Stream-typed",
  );
  yield* requireContract(
    (provider.capabilities.ephemeralServiceRun === true) === (provider.runEphemeralService !== undefined),
    "runEphemeralService is present exactly when capabilities.ephemeralServiceRun is true",
    provider.capabilities.ephemeralServiceRun,
  );
  if (provider.runEphemeralService !== undefined)
    yield* requireContract(
      isStream(
        provider.runEphemeralService(
          { app: appId, service: TEST_SERVICE_NAME, plan: testAppPlan },
          { command: ["echo", "ok"] },
        ),
      ),
      "runEphemeralService returns a Stream of stdio chunks",
    );
  yield* requireContract(
    Effect.isEffect(provider.bringDown({ app: appId }, { containers: "remove", volumes: true })),
    "bringDown is Effect-typed",
  );
  yield* requireContract(
    isStream(provider.execStream({ app: appId, service: TEST_SERVICE_NAME }, { command: ["echo", "ok"] })),
    "execStream returns a Stream of stdio chunks",
  );
  yield* requireContract(
    isStream(provider.logs({ app: appId, service: TEST_SERVICE_NAME }, { follow: false })),
    "logs returns a Stream of LogChunk values",
  );
  yield* requireContract(
    Effect.isEffect(provider.inspect({ app: appId, service: TEST_SERVICE_NAME })),
    "inspect is Effect-typed",
  );
  yield* requireContract(Effect.isEffect(provider.list({ app: appId })), "list is Effect-typed");
  yield* requireContract(
    typeof provider.snapshotVolume === "function",
    "snapshotVolume is callable",
    provider.snapshotVolume,
  );
  yield* requireContract(
    Effect.isEffect(provider.snapshotVolume({ volume: { app: appId, store: "data" } })),
    "snapshotVolume is Effect-typed",
  );
  yield* requireContract(
    typeof provider.restoreVolume === "function",
    "restoreVolume is callable",
    provider.restoreVolume,
  );
  yield* requireContract(
    Effect.isEffect(
      provider.restoreVolume({
        snapshot: {
          provider: provider.id,
          id: "snapshot-1",
          digest: "sha256:snapshot-1",
          sizeBytes: 1,
          format: "native",
        },
        target: { app: appId, store: "data" },
        expectedTargetGeneration: "00000000-0000-4000-8000-000000000001",
      }),
    ),
    "restoreVolume is Effect-typed",
  );
  yield* requireContract(
    typeof provider.listVolumes === "function",
    "listVolumes is callable",
    provider.listVolumes,
  );
  yield* requireContract(
    Effect.isEffect(provider.listVolumes({ app: appId }, { requireComplete: true })),
    "listVolumes is Effect-typed",
  );
  yield* requireContract(typeof provider.volumeHolders === "function", "volumeHolders is callable");
  yield* requireContract(
    typeof provider.removeVolume === "function",
    "removeVolume is callable",
    provider.removeVolume,
  );
  yield* requireContract(
    Effect.isEffect(
      provider.removeVolume({ app: appId, store: "data" }, "00000000-0000-4000-8000-000000000001"),
    ),
    "removeVolume is Effect-typed",
  );
  yield* requireContract(
    typeof provider.copyToService === "function",
    "copyToService is callable",
    provider.copyToService,
  );
  yield* requireContract(
    Effect.isEffect(
      provider.copyToService(
        { app: appId, service: TEST_SERVICE_NAME },
        { sourcePath: TEST_COPY_SOURCE, targetPath: TEST_SERVICE_PATH },
      ),
    ),
    "copyToService is Effect-typed",
  );
  yield* requireContract(
    typeof provider.copyFromService === "function",
    "copyFromService is callable",
    provider.copyFromService,
  );
  yield* requireContract(
    isStream(
      provider.copyFromService({ app: appId, service: TEST_SERVICE_NAME }, { sourcePath: TEST_SERVICE_PATH }),
    ),
    "copyFromService is Stream-typed",
  );
  yield* requireContract(
    typeof provider.exportArtifact === "function",
    "exportArtifact is callable",
    provider.exportArtifact,
  );
  yield* requireContract(
    isStream(provider.exportArtifact({ providerId, ref: "web:test" })),
    "exportArtifact is Stream-typed",
  );
  yield* requireContract(
    typeof provider.importArtifact === "function",
    "importArtifact is callable",
    provider.importArtifact,
  );
  yield* requireContract(
    Effect.isEffect(provider.importArtifact(Stream.make(new Uint8Array([1, 2, 3])))),
    "importArtifact is Effect-typed",
  );

  const available = yield* provider.isAvailable.pipe(providerContractStep("isAvailable resolves"));
  yield* requireContract(typeof available === "boolean", "isAvailable resolves to a boolean", available);

  const unknownArtifact = { providerId, ref: `lando-build-contract-unknown-${crypto.randomUUID()}` };
  const artifacts = yield* provider
    .listArtifacts({ labels: { "dev.lando.contract-unknown": crypto.randomUUID() } })
    .pipe(providerContractStep("listArtifacts resolves for an unknown label"));
  yield* requireContract(artifacts.length === 0, "unknown artifact label listing is empty", artifacts);
  for (const attempt of [1, 2]) {
    const removal = yield* provider
      .removeArtifact(unknownArtifact)
      .pipe(providerContractStep("removeArtifact resolves for an unknown ref"));
    yield* requireContract(removal.kind === "absent", "unknown artifact removal is absent and idempotent", {
      attempt,
      removal,
    });
  }

  const status = yield* provider.getStatus.pipe(providerContractStep("getStatus resolves"));
  yield* requireContract(Schema.is(ProviderStatus)(status), "getStatus returns running or idle", status);
  yield* requireContract(
    status.state !== "idle" || provider.ensureReady !== undefined,
    "idle providers can ensureReady",
    status,
  );
  yield* requireContract(
    status.message === undefined || typeof status.message === "string",
    "getStatus message is a string when present",
    status,
  );

  const versions = yield* provider.getVersions.pipe(providerContractStep("getVersions resolves"));
  yield* requireContract(
    isNonEmptyString(versions.provider),
    "getVersions returns a non-empty provider version",
    versions,
  );
  yield* requireContract(
    versions.runtime === undefined || typeof versions.runtime === "string",
    "getVersions runtime is a string when present",
    versions,
  );

  if (provider.capabilities.artifactPull && digestQualifiedRef !== undefined) {
    const digest = /^[^@\s]+@([a-zA-Z][a-zA-Z0-9_+.-]*:[a-zA-Z0-9=_-]+)$/.exec(digestQualifiedRef)?.[1];
    yield* requireContract(digest !== undefined, "pull fixture is digest-qualified", digestQualifiedRef);
    const artifact = yield* provider
      .pullArtifact({ ref: digestQualifiedRef })
      .pipe(providerContractStep("pullArtifact succeeds for the digest-qualified fixture"));
    yield* requireContract(artifact.digest === digest, "pullArtifact reports the requested digest", {
      reference: digestQualifiedRef,
      artifact,
    });
  }

  yield* checkAppliedFixture(provider, testAppPlan, store, options).pipe(
    removingContractFixture(provider, testAppPlan),
  );

  yield* requireContract(typeof provider.setup === "function", "setup is callable", provider.setup);
  const setupEffect = provider.setup({ force: false });
  yield* requireContract(Effect.isEffect(setupEffect), "setup returns an Effect", setupEffect);

  yield* requireContract(
    versions.bundle === undefined || typeof versions.bundle === "string",
    "getVersions bundle is a string when present",
    versions,
  );
});

const contractNetworking = (
  provider: RuntimeProviderShape,
  slug: string,
  identity: AppIdentity | undefined,
) =>
  landoNetworkingPlan({
    slug,
    identity,
    serviceNames: [TEST_SERVICE_NAME],
    sharedCrossAppNetwork: provider.capabilities.sharedCrossAppNetwork,
  });

/**
 * A bring-down that names no plan does nothing once the applied plan is gone, so this passes the
 * plan and then asks the provider what is left.
 */
const removeContractFixture = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
): Effect.fn.Return<void, ContractFailure> {
  yield* provider
    .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true })
    .pipe(providerContractStep("bringDown removes the contract fixture and its volumes"));
  const containers = yield* provider
    .list({ app: plan.id, includeUnplanned: true })
    .pipe(providerContractStep("list resolves after contract cleanup"));
  const volumes = yield* provider
    .listVolumes({ app: planDataId(plan) }, { requireComplete: true })
    .pipe(providerContractStep("listVolumes resolves after contract cleanup"));
  yield* requireContract(
    containers.length === 0 && volumes.length === 0,
    "contract cleanup leaves no container or volume behind",
    { containers, volumes },
  );
});

/** Cleanup failure fails a passing check. After a failed check it is only logged, so the check is what gets reported. */
const removingContractFixture =
  (provider: RuntimeProviderShape, plan: AppPlan) => (check: Effect.Effect<void, ContractFailure>) =>
    Effect.onExit(check, (exit) => {
      const cleanup = removeContractFixture(provider, plan);
      return Exit.isSuccess(exit)
        ? cleanup
        : cleanup.pipe(Effect.catchCause((cause) => Effect.logWarning("Contract cleanup failed", cause)));
    });

const checkAppliedFixture = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  testAppPlan: AppPlan & { readonly valueModel: 1 },
  store: string | undefined,
  options: { readonly privateStorageReclaim?: "verified" | "unverified" },
) {
  const providerId = testAppPlan.provider;
  const appId = testAppPlan.id;
  // The first container gets its values the ways a secret arrives: from a reference, and as a
  // literal under a secret-named variable.
  const service = testAppPlan.services[TEST_SERVICE_NAME] ?? makeTestServicePlan(providerId);
  const secretEnvironment = {
    REQUESTED: "contract=requested",
    UNREQUESTED: "contract-unrequested",
    CONTRACT_API_TOKEN: "contract-literal",
  };
  const secretPlan: AppPlan = {
    ...testAppPlan,
    services: {
      ...testAppPlan.services,
      [TEST_SERVICE_NAME]: {
        ...service,
        environment: { ...secretEnvironment, REQUESTED: { _tag: "SecretRef", reference: "CONTRACT" } },
      },
    },
  };
  const applyResult = yield* Effect.scoped(
    provider.apply(secretPlan, {
      reconcile: true,
      resolveServiceEnvironment: () => Effect.succeed(secretEnvironment),
    }),
  ).pipe(providerContractStep("apply succeeds for the contract fixture"));
  yield* requireContract(
    typeof applyResult.changed === "boolean",
    "apply returns ApplyResult with a boolean changed field",
    applyResult,
  );

  const environment = yield* provider
    .readAppEnvironment({ app: appId }, { [TEST_SERVICE_NAME]: ["REQUESTED"] })
    .pipe(providerContractStep("readAppEnvironment resolves after apply"));
  yield* requireContract(
    environment.length === 1 && environment.every(Redacted.isRedacted),
    "readAppEnvironment returns exactly one Redacted requested value after apply",
  );
  yield* requireContract(
    environment.map(Redacted.value).join() === "contract=requested",
    "readAppEnvironment returns the applied value without unrequested values",
  );
  const missingEnvironment = yield* provider
    .readAppEnvironment({ app: appId }, { [TEST_SERVICE_NAME]: ["MISSING"] })
    .pipe(providerContractStep("readAppEnvironment resolves for missing names"));
  yield* requireContract(
    missingEnvironment.length === 0,
    "readAppEnvironment excludes unrequested applied names",
  );

  // Reconcile can stop and replace the first container, so read its startup logs first.
  yield* checkProviderFixtureLogs(provider, testAppPlan);
  yield* Effect.scoped(provider.apply(testAppPlan, { reconcile: true })).pipe(
    providerContractStep("re-apply under reconcile succeeds"),
  );

  const snapshot = yield* provider
    .inspect({ app: appId, service: TEST_SERVICE_NAME })
    .pipe(providerContractStep("inspect returns a structured snapshot"));

  yield* requireContract(snapshot.app === appId, "inspect snapshot includes app id", snapshot);
  yield* requireContract(
    snapshot.service === TEST_SERVICE_NAME,
    "inspect snapshot includes service name",
    snapshot,
  );
  yield* requireContract(
    snapshot.providerId === provider.id,
    "inspect snapshot includes provider id",
    snapshot,
  );
  yield* requireContract(typeof snapshot.status === "string", "inspect snapshot includes status", snapshot);

  const execResult = yield* provider
    .exec({ app: appId, service: TEST_SERVICE_NAME }, { command: ["echo", "ok"] })
    .pipe(providerContractStep("exec returns a structured result"));
  yield* requireContract(
    typeof execResult.exitCode === "number",
    "exec result includes a numeric exitCode",
    execResult,
  );
  yield* requireContract(typeof execResult.stdout === "string", "exec result includes stdout", execResult);
  yield* requireContract(typeof execResult.stderr === "string", "exec result includes stderr", execResult);

  const listed = yield* provider
    .list({ app: appId })
    .pipe(providerContractStep("list resolves for the contract fixture"));
  yield* requireContract(Array.isArray(listed), "list returns an array of service runtime snapshots", listed);

  if (provider.capabilities.dataRootResources === true) {
    const listDataRootResources = provider.listDataRootResources;
    const removeDataRootResource = provider.removeDataRootResource;
    if (listDataRootResources === undefined || removeDataRootResource === undefined) {
      yield* requireContract(false, "dataRootResources declares both members", provider.capabilities);
    } else {
      const resources = yield* listDataRootResources.pipe(
        providerContractStep("listDataRootResources resolves for the contract fixture"),
      );
      yield* requireContract(
        Array.isArray(resources),
        "listDataRootResources returns an array of data-root resources",
        resources,
      );
      const listedContainer = resources.find((resource) => resource.kind === "container");
      const row = listed.find((candidate) => candidate.containerId !== undefined);
      const target =
        listedContainer !== undefined
          ? listedContainer
          : row?.containerId === undefined
            ? undefined
            : {
                kind: "container" as const,
                id: row.containerId,
                name: "contract-renamed-container",
                dataRoot: "/contract-orphaned-data-root",
              };
      if (target !== undefined) {
        const outcome = yield* removeDataRootResource(target, Effect.succeed(false)).pipe(
          providerContractStep("removeDataRootResource resolves with stillOrphaned false"),
        );
        yield* requireContract(
          outcome === "changed",
          "removeDataRootResource returns changed when stillOrphaned is false",
          outcome,
        );
        if (listedContainer !== undefined) {
          const after = yield* listDataRootResources.pipe(
            providerContractStep("listDataRootResources lists the unchanged resource"),
          );
          yield* requireContract(
            after.some((resource) => resource.kind === target.kind && resource.id === target.id),
            "a changed data-root resource stays listed",
            after,
          );
        } else {
          const after = yield* provider
            .list({ app: appId })
            .pipe(providerContractStep("list lists the unchanged container"));
          yield* requireContract(
            after.some((candidate) => candidate.containerId === target.id),
            "a changed data-root resource stays listed",
            after,
          );
        }
      }
    }
  }

  if (provider.capabilities.privateStorageReclaim === true) {
    yield* checkPrivateStorageReclaim(provider, options);
  }

  yield* checkBringDownDispositions(
    provider,
    testAppPlan,
    store === undefined ? undefined : { app: planDataId(testAppPlan), store },
  );
  if (store !== undefined) {
    yield* checkExactVolumeRemoval(provider, appId, store);
    yield* checkVolumeReceiptSettlement(provider, testAppPlan, store);
  }

  const declaresConfigs =
    (provider.capabilities.composeProjectFields?.supported.includes("configs") ?? false) &&
    (provider.capabilities.composeServiceFields?.supported.includes("configs") ?? false);
  if (declaresConfigs) {
    const payload = utf8("memory_limit=512M\n");
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "lando-contract-configs-"))),
      (created) => Effect.promise(() => rm(created, { recursive: true, force: true })),
    ).pipe(providerContractStep("create configs realization fixture"));
    const configPath = join(directory, "php.ini");
    yield* Effect.promise(() => writeFile(configPath, payload)).pipe(
      providerContractStep("write configs realization fixture"),
    );
    // Planning compiles Compose config grants into read-only bind entries with fileMode.
    const configPlan = {
      ...testAppPlan,
      services: {
        [TEST_SERVICE_NAME]: {
          ...makeTestServicePlan(providerId),
          mounts: [
            {
              type: "bind" as const,
              source: configPath,
              target: Schema.decodeUnknownSync(PortablePath)("/etc/php.ini"),
              readOnly: true,
              createHostPath: false,
              realization: "passthrough" as const,
              fileMode: 0o444,
              origin: "authored" as const,
              relativeTo: "app" as const,
            },
          ],
        },
      },
    };
    yield* provider
      .bringDown({ app: appId }, { containers: "remove", volumes: false })
      .pipe(providerContractStep("bringDown remove before configs realization"));
    yield* Effect.scoped(provider.apply(configPlan, { reconcile: true })).pipe(
      providerContractStep("apply succeeds for the configs realization fixture"),
    );
    const copied = yield* Effect.scoped(
      collectByteStream(
        provider.copyFromService(
          { app: appId, service: TEST_SERVICE_NAME },
          { sourcePath: Schema.decodeUnknownSync(PortablePath)("/etc/php.ini") },
        ),
      ),
    ).pipe(providerContractStep("copyFromService reads realized config content"));
    yield* requireContract(
      bytesEqual(copied, payload),
      "apply materializes configs file content at the grant target",
      { expected: Array.from(payload), actual: Array.from(copied) },
    );
    yield* waitForProviderFixture(provider, {
      app: appId,
      service: TEST_SERVICE_NAME,
      plan: configPlan,
    });
    yield* provider
      .bringDown({ app: appId }, { containers: "remove", volumes: false })
      .pipe(providerContractStep("bringDown remove after configs realization"));
  }

  const completingAppPlan = {
    ...testAppPlan,
    services: {
      [TEST_SERVICE_NAME]: {
        ...makeTestServicePlan(providerId),
        // Keep the one-shot running long enough for providers to observe a successful start.
        command: ["sh", "-c", "sleep 5; exit 0"],
      },
    },
  };
  yield* provider
    .bringDown({ app: appId }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown remove resets the running contract fixture"));
  yield* Effect.scoped(provider.apply(completingAppPlan, { reconcile: true })).pipe(
    providerContractStep("apply succeeds for the completing service fixture"),
  );
  const exitResult = yield* Effect.scoped(
    provider.waitForExit({ app: appId, service: TEST_SERVICE_NAME, plan: completingAppPlan }),
  ).pipe(providerContractStep("waitForExit resolves for a completing service"));
  yield* requireContract(
    exitResult.exitCode === 0,
    "waitForExit resolves with the service exit code",
    exitResult,
  );

  yield* provider
    .bringDown({ app: appId }, { containers: "remove", volumes: true })
    .pipe(providerContractStep("bringDown remove succeeds for the contract fixture"));
  if (store !== undefined) {
    const kept = yield* provider
      .listVolumes({ app: planDataId(testAppPlan), store }, { requireComplete: true })
      .pipe(providerContractStep("listVolumes resolves after bringDown with volumes"));
    yield* requireContract(
      kept.length === 0,
      "bringDown with volumes removes the volume the applied plan created",
      kept,
    );
  }

  const removedLogs = yield* Effect.timeoutOrElse(
    provider
      .logs({ app: appId, service: TEST_SERVICE_NAME, plan: testAppPlan }, { follow: true })
      .pipe(
        Stream.runCollect,
        providerContractStep("logs resolve for a planned service without a container"),
      ),
    {
      duration: Duration.seconds(5),
      orElse: () => Effect.fail(contractFailure("logs end for a planned service without a container")),
    },
  );
  yield* requireContract(
    removedLogs.length === 0,
    "logs stream no lines for a planned service without a container",
    Array.from(removedLogs),
  );

  const storeless = { ...testAppPlan, stores: [] };
  yield* checkProviderStartupDns(provider, storeless).pipe(providerContractStep("startup DNS"));
  yield* checkHealthyDependencyContinuation(provider, storeless).pipe(
    providerContractStep("healthy dependency continuation"),
  );

  yield* checkParkedServices(provider, storeless).pipe(providerContractStep("parked services"));
  yield* checkHostChangeProposals(provider).pipe(providerContractStep("host change proposals"));
}, Effect.scoped);

export type HostPlatformId = HostPlatform;

export interface SupportedContractCell {
  readonly platform: HostPlatformId;
  readonly supported: true;
  readonly factory: () => Effect.Effect<RuntimeProviderShape, unknown>;
}

export interface UnsupportedContractCell {
  readonly platform: HostPlatformId;
  readonly supported: false;
  readonly skipReason: string;
}

export type ContractMatrixCell = SupportedContractCell | UnsupportedContractCell;

export interface ContractMatrixCellResult {
  readonly platform: HostPlatformId;
  readonly outcome: "passed" | "skipped";
  readonly reason?: string;
}

export interface ContractMatrixReport {
  readonly providerName: string;
  readonly results: ReadonlyArray<ContractMatrixCellResult>;
}

export interface ContractMatrixOptions {
  readonly providerName: string;
  readonly cells: ReadonlyArray<ContractMatrixCell>;
}

const isSupported = (cell: ContractMatrixCell): cell is SupportedContractCell => cell.supported === true;

export const runProviderContractMatrix = Effect.fnUntraced(function* (
  options: ContractMatrixOptions,
): Effect.fn.Return<ContractMatrixReport, ContractFailure> {
  const results: ContractMatrixCellResult[] = [];
  const seenPlatforms = new Set<HostPlatform>();

  for (const cell of options.cells) {
    yield* requireContract(!seenPlatforms.has(cell.platform), "matrix cell platform is unique", cell);
    seenPlatforms.add(cell.platform);
  }

  for (const platform of CONTRACT_MATRIX_PLATFORMS) {
    yield* requireContract(seenPlatforms.has(platform), "matrix declares every canonical host platform", {
      providerName: options.providerName,
      platform,
    });
  }

  for (const cell of options.cells) {
    if (isSupported(cell)) {
      yield* requireContract(
        typeof cell.factory === "function",
        "supported matrix cell declares a factory",
        cell,
      );

      const provider = yield* cell
        .factory()
        .pipe(mapFailures(mapProviderFailure(`matrix cell ${cell.platform} factory resolves`)));

      yield* requireContract(
        provider.platform === cell.platform,
        "matrix cell provider platform matches cell platform",
        { platform: cell.platform, providerPlatform: provider.platform },
      );
      yield* runProviderContract(provider);
      results.push({ platform: cell.platform, outcome: "passed" });
    } else {
      yield* requireContract(
        isNonEmptyString(cell.skipReason),
        "unsupported matrix cell declares a skip reason",
        cell,
      );
      results.push({ platform: cell.platform, outcome: "skipped", reason: cell.skipReason });
    }
  }

  return { providerName: options.providerName, results };
});

const checkPrivateStorageReclaim = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  options: { readonly privateStorageReclaim?: "verified" | "unverified" },
): Effect.fn.Return<void, ContractFailure> {
  const { inspectReclaimableStorage, removeReclaimableStorage } = provider;
  if (inspectReclaimableStorage === undefined || removeReclaimableStorage === undefined) {
    return yield* requireContract(
      false,
      "privateStorageReclaim declares both members",
      provider.capabilities,
    );
  }
  const expectedPlacement = options.privateStorageReclaim;
  if (expectedPlacement === undefined) {
    return yield* requireContract(
      false,
      "provider contract declares the expected private storage reclaim placement",
      options,
    );
  }

  const inspectFull = () =>
    inspectReclaimableStorage({ detail: "full", sizes: false }).pipe(
      providerContractStep("inspectReclaimableStorage resolves for the contract fixture"),
    );
  const inventory = yield* inspectFull();
  if (expectedPlacement === "unverified") {
    yield* requireContract(
      inventory.placement === "unverified",
      "inspectReclaimableStorage reports the declared unverified placement",
      inventory,
    );
    const syntheticEngine: EngineIdentity = {
      fingerprint: "contract-unverified-engine",
      endpoint: "/contract/unverified.sock",
    };
    const syntheticItem: ReclaimableStorageItem = {
      kind: "anonymous-volume",
      id: "contract-unverified-volume",
      name: "contract-unverified-volume",
    };
    const removal = yield* Effect.result(removeReclaimableStorage([syntheticItem], syntheticEngine)).pipe(
      providerContractStep("removeReclaimableStorage settles for the unverified contract fixture"),
    );
    if (Result.isFailure(removal)) {
      return yield* requireContract(
        isNonEmptyString(removal.failure._tag),
        "removeReclaimableStorage fails with a tagged error for an unverified fixture",
        removal.failure,
      );
    }
    yield* requireContract(
      Schema.is(ReclaimableStorageRemoval)(removal.success),
      "removeReclaimableStorage returns a schema-valid result for an unverified fixture",
      removal.success,
    );
    return yield* requireContract(
      removal.success.placement !== "verified" ||
        removal.success.outcomes.every((outcome) => outcome.outcome !== "removed"),
      "removeReclaimableStorage refuses or removes nothing for an unverified fixture",
      removal.success,
    );
  }

  if (inventory.placement !== "verified") {
    return yield* requireContract(
      false,
      "inspectReclaimableStorage reports the declared verified placement",
      inventory,
    );
  }
  yield* requireContract(
    inventory.counts.anonymousVolume >= 0 &&
      inventory.counts.danglingImage >= 0 &&
      Array.isArray(inventory.reportOnlyVolumes),
    "reclaimable storage inventory reports counts and report-only volumes",
    inventory,
  );
  const engine = inventory.engine;
  const items = inventory.items ?? [];
  const [approved, ...others] = items;
  if (approved === undefined || others.length === 0) {
    return yield* requireContract(
      false,
      "a verified reclaim fixture lists at least two reclaimable items",
      inventory,
    );
  }
  const mismatch = yield* Effect.result(
    removeReclaimableStorage([approved], {
      ...engine,
      fingerprint: `${engine.fingerprint}-contract-mismatch`,
    }),
  ).pipe(providerContractStep("removeReclaimableStorage settles for a mismatched engine fingerprint"));
  if (Result.isSuccess(mismatch)) {
    yield* requireContract(
      Schema.is(ReclaimableStorageRemoval)(mismatch.success),
      "mismatched-fingerprint removal returns a schema-valid result",
      mismatch.success,
    );
    yield* requireContract(
      mismatch.success.placement === "unverified" && mismatch.success.reason === "engine-changed",
      "removeReclaimableStorage refuses a different engine fingerprint",
      mismatch.success,
    );
  } else {
    yield* requireContract(
      isNonEmptyString(mismatch.failure._tag),
      "mismatched-fingerprint removal fails with a tagged error",
      mismatch.failure,
    );
  }
  const afterMismatch = yield* inspectFull();
  yield* requireContract(
    JSON.stringify(afterMismatch) === JSON.stringify(inventory),
    "removeReclaimableStorage deletes nothing for a different engine fingerprint",
    { before: inventory, after: afterMismatch },
  );

  const matched = yield* removeReclaimableStorage([], engine).pipe(
    providerContractStep("removeReclaimableStorage resolves for the matching engine"),
  );
  yield* requireContract(
    Schema.is(ReclaimableStorageRemoval)(matched),
    "matching-fingerprint removal returns a schema-valid result",
    matched,
  );
  if (matched.placement !== "verified") {
    return yield* requireContract(false, "matching-fingerprint removal returns verified placement", matched);
  }
  yield* requireContract(
    matched.outcomes.length === 0,
    "matching-fingerprint removal with no approved items reports no outcomes",
    matched,
  );

  const removed = yield* removeReclaimableStorage([approved], engine).pipe(
    providerContractStep("removeReclaimableStorage removes an approved item"),
  );
  yield* requireContract(
    Schema.is(ReclaimableStorageRemoval)(removed),
    "approved item removal returns a schema-valid result",
    removed,
  );
  yield* requireContract(
    removed.placement === "verified" &&
      removed.outcomes.some(
        (outcome) =>
          outcome.kind === approved.kind && outcome.id === approved.id && outcome.outcome === "removed",
      ),
    "removeReclaimableStorage removes an approved reclaimable item",
    { approved, removed },
  );
  const after = yield* inspectFull();
  if (after.placement !== "verified") {
    return yield* requireContract(false, "inspection remains verified after approved item removal", after);
  }
  const remaining = new Set((after.items ?? []).map((item) => `${item.kind}:${item.id}`));
  yield* requireContract(
    !remaining.has(`${approved.kind}:${approved.id}`),
    "a removed reclaimable item is no longer listed",
    after,
  );
  for (const other of others) {
    yield* requireContract(
      remaining.has(`${other.kind}:${other.id}`),
      "a non-approved reclaimable item survives approved removal",
      { other, after },
    );
  }
});

/** Exact generation removal reports absent, changed (keeping the volume), and removed outcomes. */
const checkExactVolumeRemoval = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  appId: AppId,
  storeName: string,
): Effect.fn.Return<void, ContractFailure> {
  yield* provider
    .bringDown({ app: appId }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown remove unmounts the contract volume before removal"));
  const absent = yield* provider
    .removeVolume({ app: appId, store: `${storeName}-absent` }, "00000000-0000-4000-8000-000000000001")
    .pipe(providerContractStep("removeVolume reports an absent volume"));
  yield* requireContract(absent.outcome === "absent", "removing an absent volume returns absent", absent);
  const listed = yield* provider
    .listVolumes({ app: appId, store: storeName })
    .pipe(providerContractStep("listVolumes resolves the contract volume"));
  const volume = listed.find((candidate) => candidate.identity?.generation !== undefined);
  yield* requireContract(volume !== undefined, "listVolumes reports the contract volume generation", listed);
  if (volume === undefined) return;
  const generation = volume.identity?.generation;
  if (generation === undefined) return;
  const wrong = `${generation}-wrong`;
  const changed = yield* provider
    .removeVolume(volume.ref, wrong)
    .pipe(providerContractStep("removeVolume checks the expected generation"));
  yield* requireContract(
    changed.outcome === "changed",
    "removing a volume with a wrong generation returns changed",
    changed,
  );
  const stillListed = yield* provider
    .listVolumes({ app: appId, store: storeName })
    .pipe(providerContractStep("listVolumes resolves after a changed removal"));
  yield* requireContract(
    stillListed.some((candidate) => candidate.identity?.generation === generation),
    "a changed removal leaves the volume listed",
    stillListed,
  );
  const removed = yield* provider
    .removeVolume(volume.ref, generation)
    .pipe(providerContractStep("removeVolume removes the exact generation"));
  yield* requireContract(
    removed.outcome === "removed",
    "removing the exact generation returns removed",
    removed,
  );
  const after = yield* provider
    .listVolumes({ app: appId, store: storeName })
    .pipe(providerContractStep("listVolumes resolves after removal"));
  yield* requireContract(
    !after.some((candidate) => candidate.identity?.generation === generation),
    "a removed volume is no longer listed",
    after,
  );
});

/** A recording VolumeReceipts proves bring-down retires exactly the volume generation it removed. */
const checkVolumeReceiptSettlement = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
  storeName: string,
): Effect.fn.Return<void, ContractFailure> {
  const appId = AppId.make(`lando-contract-receipts-${randomUUID()}`);
  const slug = String(appId);
  const receiptPlan = {
    ...plan,
    id: appId,
    name: slug,
    slug,
    networking: contractNetworking(provider, slug, plan.identity),
  };
  const settled: VolumeIdentity[] = [];
  const receipts = VolumeReceipts.of({
    settleGone: (identity) => Effect.sync(() => void settled.push(identity)),
    settleAbsent: () => Effect.void,
  });
  yield* Effect.gen(function* () {
    yield* Effect.scoped(provider.apply(receiptPlan, { reconcile: true })).pipe(
      providerContractStep("apply creates the contract volume for receipt settlement"),
    );
    yield* waitForProviderFixture(provider, { app: appId, service: TEST_SERVICE_NAME, plan: receiptPlan });
    const listed = yield* provider
      .listVolumes({ app: appId, store: storeName })
      .pipe(providerContractStep("listVolumes resolves before receipt settlement"));
    const expected = listed.find((candidate) => candidate.identity?.generation !== undefined)?.identity;
    yield* requireContract(
      expected !== undefined,
      "listVolumes reports the contract volume before receipt settlement",
      listed,
    );
    yield* provider
      .bringDown({ app: appId }, { containers: "remove", volumes: true })
      .pipe(
        Effect.provideService(VolumeReceipts, receipts),
        providerContractStep("bringDown removes the contract volume with receipt settlement"),
      );
    yield* requireContract(
      settled.length === 1,
      "bringDown with volumes retires exactly one volume receipt",
      settled,
    );
    const [first] = settled;
    yield* requireContract(
      expected !== undefined &&
        first !== undefined &&
        first.coordinationKey === expected.coordinationKey &&
        first.nativeName === expected.nativeName &&
        first.generation === expected.generation &&
        first.ownerRoot === expected.ownerRoot,
      "bringDown retires the removed volume's identity",
      { expected, settled },
    );
    yield* Effect.scoped(provider.apply(receiptPlan, { reconcile: true })).pipe(
      providerContractStep("apply recreates the contract volume for volume-preserving bring-down"),
    );
    yield* waitForProviderFixture(provider, { app: appId, service: TEST_SERVICE_NAME, plan: receiptPlan });
    yield* provider
      .bringDown({ app: appId }, { containers: "remove", volumes: false })
      .pipe(
        Effect.provideService(VolumeReceipts, receipts),
        providerContractStep("bringDown without volumes keeps the contract volume without settling"),
      );
    yield* requireContract(
      settled.length === 1,
      "bringDown with volumes false does not settle a volume receipt",
      settled,
    );
  }).pipe(removingContractFixture(provider, receiptPlan));
});

const receiptFor = (outcome: BringDownOutcome) =>
  outcome.kind === "no-op"
    ? undefined
    : outcome.containers.find((receipt) => receipt.service === TEST_SERVICE_NAME);

/**
 * `stop` keeps the container and is idempotent; `remove` deletes it. The observed variants act on
 * one listed container and refuse an observation whose provider or ownership the container itself
 * does not prove, so forged observation labels never authorize a mutation.
 */
const checkBringDownDispositions = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
  volume: VolumeRef | undefined,
): Effect.fn.Return<void, ContractFailure> {
  const appId = plan.id;
  const target = { app: appId, service: TEST_SERVICE_NAME };
  const before = yield* provider
    .inspect(target)
    .pipe(providerContractStep("inspect resolves before bringDown stop"));
  yield* waitForProviderFixture(provider, { ...target, plan });
  const stopped = yield* provider
    .bringDown({ app: appId }, { containers: "stop" })
    .pipe(providerContractStep("bringDown stop stops the running contract fixture"));
  yield* requireContract(
    stopped.kind === "stopped" &&
      receiptFor(stopped)?.action === "stopped" &&
      receiptFor(stopped)?.containerId === before.containerId,
    "bringDown stop reports the container it stopped",
    stopped,
  );
  const after = yield* provider
    .inspect(target)
    .pipe(providerContractStep("inspect resolves after bringDown stop"));
  yield* requireContract(
    before.containerId !== undefined &&
      after.containerId === before.containerId &&
      after.status !== "running",
    "bringDown stop keeps the stopped container",
    { before, after },
  );
  if (volume !== undefined) {
    const holders = yield* provider
      .volumeHolders(volume)
      .pipe(providerContractStep("volumeHolders observes the stopped service"));
    yield* requireContract(
      holders.length === 1 &&
        holders[0]?.id === before.containerId &&
        isNonEmptyString(holders[0]?.name) &&
        holders[0].idle === true,
      "a stopped container is still a holder of its mounted volume, marked idle",
      holders,
    );
  }
  const again = yield* provider
    .bringDown({ app: appId }, { containers: "stop" })
    .pipe(providerContractStep("bringDown stop is idempotent"));
  yield* requireContract(
    again.kind === "stopped" && receiptFor(again)?.action === "already-stopped",
    "a second bringDown stop reports the container already stopped",
    again,
  );

  const row = (yield* provider
    .list({ app: appId })
    .pipe(providerContractStep("list reports the stopped contract fixture"))).find(
    (candidate) => candidate.service === TEST_SERVICE_NAME,
  );
  yield* requireContract(
    row?.containerId === before.containerId,
    "list reports the stopped container that bringDown kept",
    row,
  );
  if (row === undefined) return;
  const foreign = yield* Effect.result(
    provider.bringDownObserved({ ...row, providerId: ProviderId.make("contract-foreign") }, "stop"),
  ).pipe(providerContractStep("bringDownObserved checks foreign provider"));
  yield* requireContract(
    Result.isFailure(foreign),
    "bringDownObserved refuses a container observed by another provider",
    foreign,
  );
  const forgedRoot = Schema.decodeUnknownSync(AbsolutePath)(join(tmpdir(), "lando-contract-forged-root"));
  const forged = yield* Effect.result(
    provider.bringDownObserved(
      {
        ...row,
        appRoot: forgedRoot,
        labels: { ...row.labels, "dev.lando.app-root": forgedRoot },
      },
      "remove",
    ),
  ).pipe(providerContractStep("bringDownObserved checks forged ownership"));
  yield* requireContract(
    Result.isFailure(forged),
    "bringDownObserved proves ownership from the container's live labels, not the observation's",
    forged,
  );
  const observedStop = yield* provider
    .bringDownObserved(row, "stop")
    .pipe(providerContractStep("bringDownObserved stop resolves for a stopped container"));
  yield* requireContract(
    observedStop.action === "already-stopped" && observedStop.containerId === before.containerId,
    "bringDownObserved stop keeps an already stopped container",
    observedStop,
  );
  const observedRemove = yield* provider
    .bringDownObserved(row, "remove")
    .pipe(providerContractStep("bringDownObserved remove removes the observed container"));
  yield* requireContract(
    observedRemove.action === "removed" && observedRemove.containerId === before.containerId,
    "bringDownObserved remove reports the container it removed",
    observedRemove,
  );
  if (volume !== undefined) {
    const unmounted = yield* provider
      .volumeHolders(volume)
      .pipe(providerContractStep("volumeHolders observes the volume after container removal"));
    yield* requireContract(unmounted.length === 0, "an unmounted volume has no holders", unmounted);
  }
  const observedAbsent = yield* provider
    .bringDownObserved(row, "remove")
    .pipe(providerContractStep("bringDownObserved resolves for a removed container"));
  yield* requireContract(
    observedAbsent.action === "absent",
    "bringDownObserved reports a removed container as absent",
    observedAbsent,
  );

  yield* Effect.scoped(provider.apply(plan, { reconcile: true })).pipe(
    providerContractStep("apply recreates the contract fixture after observed removal"),
  );
  yield* waitForProviderFixture(provider, { ...target, plan });
  const removed = yield* provider
    .bringDown({ app: appId }, { containers: "remove", volumes: false })
    .pipe(providerContractStep("bringDown remove removes the contract fixture"));
  yield* requireContract(
    removed.kind === "removed" && receiptFor(removed)?.action === "removed",
    "bringDown remove reports the container it removed",
    removed,
  );
  const remaining = yield* provider
    .list({ app: appId })
    .pipe(providerContractStep("list resolves after bringDown remove"));
  yield* requireContract(
    !remaining.some((candidate) => candidate.service === TEST_SERVICE_NAME),
    "bringDown remove leaves no container behind",
    remaining,
  );
  yield* Effect.scoped(provider.apply(plan, { reconcile: true })).pipe(
    providerContractStep("apply restores the contract fixture after bringDown remove"),
  );
  yield* waitForProviderFixture(provider, { ...target, plan });
});
