import { describe, expect, test } from "bun:test";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { renderer as landoRenderer } from "@lando/renderer-lando";
import { AppId, PortNumber, ServiceName } from "@lando/sdk/schema";
import { Renderer } from "@lando/sdk/services";
import { uiCallout, uiDiff, uiDocument, uiKv, uiRows } from "@lando/sdk/ui";
import { Effect, Layer, Schema } from "effect";

import { renderUpdateResult } from "../../src/cli/command-specs/meta-basic.ts";
import { templateTrustSpec } from "../../src/cli/command-specs/template-trust.ts";
import { renderAgentSkillsResult } from "../../src/cli/commands/agent-skills.ts";
import { renderAppCacheRefreshResult } from "../../src/cli/commands/app-cache-refresh.ts";
import { renderAppConfigExplainResult } from "../../src/cli/commands/app-config-explain-output.ts";
import { renderConfigLintResult } from "../../src/cli/commands/app-config-lint.ts";
import { renderAppConfigMigrateResult } from "../../src/cli/commands/app-config-migrate-output.ts";
import { renderConfigTranslateResult } from "../../src/cli/commands/app-config-translate-output.ts";
import { renderIncludesUpdateResult } from "../../src/cli/commands/app-includes-update.ts";
import { renderIncludesVerifyResult } from "../../src/cli/commands/app-includes-verify.ts";
import { renderAppsGcReport } from "../../src/cli/commands/apps-gc.ts";
import { renderConfigResult } from "../../src/cli/commands/config.ts";
import { renderConfigKeyDescription } from "../../src/cli/commands/config-key-render.ts";
import { renderConfigWriteResult } from "../../src/cli/commands/config-write-render.ts";
import { renderDestroyAppResult } from "../../src/cli/commands/destroy.ts";
import { renderAppsListResult } from "../../src/cli/commands/list.ts";
import { renderGlobalDestroyResult } from "../../src/cli/commands/meta/global-destroy.ts";
import { renderGlobalRebuildResult } from "../../src/cli/commands/meta/global-rebuild.ts";
import { renderGlobalRestartResult } from "../../src/cli/commands/meta/global-restart.ts";
import { renderGlobalStartResult } from "../../src/cli/commands/meta/global-start.ts";
import { renderGlobalStopResult } from "../../src/cli/commands/meta/global-stop.ts";
import { renderOpenAppResult } from "../../src/cli/commands/open.ts";
import { renderPluginAddResult } from "../../src/cli/commands/plugin-add.ts";
import { renderPluginBuildResult } from "../../src/cli/commands/plugin-build.ts";
import { renderPluginLinkResult } from "../../src/cli/commands/plugin-link.ts";
import { renderPluginPublishResult } from "../../src/cli/commands/plugin-publish-render.ts";
import { renderPluginRemoveResult } from "../../src/cli/commands/plugin-remove.ts";
import { renderPluginTestResult } from "../../src/cli/commands/plugin-test.ts";
import { renderPluginTrustListResult } from "../../src/cli/commands/plugin-trust.ts";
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
import {
  renderShareListResult,
  renderShareResult,
  renderShareStopResult,
} from "../../src/cli/commands/share.ts";
import { renderSnapshotGcReport } from "../../src/cli/commands/snapshots-gc.ts";
import { renderSourceGcReport } from "../../src/cli/commands/sources-gc.ts";
import { renderStopAppResult } from "../../src/cli/commands/stop.ts";
import { renderStoragePruneResult } from "../../src/cli/commands/storage-prune.ts";
import { withRedactedRenderer } from "../../src/cli/redacted-renderer.ts";
import {
  type RenderContext,
  runWithRendererHandling,
  uiDocumentResult,
} from "../../src/cli/renderer-boundary.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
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

const surfaces: ReadonlyArray<{
  readonly name: string;
  readonly compact?: boolean;
  readonly render: (ctx?: RenderContext) => string;
}> = [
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
          runtimeServiceStopped: false,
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
          orphanedDataRoots: [],
          orphanScans: [],
          orphans: [],
          unmatchedApprovals: [],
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
          value: "demo",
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
          trusted: true,
          trustSource: "flag",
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
    render: (ctx) => renderPluginRemoveResult({ pluginName: "@lando/demo", removed: true }, ctx),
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
          missingAnswers: [],
          historyEligible: true,
        },
        ctx,
      ),
  },
  {
    name: "meta:config",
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
    name: "meta:update",
    render: (ctx) =>
      renderUpdateResult(
        {
          updatedCore: false,
          updatedPlugins: [],
          coreUpdateAvailable: false,
          coreBlocked: false,
          coreReplacementPending: false,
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
                locator: "https://github.com/lando/v4-preview.git#starters/static-site",
                revision: "1".repeat(40),
                destination: "/tmp/demo-site",
                runnableDigest: "b".repeat(64),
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

describe("unified open-right pink rail across built-in commands", () => {
  test.each(surfaces)(
    "$name paints the unified UI at 80 and 40 columns and stays plain when undecorated",
    ({ render, compact }) => {
      const decorated80 = render(ttyCtx(80));
      assertUnifiedRail(decorated80, 80, compact === true);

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
      withRedactedRenderer(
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
      withRedactedRenderer(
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
