import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePrepareUninstallCleanup } from "@lando/engine/install/uninstall-discovery";
import { type UninstallResult, UninstallResultSchema, uninstall } from "@lando/engine/operations/uninstall";
import { HostMaintenanceRegistry } from "@lando/engine/runtime/host-maintenance";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { HostChangeId } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { metaUninstallSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { buildUninstallSummary, formatUninstallResult } from "../../src/cli/commands/uninstall.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

test("uninstall machine output retains the selected undo id and owned classification after ownership loss", async () => {
  const completion = metaUninstallSpec.completion;
  if (completion === undefined) throw new Error("Uninstall requires a completion handler");
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-output-"));
  const data = join(root, "data");
  mkdirSync(data);
  const io = createBufferedRendererIO();
  let exitCode = 0;
  const undoId = "test:trust-browsers";
  const registry = Layer.succeed(HostMaintenanceRegistry, {
    maintainers: [
      {
        id: "fixture",
        pluginId: "@lando/test",
        uninstall: {
          undoSteps: ["trust-browsers"],
          plan: () =>
            Effect.succeed([
              {
                id: "trust-browsers",
                label: "helper",
                target: join(root, "helper"),
                status: "owned",
                destructive: true,
                detail: "owned helper",
                change: {
                  id: HostChangeId.make("test:trust-browsers"),
                  owner: "@lando/test",
                  stage: "ca",
                  summary: "Undo browser trust",
                  reason: "Remove this installation's browser trust",
                  consent: "separate",
                  persistent: false,
                  requirement: "recommended",
                  steps: [
                    { id: "undo", summary: "Undo", argv: ["certutil"], privileged: false, when: "always" },
                  ],
                  undo: { _tag: "none", detail: "Nothing further to undo." },
                },
              },
            ]),
          execute: () => Effect.succeed({ outcome: "manual", detail: "ownership changed" }),
        },
      },
    ],
  });
  try {
    await runWithRendererHandling(
      metaUninstallSpec.run({
        flags: { yes: true, purge: true, undo: [undoId] },
        _userDataRoot: data,
        _userCacheRoot: join(root, "cache"),
        _userConfRoot: join(root, "config"),
        _shellProfilePath: join(root, "profile"),
        _listDiscoveredApps: async () => [],
        _readManagedProviderMachine: () => ({ ownership: "absent" }),
      }),
      {
        runtime: Layer.merge(PrivateFileAccessService.layer, registry),
        rendererMode: "json",
        resultFormat: "json",
        command: metaUninstallSpec.id,
        resultSchema: metaUninstallSpec.resultSchema,
        completion: (result) => completion(result, {}),
        setExitCode: (code) => {
          exitCode = code;
        },
        io,
        render: () => "unused",
        formatError: () => "unexpected failure",
      },
    );
    const envelope = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          ok: Schema.Boolean,
          result: UninstallResultSchema,
        }),
      ),
    )(io.stdout());
    expect(envelope.ok).toBe(false);
    expect(exitCode).toBe(1);
    expect(envelope.result.failed).toBe(true);
    expect(envelope.result.steps.find((step) => step.id === undoId)).toMatchObject({
      status: "owned",
      outcome: "manual",
      detail: "ownership changed",
    });
    expect(envelope.result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
      status: "owned",
      outcome: "failed",
      error: expect.any(String),
    });
    expect(existsSync(data)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record that names no engine is listed as unwaivable in text and machine output", () => {
  const result = {
    dryRun: true,
    refused: false,
    mode: "purge",
    failed: false,
    steps: [],
    unattributableRecords: [
      { providerId: "podman", kind: "applied-plan", appRoots: ["/apps/gone"], resources: 2 },
    ],
  } satisfies UninstallResult;
  const text = formatUninstallResult(result);
  expect(text).toContain("names no engine");
  expect(text).toContain("`--forget-engine` cannot waive it");
  expect(text).toContain("from /apps/gone run `lando destroy --provider=podman --keep-data --yes`");
  expect(text).toContain("`lando destroy --root /apps/gone --provider=podman --keep-data --yes`");
  const decoded = Schema.decodeUnknownSync(UninstallResultSchema)(JSON.parse(JSON.stringify(result)));
  expect(decoded.unattributableRecords).toEqual(result.unattributableRecords);
});

