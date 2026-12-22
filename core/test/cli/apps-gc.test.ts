import { expect, test } from "bun:test";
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
import { appsGcConfirmation, appsGcSpec, runAppsGcCommand } from "../../src/cli/command-specs/apps";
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
const baseLayer = Layer.mergeAll(
  makeTestRuntime({ bootstrap: "app" }).layer,
  Layer.succeed(RedactionService, makeRedactionService()),
  Layer.succeed(PathsService, makeLandoPaths()),
  BunFileSystem.layer,
  makeTestStateStore().layer,
  Layer.succeed(RuntimeProviderRegistry, registry),
);
const layer = Layer.mergeAll(baseLayer, BunDataMover.layer.pipe(Layer.provide(baseLayer)));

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
    runAppsGcCommand({ flags: { prune: true } }).pipe(Effect.provide(layer), Effect.result),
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

test.each([false, true])(
  "batch confirmation names all roots and file-sync data loss with volumes=%s",
  (volumes) => {
    const message = appsGcConfirmation(report, { volumes, purgeCaches: false, purgeSnapshots: false });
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
    expect(message).toContain("not inventoried");
    expect(message).toContain(`${volumes ? "Delete" : "Keep"} data volumes: app-database`);
    expect(message).toContain(`${volumes ? "Delete" : "Keep"} file-sync copies: app-code-copy`);
    expect(message).toContain("Keep cache volumes: app-cache");
    expect(message).toContain("live holdings are unknown");
  },
);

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
    const providerId = ProviderId.make("test");
    const root = AbsolutePath.make("/missing/retained-data");
    const result = await Effect.runPromise(
      runAppsGcCommand({ flags: { prune: true, yes: true, volumes } }).pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: registry,
            list: Effect.succeed([providerId]),
            observeRuntime: Effect.succeed([
              {
                providerId,
                runtimeObservation: { state: "running" },
                appliedPlans: [],
                services: [],
                volumes: [
                  {
                    ref: { app: AppId.make("kept"), store: "database" },
                    labels: { [LANDO_DATA_ROOT_LABEL]: makeLandoPaths().roots.userDataRoot },
                    identity: {
                      nativeName: "kept-data",
                      coordinationKey: "key",
                      generation: "1",
                      ownerRoot: root,
                      origin: "created" as const,
                    },
                  },
                ],
              },
            ]),
          }),
        ),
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
  expect(appsGcConfirmation(prepared, { volumes: true })).toContain("Keep file-sync copies: app-code-copy");
  expect(appsGcConfirmation(prepared, { volumes: true })).toContain("cannot remove");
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
  expect(appsGcConfirmation(failed, {})).toContain("Ownership directory is unreadable.");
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
  const confirmation = appsGcConfirmation(withOrphan, {});
  expect(confirmation).toContain(
    "Also removes 1 container(s) and 1 network(s) left by Lando data roots that no longer exist (/missing/orphan), with those containers' anonymous volumes. Named volumes are kept.",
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
  const confirmation = appsGcConfirmation(withRuntime, {});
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

test("GC reports private file copies in confirmation, text, and completion", () => {
  const withCopies: AppsGcReport = {
    ...report,
    privateCopies: {
      status: "scanned",
      copies: 1,
      staging: 1,
      totalBytes: 12,
      referenced: 2,
      recent: 1,
      unknown: 0,
    },
  };
  expect(appsGcConfirmation(withCopies, {})).toContain(
    "Also removes 1 unreferenced private file copy and 1 stale staging entry",
  );
  expect(renderAppsGcReport(withCopies)).toContain("Private file copies: 1 unreferenced");
  const failed: AppsGcReport = {
    ...report,
    prune: true,
    privateCopyOutcome: { removed: 0, kept: 0, failed: 0, reasons: [] },
    privateCopies: {
      status: "failed",
      copies: 0,
      staging: 0,
      referenced: 0,
      recent: 0,
      unknown: 0,
      message: "Private file copies were not offered because inventory could not be read.",
      remediation: "Repair the inventory and run apps:gc again.",
    },
  };
  expect(appsGcSpec.completion?.(failed, undefined)).toEqual({ ok: true, exitCode: 0 });
  const { privateCopyOutcome: _notRequested, ...approvalOnly } = failed;
  expect(appsGcSpec.completion?.(approvalOnly, undefined)).toEqual({ ok: true, exitCode: 0 });
  expect(
    appsGcSpec.completion?.(
      {
        ...failed,
        privateCopyOutcome: { removed: 0, kept: 1, failed: 0, reasons: ["Reference scan failed."] },
      },
      undefined,
    ),
  ).toEqual({ ok: false, exitCode: 1 });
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
