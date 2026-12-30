import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunDataMover from "@lando/data-mover/service";
import { AppsGcReport } from "@lando/engine/operations/apps-gc";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { isMcpDestructiveCommand } from "@lando/mcp/allowlist";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, AppId, LANDO_DATA_ROOT_LABEL, ProviderId } from "@lando/sdk/schema";
import { InteractionService, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { appsGcQuestion, appsGcSpec, runAppsGcCommand } from "../../src/cli/command-specs/apps";
import { buildAppsGcDocument, renderAppsGcReport } from "../../src/cli/commands/apps-gc";
import { makeTestInteractionService } from "../../src/testing/interaction";
import { makeTestRuntime } from "../../src/testing/test-runtime";

const report: AppsGcReport = {
  prune: false,
  scans: [],
  roots: [],
  completedJournalsRemoved: 0,
  unreadableJournals: [],
  unreadableRecords: [],
  unattributableRecords: 0,
  orphanedDataRoots: [],
  orphanScans: [],
  orphans: [],
  runtimeStorage: [],
  runtimeStorageScans: [],
  runtimeStorageOutcomes: [],
  unmatchedApprovals: [],
  candidates: ["/missing/first", "/missing/second"].map((root) => ({
    root: AbsolutePath.make(root),
    apps: [AppId.make("app")],
    providers: [ProviderId.make("lando")],
    appliedState: true,
    runtimeObserved: false,
    fileSyncCopiesRemovable: true,
    services: ["app-web"],
    dataVolumes: ["app-database"],
    cacheVolumes: ["app-cache"],
    ownershipMembers: [],
    workerState: false,
    appCaches: false,
    dataIdentity: false,
    journals: [
      {
        attemptId: "attempt",
        appId: "app",
        appRoot: root,
        providerId: "lando",
        engineId: "mutagen",
        mountPlanDigest: "digest",
        phase: "apply-intent" as const,
        targets: [
          { service: "web", mountKey: "code", volumeName: "app-code-copy", helperSpecDigest: "digest" },
        ],
        sessions: [],
      },
    ],
  })),
};
const nothing: AppsGcReport = { ...report, candidates: [] };
const asked = (found: AppsGcReport, options = {}) => {
  const question = appsGcQuestion(found, options);
  if (question === undefined) throw new Error("apps:gc found something but asks nothing");
  return question;
};
const registry = makeTestRuntimeProviderRegistry({
  observeRuntime: Effect.succeed([]),
});

test("GC text renders aggregate image cleanup facts", () => {
  const builtImages = {
    removed: 4,
    released: 2,
    inUse: [{ ref: "busy", containers: ["web"], reason: "container uses image" }],
  };
  const output = renderAppsGcReport(
    Schema.decodeUnknownSync(AppsGcReport)({ ...report, prune: true, builtImages }),
  );
  expect(output.split("\n").slice(-3)).toEqual([
    "Kept 2 built images for reuse for up to 7 days; --purge-caches removes them.",
    "Removed 4 built images.",
    "Kept image busy: used by container web.",
  ]);
});
// Its own cache root: a prune removes the app caches of every deleted folder it finds there.
const cacheRoot = mkdtempSync(join(tmpdir(), "lando-apps-gc-cache-"));
afterAll(() => rmSync(cacheRoot, { recursive: true, force: true }));
const baseLayer = Layer.mergeAll(
  makeTestRuntime({ bootstrap: "app" }).layer,
  Layer.succeed(RedactionService, makeRedactionService()),
  Layer.succeed(PathsService, makeLandoPaths({ userCacheRoot: cacheRoot })),
  BunFileSystem.layer,
  makeTestStateStore().layer,
  Layer.succeed(RuntimeProviderRegistry, registry),
);
const layer = Layer.mergeAll(baseLayer, BunDataMover.layer.pipe(Layer.provide(baseLayer)));

/** One provider still holding the data volumes of apps whose folders are gone. */
const leftoverRegistry = (...roots: ReadonlyArray<AbsolutePath>) => {
  const providerId = ProviderId.make("test");
  return makeTestRuntimeProviderRegistry({
    base: registry,
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "running" },
        appliedPlans: [],
        services: [],
        volumes: roots.map((root, index) => ({
          ref: { app: AppId.make("kept"), store: "database" },
          labels: { [LANDO_DATA_ROOT_LABEL]: makeLandoPaths().roots.userDataRoot },
          identity: {
            nativeName: `kept-data-${index}`,
            coordinationKey: "key",
            generation: "1",
            ownerRoot: root,
            origin: "created" as const,
          },
        })),
      },
    ]),
  });
};
const leftovers = Effect.provideService(
  RuntimeProviderRegistry,
  leftoverRegistry(AbsolutePath.make("/missing/leftover")),
);