const sharedEngine = {
  provider: "docker",
  endpoint: "unix:///fixture/docker.sock",
  scope: "data-root",
  inspection: {
    status: "reachable",
    counts: { container: 1, network: 1, volume: 0, image: 2 },
  },
} satisfies NonNullable<UninstallResult["engines"]>[number];

const privateRuntimeEngine = {
  provider: "lando",
  placement: "linux-runtime",
  endpoint: "unix:///fixture/lando.sock",
  inspection: {
    status: "inspected",
    counts: { container: 0, pod: 0, volume: 0, network: 0, image: 0 },
  },
  scope: "private-storage",
} satisfies NonNullable<UninstallResult["engines"]>[number];

const envelopeSchema = Schema.fromJsonString(
  Schema.Struct({ ok: Schema.Boolean, result: UninstallResultSchema }),
);

const jsonOptions = (
  io: ReturnType<typeof createBufferedRendererIO>,
  setExitCode: (code: number) => void,
) => {
  const completion = metaUninstallSpec.completion;
  if (completion === undefined) throw new Error("Uninstall requires a completion handler");
  return {
    runtime: PrivateFileAccessService.layer,
    rendererMode: "json" as const,
    resultFormat: "json" as const,
    command: metaUninstallSpec.id,
    resultSchema: metaUninstallSpec.resultSchema,
    completion: (result: UninstallResult) => completion(result, {}),
    setExitCode,
    io,
    render: () => "unused",
    formatError: () => "unexpected failure",
  };
};

