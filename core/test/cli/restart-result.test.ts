import { describe, expect, test } from "bun:test";

import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import type { RestartAppResult } from "@lando/sdk/app";
import { PortNumber, type ServiceRoute } from "@lando/sdk/schema";
import { buildRestartSummary, renderRestartAppResult } from "../../src/cli/commands/restart.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";
import { connections, routeRow } from "./connection-fixtures";
import { docSections, sectionRows } from "./ui-document-test-helpers.ts";

const pending: ServiceRoute = {
  hostMatch: "exact",
  protocol: "https",
  host: "demo.lndo.site",
  pathPrefix: "/pending",
  endpoint: { port: PortNumber.make(3000), transport: "tcp", names: ["web"], primary: true },
  binding: "pending",
  state: "inactive",
};

const result: RestartAppResult = {
  app: "connection-demo",
  servicesStarted: [
    {
      name: "web",
      state: "running",
      connections: connections(["http://web:3000"], "app"),
      routes: [
        routeRow({
          host: "demo.lndo.site",
          pathPrefix: "/api",
          hostMatch: "exact",
          protocol: "https",
          port: 443,
          url: "https://demo.lndo.site/api",
        }),
        routeRow({
          host: "demo.lndo.site",
          pathPrefix: "/api",
          hostMatch: "exact",
          protocol: "http",
          port: 80,
          url: "http://demo.lndo.site/api",
        }),
        pending,
      ],
    },
    {
      name: "database",
      state: "stopped",
      routes: [],
      connections: [
        ...connections(["postgresql://lando@localhost:5432/appdb"], "host", "inactive"),
        ...connections(["postgresql://lando@database:5432/appdb"], "app", "inactive"),
      ],
    },
    {
      name: "你好-worker",
      state: "unknown",
      routes: [],
      connections: [
        ...connections(["http://localhost:4000"], "host", "unknown"),
        ...connections(["http://你好-worker:4000"], "app", "unknown"),
      ],
    },
    { name: "migrate", state: "completed", connections: [], routes: [] },
  ],
};

const decorated = (columns: number): RenderContext => ({
  mode: "lando",
  format: "text",
  columns,
  isTTY: true,
  colorMode: "auto",
});

const plainLine =
  "restarted: connection-demo - web (running) Host: https://demo.lndo.site/api, http://demo.lndo.site/api, demo.lndo.site/pending → 3000/tcp [https; pending · not published; inactive] App Network: http://web:3000; database (stopped) Host: postgresql://lando@localhost:5432/appdb [inactive] App Network: postgresql://lando@database:5432/appdb [inactive]; 你好-worker (unknown) Host: http://localhost:4000 [unknown] App Network: http://你好-worker:4000 [unknown]; migrate (completed) no endpoints";

describe("restart result rendering", () => {
  test("groups each service with both scopes under the open-right Restarted rail", () => {
    const output = renderRestartAppResult(result, decorated(80));
    const visible = stripAnsi(output);
    expect(visible.startsWith("\n╭─ Restarted")).toBe(true);
    expect(visible).not.toMatch(/[╮╯┤]/u);
    expect(visible).not.toMatch(/\[(OK|WARN|FAIL|SKIP|INFO)\]/u);
    expect(visible).toContain("├─ Services");
    expect(visible).toContain("│ ✓ web  running");
    expect(visible).toContain("Host        : https://demo.lndo.site/api, ");
    expect(visible).toContain("App Network : http://web:3000");
    expect(visible).toContain("│ – database  stopped");
    expect(visible).toContain("Host        : postgresql://lando@localhost:5432/appdb [inactive]");
    expect(visible).toContain("│ ✓ migrate  completed");
    expect(visible).toMatch(/Host +: not published/u);
    expect(visible).not.toMatch(/App Network +: -/u);
    expect(visible).toContain("├─ Next");
    expect(visible).toContain("│ lando info");
    expect(visible.trimEnd()).toContain("╰─ 1 service ready; 1 completed; 1 stopped; 1 unknown");
    for (const line of output.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  });

  test("links only active host HTTP URLs", () => {
    const output = renderRestartAppResult(result, decorated(80));
    const targets = output
      .split("\x1b]8;;")
      .slice(1)
      .map((span) => span.split("\x1b\\")[0])
      .filter(Boolean);
    expect(targets).toEqual(["https://demo.lndo.site/api", "http://demo.lndo.site/api"]);
  });

  test("keeps service rows and field labels whole in a 36-column terminal", () => {
    const lines = stripAnsi(renderRestartAppResult(result, decorated(36))).split("\n");
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(36);
    expect(lines.some((line) => line.includes("✓ web") && line.includes("running"))).toBe(true);
    expect(lines.some((line) => line.includes("– database") && line.includes("stopped"))).toBe(true);
    expect(lines.some((line) => line.includes("· 你好-worker") && line.includes("unknown"))).toBe(true);
    expect(lines.some((line) => line.includes("✓ migrate") && line.includes("completed"))).toBe(true);
    const fieldLabels = lines.flatMap((line) => {
      const match = /^│ {3}(\S.*?) :/u.exec(line);
      return match?.[1] === undefined ? [] : [match[1].trimEnd()];
    });
    expect(fieldLabels).toEqual([
      "Host",
      "App Network",
      "Host",
      "App Network",
      "Host",
      "App Network",
      "Host",
    ]);
    expect(lines.filter((line) => line.includes("App Net") && !line.includes("App Network :"))).toEqual([]);
  });

  test("summary carries the shared readiness verdict and tones", () => {
    const summary = buildRestartSummary(result);
    expect(summary.title).toBe("Restarted");
    expect(summary.tone).toBe("warn");
    expect(summary.footer).toBe("1 service ready; 1 completed; 1 stopped; 1 unknown");
    expect(summary.nextCommands).toEqual(["info", "logs", "exec"]);
    expect(docSections(summary).map((section) => section.title)).toEqual(["Services"]);
    expect(sectionRows(docSections(summary)[0]).map((row) => [row.label, row.tone])).toEqual([
      ["web", "ok"],
      ["database", "skipped"],
      ["你好-worker", "info"],
      ["migrate", "ok"],
    ]);
  });

  test("reports an empty restart without inventing a service", () => {
    const summary = buildRestartSummary({ app: "empty", servicesStarted: [] });
    expect(summary.tone).toBe("info");
    expect(sectionRows(docSections(summary)[0])).toEqual([]);
    const block = docSections(summary)[0]?.blocks[0];
    expect(block?._tag === "rows" ? block.empty : undefined).toBe("No services were restarted.");
  });

  test.each([
    ["no context", undefined],
    ["lando renderer without a TTY", { ...decorated(80), isTTY: false }],
    ["plain renderer on a TTY", { ...decorated(80), mode: "plain" as const }],
  ])("preserves the plain lifecycle line with %s", (_name, ctx) => {
    const output = renderRestartAppResult(result, ctx);
    expect(output).toBe(plainLine);
    expect(output).not.toContain("\x1b");
  });
});
