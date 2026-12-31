import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { WorkspaceDetails } from "@lando/engine/workspaces/local";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { formatRailDocument } from "@lando/renderer/ui";
import { CommandInputValidationError, ProxyError } from "@lando/sdk/errors";
import type { WorkspaceReceipt, WorkspaceStatus } from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { formatPlainUiDocument } from "@lando/sdk/ui";
import { Context, Effect, Layer, Option } from "effect";
import { formatBugReport } from "../../src/cli/bug-report.ts";
import { BUILT_IN_COMMAND_META } from "../../src/cli/built-in-command-meta.ts";
import { eventCommandsOf } from "../../src/cli/built-in-event-commands.ts";
import { buildCommandCatalog } from "../../src/cli/command-catalog.ts";
import {
  workspaceCreateOptionsFromInput,
  workspaceListSpec,
  workspaceStatusSpec,
} from "../../src/cli/command-specs/apps-workspace.ts";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../../src/cli/commands/apps-workspace.ts";
import {
  buildWorkspaceMutationDocument,
  formatWorkspaceMutationError,
  renderPlainWorkspaceMutationResult,
} from "../../src/cli/commands/apps-workspace-create.ts";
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
    for (const id of ["apps:workspace:list", "apps:workspace:status"])
      expect(refused.get(id), id).toMatchObject({
        message: "A Landofile event step cannot run a workspace command.",
        // Some of these commands need a name, so a bare command line here would fail when pasted.
        remediation: expect.not.stringContaining("lando "),
      });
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
    ["1.234", 1.234],
  ])("accepts --cpus %s", async (raw, cpus) => {
    expect(await parseCreate({ name: "fix-cart" }, { cpus: raw })).toMatchObject({ cpus });
  });

  test.each(["0", "1.2345", ".5", "1.", "-1", "two", "1e2"])(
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

  test.each(["ref", "cpus", "memory"])("refuses --%s with --request", async (field) => {
    const error = await parseFailure({}, { request: "req_1", [field]: "1" });
    expect(error).toMatchObject({ field, kind: "flag", reason: "conflict" });
    expect(error.message).toContain(`--${field}`);
    expect(error.message).toContain("--request");
  });

  test("renders a running workspace with no claim or trust line and names the seed command", () => {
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
      "  Database  empty",
      "To copy the project's data, start the project, then run this in the workspace folder:",
      "  lando db:seed --from-path ../../shop",
    ]);
    expect(plain).not.toContain("Claim");
    expect(plain).not.toContain("Trust");
    const terminal = stripAnsi(formatRailDocument(buildWorkspaceMutationDocument(view), { columns: 60 }));
    expect(terminal).toMatch(/^│ Database +: empty$/mu);
    expect(terminal).toMatch(/^│ lando db:seed --from-path \.\.\/\.\.\/shop$/mu);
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
