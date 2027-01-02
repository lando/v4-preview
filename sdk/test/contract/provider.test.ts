import { beforeEach, describe, expect, test } from "bun:test";
import {
  NoProviderInstalledError,
  ProviderCapabilityError,
  ProviderUnavailableError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type EngineIdentity,
  LogSource,
  PortablePath,
  ProviderId,
  type ReclaimableStorageInventory,
  type ReclaimableStorageItem,
  type ReclaimableStorageItemOutcome,
  type ReclaimableStorageRemoval,
  ServiceName,
  appIdentityKey,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import type { ContainerSecrets, RuntimeProvider } from "@lando/sdk/services";
import {
  ContractFailure,
  type ContractMatrixCell,
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  runProviderContract,
  runProviderContractMatrix,
  runProviderDataPlaneContract,
} from "@lando/sdk/test";
import { Cause, Effect, Result, Schema, Stream } from "effect";
import { testProviderPlan } from "./test-provider-plan.ts";

const TEST_APP_ID = AppId.make("myapp");
const TEST_SERVICE_NAME = ServiceName.make("web");
const TEST_COPY_SOURCE = Schema.decodeUnknownSync(AbsolutePath)("/tmp/in.tar");
const TEST_SERVICE_PATH = Schema.decodeUnknownSync(PortablePath)("/app");
const TEST_PROVIDER_ID = Schema.decodeUnknownSync(ProviderId)("test");

const expectContractFailure = async (
  provider: typeof TestRuntimeProvider,
  assertion: string,
): Promise<void> => {
  const result = await Effect.runPromiseExit(runProviderContract(provider));

  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.cause.reasons).toHaveLength(1);
  const reason = result.cause.reasons[0];
  if (reason === undefined) throw new Error("expected a failure reason");
  expect(Cause.isFailReason(reason)).toBe(true);
  if (!Cause.isFailReason(reason)) return;
  expect(reason.error).toBeInstanceOf(ContractFailure);
  expect(reason.error._tag).toBe("ContractFailure");
  expect(reason.error.assertion).toBe(assertion);
};

const contractReclaimEngine: EngineIdentity = {
  fingerprint: "contract-reclaim-engine",
  endpoint: "/contract/reclaim.sock",
};

const makeReclaimProvider = (options: {
  readonly placement: "verified" | "unverified";
  readonly seededItems?: ReadonlyArray<string>;
  readonly ignoreFingerprint?: boolean;
  readonly removalOutcome?: "removed" | "changed";
  readonly deleteUnrequested?: boolean;
  readonly unverifiedDeletes?: boolean;
}) => {
  const items = new Map<string, ReclaimableStorageItem>();
  for (const id of options.seededItems ?? []) {
    items.set(`anonymous-volume:${id}`, { kind: "anonymous-volume", id, name: id });
  }
  const base = makeTestRuntimeProvider();
  const provider: typeof TestRuntimeProvider = {
    ...base,
    capabilities: { ...base.capabilities, privateStorageReclaim: true },
    inspectReclaimableStorage: () =>
      Effect.succeed(
        (options.placement === "unverified"
          ? {
              placement: "unverified",
              reason: "identity-unreadable",
              detail: "Unverified reclaim contract fixture.",
            }
          : {
              placement: "verified",
              engine: contractReclaimEngine,
              counts: { anonymousVolume: items.size, danglingImage: 0 },
              reportOnlyVolumes: [],
              items: [...items.values()],
            }) satisfies ReclaimableStorageInventory,
      ),
    removeReclaimableStorage: (requested, expected) =>
      Effect.sync((): ReclaimableStorageRemoval => {
        if (options.placement === "unverified") {
          if (options.unverifiedDeletes === true) {
            return {
              placement: "verified",
              outcomes: requested.map((item) => ({
                kind: item.kind,
                id: item.id,
                outcome: "removed",
              })),
            };
          }
          return {
            placement: "unverified",
            reason: "identity-unreadable",
            detail: "Unverified reclaim contract fixture.",
          };
        }
        if (!options.ignoreFingerprint && expected.fingerprint !== contractReclaimEngine.fingerprint) {
          return {
            placement: "unverified",
            reason: "engine-changed",
            detail: "The fixture engine fingerprint changed.",
          };
        }
        if (options.deleteUnrequested === true && requested.length > 0) {
          const requestedKeys = new Set(requested.map((item) => `${item.kind}:${item.id}`));
          for (const key of items.keys()) if (!requestedKeys.has(key)) items.delete(key);
        }
        return {
          placement: "verified",
          outcomes: requested.map((item): ReclaimableStorageItemOutcome => {
            const key = `${item.kind}:${item.id}`;
            if (options.removalOutcome === "changed") {
              return { kind: item.kind, id: item.id, outcome: "changed", reason: "forced" };
            }
            const exists = items.delete(key);
            return {
              kind: item.kind,
              id: item.id,
              outcome: exists ? "removed" : "absent",
            };
          }),
        };
      }),
  };
  return { provider, items };
};

