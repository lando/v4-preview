import { describe, expect, test } from "bun:test";
import type { StartAppResult } from "@lando/sdk/app";
import { type CheckResult, ServiceName, type StartedService } from "@lando/sdk/schema";
import { statusFromStart } from "../../src/cli/commands/web-status.ts";
import { connections, routeRow } from "../cli/connection-fixtures.ts";
import { context, envSecret } from "./web-status-fixture.ts";

const web: StartedService = {
  name: "web",
  state: "ready",
  connections: connections(["http://localhost:8080"]),
  routes: [],
};
const check: CheckResult = {
  id: "http:web:http://localhost:8080/private/scan",
  kind: "http",
  service: ServiceName.make("web"),
  url: "http://localhost:8080/private/scan",
  verdict: "ready",
  statusCode: 200,
};
describe("start dashboard", () => {
  test("requires current readiness for live services and distinguishes completed jobs and removals", () => {
    const start: StartAppResult = {
      app: "demo",
      servicesStarted: [web, { name: "migrate", state: "completed", connections: [], routes: [] }],
      checks: [check],
      servicesRemoved: ["obsolete"],
    };
    const status = statusFromStart(start, context());
    expect(status).toMatchObject({ app: "demo", kind: "ready", capturedAt: "11:15 UTC", selected: false });
    expect(status.services).toMatchObject([
      { name: "web", state: "Running", readiness: "Ready", urls: ["http://localhost:8080"] },
      { name: "migrate", state: "Completed", checks: [] },
      { name: "obsolete", state: "Removed", urls: [] },
    ]);
    expect(status.services[0]?.checks).toEqual(["Passed · HTTP 200"]);
  });

  test.each([
    ["running", "started"],
    ["healthy", "started"],
    ["restarting", "attention"],
    ["unhealthy", "attention"],
    ["unknown", "unknown"],
  ] as const)("does not let a successful URL check override a %s service", (state, kind) => {
    const sibling = { name: "db", state, connections: [], routes: [] };
    const status = statusFromStart(
      { app: "demo", servicesStarted: [web, sibling], checks: [check] },
      context(),
    );
    expect(status.kind).toBe(kind);
    expect(status.services[1]).not.toHaveProperty("readiness");
  });

  test.each([
    ["empty", [], false, "unknown"],
    ["job-only", [{ ...web, state: "completed", connections: [] }], false, "started"],
    ["selected", [web], true, "started"],
    ["parked", [{ ...web, parked: true }], false, "started"],
  ] as const)("does not claim app-wide readiness for a %s start", (_, servicesStarted, selected, kind) => {
    const status = statusFromStart({ app: "demo", servicesStarted }, context(selected));
    expect(status).toMatchObject({ kind, selected });
  });

  test("calls a service start saw down not running and offers none of its addresses", () => {
    const down: StartedService = {
      ...web,
      state: "stopped",
      routes: [
        routeRow({
          host: "demo.test",
          hostMatch: "exact",
          protocol: "https",
          port: 443,
          pathPrefix: "",
          url: "https://demo.test",
        }),
      ],
    };
    const status = statusFromStart({ app: "demo", servicesStarted: [down] }, context());
    expect(status.kind).toBe("attention");
    expect(status.services).toEqual([{ name: "web", state: "Not running", urls: [], checks: [] }]);
  });

  test("withholds paths, credentials, environment secrets and control characters in every name", () => {
    const start: StartAppResult = {
      app: "/home/private/app",
      servicesStarted: [{ ...web, name: "password=private" }],
      servicesStayedDown: [`worker-${envSecret}`],
      servicesRemoved: ["C:\\private\\old", "old\nprivate", `old-${envSecret}`],
    };
    expect(JSON.stringify(statusFromStart(start, context()))).not.toMatch(
      new RegExp(`private|${envSecret}`, "u"),
    );
    const app = statusFromStart({ app: `demo-${envSecret}`, servicesStarted: [web] }, context()).app;
    expect(app).not.toContain(envSecret);
  });

  test("reports held and unselected services without offering the holding process as a server", () => {
    const start: StartAppResult = {
      app: "demo",
      servicesStarted: [{ ...web, state: "running", parked: true }],
      servicesStayedDown: ["worker"],
    };
    expect(statusFromStart(start, context(true)).services).toEqual([
      { name: "web", state: "Parked", urls: [], checks: [] },
      { name: "worker", state: "Stayed down", urls: [], checks: [] },
    ]);
  });

  test.each([
    ["expected", 502, "started", "Expected"],
    ["app-error", 500, "attention", "App error"],
    ["service-error", 502, "attention", "Web server error"],
  ] as const)("keeps the %s check with its owner", (verdict, statusCode, kind, label) => {
    const diagnostic = {
      ...check,
      verdict,
      statusCode,
      message: "private",
      detail: "private",
      next: "private",
    };
    const start: StartAppResult = {
      app: "demo",
      servicesStarted: [{ ...web, name: "api", connections: [] }, web],
      checks: [diagnostic],
    };
    const status = statusFromStart(start, context());
    expect(status.kind).toBe(kind);
    expect(status.services.map((row) => row.checks)).toEqual([[], [`${label} · HTTP ${statusCode}`]]);
    expect(JSON.stringify(status)).not.toContain("private");
  });

  test("shows an unreachable check's cause but not listener addresses or container paths", () => {
    const listener: CheckResult["listener"] = {
      service: "web",
      port: 80,
      transport: "tcp",
      basis: "primary-endpoint",
      state: "not-listening",
      listening: [{ address: "10.1.2.3", port: 3333 }],
    };
    const start: StartAppResult = {
      app: "demo",
      servicesStarted: [{ ...web, container: { action: "replaced", anonymousVolumes: ["/private/data"] } }],
      checks: [{ ...check, verdict: "lando-error", statusCode: 504, cause: "upstream", listener }],
    };
    const status = statusFromStart(start, context());
    expect(status.kind).toBe("attention");
    expect(status.services[0]?.checks).toEqual(["Unreachable · HTTP 504 · Upstream unavailable"]);
    expect(JSON.stringify(status)).not.toMatch(/private|10\.1\.2\.3/u);
  });
});
