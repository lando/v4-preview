#!/usr/bin/env bun
/**
 * Visual UI preview gallery for Lando v4 terminal documents.
 *
 * Prints representative real command outputs through the bundled `lando` rail
 * painter so developers and agents can eyeball layout, color tokens, wrapping,
 * and hierarchy at any terminal width in one pass.
 *
 * Usage:
 *   bun run preview:ui
 *   bun run preview:ui --list
 *   bun run preview:ui --width=40
 *   bun run preview:ui --color=never
 *   bun run preview:ui --filter=config
 */
import {
  renderAppConfigExplainResult,
  renderAppConfigResult,
  renderAppsListResult,
  renderConfigLintResult,
  renderConfigResult,
  renderInfoAppResult,
  renderStartAppResult,
} from "@lando/core/cli/operations";
import { formatRailDocument } from "@lando/renderer/ui";
import { AbsolutePath, type ColorMode, ConfigLintRule, PortablePath, ServiceName } from "@lando/sdk/schema";
import { uiCallout, uiDiff, uiDocument, uiKv, uiVerdict } from "@lando/sdk/ui";
import { renderGlobalConfigResult } from "../core/src/cli/commands/meta/global-config.ts";

const args = process.argv.slice(2);
const readArg = (name: string): string | undefined => {
  const prefix = `--${name}=`;
  const direct = args.find((arg) => arg.startsWith(prefix));
  if (direct !== undefined) return direct.slice(prefix.length);
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  return next === undefined || next.startsWith("--") ? undefined : next;
};

const widthArg = readArg("width");
const parsedWidth = widthArg === undefined ? Number.NaN : Number.parseInt(widthArg, 10);
const width = Number.isFinite(parsedWidth) ? Math.max(20, parsedWidth) : 80;
const colorArg = readArg("color");
const colorMode: ColorMode = colorArg === "never" ? "never" : "always";
const filter = readArg("filter")?.toLowerCase();
const listOnly = args.includes("--list");

const ctx = {
  mode: "lando" as const,
  format: "text" as const,
  columns: width,
  isTTY: true,
  colorMode,
};