describe("RuntimeProvider contract", () => {
  beforeEach(async () => {
    await Effect.runPromise(
      TestRuntimeProvider.bringDown({ app: TEST_APP_ID }, { containers: "remove", volumes: false }),
    );
  });

  test("reads no secrets when the app has no containers", async () => {
    const target = { app: AppId.make("absent-secret-app") };
    const values = await Effect.runPromise(
      TestRuntimeProvider.readContainerSecrets(target, { services: ["appserver"] }),
    );
    expect(values).toEqual([]);
  });

  test("checks the runner-supplied digest when artifact pull is supported", async () => {
    // Given
    const ref = `registry.example/helper@sha256:${"a".repeat(64)}`;
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
    };
    // When
    const result = await Effect.runPromise(runProviderContract(provider, ref));
    // Then
    expect(result).toBeUndefined();
  });

  test.each([undefined, `sha256:${"b".repeat(64)}`])(
    "rejects an unverified pull digest: %s",
    async (digest) => {
      // Given
      const provider: typeof TestRuntimeProvider = {
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: ({ ref }) =>
          Effect.succeed({
            providerId: TEST_PROVIDER_ID,
            ref,
            ...(digest === undefined ? {} : { digest }),
          }),
      };
      // When
      const failure = await Effect.runPromise(
        runProviderContract(provider, `registry.example/helper@sha256:${"a".repeat(64)}`).pipe(Effect.flip),
      );
      // Then
      expect(failure).toBeInstanceOf(ContractFailure);
      expect(failure.assertion).toBe("pullArtifact reports the requested digest");
    },
  );

  test.each([
    ["finds nothing", undefined, "findArtifact finds the image of a container"],
    [
      "finds every image",
      { providerId: TEST_PROVIDER_ID, ref: "node:22-alpine" },
      "findArtifact reports nothing for an image the runtime does not have",
    ],
  ])("rejects a provider whose image lookup %s", async (_label, found, assertion) => {
    const provider = { ...TestRuntimeProvider, findArtifact: () => Effect.succeed(found) };
    const failure = await Effect.runPromise(runProviderContract(provider).pipe(Effect.flip));
    expect(failure.assertion).toBe(assertion);
  });

  test("skips the digest fixture when artifact pull is unsupported", async () => {
    // Given
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: false },
      pullArtifact: () => Effect.die("unsupported artifact pull must not run"),
    };
    // When
    const result = await Effect.runPromise(runProviderContract(provider, "helper@sha256:pin"));
    // Then
    expect(result).toBeUndefined();
  });

  test("rejects a tag-only pull fixture before calling the provider", async () => {
    // Given
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: () => Effect.die("invalid fixture must not reach the provider"),
    };
    // When
    const failure = await Effect.runPromise(runProviderContract(provider, "helper:latest").pipe(Effect.flip));
    // Then
    expect(failure).toBeInstanceOf(ContractFailure);
    expect(failure.assertion).toBe("pull fixture is digest-qualified");
  });

  test.each([
    [["lando-contract-split-", "line", "L".repeat(20_000)], "logs reassemble a line written in pieces"],
    [
      ["lando-contract-split-line", "L".repeat(16_384), "L".repeat(3_616)],
      "logs reassemble a line longer than the engine split size",
    ],
    [
      ["lando-contract-split-line", "lando-contract-split-line", "L".repeat(20_000)],
      "logs reassemble a line written in pieces",
    ],
    [
      ["L".repeat(20_000), "L".repeat(20_000), "lando-contract-split-line"],
      "logs reassemble a line longer than the engine split size",
    ],
  ] as const)("rejects incomplete or duplicate console lines (case %#)", async (lines, assertion) => {
    const provider = {
      ...TestRuntimeProvider,
      logs: (target) =>
        Stream.fromIterable(lines.map((line) => ({ service: target.service, stream: "stdout", line }))),
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, assertion);
  });

  test("exports a runnable Effect contract helper", async () => {
    const contract = runProviderContract(TestRuntimeProvider);

    expect(Effect.isEffect(contract)).toBe(true);
    await expect(Effect.runPromise(contract)).resolves.toBeUndefined();
  });

  test.each([
    ["finds no container", () => [], "readContainerSecrets reads the requested service's container once"],
    [
      "hides that a value came from a secret",
      (held) => held.map((container) => ({ ...container, secretVariables: [] })),
      "readContainerSecrets names exactly the variables a secret supplied",
    ],
    [
      "leaves out the environment",
      (held) => held.map((container) => ({ ...container, environment: {} })),
      "readContainerSecrets returns the environment the container was created with",
    ],
  ] satisfies ReadonlyArray<
    readonly [string, (held: ReadonlyArray<ContainerSecrets>) => ReadonlyArray<ContainerSecrets>, string]
  >)("rejects a container secret reader that %s", async (_label, change, assertion) => {
    const provider = {
      ...TestRuntimeProvider,
      readContainerSecrets: (target, request) =>
        TestRuntimeProvider.readContainerSecrets(target, request).pipe(Effect.map(change)),
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, assertion);
  });

  test("rejects a container secret reader that needs a service to be requested", async () => {
    const provider = {
      ...TestRuntimeProvider,
      readContainerSecrets: (target, request) =>
        request.services.length === 0
          ? Effect.succeed([])
          : TestRuntimeProvider.readContainerSecrets(target, request),
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(
      provider,
      "readContainerSecrets reads a container whose labels name a secret, once, when no service is requested",
    );
  });

  test("rejects an apply preview that differs from what apply does", async () => {
    const provider = {
      ...TestRuntimeProvider,
      previewApply: () => Effect.succeed({ [TEST_SERVICE_NAME]: { change: { action: "keep" } } }),
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, "previewApply answers create before the first apply");
  });

  test("rejects an image build that ignores secrets the provider does not support", async () => {
    const provider = {
      ...TestRuntimeProvider,
      // Runs the authored steps the way an engine would: a step that needs the secret fails without it.
      buildArtifact: ({ secrets: _ignored, ...spec }) =>
        JSON.stringify(spec.plan.services).includes("/run/secrets/")
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "buildArtifact",
                message: "The build step failed.",
                remediation: "Fix the step.",
              }),
            )
          : TestRuntimeProvider.buildArtifact(spec),
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(
      provider,
      "buildArtifact refuses build secrets when buildSecrets is not declared",
    );
  });

  test("rejects compose knob support when composeSpec is not native", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "portable" as const,
        composeKnobs: { supported: ["restart"] as const },
        composeServiceFields: { supported: [] as const },
        composeProjectFields: { supported: [] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, "compose knob support requires native composeSpec");
  });

  test("rejects compose service field support when composeSpec is not native", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "portable" as const,
        composeKnobs: { supported: [] },
        composeServiceFields: { supported: ["labels"] as const },
        composeProjectFields: { supported: [] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, "compose service field support requires native composeSpec");
  });

  test("rejects compose project field support when composeSpec is not native", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "portable" as const,
        composeKnobs: { supported: [] },
        composeServiceFields: { supported: [] as const },
        composeProjectFields: { supported: ["configs"] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, "compose project field support requires native composeSpec");
  });

  test("accepts a partial native compose project field declaration", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composeProjectFields: { supported: ["configs"] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expect(Effect.runPromise(runProviderContract(provider))).resolves.toBeUndefined();
  });

  test("rejects compose preserved path support when composeSpec is not native", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "portable" as const,
        composeKnobs: { supported: [] },
        composeServiceFields: { supported: [] as const },
        composeProjectFields: { supported: [] as const },
        composePreservedPaths: { supported: ["healthcheck.start_interval"] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expectContractFailure(provider, "compose preserved path support requires native composeSpec");
  });

  test("accepts a partial native compose preserved path declaration", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        composePreservedPaths: { supported: ["healthcheck.start_interval"] as const },
      },
    } satisfies typeof TestRuntimeProvider;

    await expect(Effect.runPromise(runProviderContract(provider))).resolves.toBeUndefined();
  });

  test("documents the Phase 1 provider assertions", async () => {
    expect(TestRuntimeProvider.capabilities.serviceExec).toBe(true);
    expect(TestRuntimeProvider.capabilities.serviceLogs).toBe(true);
    expect(
      Effect.isEffect(
        TestRuntimeProvider.bringDown({ app: TEST_APP_ID }, { containers: "remove", volumes: true }),
      ),
    ).toBe(true);
    expect(
      Effect.isEffect(
        TestRuntimeProvider.bringDownObserved(
          {
            app: TEST_APP_ID,
            service: TEST_SERVICE_NAME,
            providerId: TEST_PROVIDER_ID,
            status: "running",
            publications: { status: "unknown" },
          },
          "stop",
        ),
      ),
    ).toBe(true);
    expect(
      Stream.TypeId in
        Object(
          TestRuntimeProvider.execStream(
            { app: TEST_APP_ID, service: TEST_SERVICE_NAME },
            { command: ["echo", "ok"] },
          ),
        ),
    ).toBe(true);
    expect(
      Stream.TypeId in
        Object(TestRuntimeProvider.logs({ app: TEST_APP_ID, service: TEST_SERVICE_NAME }, { follow: false })),
    ).toBe(true);
    expect(
      Stream.TypeId in Object(TestRuntimeProvider.runStream({ image: "alpine", command: ["tar", "c"] })),
    ).toBe(true);
    expect(
      Effect.isEffect(TestRuntimeProvider.inspect({ app: TEST_APP_ID, service: TEST_SERVICE_NAME })),
    ).toBe(true);
    expect(
      Effect.isEffect(TestRuntimeProvider.snapshotVolume({ volume: { app: TEST_APP_ID, store: "data" } })),
    ).toBe(true);
    expect(
      Effect.isEffect(
        TestRuntimeProvider.restoreVolume({
          snapshot: {
            provider: "test",
            id: "snap-1",
            digest: "sha256:snap-1",
            sizeBytes: 1,
            format: "native",
          },
          target: { app: TEST_APP_ID, store: "data" },
          expectedTargetGeneration: "00000000-0000-4000-8000-000000000001",
        }),
      ),
    ).toBe(true);
    expect(Effect.isEffect(TestRuntimeProvider.listVolumes({ app: TEST_APP_ID }))).toBe(true);
    expect(
      Effect.isEffect(
        TestRuntimeProvider.removeVolume(
          { app: TEST_APP_ID, store: "data" },
          "00000000-0000-4000-8000-000000000001",
        ),
      ),
    ).toBe(true);
    expect(
      Effect.isEffect(
        TestRuntimeProvider.copyToService(
          { app: TEST_APP_ID, service: TEST_SERVICE_NAME },
          { sourcePath: TEST_COPY_SOURCE, targetPath: TEST_SERVICE_PATH },
        ),
      ),
    ).toBe(true);
    expect(
      Stream.TypeId in
        Object(
          TestRuntimeProvider.copyFromService(
            { app: TEST_APP_ID, service: TEST_SERVICE_NAME },
            { sourcePath: TEST_SERVICE_PATH },
          ),
        ),
    ).toBe(true);
    expect(
      Stream.TypeId in
        Object(TestRuntimeProvider.exportArtifact({ providerId: TEST_PROVIDER_ID, ref: "web:test" })),
    ).toBe(true);
    expect(Effect.isEffect(TestRuntimeProvider.importArtifact(Stream.make(new Uint8Array([1, 2, 3]))))).toBe(
      true,
    );

    const provider = makeTestRuntimeProvider();
    await Effect.runPromise(Effect.scoped(provider.apply(testProviderPlan, { reconcile: true })));
    const snapshot = await Effect.runPromise(
      provider.inspect({ app: TEST_APP_ID, service: TEST_SERVICE_NAME }),
    );

    expect(snapshot).toMatchObject({
      app: "myapp",
      service: "web",
      providerId: "test",
      status: "running",
    });
  });

  test("TestRuntimeProvider merges implicit console and source-tagged follow logs", async () => {
    const provider = makeTestRuntimeProvider();
    await Effect.runPromise(Effect.scoped(provider.apply(testProviderPlan, { reconcile: true })));
    const followSource = Schema.decodeUnknownSync(LogSource)({
      id: "slow-query",
      path: "/var/log/app/slow.log",
      stream: "stdout",
      strategy: "follow",
    });

    const chunks = await Effect.runPromise(
      provider
        .logs({ app: TEST_APP_ID, service: TEST_SERVICE_NAME }, { follow: false, sources: [followSource] })
        .pipe(
          Stream.runCollect,
          Effect.map((chunk) => [...chunk]),
        ),
    );

    expect(chunks.some((chunk) => chunk.source === undefined)).toBe(true);
    expect(chunks.some((chunk) => String(chunk.source ?? "") === String(followSource.id))).toBe(true);
  });

  test("fails with a tagged ContractFailure for malformed providers", async () => {
    const malformedProvider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        serviceExec: undefined,
      },
    } as unknown as typeof TestRuntimeProvider;

    await expectContractFailure(malformedProvider, "capability matrix decodes");
  });

  test("fails with ContractFailure when a ProviderCapabilities field is missing", async () => {
    const { bindMounts: _omitted, ...partialCapabilities } = TestRuntimeProvider.capabilities;
    const incompleteProvider = {
      ...TestRuntimeProvider,
      capabilities: partialCapabilities,
    } as typeof TestRuntimeProvider;

    await expectContractFailure(incompleteProvider, "capability matrix decodes");
  });

  test("fails with ContractFailure when getStatus omits its state", async () => {
    const provider = {
      ...TestRuntimeProvider,
      getStatus: Effect.succeed({ message: "missing-running" } as unknown as {
        readonly state: "running" | "idle";
      }),
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "getStatus returns running or idle");
  });

  test("fails with ContractFailure when getVersions returns an empty provider string", async () => {
    const provider = {
      ...TestRuntimeProvider,
      getVersions: Effect.succeed({ provider: "", runtime: "0.0.0-test" }),
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "getVersions returns a non-empty provider version");
  });

  test("fails with ContractFailure when apply does not return ApplyResult.changed", async () => {
    const provider = {
      ...TestRuntimeProvider,
      apply: () => Effect.succeed({} as unknown as { changed: boolean }),
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "apply returns ApplyResult with a boolean changed field");
  });

  test("fails with ContractFailure when list does not return an array", async () => {
    const provider = {
      ...TestRuntimeProvider,
      list: () => Effect.succeed("not-an-array"),
    } as unknown as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "list returns an array of service runtime snapshots");
  });

  test("fails when cleanup leaves a volume behind", async () => {
    const provider: typeof TestRuntimeProvider = {
      ...TestRuntimeProvider,
      bringDown: (target, options) =>
        TestRuntimeProvider.bringDown(
          target,
          target.plan === undefined || options.containers === "stop"
            ? options
            : { ...options, volumes: false },
        ),
    };

    await expectContractFailure(provider, "contract cleanup leaves no container or volume behind");
  });

  test("fails when cleanup leaves the startup DNS container behind", async () => {
    const provider: typeof TestRuntimeProvider = {
      ...TestRuntimeProvider,
      bringDown: (target, options) =>
        TestRuntimeProvider.bringDown(
          target,
          target.app.startsWith("sdk-dns-") ? { containers: "stop" } : options,
        ),
    };

    await expectContractFailure(provider, "contract cleanup leaves no container or volume behind");
  });

  test("never lists volumes for a provider without persistent storage", async () => {
    let listed = 0;
    const provider: typeof TestRuntimeProvider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, persistentStorage: false },
      listVolumes: () =>
        Effect.suspend(() => {
          listed += 1;
          return Effect.fail(
            new ProviderUnavailableError({
              providerId: "test",
              operation: "listVolumes",
              message: "This provider has no volumes.",
              remediation: "Choose a provider with persistent storage.",
            }),
          );
        }),
    };

    await Effect.runPromise(runProviderContract(provider));
    expect(listed).toBe(0);
  });

  test("removes the fixture and its volume when an assertion fails", async () => {
    const applied: AppPlan[] = [];
    const provider = {
      ...TestRuntimeProvider,
      apply: (plan: AppPlan, options: Parameters<typeof TestRuntimeProvider.apply>[1]) => {
        applied.push(plan);
        return TestRuntimeProvider.apply(plan, options);
      },
      exec: () => Effect.succeed({ exitCode: "not-a-number", stdout: "", stderr: "" }),
    } as unknown as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "exec result includes a numeric exitCode");
    const app = applied[0]?.id;
    if (app === undefined) throw new Error("expected the contract to apply its fixture");
    expect(applied[0]?.stores).toHaveLength(1);
    expect(await Effect.runPromise(TestRuntimeProvider.list({ app }))).toEqual([]);
    expect(await Effect.runPromise(TestRuntimeProvider.listVolumes({ app }))).toEqual([]);
  });

  test("labels every fixture with the caller's identity, but with an app id and data of its own", async () => {
    const appRoot = AbsolutePath.make("/tmp/contract-caller-app");
    const identity = {
      appRoot,
      ownerKey: appIdentityKey("owner", appRoot),
      dataRoot: AbsolutePath.make("/tmp/contract-caller-data"),
    };
    const run = async () => {
      const applied: AppPlan[] = [];
      const provider: typeof TestRuntimeProvider = {
        ...TestRuntimeProvider,
        apply: (plan, options) =>
          Effect.suspend(() => {
            applied.push(plan);
            return TestRuntimeProvider.apply(plan, options);
          }),
      };
      await Effect.runPromise(
        runProviderContract(provider, undefined, { identity: { ...identity, dataName: "existing-data" } }),
      );
      return applied;
    };
    const first = await run();
    const second = await run();

    expect(first.length).toBeGreaterThan(0);
    for (const plan of [...first, ...second]) {
      expect(plan.identity).toEqual(identity);
      expect(plan.networking?.sharedNetworkMembership?.name).toBe(
        landoSharedCrossAppNetworkName(identity.dataRoot),
      );
    }
    const firstIds = new Set(first.map((plan) => plan.id));
    expect(second.some((plan) => firstIds.has(plan.id))).toBe(false);
  });

  test("fails with ContractFailure when runStream is missing", async () => {
    const { runStream: _omitted, ...provider } = TestRuntimeProvider;

    await expectContractFailure(provider as unknown as typeof TestRuntimeProvider, "runStream is callable");
  });

  test("fails with ContractFailure when a data-plane method is missing", async () => {
    const { snapshotVolume: _omitted, ...provider } = TestRuntimeProvider;

    await expectContractFailure(
      provider as unknown as typeof TestRuntimeProvider,
      "snapshotVolume is callable",
    );
  });

  test("fails with ContractFailure when appNetworkAttach is declared without its operations", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, appNetworkAttach: true },
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "appNetworkAttach requires reconcileAppNetworks");
  });

  test("fails with ContractFailure when provider identity is empty", async () => {
    const provider = { ...TestRuntimeProvider, displayName: "" } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "provider exposes a non-empty displayName");
  });

  test("fails with ContractFailure when bringDown does not return an Effect", async () => {
    const provider = {
      ...TestRuntimeProvider,
      bringDown: () => "not-an-effect",
    } as unknown as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "bringDown is Effect-typed");
  });

  test("matches the RuntimeProvider service shape", () => {
    const provider: typeof RuntimeProvider.Service = TestRuntimeProvider;

    expect(provider.id).toBe("test");
  });

  test("fails with ContractFailure when setup is not callable", async () => {
    const provider = {
      ...TestRuntimeProvider,
      setup: undefined,
    } as unknown as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "setup is callable");
  });

  test("fails with ContractFailure when setup does not return an Effect", async () => {
    const provider = {
      ...TestRuntimeProvider,
      setup: (_options: Parameters<typeof TestRuntimeProvider.setup>[0]) =>
        "not-an-effect" as unknown as Effect.Effect<void>,
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "setup returns an Effect");
  });

  test("fails with ContractFailure when getVersions.bundle is not a string", async () => {
    const provider = {
      ...TestRuntimeProvider,
      getVersions: Effect.succeed({
        provider: "0.0.0-test",
        runtime: "0.0.0-test",
        bundle: 42 as unknown as string,
      }),
    } as typeof TestRuntimeProvider;

    await expectContractFailure(provider, "getVersions bundle is a string when present");
  });

  test("accepts an absent getVersions.bundle field", async () => {
    const provider = {
      ...TestRuntimeProvider,
      getVersions: Effect.succeed({ provider: "0.0.0-test" }),
    } as typeof TestRuntimeProvider;

    await expect(Effect.runPromise(runProviderContract(provider))).resolves.toBeUndefined();
  });

  test("accepts a defined string getVersions.bundle field", async () => {
    const provider = {
      ...TestRuntimeProvider,
      getVersions: Effect.succeed({
        provider: "0.0.0-test",
        runtime: "0.0.0-test",
        bundle: "0.1.0-test",
      }),
    } as typeof TestRuntimeProvider;

    await expect(Effect.runPromise(runProviderContract(provider))).resolves.toBeUndefined();
  });

  test("data-plane contract round-trips volume, service, and artifact bytes", async () => {
    await expect(
      Effect.runPromise(
        runProviderDataPlaneContract({
          providerName: "test",
          factory: () => Effect.succeed(TestRuntimeProvider),
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test("data-plane contract does not infer storage for an unbound snapshot", async () => {
    await Effect.runPromise(
      runProviderDataPlaneContract({
        factory: () =>
          Effect.succeed({
            ...TestRuntimeProvider,
            inspectVolumeSnapshot: () => Effect.die("No recorded engine to check"),
          }),
      }),
    );
  });

  test.each([true, false])(
    "data-plane contract requires a typed failure from unsupported snapshots: %s",
    async (rejects) => {
      const error = new ProviderCapabilityError({
        providerId: "test",
        operation: "snapshotVolume",
        capability: "volumeSnapshot",
        requiredValue: "native",
        actualValue: "none",
        message: "Native snapshots are unsupported.",
        remediation: "Use DataMover host archives.",
      });
      const result = await Effect.runPromise(
        runProviderDataPlaneContract({
          factory: () =>
            Effect.succeed({
              ...TestRuntimeProvider,
              capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "none" },
              snapshotVolume: (spec) =>
                rejects ? Effect.fail(error) : TestRuntimeProvider.snapshotVolume(spec),
              restoreVolume: () => Effect.die("Unsupported providers must not restore snapshots."),
              removeVolumeSnapshot: () => Effect.die("Unsupported providers must not remove snapshots."),
            }),
        }).pipe(Effect.result),
      );
      expect(result._tag).toBe(rejects ? "Success" : "Failure");
      if (result._tag === "Failure")
        expect(result.failure.assertion).toBe(
          "unsupported volume snapshots fail with a typed capability error",
        );
    },
  );

  test("data-plane contract uses a unique data-store id for each run", async () => {
    const stores = new Set<string>();
    const provider = {
      ...TestRuntimeProvider,
      run: (spec: Parameters<typeof TestRuntimeProvider.run>[0]) => {
        for (const mount of spec.mounts ?? []) {
          if ("store" in mount) stores.add((mount as { readonly store: string }).store);
        }
        return TestRuntimeProvider.run(spec);
      },
      runStream: (spec: Parameters<typeof TestRuntimeProvider.runStream>[0]) => {
        for (const mount of spec.mounts ?? []) {
          if ("store" in mount) stores.add((mount as { readonly store: string }).store);
        }
        return TestRuntimeProvider.runStream(spec);
      },
    } as typeof TestRuntimeProvider;

    await Effect.runPromise(
      runProviderDataPlaneContract({
        providerName: "unique-store-first",
        factory: () => Effect.succeed(provider),
      }),
    );
    await Effect.runPromise(
      runProviderDataPlaneContract({
        providerName: "unique-store-second",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect([...stores]).toEqual([
      expect.stringMatching(/^contract-data-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      expect.stringMatching(/^contract-data-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    ]);
  });

  test("data-plane contract fails when service copy does not round-trip", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        serviceFileCopy: "native" as const,
      },
      copyFromService: () => Stream.make(new TextEncoder().encode("wrong")),
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "broken-copy",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("copyToService/copyFromService round-trips bytes");
  });

  test("data-plane contract fails when native volume snapshots do not restore bytes", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        volumeSnapshot: "native" as const,
      },
      // Refuses a replaced target like a real provider, but never restores bytes.
      restoreVolume: (spec: Parameters<typeof TestRuntimeProvider.restoreVolume>[0]) =>
        TestRuntimeProvider.listVolumes({ app: spec.target.app, store: spec.target.store }).pipe(
          Effect.flatMap((volumes) =>
            volumes.some((volume) => volume.instanceId === spec.expectedTargetGeneration)
              ? Effect.void
              : Effect.fail(
                  new VolumeOperationError({
                    providerId: "broken-native-volume",
                    operation: "restoreVolume",
                    message: "The restore target volume was replaced.",
                    remediation: "Retry against the current volume.",
                  }),
                ),
          ),
        ),
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "broken-native-volume",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("snapshot -> mutate -> restore restores volume bytes");
  });

  test("data-plane contract fails when native restore ignores the expected target generation", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        volumeSnapshot: "native" as const,
      },
      restoreVolume: (spec: Parameters<typeof TestRuntimeProvider.restoreVolume>[0]) =>
        TestRuntimeProvider.listVolumes({ app: spec.target.app, store: spec.target.store }).pipe(
          Effect.flatMap((volumes) =>
            TestRuntimeProvider.restoreVolume({
              ...spec,
              expectedTargetGeneration: volumes[0]?.instanceId ?? spec.expectedTargetGeneration,
            }),
          ),
        ),
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "generation-blind-native-volume",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const reason = exit.cause.reasons[0];
    if (reason === undefined || !Cause.isFailReason(reason)) throw new Error("expected a typed failure");
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe(
      "restoreVolume refuses a target whose generation differs from the expected one",
    );
  });

  test("data-plane contract fails with CapabilityError when ephemeral mounts are missing", async () => {
    const provider = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        ephemeralMounts: false,
      },
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "no-ephemeral-mounts",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("data-plane contract without ephemeral mounts fails CapabilityError");
  });

  test("data-plane contract fails when volume import run exits non-zero", async () => {
    const provider = {
      ...TestRuntimeProvider,
      run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "import failed" }),
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "non-zero-run",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("volume import via EphemeralRunSpec.stdinStream exits successfully");
    expect(reason.error.details).toEqual({ exitCode: 1 });
  });

  test("data-plane contract fails when runStream exits non-zero", async () => {
    const provider = {
      ...TestRuntimeProvider,
      runStream: () =>
        Stream.make(
          { kind: "stdout" as const, chunk: new Uint8Array([0, 1, 2, 3, 128, 255]) },
          { exitCode: 1 },
        ),
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderDataPlaneContract({
        providerName: "non-zero-runstream",
        factory: () => Effect.succeed(provider),
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("volume export via runStream succeeds");
  });
});

describe("SDK provider error contract", () => {
  test("ProviderCapabilityError carries the base fields plus capability/required/actual", () => {
    const error = new ProviderCapabilityError({
      providerId: "lando",
      operation: "isAvailable",
      message: "Missing capability bindMounts",
      details: { secret: "REDACTED" },
      remediation: "Run lando setup.",
      cause: new Error("io"),
      capability: "bindMounts",
      requiredValue: true,
      actualValue: false,
    });

    expect(error._tag).toBe("ProviderCapabilityError");
    expect(error.providerId).toBe("lando");
    expect(error.operation).toBe("isAvailable");
    expect(error.message).toBe("Missing capability bindMounts");
    expect(error.details).toEqual({ secret: "REDACTED" });
    expect(error.remediation).toBe("Run lando setup.");
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.capability).toBe("bindMounts");
    expect(error.requiredValue).toBe(true);
    expect(error.actualValue).toBe(false);
  });

  test("ProviderUnavailableError carries the base fields", () => {
    const error = new ProviderUnavailableError({
      providerId: "podman",
      operation: "podman-api",
      message: "API socket unreachable.",
      remediation: "Start Podman Desktop.",
      cause: new Error("ENOENT"),
    });

    expect(error._tag).toBe("ProviderUnavailableError");
    expect(error.providerId).toBe("podman");
    expect(error.operation).toBe("podman-api");
    expect(error.message).toBe("API socket unreachable.");
    expect(error.remediation).toBe("Start Podman Desktop.");
    expect(error.cause).toBeInstanceOf(Error);
  });

  test("NoProviderInstalledError carries message + remediation", () => {
    const error = new NoProviderInstalledError({
      message: "No runtime provider is installed.",
      remediation: "Run `lando setup`.",
    });

    expect(error._tag).toBe("NoProviderInstalledError");
    expect(error.message).toBe("No runtime provider is installed.");
    expect(error.remediation).toBe("Run `lando setup`.");
  });

  test("decoding ProviderCapabilityError preserves redacted details", () => {
    const decoded = Schema.decodeUnknownResult(ProviderCapabilityError)({
      _tag: "ProviderCapabilityError",
      providerId: "docker",
      operation: "info",
      message: "info failed",
      details: { auth: "REDACTED" },
      capability: "rootless",
      requiredValue: true,
      actualValue: false,
      remediation: "Enable rootless mode for this provider, then retry.",
    });

    expect(Result.isSuccess(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(decoded.success.details).toEqual({ auth: "REDACTED" });
    }
  });
});

describe("runProviderContractMatrix", () => {
  test("is exported as an Effect-returning matrix runner", () => {
    expect(typeof runProviderContractMatrix).toBe("function");
  });

  test("runs supported cells and reports skipped cells with reason", async () => {
    const cells: ReadonlyArray<ContractMatrixCell> = [
      {
        platform: "linux" as const,
        supported: true,
        factory: () => Effect.succeed(TestRuntimeProvider),
      },
      {
        platform: "darwin" as const,
        supported: false,
        skipReason: "not yet supported",
      },
      {
        platform: "win32" as const,
        supported: false,
        skipReason: "not yet supported",
      },
      {
        platform: "wsl" as const,
        supported: false,
        skipReason: "not yet supported",
      },
    ];

    const report = await Effect.runPromise(runProviderContractMatrix({ providerName: "test", cells }));

    expect(report.providerName).toBe("test");
    expect(report.results).toHaveLength(4);
    expect(report.results[0]).toMatchObject({ platform: "linux", outcome: "passed" });
    expect(report.results[1]).toMatchObject({
      platform: "darwin",
      outcome: "skipped",
      reason: "not yet supported",
    });
  });

  test("fails with ContractFailure when a supported cell's contract fails", async () => {
    const broken = {
      ...TestRuntimeProvider,
      displayName: "",
    } as typeof TestRuntimeProvider;

    const exit = await Effect.runPromiseExit(
      runProviderContractMatrix({
        providerName: "broken",
        cells: [
          {
            platform: "linux" as const,
            supported: true,
            factory: () => Effect.succeed(broken),
          },
          { platform: "darwin" as const, supported: false, skipReason: "not supported" },
          { platform: "win32" as const, supported: false, skipReason: "not supported" },
          { platform: "wsl" as const, supported: false, skipReason: "not supported" },
        ],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("provider exposes a non-empty displayName");
  });

  test("fails with ContractFailure when a supported cell returns the wrong provider platform", async () => {
    const exit = await Effect.runPromiseExit(
      runProviderContractMatrix({
        providerName: "wrong-platform",
        cells: [
          {
            platform: "linux" as const,
            supported: true,
            factory: () => Effect.succeed({ ...TestRuntimeProvider, platform: "darwin" }),
          },
          { platform: "darwin" as const, supported: false, skipReason: "not supported" },
          { platform: "win32" as const, supported: false, skipReason: "not supported" },
          { platform: "wsl" as const, supported: false, skipReason: "not supported" },
        ],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("matrix cell provider platform matches cell platform");
  });

  test("requires every canonical host platform to be declared", async () => {
    const exit = await Effect.runPromiseExit(
      runProviderContractMatrix({
        providerName: "missing-platform",
        cells: [
          { platform: "linux" as const, supported: true, factory: () => Effect.succeed(TestRuntimeProvider) },
          { platform: "darwin" as const, supported: false, skipReason: "not supported" },
          { platform: "win32" as const, supported: false, skipReason: "not supported" },
        ],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("matrix declares every canonical host platform");
  });

  test("requires a skipReason for unsupported cells", async () => {
    const exit = await Effect.runPromiseExit(
      runProviderContractMatrix({
        providerName: "missing-skip-reason",
        cells: [
          {
            platform: "linux" as const,
            supported: true,
            factory: () => Effect.succeed(TestRuntimeProvider),
          },
          {
            platform: "darwin" as const,
            supported: false,
          } as unknown as {
            platform: "darwin";
            supported: false;
            skipReason: string;
          },
          { platform: "win32" as const, supported: false, skipReason: "not supported" },
          { platform: "wsl" as const, supported: false, skipReason: "not supported" },
        ],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("unsupported matrix cell declares a skip reason");
  });

  test("requires every cell with supported=true to provide a factory", async () => {
    const exit = await Effect.runPromiseExit(
      runProviderContractMatrix({
        providerName: "missing-factory",
        cells: [
          {
            platform: "linux" as const,
            supported: true,
          } as unknown as {
            platform: "linux";
            supported: true;
            factory: () => Effect.Effect<typeof TestRuntimeProvider>;
          },
          { platform: "darwin" as const, supported: false, skipReason: "not supported" },
          { platform: "win32" as const, supported: false, skipReason: "not supported" },
          { platform: "wsl" as const, supported: false, skipReason: "not supported" },
        ],
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(exit.cause.reasons).toHaveLength(1);
    const reason = exit.cause.reasons[0];
    if (reason === undefined) throw new Error("expected a failure reason");
    expect(Cause.isFailReason(reason)).toBe(true);
    if (!Cause.isFailReason(reason)) return;
    expect(reason.error).toBeInstanceOf(ContractFailure);
    expect(reason.error.assertion).toBe("supported matrix cell declares a factory");
  });
});

describe("RuntimeProvider private storage reclaim contract", () => {
  test("proves approved item removal and non-approved survival for a verified fixture", async () => {
    const fixture = makeReclaimProvider({
      placement: "verified",
      seededItems: ["approved-volume", "retained-volume"],
    });
    await expect(
      Effect.runPromise(
        runProviderContract(fixture.provider, undefined, { privateStorageReclaim: "verified" }),
      ),
    ).resolves.toBeUndefined();
    expect([...fixture.items.keys()]).toEqual(["anonymous-volume:retained-volume"]);
  });

  test("accepts an unverified fixture that refuses removal", async () => {
    const fixture = makeReclaimProvider({ placement: "unverified" });
    await expect(
      Effect.runPromise(
        runProviderContract(fixture.provider, undefined, { privateStorageReclaim: "unverified" }),
      ),
    ).resolves.toBeUndefined();
  });

  test("requires the harness to declare the expected placement", async () => {
    const fixture = makeReclaimProvider({
      placement: "verified",
      seededItems: ["approved-volume", "retained-volume"],
    });
    const failure = await Effect.runPromise(runProviderContract(fixture.provider).pipe(Effect.flip));
    expect(failure).toBeInstanceOf(ContractFailure);
    expect(failure.details).toEqual({});
  });

  const cases = [
    {
      name: "ignores the engine fingerprint on removal",
      fixture: { placement: "verified", ignoreFingerprint: true },
      expectedPlacement: "verified",
      details: { placement: "verified", outcomes: [{ id: "approved-volume", outcome: "removed" }] },
    },
    {
      name: "does not remove the approved item",
      fixture: { placement: "verified", removalOutcome: "changed" },
      expectedPlacement: "verified",
      details: {
        approved: { id: "approved-volume" },
        removed: { outcomes: [{ id: "approved-volume", outcome: "changed" }] },
      },
    },
    {
      name: "removes a non-approved item too",
      fixture: { placement: "verified", deleteUnrequested: true },
      expectedPlacement: "verified",
      details: { other: { id: "retained-volume" }, after: { items: [] } },
    },
    {
      name: "lists no reclaimable items",
      fixture: { placement: "verified", seededItems: [] },
      expectedPlacement: "verified",
      details: { placement: "verified", items: [] },
    },
    {
      name: "lists only one reclaimable item",
      fixture: { placement: "verified", seededItems: ["approved-volume"] },
      expectedPlacement: "verified",
      details: { placement: "verified", items: [{ id: "approved-volume" }] },
    },
    {
      name: "reports the wrong placement",
      fixture: { placement: "unverified" },
      expectedPlacement: "verified",
      details: { placement: "unverified", reason: "identity-unreadable" },
    },
    {
      name: "removes items despite unverified placement",
      fixture: { placement: "unverified", unverifiedDeletes: true },
      expectedPlacement: "unverified",
      details: {
        placement: "verified",
        outcomes: [{ id: "contract-unverified-volume", outcome: "removed" }],
      },
    },
  ] as const;

  for (const { name, fixture, expectedPlacement, details } of cases) {
    test(`rejects a provider that ${name}`, async () => {
      const { provider } = makeReclaimProvider({
        seededItems: ["approved-volume", "retained-volume"],
        ...fixture,
      });
      const failure = await Effect.runPromise(
        runProviderContract(provider, undefined, { privateStorageReclaim: expectedPlacement }).pipe(
          Effect.flip,
        ),
      );
      expect(failure).toBeInstanceOf(ContractFailure);
      expect(failure.details).toMatchObject(details);
    });
  }
});
