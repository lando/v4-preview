import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import type {
  WorkspaceGitCapability,
  WorkspaceLifecycleCapability,
} from "@lando/engine/workspaces/capabilities";
import { workspaceClient } from "@lando/engine/workspaces/client";
import { type WorkspaceIntent, intentDigest } from "@lando/engine/workspaces/intent";
import type {
  RemovedWorkspaceDetails,
  WorkspaceBudgetResult,
  WorkspaceDetails,
  WorkspaceFetchDetails,
} from "@lando/engine/workspaces/local";
import { makeWorkspaceTarget } from "@lando/engine/workspaces/target";
import { makeInertGitHost } from "@lando/git/inert-git";
import { createWorkspaceRepository } from "@lando/git/workspace-repository";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { makeLandoPaths } from "@lando/paths";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { formatRailDocument } from "@lando/renderer/ui";
import {
  CommandInputValidationError,
  ProxyError,
  WorkspaceRemoveRefusedError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import type {
  WorkspaceFetch,
  WorkspacePlacement,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
} from "@lando/sdk/schema";
import { PathsService, ProcessRunner, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { formatPlainUiDocument } from "@lando/sdk/ui";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt } from "@lando/state-store/service";
import { Context, Effect, Layer, Option } from "effect";
import { formatBugReport } from "../../src/cli/bug-report.ts";
import { BUILT_IN_COMMAND_META } from "../../src/cli/built-in-command-meta.ts";
import { eventCommandsOf } from "../../src/cli/built-in-event-commands.ts";
import { buildCommandCatalog } from "../../src/cli/command-catalog.ts";
import {
  workspaceBudgetOptionsFromInput,
  workspaceCreateOptionsFromInput,
  workspaceExportOptionsFromInput,
  workspaceListSpec,
  workspaceStartOptionsFromInput,
  workspaceStatusSpec,
} from "../../src/cli/command-specs/apps-workspace.ts";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../../src/cli/commands/apps-workspace.ts";
import {
  buildWorkspaceBudgetDocument,
  renderPlainWorkspaceBudgetResult,
} from "../../src/cli/commands/apps-workspace-budget.ts";
import {
  buildWorkspaceMutationDocument,
  buildWorkspacePlacementDocument,
  formatWorkspaceMutationError,
  renderPlainWorkspaceMutationResult,
  renderPlainWorkspacePlacementResult,
} from "../../src/cli/commands/apps-workspace-create.ts";
import {
  buildWorkspaceFetchDocument,
  renderPlainWorkspaceFetchResult,
} from "../../src/cli/commands/apps-workspace-fetch.ts";
import { renderPlainWorkspaceRemoveResult } from "../../src/cli/commands/apps-workspace-remove.ts";
import { commandNameCandidates } from "../../src/cli/completion/names.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";

const commit = "a".repeat(40);

const workspace = (
  overrides: Partial<NonNullable<WorkspaceStatus["workspace"]>> = {},
): NonNullable<WorkspaceStatus["workspace"]> => ({
  workspaceId: "ws_1",
  name: "fix-cart",
  project: "project_1",
  machine: "local",
  state: "partial",
  generation: 1,
  commit,
  branch: "fix-cart",
  fresh: true,
  observedAt: "2026-12-29T10:00:00.000Z",
  expired: false,
  directory: "/tmp/shop.workspaces/fix-cart-3f2a9c1e",
  ...overrides,
});

const status = (
  overrides: Omit<Partial<WorkspaceStatus>, "workspace"> & {
    readonly workspace?: Partial<NonNullable<WorkspaceStatus["workspace"]>>;
  } = {},
): WorkspaceStatus => {
  const { workspace: workspaceOverrides, ...rest } = overrides;
  return {
    workspaceId: "ws_1",
    workspace: workspace(workspaceOverrides),
    next: [],
    ...rest,
  };
};

describe("workspace command surface", () => {
  test("event steps refuse every workspace command id", () => {
    const refused = eventCommandsOf(BUILT_IN_COMMAND_META).refused;
    expect(refused.get("apps:workspace:export")).toMatchObject({
      commandId: "apps:workspace:export",
      message: expect.stringContaining("cannot run through an embedded command event"),
      remediation: expect.stringContaining("native CLI"),
    });
    for (const id of [
      "apps:workspace:budget",
      "apps:workspace:fetch",
      "apps:workspace:list",
      "apps:workspace:status",
    ])
      expect(refused.get(id), id).toMatchObject({
        message: "A Landofile event step cannot run a workspace command.",
        // Some of these commands need a name, so a bare command line here would fail when pasted.
        remediation: expect.not.stringContaining("lando "),
      });
  });

  test("workspace export requires a file and bounds the maximum patch size", async () => {
    const parsed = (flags: Record<string, string>) =>
      workspaceExportOptionsFromInput({ args: { workspace: "fix-cart" }, flags });
    const output = "project.patch";
    expect(await Effect.runPromise(parsed({ output }))).toEqual({
      workspace: "fix-cart",
      output,
      maxBytes: 8 * 1024 ** 2,
    });
    expect(await Effect.runPromise(parsed({ output, "max-size": "32MiB" }))).toMatchObject({
      maxBytes: 32 * 1024 ** 2,
    });
    expect(await Effect.runPromise(Effect.flip(parsed({})))).toMatchObject({
      field: "output",
      reason: "required",
    });
    expect(await Effect.runPromise(Effect.flip(parsed({ output: "-" })))).toMatchObject({
      field: "output",
      reason: "invalid",
    });
    for (const size of ["0MiB", "1KiB", "1B", "33MiB", "1.5MiB", "999999999999999999B"]) {
      expect(await Effect.runPromise(Effect.flip(parsed({ output, "max-size": size })))).toMatchObject({
        field: "max-size",
        reason: "invalid",
      });
    }
  });

  test("completion offers no workspace command", () => {
    const catalog = buildCommandCatalog([]);
    for (const current of ["workspace", "workspace:", "workspace:c", "workspace:l", "workspace:s"]) {
      expect(
        commandNameCandidates(catalog, current).filter(({ value }) => value.startsWith("workspace")),
        current,
      ).toEqual([]);
    }
  });

  test("status bootstrap supplies the router and provider registry it observes with", async () => {
    expect(workspaceListSpec.bootstrap).toBe("minimal");
    expect(workspaceStatusSpec.bootstrap).toBe("provider");
    const context = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          makeLandoRuntime({
            bootstrap: workspaceStatusSpec.bootstrap,
            plugins: { policy: "bundled-only" },
          }),
        ),
      ),
    );
    expect(Option.isSome(Context.getOption(context, RouterService))).toBe(true);
    expect(Option.isSome(Context.getOption(context, RuntimeProviderRegistry))).toBe(true);
  });
});