const previews: ReadonlyArray<{ readonly id: string; readonly render: () => string }> = [
  {
    id: "app:config (resolved)",
    render: () =>
      renderAppConfigResult(
        {
          app: "demo-app",
          source: "resolved",
          landofile: {
            name: "demo-app",
            recipe: "lamp",
            services: {
              [ServiceName.make("appserver")]: { type: "php:8.3", webroot: PortablePath.make("public") },
              [ServiceName.make("database")]: { type: "mariadb:11.4" },
            },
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
    id: "app:config --source=raw",
    render: () =>
      renderAppConfigResult(
        {
          source: "raw",
          layers: [
            {
              layer: "canonical",
              file: "/srv/demo-app/.lando.yml",
              form: "yaml",
              document: {
                name: "demo-app",
                recipe: "lamp",
                services: { appserver: { type: "php:8.3", webroot: "public" } },
              },
            },
            {
              layer: "local",
              file: "/srv/demo-app/.lando.local.yml",
              form: "yaml",
              document: { services: { appserver: { xdebug: true } } },
            },
          ],
        },
        "table",
        ctx,
      ),
  },
  {
    id: "app:config:lint (findings)",
    render: () =>
      renderConfigLintResult(
        {
          app: "demo-app",
          file: "/srv/demo-app/.lando.yml",
          landofile: "/srv/demo-app/.lando.yml",
          valid: false,
          violations: [
            {
              rule: ConfigLintRule.LandofileValidation,
              severity: "error",
              path: ["services", "web", "unknown_key"],
              message: "Expected no excess property on this service definition",
              line: 5,
              column: 5,
              scopes: ["fragment", "effective"],
              source: {
                layer: "canonical",
                file: "/srv/demo-app/.lando.yml",
                path: ["services", "web", "unknown_key"],
              },
              suggestion: 'Remove the unknown key "unknown_key"; it is not part of the Landofile schema.',
            },
          ],
          skipped: [
            {
              stage: "resolve",
              reason: "earlier-errors",
              message:
                "Resolve checks and final planning did not run because no effective Landofile was available.",
            },
          ],
        },
        (s) => s,
        ctx,
      ),
  },
  {
    id: "app:config:explain",
    render: () =>
      renderAppConfigExplainResult(
        {
          landofilePath: "/srv/demo-app/.lando.yml",
          form: "declarative",
          recipe: { id: "lamp", version: "1.0.0" },
          comparison: {
            status: "blocked",
            reason: "bare-provenance",
            detail: "This Landofile records a recipe id with no producer identity or option values.",
            remediation: "Re-run `lando init` with this recipe to record producer identity.",
          },
          bounds: { _tag: "complete" },
          services: [],
          options: [],
        },
        ctx,
      ),
  },
  {
    id: "global:config (generated)",
    render: () =>
      renderGlobalConfigResult(
        {
          app: "global",
          source: "global",
          materialized: true,
          distLandofile: "/home/dev/.local/share/lando/global/.lando.dist.yml",
          userLandofile: "/home/dev/.local/share/lando/global/.lando.yml",
          paths: {
            root: AbsolutePath.make("/home/dev/.local/share/lando/global"),
            distLandofile: AbsolutePath.make("/home/dev/.local/share/lando/global/.lando.dist.yml"),
            userLandofile: AbsolutePath.make("/home/dev/.local/share/lando/global/.lando.yml"),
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
    id: "config (resolved YAML)",
    render: () =>
      renderConfigResult(
        {
          format: "table",
          raw: {
            userDataRoot: "/home/dev/.local/share/lando",
            telemetry: { enabled: false },
            hostEvents: { "post-start": ["echo ready"] },
          },
        },
        ctx,
      ),
  },
  {
    id: "config (telemetry)",
    render: () =>
      renderConfigResult(
        {
          subcommand: "telemetry",
          format: "table",
          telemetry: { enabled: false, source: "default" },
          configPath: "/home/dev/.config/lando/config.yml",
        },
        ctx,
      ),
  },
  {
    id: "compact verdict (config set)",
    render: () =>
      formatRailDocument(
        uiVerdict({
          title: "Config updated",
          tone: "ok",
          variant: "compact",
          diff: [{ kind: "change", path: "telemetry.enabled", after: "false (boolean)" }],
          kv: [{ label: "File", value: "/home/dev/.config/lando/config.yml" }],
        }),
        { color: colorMode !== "never", hyperlinks: false, columns: width },
      ),
  },
  {
    id: "dry-run preview (callout + diff)",
    render: () =>
      formatRailDocument(
        uiDocument({
          title: "Config set (dry run)",
          tone: "ok",
          blocks: [
            uiCallout("Dry run — no changes were written.", { tone: "warn", title: "Preview" }),
            uiDiff([{ kind: "change", path: "services.appserver.webroot", before: "web", after: "public" }]),
            uiKv([{ label: "File", value: "/srv/demo-app/.lando.yml" }]),
          ],
        }),
        { color: colorMode !== "never", hyperlinks: false, columns: width },
      ),
  },
  {
    id: "app:start",
    render: () =>
      renderStartAppResult(
        {
          app: "demo-app",
          servicesStarted: [
            {
              name: "appserver",
              state: "running",
              connections: [],
              routes: [
                {
                  hostMatch: "exact",
                  host: "demo-app.lndo.site",
                  protocol: "https",
                  port: 443,
                  pathPrefix: "",
                  url: "https://demo-app.lndo.site",
                  binding: "assigned",
                  state: "active",
                  endpoint: { port: 80, transport: "tcp", names: [], primary: true },
                },
              ],
            },
            { name: "database", state: "ready", connections: [], routes: [] },
          ],
        },
        ctx,
      ).trimStart(),
  },
  {
    id: "app:info",
    render: () =>
      renderInfoAppResult(
        {
          app: "demo-app",
          services: [
            {
              app: "demo-app",
              service: "appserver",
              type: "php:8.3",
              api: 4,
              primary: true,
              provider: "lando",
              status: "running",
              url: "https://demo-app.lndo.site",
              connections: [],
              routes: [],
            },
            {
              app: "demo-app",
              service: "database",
              type: "mariadb:11.4",
              api: 4,
              primary: false,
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
    id: "apps:list",
    render: () =>
      renderAppsListResult(
        {
          apps: [
            {
              appId: "demo-app",
              appName: "demo-app",
              providerId: "lando",
              appRoot: "/srv/demo-app",
              services: ["appserver", "database"],
              status: "active",
            },
          ],
          inventoryFailures: [],
        },
        "table",
        ctx,
      ),
  },
];

const selected =
  filter === undefined ? previews : previews.filter((entry) => entry.id.toLowerCase().includes(filter));
if (listOnly) {
  for (const entry of selected) process.stdout.write(`${entry.id}\n`);
  process.exit(0);
}
const headerColor = colorMode === "never" ? "" : "\x1b[2m";
const reset = colorMode === "never" ? "" : "\x1b[0m";

for (const entry of selected) {
  process.stdout.write(`${headerColor}=== ${entry.id} (${width} cols) ===${reset}\n`);
  process.stdout.write(`${entry.render()}\n\n`);
}
