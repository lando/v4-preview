import { describe, expect, test } from "bun:test";
import type { InfoAppResult } from "@lando/sdk/app";
import { statusFromInfo } from "../../src/cli/commands/web-status.ts";
import { connections, routeRow } from "../cli/connection-fixtures.ts";
import { appMount, planned, result, runtimeVolume, service } from "../cli/info-storage-fixtures.ts";
import { context, envSecret } from "./web-status-fixture.ts";

const prefixed = routeRow({
  host: "demo.test",
  hostMatch: "exact",
  protocol: "https",
  port: 443,
  pathPrefix: "/private",
  url: "https://demo.test/private",
});
const down = { status: "stopped", connections: [] } as const;
const withSettings = service("api", undefined, { ...down, stop: { gracePeriodSeconds: 0 } });
const withMount = service("worker", [runtimeVolume("/private", "worker-data")], down);
const missing = planned({ type: "bind", target: "/app", lifetime: "retained", observation: "missing" });
const absent = service("db", [missing], down);
const observed = (info: InfoAppResult, ...exited: readonly string[]) => ({
  result: info,
  exited: new Set(exited),
});

describe("info dashboard", () => {
  test("only exposes canonical active host origins, observed health and the readiness policy", () => {
    const row = service("web", undefined, {
      appMount,
      creds: { user: "private", database: "private", password: "private" },
      providerInfo: { env: "private" },
      logSources: [{ id: "private", strategy: "follow", path: "/private/log", availability: "available" }],
      url: "https://planned.test",
      health: { state: "healthy" },
      readiness: { state: "not-observed", source: "authored" },
      connections: [
        ...connections([
          "http://localhost:8080",
          "http://[::1]:8081",
          "tcp://localhost:5432",
          "https://private@example.test",
          "https://example.test?token=private",
          "https://example.test#private",
          "https://example.test/private",
          `https://${envSecret}.example.test`,
          "http://*.test",
          "http://0.0.0.0:8080",
          "http://[::]:8080",
        ]),
        ...connections(["http://private:8080"], "app"),
        ...connections(["https://inactive.test"], "host", "inactive"),
      ],
      routes: [
        routeRow({ host: "*.test", hostMatch: "pattern", protocol: "https", port: 443, pathPrefix: "" }),
        prefixed,
        routeRow({
          host: "demo.test",
          hostMatch: "exact",
          protocol: "https",
          port: 443,
          pathPrefix: "",
          url: "https://demo.test",
        }),
      ],
    });
    const info = { ...result(row), agentEnv: { enabled: true, forwarded: ["private"] } };
    const status = statusFromInfo(observed(info), context());
    expect(status.kind).toBe("observed");
    expect(status.services).toEqual([
      {
        name: "web",
        state: "Running",
        health: "Healthy",
        readiness: "Not observed",
        urls: ["http://localhost:8080", "http://[::1]:8081", "https://demo.test"],
        checks: [],
      },
    ]);
    expect(JSON.stringify(status)).not.toMatch(new RegExp(`private|/home/user|${envSecret}`, "u"));
  });

  test("a reported ready status cannot substitute for current readiness evidence", () => {
    const status = statusFromInfo(
      observed(result(service("web", undefined, { status: "ready" }))),
      context(),
    );
    expect(status.kind).toBe("observed");
    expect(status.services[0]?.state).toBe("Running");
    expect(status.services[0]).not.toHaveProperty("readiness");
  });

  test("claims a stop only for services whose exit info observed", () => {
    const status = statusFromInfo(observed(result(withSettings, withMount), "api", "worker"), context());
    expect(status.kind).toBe("stopped");
    expect(status.services.map((row) => row.state)).toEqual(["Stopped", "Stopped"]);
  });

  test.each([
    ["empty", result(), [], false, "unknown", []],
    ["planned only", result(absent), [], false, "unknown", ["Not running"]],
    ["stop settings without an exit", result(withSettings), [], false, "unknown", ["Not running"]],
    ["a confirmed mount without an exit", result(withMount), [], false, "unknown", ["Not running"]],
    [
      "partial evidence",
      result(withSettings, absent),
      ["api"],
      false,
      "observed",
      ["Stopped", "Not running"],
    ],
    ["selection", result(withSettings), ["api"], true, "observed", ["Stopped"]],
    [
      "partly running",
      result(withSettings, service("web", undefined)),
      ["api"],
      false,
      "observed",
      ["Stopped", "Running"],
    ],
  ] as const)("does not report an app-wide stop for %s", (_, info, exited, selected, kind, states) => {
    const status = statusFromInfo(observed(info, ...exited), context(selected));
    expect(status).toMatchObject({ kind, selected });
    expect(status.services.map((row) => row.state)).toEqual([...states]);
  });

  test("offers no address of a service that is not running", () => {
    const stale = { ...down, connections: connections(["http://localhost:8080"]) };
    const rows = [
      service("api", undefined, stale),
      service("db", undefined, { ...stale, status: "unknown" }),
    ];
    const status = statusFromInfo(observed(result(...rows), "api"), context());
    expect(status.services.map((row) => row.urls)).toEqual([[], []]);
  });

  test("unreadable applied state precludes a stopped claim without disclosing the record", () => {
    const issue = {
      reason: "unreadable",
      path: "/private/state",
      message: "private",
      remediation: "private",
    } as const;
    const status = statusFromInfo(
      observed({ ...result(withSettings), appliedStateIssue: issue }, "api"),
      context(),
    );
    expect(status.kind).toBe("unknown");
    expect(JSON.stringify(status)).not.toContain("private");
  });

  test("keeps a removed definition distinct from its still-running, unhealthy container", () => {
    const row = service(`old-${envSecret}`, undefined, {
      removedFromLandofile: true,
      health: { state: "unhealthy" },
    });
    const status = statusFromInfo(observed(result(withSettings, row), "api"), context());
    expect(status.kind).toBe("attention");
    expect(status.services[1]).toMatchObject({
      state: "Running · Removed from Landofile",
      health: "Unhealthy",
    });
    expect(status.services[1]?.name).not.toContain(envSecret);
  });
});