describe("workspace human rendering", () => {
  test("list prints the note line only when given and keeps table columns", () => {
    const result = {
      workspaces: [
        {
          workspaceId: "ws_1",
          name: "fix-cart",
          project: "project_1",
          machine: "local",
          state: "stopped" as const,
          reason: "approval-required",
          generation: 1,
          commit,
          branch: "fix-cart",
          fresh: true,
          observedAt: "2026-12-29T10:00:00.000Z",
          expired: false,
          directory: "/tmp/shop.workspaces/fix-cart-3f2a9c1e",
          pendingRequests: [],
        },
      ],
    };
    const plain = renderPlainWorkspaceListResult(result);
    expect(plain.split("\n")).toEqual([
      "NAME      STATE                        BRANCH    COMMIT   CHECKED",
      "fix-cart  stopped (approval-required)  fix-cart  aaaaaaa  now",
    ]);
    expect(renderPlainWorkspaceListResult(result, "note-line").split("\n")[0]).toBe("note-line");
    expect(buildWorkspaceListDocument(result)).toMatchObject({
      title: "Workspaces",
      blocks: [{ _tag: "table", empty: "No workspaces." }],
    });
  });

  test("status lists what can be run next by workspace name, without status itself or resume beside start", () => {
    const supersede = (id: "apps:workspace:start" | "apps:workspace:stop", reason: string) => ({
      kind: "supersede" as const,
      id,
      args: { workspace: "ws_1" },
      flags: {},
      on: "client" as const,
      reason,
    });
    const inspect = {
      kind: "inspect" as const,
      id: "apps:workspace:status" as const,
      args: { workspace: "ws_1" },
      flags: {},
      on: "client" as const,
      reason: "learn-outcome",
    };
    const resume = {
      kind: "resume" as const,
      id: "apps:workspace:create" as const,
      args: {},
      flags: { request: "req_1" },
      on: "client" as const,
      reason: "resume-same-machine",
    };
    const start = supersede("apps:workspace:start", "finish-partial");
    const stop = supersede("apps:workspace:stop", "release-held-claim");
    const both = status({ next: [start, stop, inspect, resume] });
    expect(renderPlainWorkspaceStatusResult(both).split("\n").slice(-3)).toEqual([
      "Choose one:",
      "  lando workspace:start fix-cart",
      "  lando workspace:stop fix-cart",
    ]);
    expect(buildWorkspaceStatusDocument(both).sections?.[0]?.title).toBe("Choose one");
    const single = status({ next: [inspect, resume] });
    expect(renderPlainWorkspaceStatusResult(single).split("\n").slice(-2)).toEqual([
      "Next:",
      "  lando workspace:create --request req_1",
    ]);
    expect(buildWorkspaceStatusDocument(status({ next: [inspect] })).sections).toBeUndefined();
  });

  test("status shows when the workspace was checked and leaves it out where list prints a dash", () => {
    expect(renderPlainWorkspaceStatusResult(status())).toContain("  Checked   now");
    const observedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    expect(renderPlainWorkspaceStatusResult(status({ workspace: { fresh: false, observedAt } }))).toMatch(
      / {2}Checked {3}recorded 3 h ago/u,
    );
    const { directory: _directory, ...noFolder } = workspace();
    expect(
      renderPlainWorkspaceStatusResult({ workspaceId: "ws_1", workspace: noFolder, next: [] }),
    ).not.toContain("Checked");
  });

  test("an approval-required status names only the start command in a terminal", () => {
    const value = status({
      workspace: { state: "stopped", reason: "approval-required" },
    });
    const plain = renderPlainWorkspaceStatusResult(value);
    expect(plain).toContain("Run in a terminal:  lando workspace:start fix-cart");
    expect(plain).not.toContain("app:trust");
    const rendered = buildWorkspaceStatusDocument(value);
    expect(JSON.stringify(rendered)).not.toContain("app:trust");
    expect(formatPlainUiDocument(rendered)).toContain("Run in a terminal:  lando workspace:start fix-cart");
  });
});