test("apps:gc report is schema-valid and runs without confirmation", async () => {
  const result = await Effect.runPromise(runAppsGcCommand({ flags: {} }).pipe(Effect.provide(layer)));
  expect(Schema.is(AppsGcReport)(result)).toBe(true);
  expect(result).toMatchObject({ prune: false, candidates: [], roots: [] });
  expect(result.orphanedDataRoots).toEqual([]);
  expect(result.orphanScans).toEqual([]);
  expect(result.orphans).toEqual([]);
  expect(result.unmatchedApprovals).toEqual([]);
});

test("apps:gc rejects --approve without --prune before scanning", async () => {
  const result = await Effect.runPromise(
    runAppsGcCommand({ flags: { approve: [`v1:${"0".repeat(32)}`] } }).pipe(
      Effect.provide(layer),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "CommandInputValidationError",
      target: "apps:gc",
      field: "approve",
      kind: "flag",
      reason: "requires",
      message: "apps:gc: --approve requires --prune.",
    },
  });
});

test("apps:gc prune fails non-interactively without --yes", async () => {
  const result = await Effect.runPromise(
    runAppsGcCommand({ flags: { prune: true } }).pipe(leftovers, Effect.provide(layer), Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandConfirmationError", reason: "non-interactive" },
  });
});

test("apps:gc asks one confirmation and sweeps after it is accepted", async () => {
  const interaction = makeTestInteractionService({ answers: { confirm: "true" } });
  const result = await Effect.runPromise(
    runAppsGcCommand({ flags: { prune: true } }).pipe(
      leftovers,
      Effect.provideService(InteractionService, {
        ...interaction.service,
        isInteractive: Effect.succeed(true),
      }),
      Effect.provide(layer),
    ),
  );
  expect(result.prune).toBe(true);
  expect(interaction.transcript()).toHaveLength(1);
});

test("apps:gc --prune completes without a question when its inventory finds nothing to delete", async () => {
  const result = await Effect.runPromise(
    runAppsGcCommand({ flags: { prune: true } }).pipe(Effect.provide(layer)),
  );
  expect(result).toMatchObject({ prune: true, roots: [], orphans: [], runtimeStorageOutcomes: [] });
});