test("--format=json dry run carries one entry per engine with distinct scopes", async () => {
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-engine-json-"));
  const data = join(root, "data");
  mkdirSync(data);
  const io = createBufferedRendererIO();
  let exitCode = 0;
  try {
    await runWithRendererHandling(
      uninstall({
        dryRun: true,
        purge: true,
        userDataRoot: data,
        userCacheRoot: join(root, "cache"),
        userConfRoot: join(root, "config"),
        shellProfilePath: join(root, ".profile"),
        env: {},
        exists: () => false,
        prepareResourceCleanup: async () => ({
          apps: [],
          detail: "fixture engines",
          engines: () => [sharedEngine, privateRuntimeEngine],
          cleanup: async () => "cleaned",
        }),
      }),
      jsonOptions(io, (code) => {
        exitCode = code;
      }),
    );
    const envelope = Schema.decodeUnknownSync(envelopeSchema)(io.stdout());
    expect(envelope.ok).toBe(true);
    expect(exitCode).toBe(0);
    expect(envelope.result.engines).toEqual([sharedEngine, privateRuntimeEngine]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing sweep keeps full engine lists in JSON and report.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-engine-fail-"));
  const data = join(root, "data");
  mkdirSync(data);
  const io = createBufferedRendererIO();
  let exitCode = 0;
  try {
    const proofFailure = { provider: "docker", probe: "identity", reason: "request-failed" } as const;
    const retained = Array.from({ length: 7 }, (_, index) => `volume keep-${index + 1}`);
    const failed = Array.from({ length: 7 }, (_, index) => `container fail-${index + 1}`);
    const purge = () =>
      Effect.succeed({
        kind: "reachable" as const,
        endpoint: "unix:///fixture/docker.sock",
        counts: { container: 0, network: 0, volume: 0, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.succeed({
            endpoint: "unix:///fixture/docker.sock",
            removed: [],
            retained,
            failed,
            outsideScope: 2,
            proofFailure,
          }),
      });
    const prepareResourceCleanup = makePrepareUninstallCleanup(
      [{ providerId: "docker", purge }],
      async () => {
        throw Object.assign(new Error("not installed"), { code: "ENOENT" });
      },
      "linux",
      { hostEnv: {} },
    );
    await runWithRendererHandling(
      uninstall({
        yes: true,
        purge: true,
        userDataRoot: data,
        userCacheRoot: join(root, "cache"),
        userConfRoot: join(root, "config"),
        shellProfilePath: join(root, ".profile"),
        env: {},
        exists: () => false,
        remove: async () => {},
        prepareResourceCleanup,
        teardownProviderMachines: async () => ({ removed: false }),
        teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
        teardownHostProxySessions: async () => {},
        terminateRuntimeBinProcesses: async () => {},
      }),
      jsonOptions(io, (code) => {
        exitCode = code;
      }),
    );
    const envelope = Schema.decodeUnknownSync(envelopeSchema)(io.stdout());
    expect(envelope.ok).toBe(false);
    expect(exitCode).toBe(1);
    expect(envelope.result.failed).toBe(true);
    expect(envelope.result.engines).toEqual([
      {
        provider: "docker",
        endpoint: "unix:///fixture/docker.sock",
        scope: "data-root",
        inspection: { status: "reachable", counts: { container: 0, network: 0, volume: 0, image: 0 } },
        outsideScope: 2,
        result: { action: "swept", removed: [], retained, failed, proofFailure },
      },
    ]);
    const reportPath = envelope.result.reportPath;
    if (reportPath === undefined) throw new Error("expected a failure report path");
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    expect(report.engines).toEqual(envelope.result.engines);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("human engine lists cap at five names and keep the omitted count", () => {
  const removed = Array.from({ length: 40 }, (_, index) => `container c-${index + 1}`);
  const retained = Array.from({ length: 40 }, (_, index) => `volume v-${index + 1}`);
  const failed = Array.from({ length: 40 }, (_, index) => `network n-${index + 1}`);
  const result: UninstallResult = {
    dryRun: false,
    refused: false,
    mode: "purge",
    failed: true,
    steps: [
      {
        id: "running-apps",
        label: "running Lando apps and provider resources",
        target: "Lando apps",
        destructive: true,
        status: "owned",
        outcome: "failed",
        detail: "long running-apps detail",
        error: "Incomplete provider cleanup.",
      },
    ],
    engines: [
      {
        provider: "docker",
        endpoint: "unix:///fixture/docker.sock",
        scope: "data-root",
        inspection: {
          status: "reachable",
          counts: { container: 40, network: 40, volume: 40, image: 40 },
        },
        outsideScope: 3,
        result: { action: "swept", removed, retained, failed },
      },
    ],
  };
  const text = formatUninstallResult(result);
  expect(text).toContain("docker (data-root) at unix:///fixture/docker.sock");
  for (const name of ["c-5", "v-5", "n-5"]) expect(text).toContain(name);
  for (const name of ["c-6", "v-6", "n-6"]) expect(text).not.toContain(name);
  expect(text).toContain("and 35 more");
  expect(text).toContain("long running-apps detail");
  expect(text).toContain("Error: Incomplete provider cleanup.");
  const summary = buildUninstallSummary(result);
  const section = summary.sections?.find((candidate) => candidate.title === "Engines");
  const rows = section?.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : [])) ?? [];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.label).toBe("docker (data-root)");
  expect(rows[0]?.detail).toContain("and 35 more");
  expect(rows[0]?.detail).not.toContain("c-6");
  expect(rows[0]?.detail).toContain("3 resources outside scope");
});

test.each([
  [
    "forgotten records",
    "Forgot Lando's records for unix:///old.sock (9f1c0b7e2a41); the waiver itself removed nothing there.",
  ],
  [
    "unreadable applied state",
    "docker: unreadable applied state at /roots/data/applied-plan.json; resources without independent ownership evidence are retained.",
  ],
  ["probe retry hint", "Reconnect and retry `lando uninstall --purge --dry-run` when it is ready."],
  [
    "relocated storage refusal",
    "Lando's runtime storage at /roots/data/runtime/storage is a symbolic link to /mnt/other; Lando does not purge through links. Back up what you need, then move the storage back to a real directory at /roots/data/runtime/storage or delete the link target yourself; run `lando uninstall --purge --dry-run` to review, then rerun `lando uninstall --purge --yes`.",
  ],
  [
    "private engine inspection failure",
    "Lando's private managed runtime storage could not be counted (the managed runtime is not running, so its resources were not counted).",
  ],
])("running-apps detail keeps the %s note beside engine rows", (_name, note) => {
  const result: UninstallResult = {
    dryRun: true,
    refused: false,
    mode: "purge",
    failed: false,
    steps: [
      {
        id: "running-apps",
        label: "running Lando apps and provider resources",
        target: "Lando apps",
        destructive: true,
        status: "owned",
        detail: note,
      },
    ],
    engines: [sharedEngine, privateRuntimeEngine],
  };
  const text = formatUninstallResult(result);
  expect(text).toContain(note);
  expect(text.match(/1 container\b/gu)).toHaveLength(1);
  expect(text.match(/2 images\b/gu)).toHaveLength(1);
  const summary = buildUninstallSummary(result);
  const rowsFor = (title: string) =>
    summary.sections
      ?.find((candidate) => candidate.title === title)
      ?.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : [])) ?? [];
  const runningRow = rowsFor("Targets").find(
    (row) => row.label === "running Lando apps and provider resources",
  );
  expect(runningRow?.detail).toContain(note);
  expect(runningRow?.detail).not.toContain("1 container");
  expect(runningRow?.detail).not.toContain("2 images");
  const engineRows = rowsFor("Engines");
  expect(engineRows).toHaveLength(2);
  expect(engineRows[0]?.detail).toContain("1 container");
  expect(engineRows[0]?.detail).toContain("2 images");
});

test("a failed sweep records a failed engine result in JSON and report.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-engine-sweep-fail-"));
  const data = join(root, "data");
  mkdirSync(data);
  const io = createBufferedRendererIO();
  let exitCode = 0;
  try {
    const failing = () =>
      Effect.succeed({
        kind: "reachable" as const,
        endpoint: "unix:///fixture/docker.sock",
        counts: { container: 1, network: 0, volume: 0, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId: "docker",
              operation: "uninstall.purge",
              message: "engine went away",
              remediation: "Start the engine and retry.",
            }),
          ),
      });
    const succeeding = () =>
      Effect.succeed({
        kind: "reachable" as const,
        endpoint: "unix:///fixture/podman.sock",
        counts: { container: 1, network: 0, volume: 0, image: 0 },
        apps: [],
        syncPresent: false,
        sweep: () =>
          Effect.succeed({
            endpoint: "unix:///fixture/podman.sock",
            removed: ["container p1"],
            retained: [],
            failed: [],
            outsideScope: 0,
          }),
      });
    const prepareResourceCleanup = makePrepareUninstallCleanup(
      [
        { providerId: "docker", purge: failing },
        { providerId: "podman", purge: succeeding },
      ],
      async () => {
        throw Object.assign(new Error("not installed"), { code: "ENOENT" });
      },
      "linux",
      { hostEnv: {} },
    );
    await runWithRendererHandling(
      uninstall({
        yes: true,
        purge: true,
        userDataRoot: data,
        userCacheRoot: join(root, "cache"),
        userConfRoot: join(root, "config"),
        shellProfilePath: join(root, ".profile"),
        env: {},
        exists: () => false,
        remove: async () => {},
        prepareResourceCleanup,
        teardownProviderMachines: async () => ({ removed: false }),
        teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
        teardownHostProxySessions: async () => {},
        terminateRuntimeBinProcesses: async () => {},
      }),
      jsonOptions(io, (code) => {
        exitCode = code;
      }),
    );
    const envelope = Schema.decodeUnknownSync(envelopeSchema)(io.stdout());
    expect(envelope.ok).toBe(false);
    expect(exitCode).toBe(1);
    expect(envelope.result.failed).toBe(true);
    expect(envelope.result.engines).toEqual([
      {
        provider: "docker",
        endpoint: "unix:///fixture/docker.sock",
        scope: "data-root",
        inspection: { status: "reachable", counts: { container: 1, network: 0, volume: 0, image: 0 } },
        result: { action: "failed", attempted: "sweep", error: "engine went away" },
      },
      {
        provider: "podman",
        endpoint: "unix:///fixture/podman.sock",
        scope: "data-root",
        inspection: { status: "reachable", counts: { container: 1, network: 0, volume: 0, image: 0 } },
        result: { action: "swept", removed: ["container p1"], retained: [], failed: [] },
      },
    ]);
    const reportPath = envelope.result.reportPath;
    if (reportPath === undefined) throw new Error("expected a failure report path");
    expect(JSON.parse(readFileSync(reportPath, "utf8")).engines).toEqual(envelope.result.engines);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("human engine rows show failed cleanup actions with error tone", () => {
  const result: UninstallResult = {
    dryRun: false,
    refused: false,
    mode: "purge",
    failed: true,
    steps: [
      {
        id: "running-apps",
        label: "running Lando apps and provider resources",
        target: "Lando apps",
        destructive: true,
        status: "owned",
        outcome: "failed",
        detail: "notes",
        error: "Incomplete provider cleanup. engine went away Start the engine and retry.",
      },
    ],
    engines: [
      {
        ...sharedEngine,
        result: { action: "failed", attempted: "sweep", error: "engine went away" },
      },
      {
        ...privateRuntimeEngine,
        result: { action: "failed", attempted: "reset", error: "reset refused" },
      },
      {
        provider: "lando",
        placement: "created-machine",
        endpoint: "\\\\.\\pipe\\podman-lando",
        inspection: { status: "uninspected", reason: "the managed machine is stopped" },
        scope: "private-storage",
        result: { action: "failed", attempted: "machine-removal", error: "podman machine rm failed" },
      },
    ],
  };
  const text = formatUninstallResult(result);
  expect(text).toContain("Sweep failed: engine went away.");
  expect(text).toContain("Reset failed: reset refused.");
  expect(text).toContain("Machine removal failed: podman machine rm failed.");
  expect(text).toContain("Start the engine and retry.");
  const summary = buildUninstallSummary(result);
  const engineRows =
    summary.sections
      ?.find((candidate) => candidate.title === "Engines")
      ?.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : [])) ?? [];
  expect(engineRows.map((row) => row.tone)).toEqual(["error", "error", "error"]);
  expect(engineRows[0]?.detail).toContain("Sweep failed: engine went away.");
  expect(engineRows[1]?.detail).toContain("Reset failed: reset refused.");
  expect(engineRows[2]?.detail).toContain("Machine removal failed: podman machine rm failed.");
  expect(engineRows[0]?.detail).not.toContain("Start the engine and retry.");
});

test("human engine rows tone partial cleanup by its worst item", () => {
  const swept = (retained: string[], failed: string[]) => ({
    ...sharedEngine,
    result: { action: "swept" as const, removed: ["container a"], retained, failed },
  });
  const result: UninstallResult = {
    dryRun: false,
    refused: false,
    mode: "purge",
    failed: true,
    steps: [],
    engines: [swept([], ["volume v"]), swept(["network n"], []), swept([], [])],
  };
  const engineRows =
    buildUninstallSummary(result)
      .sections?.find((candidate) => candidate.title === "Engines")
      ?.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : [])) ?? [];
  expect(engineRows.map((row) => row.tone)).toEqual(["error", "warn", "ok"]);
});