describe("workspace:create input and rendering", () => {
  const parseCreate = (args: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) =>
    Effect.runPromise(workspaceCreateOptionsFromInput({ args, flags }));

  const parseFailure = async (args: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) => {
    const error = await Effect.runPromise(Effect.flip(workspaceCreateOptionsFromInput({ args, flags })));
    expect(error).toBeInstanceOf(CommandInputValidationError);
    return error;
  };

  const details = (overrides: Partial<WorkspaceDetails> = {}): WorkspaceDetails => ({
    appName: "shop-fix-cart-3f2a9c1e",
    routes: ["https://shop--fix-cart-3f2a9c1e.lndo.site"],
    databases: [{ service: "database", copies: true }],
    ...overrides,
  });

  const receipt = (workspace: Partial<NonNullable<WorkspaceReceipt["workspace"]>> = {}) =>
    ({
      requestId: "req_7c0e6f0a",
      workspaceId: "ws_3f2a9c1e-0000-4000-8000-000000000001",
      method: "create",
      delivery: "settled",
      machine: { alias: "local", installationId: "inst_local" },
      workspace: {
        workspaceId: "ws_3f2a9c1e-0000-4000-8000-000000000001",
        name: "fix-cart",
        project: "project_1",
        machine: "local",
        state: "running",
        generation: 1,
        trust: "none-required",
        commit: "9b1c0f2".padEnd(40, "a"),
        branch: "fix-cart",
        services: ["appserver", "database"],
        claim: {
          cpus: 2,
          memoryBytes: 4 * 1024 ** 3,
          enforcement: "advisory",
          enforcementReason: "not-applied",
        },
        routes: ["https://shop--fix-cart-3f2a9c1e.lndo.site"],
        expired: false,
        observedAt: "2026-12-29T10:00:00.000Z",
        fresh: false,
        directory: "/home/me/code/shop.workspaces/fix-cart-3f2a9c1e",
        ...workspace,
      },
      completed: ["checkout", "activate"],
      next: [],
    }) satisfies WorkspaceReceipt;

  test.each([
    ["1", 1],
    ["0.5", 0.5],
    ["0.01", 0.01],
    ["1.234", 1.234],
  ])("accepts --cpus %s", async (raw, cpus) => {
    expect(await parseCreate({ name: "fix-cart" }, { cpus: raw })).toMatchObject({ cpus });
  });

  test.each(["0", "0.009", "1.2345", ".5", "1.", "-1", "two", "1e2", "9999999999"])(
    "refuses --cpus %s with an input error naming the flag",
    async (raw) => {
      const error = await parseFailure({ name: "fix-cart" }, { cpus: raw });
      expect(error).toMatchObject({ field: "cpus", kind: "flag", reason: "invalid" });
      expect(error.message).toContain("--cpus");
    },
  );

  test.each([
    ["512MiB", 512 * 1024 ** 2],
    ["256MiB", 256 * 1024 ** 2],
    ["4GiB", 4 * 1024 ** 3],
  ])("accepts --memory %s", async (raw, memoryBytes) => {
    expect(await parseCreate({ name: "fix-cart" }, { memory: raw })).toMatchObject({ memoryBytes });
  });

  test.each(["512", "4gb", "1.5GiB", "0MiB", "128MiB", "4GB", "512KiB"])(
    "refuses --memory %s with an input error naming the flag",
    async (raw) => {
      const error = await parseFailure({ name: "fix-cart" }, { memory: raw });
      expect(error).toMatchObject({ field: "memory", kind: "flag", reason: "invalid" });
      expect(error.message).toContain("--memory");
    },
  );

  test("requires a name for a new create and accepts --request alone", async () => {
    const missing = await parseFailure({}, {});
    expect(missing).toMatchObject({ field: "name", kind: "arg", reason: "required" });
    expect(await parseCreate({}, { request: "req_1" })).toEqual({ requestId: "req_1" });
    expect(await parseCreate({ name: "fix-cart" }, { request: "req_1" })).toEqual({
      name: "fix-cart",
      requestId: "req_1",
    });
  });

  test.each(["ref", "cpus", "memory", "ttl", "wait"])("refuses --%s with --request", async (field) => {
    const error = await parseFailure({}, { request: "req_1", [field]: "1" });
    expect(error).toMatchObject({ field, kind: "flag", reason: "conflict" });
    expect(error.message).toContain(`--${field}`);
    expect(error.message).toContain("--request");
  });

  test("refuses --dry-run with --request or --wait and validates --ttl and --wait on create and start", async () => {
    const dryConflict = await parseFailure({}, { request: "req_1", "dry-run": true });
    expect(dryConflict).toMatchObject({ field: "dry-run", kind: "flag", reason: "conflict" });

    const dryWaitConflict = await parseFailure({ name: "fix-cart" }, { wait: "30s", "dry-run": true });
    expect(dryWaitConflict).toMatchObject({ field: "wait", kind: "flag", reason: "conflict" });

    expect(await parseCreate({ name: "fix-cart" }, { ttl: "2h", "dry-run": true })).toEqual({
      name: "fix-cart",
      ttlMs: 2 * 60 * 60 * 1000,
      dryRun: true,
    });
    expect(await parseCreate({ name: "fix-cart" }, { ttl: "2h", wait: "30s" })).toEqual({
      name: "fix-cart",
      ttlMs: 2 * 60 * 60 * 1000,
      waitMs: 30_000,
    });
    expect(await parseCreate({ name: "fix-cart" }, { ttl: "1d", wait: "0" })).toEqual({
      name: "fix-cart",
      ttlMs: 86_400_000,
      waitMs: 0,
    });
    expect(await parseCreate({ name: "fix-cart" }, { wait: "10m" })).toMatchObject({
      waitMs: 600_000,
    });
    for (const badTtl of ["0", "0s", "5w", "1.5h", "-5m", "999999999999d"]) {
      expect(await parseFailure({ name: "fix-cart" }, { ttl: badTtl })).toMatchObject({
        field: "ttl",
        reason: "invalid",
      });
    }
    for (const badWait of ["11m", "601s", "1h", "-1s", "abc"]) {
      expect(await parseFailure({ name: "fix-cart" }, { wait: badWait })).toMatchObject({
        field: "wait",
        reason: "invalid",
      });
    }

    const parseStart = (args: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) =>
      Effect.runPromise(workspaceStartOptionsFromInput({ args, flags }));
    const parseStartFail = (args: Record<string, unknown> = {}, flags: Record<string, unknown> = {}) =>
      Effect.runPromise(Effect.flip(workspaceStartOptionsFromInput({ args, flags })));

    expect(await parseStart({ workspace: "fix-cart" }, { ttl: "45m", wait: "2m" })).toEqual({
      workspace: "fix-cart",
      ttlMs: 45 * 60_000,
      waitMs: 120_000,
    });
    expect(await parseStart({}, { request: "req_1" })).toEqual({ requestId: "req_1" });
    expect(await parseStartFail({}, { request: "req_1", ttl: "10m" })).toMatchObject({
      field: "ttl",
      reason: "conflict",
    });
    expect(await parseStartFail({}, { request: "req_1", wait: "10s" })).toMatchObject({
      field: "wait",
      reason: "conflict",
    });
    expect(await parseStartFail({ workspace: "fix-cart" }, { wait: "15m" })).toMatchObject({
      field: "wait",
      reason: "invalid",
    });
  });

  test("renders Expires on status and create, and uninitialized submodule/LFS advice only on create", () => {
    const expiresAt = "2026-12-29T12:00:00.000Z";
    expect(renderPlainWorkspaceStatusResult(status({ workspace: { expiresAt, expired: true } }))).toContain(
      `  Expires   ${expiresAt} (expired)`,
    );

    const view = {
      receipt: receipt({ expiresAt }),
      details: details({
        databases: [],
        uninitialized: { submodules: ["vendor/lib"], lfsFiles: ["assets/hero.bin"] },
      }),
      projectRoot: "/home/me/code/shop",
    };
    const plain = renderPlainWorkspaceMutationResult(view);
    expect(plain).toContain(`  Expires   ${expiresAt}`);
    expect(plain).toContain("git submodule update --init --recursive");
    expect(plain).toContain("git lfs pull");
    const boxed = stripAnsi(formatRailDocument(buildWorkspaceMutationDocument(view), { columns: 80 }));
    expect(boxed).toContain("git submodule update --init --recursive");
    expect(boxed).toContain("git lfs pull");

    const started = renderPlainWorkspaceMutationResult({
      ...view,
      receipt: { ...view.receipt, method: "start" },
    });
    expect(started).not.toContain("git submodule update");
    expect(started).not.toContain("git lfs pull");
  });

  test("renders WorkspacePlacement for fits, budget-unknown, denied, and unreachable candidates", () => {
    const placement: WorkspacePlacement = {
      mode: "local",
      chosen: "local",
      candidates: [
        {
          machine: "local",
          verdict: "fits-after-reconcile",
          reason: "fits",
          budget: { cpus: 4, memoryBytes: 8 * 1024 ** 3 },
          claimed: { cpus: 4, memoryBytes: 8 * 1024 ** 3 },
          reclaimable: { cpus: 2, memoryBytes: 4 * 1024 ** 3 },
          requested: {
            cpus: 1,
            memoryBytes: 2 * 1024 ** 3,
            limits: { cpus: 1 },
            enforcement: "pending",
          },
          headroom: {
            detectedCpus: 8,
            detectedMemoryBytes: 16 * 1024 ** 3,
            availableMemoryBytes: 6 * 1024 ** 3,
            effectiveAvailableMemoryBytes: 4 * 1024 ** 3,
            loadAverage1m: 1.25,
          },
        },
        {
          machine: "over-host",
          verdict: "refused",
          reason: "over-budget",
          budget: { cpus: 2, memoryBytes: 4 * 1024 ** 3 },
          claimed: { cpus: 2, memoryBytes: 4 * 1024 ** 3 },
          reclaimable: { cpus: 0, memoryBytes: 0 },
          requested: { cpus: 1, memoryBytes: 2 * 1024 ** 3, enforcement: "pending" },
        },
        {
          machine: "pressure-host",
          verdict: "refused",
          reason: "host-pressure",
          budget: { cpus: 4, memoryBytes: 8 * 1024 ** 3 },
          claimed: { cpus: 0, memoryBytes: 0 },
          reclaimable: { cpus: 0, memoryBytes: 0 },
          requested: { cpus: 1, memoryBytes: 2 * 1024 ** 3, enforcement: "pending" },
          headroom: { availableMemoryBytes: 512 * 1024 ** 2 },
        },
        {
          machine: "unknown-host",
          verdict: "refused",
          reason: "budget-unknown",
          claimed: { cpus: 0, memoryBytes: 0 },
          headroom: { detectedCpus: 4 },
        },
        {
          machine: "denied-peer",
          verdict: "refused",
          reason: "revoked",
        },
        {
          machine: "offline-peer",
          verdict: "unreachable",
          reason: "unreachable",
        },
      ],
    };
    const plain = renderPlainWorkspacePlacementResult(placement);
    expect(plain).toContain("Dry run: nothing was written and no project configuration was read.");
    expect(plain).toContain("fits-after-reconcile");
    const [first, second] = plain.split("Machine ").slice(1);
    expect(first).toContain("Limits       1 CPU for each container, once the app starts");
    expect(first).toContain("Needs        1 CPU and 2 GiB of the workspace budget");
    expect(second).not.toContain("Limits");
    expect(plain).toContain("Fits after reclaiming expired or stopped workspace claims.");
    expect(plain).toContain("Exceeds the workspace budget (over-budget).");
    expect(plain).toContain("Not enough available host memory (host-pressure).");
    expect(plain).toContain("Host budget could not be determined (budget-unknown).");
    expect(plain).toContain("lando workspace:budget --cpus <n> --memory <size>");
    expect(plain).toContain("Reclaimable");
    expect(plain).toContain("Effective");
    expect(plain).toContain("Load (1m)");
    expect(plain).toContain("Refused (revoked).");
    expect(plain).toContain("Machine did not answer (unreachable).");
    const boxed = stripAnsi(formatRailDocument(buildWorkspacePlacementDocument(placement), { columns: 80 }));
    expect(boxed).toContain("Machine local");
    expect(boxed).toContain("Machine over-host");
    expect(boxed).toContain("Machine denied-peer");
  });

  test("renders a running workspace with what it reserves and names the seed command", () => {
    const view = {
      receipt: receipt(),
      details: details(),
      projectRoot: "/home/me/code/shop",
    };
    const plain = renderPlainWorkspaceMutationResult(view);
    expect(plain.split("\n")).toEqual([
      "Workspace fix-cart is running.",
      "  Folder    /home/me/code/shop.workspaces/fix-cart-3f2a9c1e",
      "  Branch    fix-cart (from 9b1c0f2)",
      "  App       shop-fix-cart-3f2a9c1e",
      "  Services  appserver, database",
      "  URL       https://shop--fix-cart-3f2a9c1e.lndo.site",
      "  Reserved  2 CPUs and 4 GiB of the workspace budget",
      "  Database  empty",
      "To copy the project's data, start the project, then run this in the workspace folder:",
      "  lando db:seed --from-path ../../shop",
    ]);
    expect(plain).not.toContain("Limits");
    expect(plain).not.toContain("Trust");
    const terminal = stripAnsi(formatRailDocument(buildWorkspaceMutationDocument(view), { columns: 60 }));
    expect(terminal).toMatch(/^│ Database +: empty$/mu);
    expect(terminal).toMatch(/^│ lando db:seed --from-path \.\.\/\.\.\/shop$/mu);
  });

  const reserved = { cpus: 1, memoryBytes: 512 * 1024 ** 2 };
  const unsupported = {
    ...reserved,
    limits: reserved,
    enforcement: "advisory",
    enforcementReason: "provider-unsupported",
  } as const;
  test.each([
    [{ ...reserved, limits: reserved, enforcement: "per-container" }, "1 CPU and 512 MiB for each container"],
    [{ ...reserved, limits: { cpus: 1 }, enforcement: "per-container" }, "1 CPU for each container"],
    [{ ...reserved, enforcement: "per-container" }, "1 CPU and 512 MiB for each container"],
    [
      { ...reserved, limits: { memoryBytes: reserved.memoryBytes }, enforcement: "per-container" },
      "512 MiB of memory for each container",
    ],
    [
      { ...reserved, limits: reserved, enforcement: "pending" },
      "1 CPU and 512 MiB for each container, once the app starts",
    ],
    [
      { ...unsupported, provider: "lando" },
      "Not applied. The lando provider can't limit this app's containers.",
    ],
    [{ ...reserved, enforcement: "advisory", enforcementReason: "not-applied" }, undefined],
  ] as const)("create and status say what the claim %j limits", (claim, limits) => {
    const value = receipt({ claim });
    const expected = [
      ...(limits === undefined ? [] : [`  Limits    ${limits}`]),
      "  Reserved  1 CPU and 512 MiB of the workspace budget",
    ];
    const rows = (text: string) => text.split("\n").filter((line) => /^ {2}(?:Limits|Reserved) /u.test(line));
    expect(rows(renderPlainWorkspaceMutationResult({ receipt: value }))).toEqual(expected);
    expect(
      rows(
        renderPlainWorkspaceStatusResult({
          workspaceId: value.workspaceId,
          workspace: value.workspace,
          next: [],
        }),
      ),
    ).toEqual(expected);
  });

  test("prints one seed command per database that can be copied, and names it when there are several", () => {
    const view = {
      receipt: receipt(),
      details: details({
        databases: [
          { service: "database", copies: true },
          { service: "reports", copies: false },
          { service: "archive", copies: true },
        ],
      }),
      projectRoot: "/home/me/code/shop",
    };
    const expected = [
      "lando db:seed --from-path ../../shop --service database",
      "lando db:seed --from-path ../../shop --service archive",
    ];
    expect(
      renderPlainWorkspaceMutationResult(view)
        .split("\n")
        .filter((line) => line.includes("lando db:seed")),
    ).toEqual(expected.map((command) => `  ${command}`));
    expect(
      stripAnsi(formatRailDocument(buildWorkspaceMutationDocument(view), { columns: 80 }))
        .split("\n")
        .filter((line) => line.includes("lando db:seed")),
    ).toEqual(expected.map((command) => `│ ${command}`));
  });

  test("start displays its route without suggesting a database copy", () => {
    const view = {
      receipt: { ...receipt(), method: "start" as const, completed: ["activate" as const] },
      details: details(),
      projectRoot: "/home/me/code/shop",
    };
    const plain = renderPlainWorkspaceMutationResult(view);
    const boxed = stripAnsi(formatRailDocument(buildWorkspaceMutationDocument(view), { columns: 80 }));
    for (const output of [plain, boxed]) {
      expect(output).toContain("https://shop--fix-cart-3f2a9c1e.lndo.site");
      expect(output).not.toContain("db:seed");
    }
  });

  test("stop only reports the released claim on a settled stop with no claim", () => {
    const running = receipt();
    const { claim, routes: _routes, ...kept } = running.workspace;
    const receiptBase = { ...running, method: "stop" as const, completed: ["stop" as const] };
    const stopped = { ...receiptBase, workspace: { ...kept, state: "stopped" as const } };
    const unconfirmed = {
      ...stopped,
      delivery: "unfinished" as const,
      workspace: { ...kept, state: "partial" as const, claim },
    };
    expect(renderPlainWorkspaceMutationResult({ receipt: stopped })).toContain("CPUs or memory");
    expect(renderPlainWorkspaceMutationResult({ receipt: unconfirmed })).not.toContain("CPUs or memory");
  });

  test("a receipt without a workspace does not claim it is running", () => {
    const { workspace: _workspace, ...bareReceipt } = receipt();
    const pending = renderPlainWorkspaceMutationResult({ receipt: { ...bareReceipt, delivery: "unknown" } });
    expect(pending).toContain("is pending.");
  });

  test("workspace create errors show the folder for approval and the partial actions without app:trust", () => {
    const folder = "/home/me/code/shop.workspaces/fix-cart-3f2a9c1e";
    const redactor = createStandaloneRedactor("secrets", { hostEnv: {} });
    const stopped = receipt({ state: "stopped", reason: "approval-required", directory: folder });
    const { claim: _claim, ...unapproved } = stopped.workspace;
    const approvalFailure = {
      error: { _tag: "HostApprovalRequiredError" },
      additionalErrors: [],
      workspaceReceipt: { ...stopped, workspace: unapproved },
    };
    const approval = formatWorkspaceMutationError(
      "The workspace needs approval.\n  ↳ Run `lando workspace:start fix-cart` in a terminal.\ncode: HostApprovalRequiredError",
      approvalFailure,
      redactor,
      "plain",
    );
    expect(approval).toBe(
      `The workspace needs approval.\nWorkspace fix-cart is stopped (approval-required).\n  Folder    ${folder}\n  ↳ Run \`lando workspace:start fix-cart\` in a terminal.\ncode: HostApprovalRequiredError`,
    );
    expect(approval).not.toContain("app:trust");

    const next = [
      {
        kind: "supersede" as const,
        id: "apps:workspace:start" as const,
        args: { workspace: "ws_1" },
        flags: {},
        on: "client" as const,
        reason: "finish-partial",
      },
      {
        kind: "supersede" as const,
        id: "apps:workspace:stop" as const,
        args: { workspace: "ws_1" },
        flags: {},
        on: "client" as const,
        reason: "release-held-claim",
      },
      {
        kind: "inspect" as const,
        id: "apps:workspace:status" as const,
        args: { workspace: "ws_1" },
        flags: {},
        on: "client" as const,
        reason: "learn-outcome",
      },
      {
        kind: "resume" as const,
        id: "apps:workspace:create" as const,
        args: {},
        flags: { request: "req_1" },
        on: "client" as const,
        reason: "resume-same-machine",
      },
    ];
    const partialReceipt = {
      ...receipt({ state: "partial", directory: folder }),
      delivery: "unfinished" as const,
      next,
    };
    const partial = formatWorkspaceMutationError(
      'Service "appserver" did not become ready.\n  ↳ Inspect the logs.\ncode: ServiceNotReadyError',
      {
        error: { _tag: "ServiceNotReadyError", reason: "healthcheck-failed" },
        additionalErrors: [],
        workspaceReceipt: partialReceipt,
      },
      redactor,
      "plain",
    );
    expect(partial.split("\n")).toEqual([
      'Service "appserver" did not become ready.',
      "Workspace fix-cart is partial.",
      "It still holds its CPUs and memory.",
      `  Folder    ${folder}`,
      "Finish it:   lando workspace:start fix-cart",
      "Release it:  lando workspace:stop fix-cart",
      "Inspect:     lando workspace:status fix-cart",
      "  ↳ Inspect the logs.",
      "code: ServiceNotReadyError",
    ]);
    expect(partial).not.toContain("--request");
    const unknown = formatWorkspaceMutationError(
      "The target could not prove whether the interrupted step completed.\n  ↳ Run `lando workspace:start fix-cart` to finish the partial workspace. Do not run this request on another machine.",
      {
        error: { _tag: "WorkspaceUncertainError", reason: "outcome-unknown" },
        additionalErrors: [],
        workspaceReceipt: partialReceipt,
      },
      redactor,
      "plain",
    );
    expect(unknown).toContain("lando workspace:start fix-cart");
    expect(unknown).not.toContain("Finish it:");
    expect(unknown).toContain("Release it:  lando workspace:stop fix-cart");
    expect(unknown).toContain("Inspect:     lando workspace:status fix-cart");
    expect(unknown).toContain(`  Folder    ${folder}`);

    const { workspace: _workspace, ...unanswered } = { ...partialReceipt, next: next.slice(2) };
    const lost = formatWorkspaceMutationError(
      "The connection ended before an answer.\n  ↳ Run workspace:status before you choose the next action.",
      { error: {}, additionalErrors: [], workspaceReceipt: unanswered },
      redactor,
      "plain",
    );
    expect(lost.split("\n")).toEqual([
      "The connection ended before an answer.",
      "Inspect:     lando workspace:status ws_1",
      "Resume:      lando workspace:create --request req_1",
      "  ↳ Run workspace:status before you choose the next action.",
    ]);
  });

  test("presents receipt warnings in both human modes even when no workspace was recorded", () => {
    const { workspace: _workspace, ...bare } = receipt();
    const warned = { ...bare, warnings: ["overcommitted", "reconcile-failed", "transient-sweep-failed"] };
    const view = { receipt: warned };
    const failure = { error: {}, additionalErrors: [], workspaceReceipt: warned };
    const redactor = createStandaloneRedactor("secrets", { hostEnv: {} });
    for (const text of [
      renderPlainWorkspaceMutationResult(view),
      formatPlainUiDocument(buildWorkspaceMutationDocument(view)),
      formatWorkspaceMutationError("The request was refused.", failure, redactor, "plain"),
      formatWorkspaceMutationError("The request was refused.", failure, redactor, "lando"),
    ]) {
      expect(text).toContain("claims exceed the host budget");
      expect(text).toContain("could not verify all workspace states");
      expect(text).toContain("could not clean up leftover temporary workspace files");
      expect(text).not.toContain("transient-sweep-failed");
    }
  });

  test("a failed stop shows the original router advice and one fresh retry", () => {
    const redactor = createStandaloneRedactor("secrets", { hostEnv: {} });
    const error = new ProxyError({
      proxyId: "traefik",
      message: "The router did not acknowledge withdrawal.",
      remediation: "Restore router access.",
    });
    const running = receipt({ state: "partial" });
    const failure = {
      error,
      additionalErrors: [],
      workspaceReceipt: {
        ...running,
        method: "stop",
        delivery: "unfinished",
        completed: [],
        next: [
          {
            kind: "resume",
            id: "apps:workspace:stop",
            args: {},
            flags: { request: running.requestId },
            on: "client",
            reason: "resume-same-machine",
          },
        ],
      } satisfies WorkspaceReceipt,
    };
    const message = formatBugReport({
      ...failure,
      context: { commandId: "apps:workspace:stop" },
      redactor,
      rendererMode: "plain",
    });
    const plain = formatWorkspaceMutationError(message, failure, redactor, "plain");
    expect(plain).toContain(error.remediation);
    expect(plain).toContain("code: ProxyError");
    expect(plain.match(/lando workspace:stop/gu)).toHaveLength(1);
    expect(plain).toContain("Retry:       lando workspace:stop fix-cart");
  });

  test("an app-independent app-tier command does not review an unapproved .lando.ts in the current folder", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-dispatch-")));
    try {
      await writeFile(join(root, ".lando.ts"), 'export default { name: "unapproved" };\n');
      const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
      const child = Bun.spawn([process.execPath, cli, "workspace:create", "demo", "--format", "json"], {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: process.env.PATH ?? "",
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(status, stdout + stderr).toBe(1);
      const envelope = JSON.parse(stdout) as {
        readonly ok: boolean;
        readonly error: { readonly _tag: string; readonly reason?: string };
      };
      expect(envelope.ok).toBe(false);
      expect(envelope.error).toMatchObject({
        _tag: "WorkspaceSourceError",
        reason: "not-a-repository",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("workspace:fetch rendering", () => {
  const ref = "refs/lando/workspaces/fix-cart-3f2a9c1e";
  const directory = "/home/me/code/shop.workspaces/fix-cart-3f2a9c1e";
  const tip = (name: string, digit: string) => {
    const commit = digit.repeat(40);
    return { name, commit, ref: `${ref}.${commit}` };
  };
  const view = (result: Partial<WorkspaceFetch> = {}, details: Partial<WorkspaceFetchDetails> = {}) => ({
    result: {
      workspaceId: "ws_1",
      projectRoot: "/home/me/code/shop",
      baseCommit: "9b1c0f2".padEnd(40, "0"),
      headCommit: "a41c9d2".padEnd(40, "0"),
      commits: 3,
      ref,
      kept: [],
      failed: [],
      left: 0,
      ...result,
    },
    details: { name: "fix-cart", directory, takenNames: ["main"], branch: "absent" as const, ...details },
    inProject: true,
  });
  const previousCommit = "a41c9d2".padEnd(40, "0");
  const plain = (...args: Parameters<typeof view>) =>
    renderPlainWorkspaceFetchResult(view(...args)).split("\n");

  test("names the ref, how to continue, and a command for each other branch, tag and stash", () => {
    const kept = [
      tip("refs/heads/spike-b", "1"),
      tip("refs/tags/v2", "2"),
      tip("stash@{0}", "3"),
      tip("refs/notes/commits", "4"),
    ] as const;
    expect(plain({ kept, left: 136 })).toEqual([
      "Fetched workspace fix-cart: 3 new commits.",
      `  Ref   ${ref}  (a41c9d2)`,
      "  From  9b1c0f2",
      "Continue here:",
      `  git switch -c fix-cart ${ref}`,
      "Also kept, because no branch or tag of this project has them:",
      `  branch spike-b  git switch -c spike-b ${kept[0].ref}`,
      `  tag v2          git tag v2 ${kept[1].ref}`,
      `  stash@{0}       git stash apply ${kept[2].ref}`,
      `  refs/notes/commits  ${kept[3].ref}`,
      "Not yet fetched: 136 more branches, tags or stashes. Run lando workspace:fetch fix-cart again.",
    ]);
    const boxed = stripAnsi(formatRailDocument(buildWorkspaceFetchDocument(view({ kept })), { columns: 60 }));
    expect(boxed.split("\n")).toContain(`│ stash@{0}       git stash apply ${kept[2].ref}`);
  });

  test.each([
    ["shell syntax", "refs/heads/a;$(touch${IFS}x)", []],
    ["an option", "refs/heads/-f", []],
    ["a name the project has", "refs/heads/spike", ["spike"]],
    ["a name that differs only in case", "refs/heads/spike", ["Spike"]],
    ["a folder of an existing branch", "refs/tags/spike", ["spike/one"]],
    ["a name below an existing branch", "refs/heads/spike/two", ["spike"]],
    ["the name of the branch to continue on", "refs/heads/fix-cart", []],
  ])("prints no command for %s", (_, name, takenNames) => {
    const kept = tip(name, "1");
    const line = plain({ kept: [kept] }, { takenNames }).at(-1);
    expect(line).toEndWith(`  ${kept.ref}`);
    expect(line).not.toContain("git ");
  });

  test("names each commit that did not come and says why, after the ones that did", () => {
    const failed = [
      { name: "refs/heads/old", commit: "5".repeat(40), reason: "Git rejected it." },
      { name: "stash@{1}", commit: "6".repeat(40), reason: "Not\u001b[2J present." },
    ];
    const lines = plain({ commits: 0, kept: [tip("refs/notes/commits", "4")], failed, left: 2 });
    expect(lines[0]).toBe("Fetched workspace fix-cart: no new commits on its current branch.");
    expect(lines.slice(-4)).toEqual([
      "Not fetched:",
      "  branch old  Git rejected it.",
      expect.stringMatching(/^ {2}stash@\{1\} {3}Not.+ present\.$/u),
      "Not yet fetched: 2 more branches, tags or stashes. Run lando workspace:fetch fix-cart again.",
    ]);
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(plain({ commits: 0, previousCommit, failed })).toEqual([
      `Fetched workspace fix-cart: nothing new. ${ref} is at a41c9d2.`,
      ...lines.slice(-4, -1),
    ]);
    const boxed = stripAnsi(
      formatRailDocument(buildWorkspaceFetchDocument(view({ failed })), { columns: 60 }),
    );
    expect(boxed.split("\n")).toContain("│ branch old : Git rejected it.");
  });

  test("escapes control characters in a name", () => {
    expect(plain({ kept: [tip("refs/heads/a\u001b[2Jb", "1")] }).join("\n")).not.toContain("\u001b");
  });

  test("offers no branch to continue on when the project's branch has the commit", () => {
    expect(plain({}, { takenNames: ["fix-cart"], branch: "current" })).toEqual([
      "Fetched workspace fix-cart: 3 new commits.",
      `  Ref   ${ref}  (a41c9d2)`,
      "  From  9b1c0f2",
    ]);
  });

  test("offers a merge when the project's branch lacks the commit, and shows where the ref was", () => {
    expect(
      plain({ previousCommit: "edec846".padEnd(40, "0") }, { takenNames: ["fix-cart"], branch: "behind" }),
    ).toEqual([
      "Fetched workspace fix-cart: 3 new commits.",
      `  Ref   ${ref}  (a41c9d2, was edec846)`,
      "  From  9b1c0f2",
      "Continue on your branch fix-cart. Merge only after the switch worked:",
      "  git switch fix-cart",
      `  git merge ${ref}`,
    ]);
  });

  test("shows a ref that moved back", () => {
    expect(plain({ commits: 0, previousCommit: "edec846".padEnd(40, "0") }).slice(0, 2)).toEqual([
      "Fetched workspace fix-cart: no new commits.",
      `  Ref   ${ref}  (a41c9d2, was edec846)`,
    ]);
  });

  test("names the project's folder in every command when run somewhere else", () => {
    const kept = [
      tip("refs/heads/b", "1"),
      tip("refs/tags/v2", "2"),
      tip("refs/stash", "3"),
      ...Array.from({ length: 9 }, () => tip("refs/notes/commits", "4")),
    ];
    const commands = (branch: "absent" | "behind") =>
      renderPlainWorkspaceFetchResult({ ...view({ kept }, { branch }), inProject: false }).match(
        /\bgit (?:-C \S+ )?\S+/gu,
      );
    const git = "git -C /home/me/code/shop";
    const others = ["switch", "tag", "stash", "for-each-ref"].map((command) => `${git} ${command}`);
    expect(commands("absent")).toEqual([`${git} switch`, ...others]);
    expect(commands("behind")).toEqual([`${git} switch`, `${git} merge`, ...others]);
  });

  test("says in one line that nothing is new, and what a stopped workspace still holds", () => {
    expect(plain({ commits: 0, previousCommit }, { uncommitted: { changed: 2, untracked: 1 } })).toEqual([
      `Fetched workspace fix-cart: nothing new. ${ref} is at a41c9d2.`,
      `Not fetched, because they are not commits: 2 changed files, 1 untracked file. They stay in ${directory}.`,
    ]);
    expect(plain({ commits: 0, previousCommit }, { uncommitted: { changed: 0, untracked: 0 } })).toHaveLength(
      1,
    );
  });

  test("prints ten other commits and one command that lists them all", () => {
    const kept = Array.from({ length: 64 }, (_, at) => tip(`refs/heads/b${at}`, "1"));
    const lines = plain({ kept });
    expect(lines.filter((line) => line.startsWith("  branch"))).toHaveLength(10);
    const quote = process.platform === "win32" ? '"' : "'";
    expect(lines.at(-1)).toBe(`  and 54 more: git for-each-ref ${quote}${ref}*${quote}`);
  });
});

describe("workspace:remove rendering", () => {
  const ref = "refs/lando/workspaces/fix-cart-3f2a9c1e";
  const folder = "/home/me/code/shop.workspaces/fix-cart-3f2a9c1e";
  const plain = (
    result: Partial<WorkspaceRemoveResult> = {},
    details: Partial<RemovedWorkspaceDetails> = {},
    inProject = true,
  ) =>
    renderPlainWorkspaceRemoveResult({
      result: { workspaceId: "ws_1", kept: [], removed: [folder], ...result },
      details: { name: "fix-cart", folder, folderState: "created", ...details },
      projectRoot: "/home/me/code/shop",
      inProject,
    }).split("\n");
  const home = { refCommit: "a41c9d2".padEnd(40, "0"), takenNames: ["main"], branch: "absent" as const };

  test("says where the commits are and how to continue on them", () => {
    const stash = { name: "stash@{0}", commit: "3".repeat(40), ref: `${ref}.${"3".repeat(40)}` };
    expect(plain({ ref, kept: [stash] }, home, false)).toEqual([
      "Removed workspace fix-cart.",
      `  Kept  ${ref}  (a41c9d2)`,
      "Continue here:",
      `  git -C /home/me/code/shop switch -c fix-cart ${ref}`,
      "Also kept, because no branch or tag of this project has them:",
      `  stash@{0}  git -C /home/me/code/shop stash apply ${stash.ref}`,
    ]);
    expect(plain({ kept: Array(12).fill(stash) }).at(-1)).toBe(`  and 2 more: git for-each-ref '${ref}*'`);
  });

  test("says so when there was nothing to bring, or nothing to delete", () => {
    expect(plain()).toEqual(["Removed workspace fix-cart. This project already had its commits."]);
    expect(plain({ removed: [] }, { folderState: "absent" })).toEqual([
      "Removed the record of workspace fix-cart. It had no folder and no app data.",
    ]);
    expect(plain({ removed: [] }, { folderState: "absent", volumesUnlisted: true })).toEqual([
      "Removed the record of workspace fix-cart. It had no folder.",
    ]);
    expect(plain({ removed: ["volume shop_database"] }, { folderState: "absent" })).toEqual([
      "Removed workspace fix-cart.",
    ]);
  });

  test("names the snapshots that stay, and the command only when it works", () => {
    const snapshots = { snapshots: 3, checkpoints: 1 } as const;
    expect(plain({ ref, snapshots }, home).at(-1)).toBe(
      `Kept 3 snapshots and 1 checkpoint of this workspace. Delete them: lando destroy --root ${folder} --purge`,
    );
    expect(plain({ snapshots }, { folderState: "foreign" }).at(-1)).toBe(
      "Kept 3 snapshots and 1 checkpoint of this workspace.",
    );
    expect(plain({ snapshots: { snapshots: "unknown", checkpoints: 0 } }).at(-1)).toStartWith(
      "Lando could not count the snapshots",
    );
  });
});

describe("workspace:budget, --dry-run, and CLI recovery", () => {
  const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
  const runCli = async (cwd: string, dataRoot: string, args: readonly string[]) => {
    const child = Bun.spawn([process.execPath, cli, ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: process.env.PATH ?? "",
        LANDO_USER_DATA_ROOT: dataRoot,
        LANDO_USER_CACHE_ROOT: join(dataRoot, "..", "cache"),
        LANDO_USER_CONF_ROOT: join(dataRoot, "..", "conf"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(dataRoot, "..", "plugins"),
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  };

  const runGit = (cwd: string, ...args: readonly string[]) => {
    const run = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Lando Test",
        GIT_AUTHOR_EMAIL: "test@lando.dev",
        GIT_COMMITTER_NAME: "Lando Test",
        GIT_COMMITTER_EMAIL: "test@lando.dev",
      },
    });
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0);
    return new TextDecoder().decode(run.stdout).trim();
  };

  test("workspace:budget validates flags including --reset and renders default, unknown, expired, and overcommitted states", async () => {
    expect(await Effect.runPromise(workspaceBudgetOptionsFromInput({ flags: {} }))).toEqual({});
    expect(await Effect.runPromise(workspaceBudgetOptionsFromInput({ flags: { reset: true } }))).toEqual({
      reset: true,
    });
    expect(
      await Effect.runPromise(workspaceBudgetOptionsFromInput({ flags: { cpus: "2.5", memory: "4GiB" } })),
    ).toEqual({ cpus: 2.5, memoryBytes: 4 * 1024 ** 3 });
    expect(
      await Effect.runPromise(
        Effect.flip(workspaceBudgetOptionsFromInput({ flags: { reset: true, cpus: "2" } })),
      ),
    ).toMatchObject({ target: "apps:workspace:budget", field: "cpus", reason: "conflict" });
    expect(
      await Effect.runPromise(
        Effect.flip(workspaceBudgetOptionsFromInput({ flags: { reset: true, memory: "1GiB" } })),
      ),
    ).toMatchObject({ target: "apps:workspace:budget", field: "memory", reason: "conflict" });
    expect(
      await Effect.runPromise(Effect.flip(workspaceBudgetOptionsFromInput({ flags: { cpus: "0" } }))),
    ).toMatchObject({ target: "apps:workspace:budget", field: "cpus", reason: "invalid" });
    expect(
      await Effect.runPromise(Effect.flip(workspaceBudgetOptionsFromInput({ flags: { memory: "128MiB" } }))),
    ).toMatchObject({ target: "apps:workspace:budget", field: "memory", reason: "invalid" });

    const unknown: WorkspaceBudgetResult = {
      source: "unknown",
      claimed: { cpus: 0, memoryBytes: 0 },
      overcommitted: false,
      headroom: { detectedCpus: 4 },
    };
    const unknownText = renderPlainWorkspaceBudgetResult(unknown);
    expect(unknownText).toContain("Budget     unknown");
    expect(unknownText).toContain("lando workspace:budget --cpus <n> --memory <size>");

    const overcommitted: WorkspaceBudgetResult = {
      source: "configured",
      budget: { cpus: 1, memoryBytes: 512 * 1024 ** 2 },
      claimed: { cpus: 2, memoryBytes: 1024 ** 3 },
      expiredClaimed: { cpus: 1, memoryBytes: 512 * 1024 ** 2 },
      overcommitted: true,
      headroom: {
        detectedCpus: 8,
        detectedMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
        effectiveAvailableMemoryBytes: 6 * 1024 ** 3,
        loadAverage1m: 0.5,
      },
    };
    const overText = renderPlainWorkspaceBudgetResult(overcommitted);
    expect(overText).toContain("Reserved   2 CPUs, 1 GiB");
    expect(overText).toContain("Expired    1 CPU, 512 MiB (reclaimable on next create/start)");
    expect(overText).toContain("Status     overcommitted");
    expect(overText).toContain("reclaimed on the next create or start");
    expect(overText).toContain("Effective  6 GiB");
    expect(overText).toContain("Load (1m)  0.50");
    expect(
      stripAnsi(formatRailDocument(buildWorkspaceBudgetDocument(overcommitted), { columns: 80 })),
    ).toContain("Host headroom");
  });

  test("workspace:budget runs outside any Git repo without writing target.json, persists updates, and resets to default", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-budget-cli-")));
    const dataRoot = join(root, "data");
    try {
      const shown = await runCli(root, dataRoot, ["workspace:budget", "--format", "json"]);
      expect(shown.exitCode, shown.stdout + shown.stderr).toBe(0);
      const shownEnvelope = JSON.parse(shown.stdout) as {
        readonly ok: boolean;
        readonly result: WorkspaceBudgetResult;
      };
      expect(shownEnvelope.ok).toBe(true);
      expect(shownEnvelope.result.source).toBe("default");
      await expect(access(join(dataRoot, "workspaces", "target.json"))).rejects.toThrow();

      const updated = await runCli(root, dataRoot, [
        "workspace:budget",
        "--cpus",
        "2",
        "--memory",
        "4GiB",
        "--format",
        "json",
      ]);
      expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
      expect(JSON.parse(updated.stdout)).toMatchObject({
        ok: true,
        result: {
          source: "configured",
          budget: { cpus: 2, memoryBytes: 4 * 1024 ** 3 },
        },
      });

      const reset = await runCli(root, dataRoot, ["workspace:budget", "--reset", "--format", "json"]);
      expect(reset.exitCode, reset.stdout + reset.stderr).toBe(0);
      expect(JSON.parse(reset.stdout)).toMatchObject({
        ok: true,
        result: {
          source: "default",
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("workspace:create --dry-run writes nothing to userDataRoot, skips .lando.ts, and refuses --trust-project", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-dryrun-cli-")));
    const repo = join(root, "shop");
    const dataRoot = join(root, "data");
    try {
      await mkdir(repo, { recursive: true });
      runGit(repo, "init", "-q", "--initial-branch=main");
      await writeFile(join(repo, ".lando.ts"), "throw new Error('dry-run evaluated .lando.ts');\n");
      runGit(repo, "add", ".lando.ts");
      runGit(repo, "commit", "-qm", "init");

      const preview = await runCli(repo, dataRoot, [
        "workspace:create",
        "demo",
        "--cpus",
        "0.25",
        "--memory",
        "256MiB",
        "--dry-run",
        "--format",
        "json",
      ]);
      expect(preview.exitCode, preview.stdout + preview.stderr).toBe(0);
      expect(JSON.parse(preview.stdout)).toMatchObject({
        ok: true,
        result: {
          mode: "local",
          chosen: "local",
          candidates: [
            {
              machine: "local",
              verdict: "fits",
              requested: {
                cpus: 0.25,
                memoryBytes: 256 * 1024 ** 2,
                limits: { cpus: 0.25, memoryBytes: 256 * 1024 ** 2 },
                enforcement: "pending",
              },
            },
          ],
        },
      });
      // Nothing under LANDO_USER_DATA_ROOT was created (not target.json, client.json, staging, or locks).
      await expect(access(dataRoot)).rejects.toThrow();

      const conflict = await runCli(repo, dataRoot, [
        "workspace:create",
        "demo",
        "--dry-run",
        "--trust-project",
        "--format",
        "json",
      ]);
      expect(conflict.exitCode, conflict.stdout + conflict.stderr).toBe(2);
      expect(JSON.parse(conflict.stdout)).toMatchObject({
        ok: false,
        error: { _tag: "CommandInputValidationError", field: "trust-project" },
      });
      await expect(access(dataRoot)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("CLI recovery preserves pendingRequests order, inspects older removal via --request, rejects foreign request, and runs destroy once", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-recovery-cli-")));
    const repo = join(root, "shop");
    const dataRoot = join(root, "data");
    const stagingDir = join(root, "staging");
    try {
      await mkdir(repo, { recursive: true });
      await mkdir(stagingDir, { recursive: true });
      runGit(repo, "init", "-q", "--initial-branch=main");
      await writeFile(
        join(repo, ".lando.yml"),
        "name: shop\nrouter:\n  enabled: false\nservices:\n  web:\n    type: nginx\n",
      );
      runGit(repo, "add", ".lando.yml");
      runGit(repo, "commit", "-qm", "init");
      const headCommit = runGit(repo, "rev-parse", "HEAD");

      const paths = makeLandoPaths({
        userDataRoot: dataRoot,
        userCacheRoot: join(dataRoot, "..", "cache"),
        userConfRoot: join(dataRoot, "..", "conf"),
        systemPluginRoot: join(dataRoot, "..", "plugins"),
      });
      const storeLayer = Layer.mergeAll(
        layerAt(paths.roots),
        Layer.succeed(PathsService, paths),
        PrivateFileAccessService.layer,
        BunProcessRunner.layer,
      );

      // Seed two workspaces, stop ws-one, lose a remove reply after destroy, lose a newer stop's stale refusal,
      // and leave a pending stop on ws-two.
      let destroyRuns = 0;
      const { wsOneId, wsOneFolder, removeRequestId, stopRequestId, foreignRequestId } =
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const gitHost = yield* makeInertGitHost({
                runner: yield* ProcessRunner,
                environment: {
                  PATH: process.env.PATH ?? "",
                  HOME: process.env.HOME ?? root,
                  XDG_CONFIG_HOME: join(root, "xdg"),
                },
                stagingDirectory: stagingDir,
                privateFileAccess: yield* PrivateFileAccessService,
              });
              const client = yield* workspaceClient(repo);
              const repoPin = yield* pinGitWorktree(gitHost, repo);
              const folders = new Map<string, string>();
              const git: WorkspaceGitCapability = {
                repository: () => Effect.succeed(repoPin),
                probeSource: () => Effect.succeed({ objects: "present" } as const),
                quarantine: () => Effect.die("unused"),
                head: () => Effect.succeed(headCommit),
              };
              const running = new Set<string>();
              const lifecycle: WorkspaceLifecycleCapability = {
                perform: (command) => {
                  if (command.entry.step === "checkout") {
                    const folder = join(
                      `${repo}.workspaces`,
                      `${command.workspace.name}-${command.workspace.id.replace(/^ws_/u, "").slice(0, 8)}`,
                    );
                    folders.set(command.workspace.id, folder);
                    return Effect.promise(() => mkdir(`${repo}.workspaces`, { recursive: true })).pipe(
                      Effect.andThen(
                        createWorkspaceRepository({
                          host: gitHost,
                          source: repoPin,
                          path: folder,
                          token: command.workspace.id,
                          branch: command.workspace.name,
                          commit: headCommit,
                        }),
                      ),
                      Effect.map((checkout) => ({ step: "checkout", checkout }) as const),
                    );
                  }
                  if (command.entry.step === "activate") {
                    running.add(command.workspace.id);
                    return Effect.succeed({
                      step: "activate",
                      activation: {
                        limits: { provider: "test", applied: false },
                        trust: "none-required",
                        services: ["web"],
                      },
                    } as const);
                  }
                  if (command.entry.step === "stop") {
                    running.delete(command.workspace.id);
                    return Effect.succeed({ step: "stop" } as const);
                  }
                  if (command.entry.step === "destroy") {
                    destroyRuns += 1;
                    return Effect.succeed({ step: "destroy" } as const);
                  }
                  if (command.entry.step === "prune") {
                    return Effect.fail(
                      new WorkspaceRemoveRefusedError({
                        reason: "changed",
                        message: "The checkout changed after destroy.",
                        remediation: "Check status.",
                      }),
                    );
                  }
                  return Effect.die(`unexpected step ${command.entry.step}`);
                },
                evidence: (command) =>
                  command.entry.step === "destroy"
                    ? Effect.succeed({ outcome: "complete", completed: { step: "destroy" } } as const)
                    : Effect.succeed({ outcome: "not-applied" } as const),
                resolveMaintenanceStop: () => Effect.succeed({ outcome: "unknown" } as const),
                authorizeStart: () => Effect.succeed({ trust: "none-required" } as const),
                observe: (ws) =>
                  Effect.succeed(
                    running.has(ws.id)
                      ? ({ runtime: "running" } as const)
                      : ({ runtime: "stopped", drained: true } as const),
                  ),
                guardRemoval: () => Effect.succeed({ _tag: "Inspected", inspectionDigest: "ok" } as const),
                authorizeUse: () => Effect.die("unused"),
              };
              const target = yield* makeWorkspaceTarget({
                git,
                lifecycle,
                sampleHeadroom: Effect.succeed({
                  detectedCpus: 8,
                  detectedMemoryBytes: 16 * 1024 ** 3,
                  availableMemoryBytes: 8 * 1024 ** 3,
                }),
              });
              const origin = { origin: "native", surface: "cli", repositoryRoot: repo } as const;
              const dispatch = (
                intent: WorkspaceIntent,
                _binding: unknown,
                meta: { readonly resume: boolean },
              ) => target.mutate({ origin, intent, digest: intentDigest(intent), resume: meta.resume });

              const createdOne = yield* client.mutate(
                {
                  method: "create",
                  name: "one",
                  commit: headCommit,
                  noTransfer: true,
                  maxTransferBytes: 32 * 1024 ** 2,
                  cpus: 0.125,
                  memoryBytes: 256 * 1024 ** 2,
                },
                dispatch,
              );
              const createdTwo = yield* client.mutate(
                {
                  method: "create",
                  name: "two",
                  commit: headCommit,
                  noTransfer: true,
                  maxTransferBytes: 32 * 1024 ** 2,
                  cpus: 0.125,
                  memoryBytes: 256 * 1024 ** 2,
                },
                dispatch,
              );
              yield* client.mutate({ method: "stop", workspace: createdOne.workspaceId }, dispatch);

              const lost = () =>
                Effect.fail(
                  new WorkspaceUncertainError({
                    reason: "response-lost",
                    message: "The reply was lost.",
                    remediation: "Check status.",
                  }),
                );

              const lostRemove = yield* Effect.flip(
                client.mutate({ method: "remove", workspace: createdOne.workspaceId }, (intent, b, meta) =>
                  dispatch(intent, b, meta).pipe(
                    Effect.catchTag("WorkspaceRemoveRefusedError", () => lost()),
                  ),
                ),
              );
              const lostStop = yield* Effect.flip(
                client.mutate({ method: "stop", workspace: createdOne.workspaceId }, (intent, b, meta) =>
                  dispatch(intent, b, meta).pipe(Effect.catchTag("WorkspaceRequestError", () => lost())),
                ),
              );
              const lostForeign = yield* Effect.flip(
                client.mutate({ method: "stop", workspace: createdTwo.workspaceId }, () => lost()),
              );
              const wsOneFolder = folders.get(createdOne.workspaceId);
              if (
                wsOneFolder === undefined ||
                !(lostRemove instanceof WorkspaceUncertainError) ||
                lostRemove.context === undefined ||
                !(lostStop instanceof WorkspaceUncertainError) ||
                lostStop.context === undefined ||
                !(lostForeign instanceof WorkspaceUncertainError) ||
                lostForeign.context === undefined
              )
                throw new Error("Expected lost responses.");
              return {
                wsOneId: createdOne.workspaceId,
                wsOneFolder,
                removeRequestId: lostRemove.context.receipt.requestId,
                stopRequestId: lostStop.context.receipt.requestId,
                foreignRequestId: lostForeign.context.receipt.requestId,
              };
            }),
          ).pipe(Effect.provide(storeLayer)),
        );
      expect(destroyRuns).toBe(1);

      // 1. CLI list preserves pendingRequests in original reservation order.
      const listed = await runCli(repo, dataRoot, ["workspace:list", "--format", "json"]);
      expect(listed.exitCode, listed.stdout + listed.stderr).toBe(0);
      const rows = (
        JSON.parse(listed.stdout) as {
          readonly result: {
            readonly workspaces: readonly {
              readonly name: string;
              readonly pendingRequests: readonly { readonly requestId: string; readonly method: string }[];
            }[];
          };
        }
      ).result.workspaces;
      expect(rows.find((r) => r.name === "one")?.pendingRequests).toEqual([
        { requestId: removeRequestId, method: "remove" },
        { requestId: stopRequestId, method: "stop" },
      ]);

      // 2. CLI status rejects a request ID belonging to another workspace as unknown-request.
      const foreignStatus = await runCli(repo, dataRoot, [
        "workspace:status",
        "one",
        "--request",
        foreignRequestId,
        "--format",
        "json",
      ]);
      expect(foreignStatus.exitCode, foreignStatus.stdout + foreignStatus.stderr).toBe(1);
      expect(JSON.parse(foreignStatus.stdout)).toMatchObject({
        ok: false,
        error: { _tag: "WorkspaceRequestError", reason: "unknown-request" },
      });

      // 3. CLI status --request inspects the older removal by its listed ID and offers resume.
      const olderStatus = await runCli(repo, dataRoot, [
        "workspace:status",
        "one",
        "--request",
        removeRequestId,
        "--format",
        "json",
      ]);
      expect(olderStatus.exitCode, olderStatus.stdout + olderStatus.stderr).toBe(0);
      const inspected = (JSON.parse(olderStatus.stdout) as { readonly result: WorkspaceStatus }).result;
      expect(inspected).toMatchObject({
        pending: {
          requestId: removeRequestId,
          method: "remove",
          delivery: "unfinished",
          completed: ["destroy"],
        },
      });
      const resumeAction = inspected.next.find((action) => action.kind === "resume");
      expect(resumeAction).toMatchObject({
        kind: "resume",
        id: "apps:workspace:remove",
        flags: { request: removeRequestId },
      });

      // 4. Resuming only that older removal completes prune without destroying again.
      const resumed = await runCli(repo, dataRoot, [
        "workspace:remove",
        "--request",
        removeRequestId,
        "--yes",
        "--format",
        "json",
      ]);
      expect(resumed.exitCode, resumed.stdout + resumed.stderr).toBe(0);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        ok: true,
        result: {
          workspaceId: wsOneId,
          receipt: {
            requestId: removeRequestId,
            delivery: "settled",
            completed: ["destroy", "prune"],
          },
        },
      });
      expect(destroyRuns).toBe(1);
      await expect(access(wsOneFolder)).rejects.toThrow();
      const afterList = await runCli(repo, dataRoot, ["workspace:list", "--format", "json"]);
      expect(afterList.exitCode, afterList.stdout + afterList.stderr).toBe(0);
      expect(
        (
          JSON.parse(afterList.stdout) as {
            readonly result: { readonly workspaces: readonly { readonly name: string }[] };
          }
        ).result.workspaces.map((w) => w.name),
      ).toEqual(["two"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