test("apps:gc --prune deletes nothing when its question is too long to show whole", async () => {
  const interaction = makeTestInteractionService({ answers: { confirm: "true" } });
  const error = await Effect.runPromise(
    runAppsGcCommand({ flags: { prune: true } }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        leftoverRegistry(
          ...Array.from({ length: 100 }, (_, index) => AbsolutePath.make(`/missing/worktree-${index}`)),
        ),
      ),
      Effect.provideService(
        InteractionService,
        InteractionService.of({ ...interaction.service, isInteractive: Effect.succeed(true) }),
      ),
      Effect.provide(layer),
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({
    _tag: "CommandConfirmationError",
    reason: "non-interactive",
    message: expect.stringContaining("too long"),
    remediation: expect.stringContaining("`lando apps:gc`"),
  });
  expect(interaction.transcript()).toEqual([]);
});

const lando = ProviderId.make("lando");
const engine = { fingerprint: "fp", endpoint: "/run/podman.sock" };
const incomplete = { providerId: lando, runtimeObserved: false, complete: false, message: "Not observed." };

test.each<{ readonly name: string; readonly found: Partial<AppsGcReport>; readonly asks: boolean }>([
  { name: "an empty inventory", found: {}, asks: false },
  {
    name: "a stopped provider that never recorded anything",
    found: { scans: [{ ...incomplete, recordedState: false }] },
    asks: false,
  },
  {
    name: "a provider without this kind of storage",
    found: { runtimeStorageScans: [{ provider: lando, status: "skipped", reason: "unsupported" }] },
    asks: false,
  },
  { name: "a missing root", found: { candidates: report.candidates }, asks: true },
  {
    name: "an orphaned data root",
    found: {
      orphanedDataRoots: [
        {
          dataRoot: "/missing/orphan",
          provider: lando,
          engine,
          containers: [],
          networks: [{ id: "n", name: "n" }],
          approval: "v1:a",
          approveCommand: "lando apps:gc",
        },
      ],
    },
    asks: true,
  },
  {
    name: "a runtime storage line that lists no item",
    found: {
      runtimeStorage: [
        { provider: lando, engine, items: [], reportOnlyVolumes: [], message: "Protection is unreadable." },
      ],
    },
    asks: true,
  },
  {
    name: "a provider with records that could not be observed",
    found: { scans: [{ ...incomplete, recordedState: true }] },
    asks: true,
  },
  {
    name: "a failed provider scan",
    found: { scans: [{ ...incomplete, recordedState: false, errorTag: "ProviderUnavailableError" }] },
    asks: true,
  },
  {
    name: "a failed orphan scan",
    found: { orphanScans: [{ provider: lando, status: "failed", reason: "observation-failed" }] },
    asks: true,
  },
  {
    name: "a failed storage scan",
    found: { runtimeStorageScans: [{ provider: lando, status: "failed", reason: "observation-failed" }] },
    asks: true,
  },
  {
    name: "storage Lando could not verify",
    found: { runtimeStorageScans: [{ provider: lando, status: "skipped", reason: "unverified" }] },
    asks: true,
  },
  {
    name: "only records it keeps",
    found: {
      unreadableRecords: [{ path: "/w.json", kind: "worker-state", message: "Bad.", remediation: "Fix." }],
      unattributableRecords: 1,
    },
    asks: false,
  },
  {
    name: "an unreadable journal",
    found: {
      unreadableJournals: [
        { path: "/s.json", _tag: "StateStoreError", message: "Bad.", remediation: "Fix." },
      ],
    },
    asks: true,
  },
])("apps:gc --prune asks after finding $name: $asks", ({ found, asks }) => {
  expect(appsGcQuestion({ ...nothing, ...found }, {}) !== undefined).toBe(asks);
});

test("the steps of apps:gc name what each missing root loses under the given flags", () => {
  const first = report.candidates.slice(0, 1);
  const stepsFor = (options: Parameters<typeof appsGcQuestion>[1], candidates = first) =>
    asked({ ...report, candidates }, options).steps;
  const sweep = "Remove records of finished accelerated starts.";
  expect(stepsFor({})).toEqual([
    sweep,
    "Delete the containers, shell history, app caches, worker logs, and unfinished config update left by /missing/first.",
  ]);
  expect(stepsFor({ volumes: true, purgeCaches: true, purgeSnapshots: true })).toEqual([
    sweep,
    "Delete the containers, data volumes, file-sync copies, cache volumes, built images, shell history, app caches, worker logs, and unfinished config update left by /missing/first.",
  ]);
  const unsupported = first.map((root) => ({ ...root, fileSyncCopiesRemovable: false }));
  expect(stepsFor({ volumes: true }, unsupported)).toEqual([
    sweep,
    "Leave /missing/first unchanged, because Lando cannot remove its file-sync copies. Rerun without --volumes to remove everything else.",
  ]);
  expect(stepsFor({}, unsupported)).toEqual(stepsFor({}));
});

test("the steps of apps:gc claim only what a root known from host records loses", () => {
  const hostOnly = report.candidates.slice(0, 1).map((root) => ({
    ...root,
    appliedState: false,
    services: [],
    dataVolumes: [],
    cacheVolumes: [],
    journals: [],
    workerState: true,
    dataIdentity: true,
  }));
  const stepFor = (options: Parameters<typeof appsGcQuestion>[1], candidates = hostOnly) =>
    asked({ ...report, candidates }, options).steps[1];
  expect(stepFor({})).toBe(
    "Delete the shell history, app caches, worker logs, unfinished config update, and host workers left by /missing/first.",
  );
  expect(stepFor({ volumes: true })).toBe(
    "Delete the shell history, app caches, worker logs, unfinished config update, host workers, and data-identity record left by /missing/first.",
  );
  expect(stepFor({ volumes: true, providerId: ProviderId.make("lando") })).toBe(
    "Delete the host workers left by /missing/first.",
  );
  const identityOnly = hostOnly.map((root) => ({ ...root, workerState: false }));
  expect(stepFor({}, identityOnly)).toBe(
    "Delete the shell history, app caches, worker logs, and unfinished config update left by /missing/first.",
  );
  const recordedOnly = identityOnly.map((root) => ({
    ...root,
    dataIdentity: false,
    ownershipMembers: ["volume:app-database"],
  }));
  expect(stepFor({ volumes: true }, recordedOnly)).toContain("data volumes");
});

test.each<{ readonly name: string; readonly kept: Partial<AppsGcReport["candidates"][number]> }>([
  {
    name: "recorded on another engine",
    kept: {
      foreignEngines: [
        {
          providerId: ProviderId.make("lando"),
          recorded: { fingerprint: "old-engine", endpoint: "unix:///old.sock" },
        },
      ],
    },
  },
  { name: "with file-sync copies Lando cannot remove", kept: { fileSyncCopiesRemovable: false } },
])("apps:gc says it leaves a root $name unchanged", ({ kept }) => {
  const candidates = report.candidates
    .slice(0, 1)
    .map((root) => ({ ...root, workerState: true, dataIdentity: true, ...kept }));
  const question = asked({ ...report, candidates }, { volumes: true, purgeCaches: true });
  expect(question.steps[1]).toMatch(/^Leave \/missing\/first unchanged/u);
  const [, ...root] = question.message.slice(question.message.indexOf("\n/missing/first")).trim().split("\n");
  expect(root[0]).toMatch(/^ {2}Leave unchanged, because/u);
  const lines = root.filter((line) => line.startsWith("  "));
  expect(lines).toContain("  Keep data volumes: app-database");
  expect(lines).toContain("  Keep file-sync copies: app-code-copy");
  expect(lines.join("\n")).not.toMatch(/Delete|Retire|delete/u);
});

test.each([false, true])(
  "batch confirmation names all roots and file-sync data loss with volumes=%s",
  (volumes) => {
    const message = appsGcQuestion(report, { volumes, purgeCaches: false, purgeSnapshots: false })?.message;
    expect(message).toContain("/missing/first");
    expect(message).toContain("/missing/second");
    expect(message).toContain(
      volumes
        ? "Delete containers, data volumes and file-sync copies of app files"
        : "Keep data volumes and file-sync copies of app files",
    );
    expect(message).toContain("cache volumes");
    expect(message).toContain("snapshots");
    expect(message).toContain("app-web");
    expect(message).toContain("app-database");
    expect(message).toContain("app-cache");
    expect(message).toContain("checkpoints and snapshots");
    expect(message).toContain(`${volumes ? "Delete" : "Keep"} data volumes: app-database`);
    expect(message).toContain(`${volumes ? "Delete" : "Keep"} file-sync copies: app-code-copy`);
    expect(message).toContain("Keep cache volumes: app-cache");
    expect(message).toContain("live holdings are unknown");
  },
);

test("GC names a folder's recovery data, offers its approval, and distinguishes retention from purge", () => {
  const recovery = {
    checkpoints: ["checkpoint-id"],
    pendingRemovals: ["pending-id"],
    snapshots: [{ id: "snapshot-id", store: "database", sizeBytes: 700, provider: "recording-engine" }],
    approval: "v1:123",
    approveCommand: "lando apps:gc --prune --approve v1:123",
  };
  const found = {
    ...report,
    candidates: report.candidates.slice(0, 1).map((root) => ({ ...root, recovery })),
  };
  expect(renderAppsGcReport(found)).toContain(recovery.approveCommand);
  expect(JSON.stringify(buildAppsGcDocument(found))).toContain(recovery.approveCommand);
  expect(asked(found, { volumes: true }).message).toContain("Keep checkpoint checkpoint-id");
  const purge = asked(found, { purgeSnapshots: true, volumes: true });
  expect(purge.message).toContain("Delete checkpoint checkpoint-id");
  expect(purge.message).toContain("pending-id");
  expect(purge.message).toContain("snapshot-id (database, recording-engine");
  expect(purge.steps[1]).toContain("checkpoints and snapshots");
});

test.each([false, true])(
  "the confirmation names every folder record that goes, command cache found: %s",
  (appCaches) => {
    const found = { ...report, candidates: report.candidates.map((root) => ({ ...root, appCaches })) };
    const deletes = /Delete shell history, app caches, worker logs, and any unfinished config update/u;
    expect(asked(found).message).toMatch(deletes);
    const scoped = asked(found, { providerId: ProviderId.make("lando") });
    expect(scoped.message).not.toMatch(deletes);
    expect(scoped.steps.join()).not.toContain("shell history");
    const unsupported = found.candidates.map((root) => ({ ...root, fileSyncCopiesRemovable: false }));
    expect(asked({ ...found, candidates: unsupported }, { volumes: true }).message).not.toMatch(deletes);
  },
);

test("the report names app caches only for a root that has them", () => {
  const cached = { ...report, candidates: report.candidates.map((root) => ({ ...root, appCaches: true })) };
  expect(renderAppsGcReport(cached)).toContain("app caches");
  expect(renderAppsGcReport(report)).not.toContain("app caches");
});

test("apps:gc retains its batch result and exits nonzero when a confirmed root did not complete", () => {
  for (const outcome of ["failed", "retained"] as const) {
    expect(
      appsGcSpec.completion?.(
        {
          ...report,
          prune: true,
          roots: [
            {
              root: AbsolutePath.make("/missing"),
              providers: [],
              confirmed: true,
              outcome,
              reason: "incomplete",
            },
          ],
        },
        undefined,
      ),
    ).toEqual({ ok: false, exitCode: 1 });
  }
  expect(appsGcSpec.completion?.(report, undefined)).toEqual({ ok: true, exitCode: 0 });
  const orphan = (outcome: "reclaimed" | "retained" | "failed") => ({
    dataRoot: "/missing/orphan",
    provider: ProviderId.make("lando"),
    approval: `v1:${"a".repeat(32)}`,
    outcome,
    reason: "details",
    resources: [],
  });
  for (const outcome of ["failed", "retained"] as const)
    expect(
      appsGcSpec.completion?.({ ...report, prune: true, orphans: [orphan(outcome)] }, undefined),
    ).toEqual({ ok: false, exitCode: 1 });
  expect(
    appsGcSpec.completion?.(
      { ...report, prune: true, unmatchedApprovals: [`v1:${"b".repeat(32)}`] },
      undefined,
    ),
  ).toEqual({ ok: false, exitCode: 1 });
  expect(
    appsGcSpec.completion?.({ ...report, prune: true, orphans: [orphan("reclaimed")] }, undefined),
  ).toEqual({ ok: true, exitCode: 0 });
  const unreadableJournals = [
    {
      path: "/state/broken.json",
      _tag: "StateStoreError",
      message: "Cannot decode",
      remediation: "Repair it.",
    },
  ];
  expect(appsGcSpec.completion?.({ ...report, prune: true, unreadableJournals }, undefined)).toEqual({
    ok: false,
    exitCode: 1,
  });
  expect(appsGcSpec.completion?.({ ...report, unreadableJournals }, undefined)).toEqual({
    ok: true,
    exitCode: 0,
  });
});

test("apps:gc is destructive and does not self-allow MCP or claim a top-level alias", () => {
  expect(isMcpDestructiveCommand(appsGcSpec)).toBe(true);
  expect(appsGcSpec.mcpAllowed).not.toBe(true);
  expect(appsGcSpec.topLevelAlias).toBeUndefined();
});

test.each([false, true])(
  "plain prune succeeds with kept data; requested but withheld volume cleanup fails: %s",
  async (volumes) => {
    const root = AbsolutePath.make("/missing/retained-data");
    const result = await Effect.runPromise(
      runAppsGcCommand({ flags: { prune: true, yes: true, volumes } }).pipe(
        Effect.provideService(RuntimeProviderRegistry, leftoverRegistry(root)),
        Effect.provide(layer),
      ),
    );
    expect(appsGcSpec.completion?.(result, undefined)).toEqual({ ok: !volumes, exitCode: volumes ? 1 : 0 });
    const output = renderAppsGcReport(result);
    if (!volumes) {
      expect(output).toContain("kept-data");
      expect(output).toContain("because --volumes was not set");
    } else expect(output).toContain("Requested cleanup is incomplete");
  },
);

test("GC text reports unreadable journal paths, tagged errors and remediation", () => {
  const output = renderAppsGcReport({
    ...report,
    unreadableJournals: [
      {
        path: "/state/broken.json",
        _tag: "StateStoreError",
        message: "Cannot decode journal",
        remediation: "Preserve this journal.",
      },
    ],
  });
  expect(output).toContain(
    "/state/broken.json: StateStoreError: Cannot decode journal Preserve this journal.",
  );
});

test.each([false, true])(
  "GC text lists unobserved providers only with recorded state: %s",
  (recordedState) => {
    const output = renderAppsGcReport({
      ...report,
      scans: [
        {
          providerId: ProviderId.make("docker"),
          runtimeObserved: false,
          recordedState,
          complete: false,
          message: "Runtime not observed; containers and volumes are not listed.",
        },
      ],
    });
    expect(output.includes("docker")).toBe(recordedState);
  },
);

test("GC confirmation and report explain why prepared file-sync copies are kept", () => {
  const prepared = {
    ...report,
    candidates: report.candidates.map((root) => ({ ...root, fileSyncCopiesRemovable: false })),
  };
  expect(appsGcQuestion(prepared, { volumes: true })?.message).toContain(
    "Keep file-sync copies: app-code-copy",
  );
  expect(appsGcQuestion(prepared, { volumes: true })?.message).toContain("cannot remove");
  expect(renderAppsGcReport(prepared)).toContain("cannot remove");
});

test("GC text preserves ownership errors when recorded state could not be established", () => {
  const failed = {
    ...report,
    candidates: [],
    scans: [
      {
        providerId: ProviderId.make("docker"),
        runtimeObserved: false,
        recordedState: false,
        complete: false,
        errorTag: "ProviderUnavailableError",
        message: "Ownership directory is unreadable.",
        remediation: "Restore ownership directory access.",
      },
    ],
  };
  expect(renderAppsGcReport(failed)).toContain("Ownership directory is unreadable.");
  expect(appsGcQuestion(failed, {})?.message).toContain("Ownership directory is unreadable.");
});

test("GC lists orphaned data roots with their approve command and skipped orphan scans", () => {
  const approval = `v1:${"a".repeat(32)}`;
  const withOrphan: AppsGcReport = {
    ...report,
    orphanedDataRoots: [
      {
        dataRoot: "/missing/orphan",
        provider: ProviderId.make("lando"),
        engine: { fingerprint: "fp", endpoint: "/run/podman.sock" },
        containers: [{ id: "c1", name: "app-web", app: "app", service: "web", running: true }],
        networks: [{ id: "n1", name: "lando_bridge" }],
        approval,
        approveCommand: `lando apps:gc --prune --approve ${approval}`,
      },
    ],
    orphanScans: [
      {
        provider: ProviderId.make("docker"),
        status: "skipped",
        reason: "engine-not-local",
        endpoint: "tcp://host:2375",
      },
    ],
  };
  const { message: confirmation, steps } = asked(withOrphan);
  expect(confirmation).toContain(
    "Also removes 1 container(s) and 1 network(s) left by Lando data roots that no longer exist (/missing/orphan), with those containers' anonymous volumes. Named volumes are kept.",
  );
  expect(steps.at(-1)).toBe(
    "Remove 1 container and 1 network left by the missing Lando data root /missing/orphan.",
  );
  expect(confirmation).toContain("cannot tell a deleted data root from one on an unmounted disk");
  const output = renderAppsGcReport(withOrphan);
  expect(output).toContain("Orphaned data roots:");
  expect(output).toContain("/missing/orphan");
  expect(output).toContain("/run/podman.sock");
  expect(output).toContain("app-web");
  expect(output).toContain("lando_bridge");
  expect(output).toContain(`lando apps:gc --prune --approve ${approval}`);
  expect(output).toContain("Orphan scans:");
  expect(output).toContain("engine-not-local");
  const document = buildAppsGcDocument({ ...withOrphan, candidates: [] });
  expect(document.nextSteps).toEqual([`lando apps:gc --prune --approve ${approval}`]);
  expect(document.nextSteps).not.toContain("lando apps:gc --prune --volumes");
});

test("GC confirmation and report list private runtime storage counts, bytes, and approvals", () => {
  const approval = `v1:${"c".repeat(32)}`;
  const message = "Protection diagnostic from the inventory.";
  const withRuntime: AppsGcReport = {
    ...report,
    candidates: [],
    runtimeStorage: [
      {
        provider: ProviderId.make("lando"),
        engine: { fingerprint: "fp", endpoint: "/run/podman.sock" },
        items: [
          { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
          { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 1024 },
        ],
        totalBytes: 2048,
        sizesPartial: true,
        reportOnlyVolumes: ["legacy"],
        message,
        approval,
        approveCommand: `lando apps:gc --prune --approve ${approval}`,
      },
    ],
    runtimeStorageScans: [{ provider: ProviderId.make("podman"), status: "skipped", reason: "unsupported" }],
  };
  const { message: confirmation, steps } = asked(withRuntime);
  expect(steps.at(-1)).toBe(
    "Remove 1 dangling anonymous volume and 1 untagged image from lando's private runtime.",
  );
  expect(confirmation).toContain("1 dangling anonymous volume");
  expect(confirmation).toContain("1 untagged image");
  expect(confirmation).toContain("at least 2.0 KiB");
  expect(confirmation).toContain("/run/podman.sock");
  expect(confirmation).toMatch(/kept[^\n]*\blegacy\b/u);
  expect(confirmation).toContain(message);
  const output = renderAppsGcReport(withRuntime);
  expect(output).toContain(message);
  expect(output).toContain("/run/podman.sock");
  expect(output).toContain("1 dangling anonymous volume");
  expect(output).toContain("1 untagged image");
  expect(output).toContain("at least 2.0 KiB");
  expect(output).toMatch(/kept[^\n]*\blegacy\b/u);
  expect(output).toMatch(/\bpodman\b[^\n]*\bunsupported\b/u);
  const document = buildAppsGcDocument(withRuntime);
  expect(document.nextSteps).toEqual([`lando apps:gc --prune --approve ${approval}`]);
  expect(document.sections?.some((section) => section.title === "Private runtime storage")).toBe(true);
});

test("GC completion reports private runtime storage outcomes and incomplete removals", () => {
  const approval = `v1:${"d".repeat(32)}`;
  const base: AppsGcReport = {
    ...report,
    prune: true,
    runtimeStorage: [],
  };
  const removed = {
    ...base,
    runtimeStorageOutcomes: [
      {
        provider: ProviderId.make("lando"),
        approval,
        outcomes: [{ kind: "anonymous-volume" as const, id: "anon", outcome: "removed" as const }],
      },
    ],
  };
  expect(appsGcSpec.completion?.(removed, undefined)).toEqual({ ok: true, exitCode: 0 });
  expect(renderAppsGcReport(removed)).toContain("Private runtime storage lando");
  expect(renderAppsGcReport(removed)).toContain("1 removed");
  const changed = {
    ...base,
    runtimeStorageOutcomes: [
      {
        provider: ProviderId.make("lando"),
        approval,
        outcomes: [
          {
            kind: "untagged-image" as const,
            id: "leaf",
            outcome: "in-use" as const,
            reason: "busy",
          },
        ],
      },
    ],
  };
  expect(appsGcSpec.completion?.(changed, undefined)).toEqual({ ok: false, exitCode: 1 });
  expect(buildAppsGcDocument(changed).tone).toBe("error");
});

test("unreadable root records do not fail an otherwise successful prune", () => {
  const result: AppsGcReport = {
    ...report,
    prune: true,
    unreadableRecords: [
      {
        kind: "worker-state",
        path: "/worker.json",
        message: "Unreadable",
        remediation: "Inspect the record",
      },
    ],
  };
  expect(appsGcSpec.completion?.(result, undefined)).toEqual({ ok: true, exitCode: 0 });
});
