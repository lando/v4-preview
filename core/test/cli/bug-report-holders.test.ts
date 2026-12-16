import { describe, expect, test } from "bun:test";
import { RouterPortsExhausted } from "@lando/sdk/errors";
import {
  buildBugReport,
  formatBugReport,
  renderJsonBugReport,
  renderPlainBugReport,
} from "../../src/cli/bug-report.ts";

const context = { commandId: "app:start", cacheRoot: "/tmp/lando-cache" };

const exhausted = (overrides: Partial<ConstructorParameters<typeof RouterPortsExhausted>[0]> = {}) =>
  new RouterPortsExhausted({
    message: "No free host port remained on the router try list.",
    proxyId: "traefik",
    bindAddress: "127.0.0.1",
    httpTried: [80],
    httpsTried: [443],
    exhausted: "both",
    holders: [
      {
        kind: "lando-container",
        port: 80,
        scheme: "http",
        containerName: "lando-global-abc--traefik",
        containerId: "abcdef1234567890",
        app: "global",
        service: "traefik",
        bindAddress: "0.0.0.0",
        dataRoot: "/tmp/old-root",
        dataRootState: "missing",
      },
      {
        kind: "lando-socket-proxy",
        port: 443,
        scheme: "https",
        systemdUnit: "lando-proxy-https",
        dataRoot: "/roots/live",
        dataRootState: "present",
      },
    ],
    portReasons: [
      { port: 80, scheme: "http", reason: "occupied", hostBind: "occupied" },
      {
        port: 443,
        scheme: "https",
        reason: "engine-refused",
        hostBind: "occupied",
        engineVerdict: "permission-denied",
      },
    ],
    remediation:
      "Set router.httpPort, router.httpsPort, or router.httpFallbacks / router.httpsFallbacks to unused host ports.",
    ...overrides,
  });

describe("router port holder bug reporting", () => {
  test("renders readable holder and port-reason lines in plain text", () => {
    const envelope = buildBugReport({ error: exhausted(), context });
    const plain = renderPlainBugReport(envelope);

    expect(plain).toContain(
      "holders: 80 (http): Lando container lando-global-abc--traefik (data root /tmp/old-root, missing)",
    );
    expect(plain).toContain(
      "443 (https): Lando socket proxy (lando-proxy-https) (data root /roots/live, present)",
    );
    expect(plain).toContain("portReasons: 80 (http): occupied (host occupied)");
    expect(plain).toContain("443 (https): engine-refused (host occupied, engine permission-denied)");
  });

  test("keeps the structured holders and port reasons in JSON output", () => {
    const error = exhausted();
    const envelope = buildBugReport({ error, context });
    const parsed = JSON.parse(renderJsonBugReport(envelope)) as Record<string, unknown>;

    expect(parsed.holders).toEqual(error.holders);
    expect(parsed.portReasons).toEqual(error.portReasons);
    expect(parsed.body).toContain("No free host port remained");
  });

  test("redacts secret-shaped values in structured holder JSON and plain text", () => {
    const error = exhausted({
      holders: [
        {
          kind: "process",
          port: 80,
          scheme: "http",
          label: "nginx",
          process: "API_TOKEN=leaked-holder-secret",
          pid: 1234,
        },
      ],
      portReasons: [],
    });
    const envelope = buildBugReport({ error, context });
    const plain = renderPlainBugReport(envelope);
    const json = renderJsonBugReport(envelope);

    expect(plain).toContain("80 (http): nginx (pid 1234)");
    expect(plain).not.toContain("leaked-holder-secret");
    expect(json).not.toContain("leaked-holder-secret");
    expect(JSON.parse(json)).toMatchObject({
      holders: [{ kind: "process", port: 80, scheme: "http", label: "nginx", pid: 1234 }],
    });
  });

  test("keeps the structured holders array when the bug report renders through formatBugReport", () => {
    const json = formatBugReport({
      error: exhausted(),
      additionalErrors: [],
      context,
      rendererMode: "json",
    });
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(Array.isArray(parsed.holders)).toBe(true);
    expect(parsed.holders).toHaveLength(2);
  });

  test("keeps plain string holders readable for other errors that carry holders", () => {
    const envelope = buildBugReport({
      error: {
        _tag: "ProviderError",
        message: "Volumes are in use.",
        remediation: "Stop the users.",
        holders: ["container-a", "container-b"],
      },
      context,
    });
    const plain = renderPlainBugReport(envelope);
    const parsed = JSON.parse(renderJsonBugReport(envelope)) as Record<string, unknown>;
    expect(plain).toContain("holders: container-a, container-b");
    expect(parsed.holders).toBe("container-a, container-b");
  });
});
