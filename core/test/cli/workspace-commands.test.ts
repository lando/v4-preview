import { describe, expect, test } from "bun:test";
import type { WorkspaceStatus } from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { formatPlainUiDocument } from "@lando/sdk/ui";
import { Context, Effect, Layer, Option } from "effect";
import { BUILT_IN_COMMAND_META } from "../../src/cli/built-in-command-meta.ts";
import { eventCommandsOf } from "../../src/cli/built-in-event-commands.ts";
import { buildCommandCatalog } from "../../src/cli/command-catalog.ts";
import { workspaceListSpec, workspaceStatusSpec } from "../../src/cli/command-specs/apps-workspace.ts";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../../src/cli/commands/apps-workspace.ts";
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
    for (const current of ["workspace", "workspace:", "workspace:l", "workspace:s"]) {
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
