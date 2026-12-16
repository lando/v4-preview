import { describe, expect, test } from "bun:test";

import {
  fallbackPortNotices,
  formatOccupiedPortWarning,
  systemdServiceFromCgroup,
  warningFromHolder,
} from "../src/occupied-port-warning.ts";

describe("systemdServiceFromCgroup", () => {
  test("extracts a system-slice unit name", () => {
    // Given: a unified cgroup path for caddy.service.
    // When: systemdServiceFromCgroup parses it.
    const unit = systemdServiceFromCgroup("0::/system.slice/caddy.service\n");
    // Then: the unit name is caddy.
    expect(unit).toBe("caddy");
  });

  test("skips docker.service", () => {
    // Given: a cgroup for docker.service.
    // When: systemdServiceFromCgroup parses it.
    const unit = systemdServiceFromCgroup("0::/system.slice/docker.service\n");
    // Then: docker is not treated as a stoppable occupant.
    expect(unit).toBeUndefined();
  });

  test("returns undefined when no unit is present", () => {
    // Given: a session scope cgroup.
    // When: systemdServiceFromCgroup parses it.
    const unit = systemdServiceFromCgroup("0::/user.slice/user-1000.slice/session-2.scope\n");
    // Then: no service name is returned.
    expect(unit).toBeUndefined();
  });
});

describe("formatOccupiedPortWarning", () => {
  test("names a known service and an available alternate URL", () => {
    // Given: Caddy occupies port 80 and Lando hops to 8080.
    // When: formatOccupiedPortWarning runs.
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "caddy",
    });
    // Then: the warning names Caddy, the fallback port, the usable alternate URL.
    expect(body).toContain("80");
    expect(body).toContain("8080");
    expect(body).toContain("Caddy");
    expect(body).toContain("alternate URL is available");
    expect(body).toContain("lando info");
  });

  test("names an unknown process while preserving the alternate URL", () => {
    // Given: an unrecognized process holds the preferred port.
    // When: formatOccupiedPortWarning runs.
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      identity: { comm: "python3", pid: 4242 },
    });
    // Then: the warning names the process and pid, not a service command.
    expect(body).toContain('process "python3" (pid 4242)');
    expect(body).toContain("8080");
    expect(body).toContain("alternate URL is available");
    expect(body).not.toContain("systemctl");
  });

  test("uses a generic warning when the occupant is unknown", () => {
    // Given: the preferred port is unavailable with no holder identity.
    // When: formatOccupiedPortWarning runs.
    const body = formatOccupiedPortWarning({
      preferred: 443,
      chosen: 8443,
      kind: "unknown",
    });
    // Then: the warning is generic and still names the fallback.
    expect(body).toContain("443");
    expect(body).toContain("8443");
    expect(body).toContain("alternate URL is available");
    expect(body).not.toContain("process");
  });

  test("names a systemd unit without instructing its removal", () => {
    // Given: an unknown occupant with a systemd unit.
    // When: formatOccupiedPortWarning runs.
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      systemdUnit: "my-proxy",
    });
    // Then: the warning names that unit and keeps the alternate URL available.
    expect(body).toContain("my-proxy.service");
    expect(body).toContain("alternate URL is available");
  });
});

describe("fallbackPortNotices", () => {
  test("aggregates both occupied ports with one remediation", () => {
    // Given: both preferred ports hop to fallbacks.
    // When: fallbackPortNotices runs.
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: { preferred: 80, chosen: 8080, reason: "occupied", holder: { holder: "caddy" } },
      https: { preferred: 443, chosen: 8443, reason: "occupied", holder: { holder: "nginx" } },
    });
    // Then: both fallbacks are named.
    expect(notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringMatching(/\b80\b.*Caddy.*\b8080\b[\s\S]*\b443\b.*nginx.*\b8443\b/),
        remediation: expect.stringContaining("alternate URL is available"),
      },
    ]);
  });

  test("names the unchanged port without calling it occupied", () => {
    // Given: only HTTP hopped, so HTTPS keeps its preferred port.
    // When: fallbackPortNotices runs.
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: { preferred: 80, chosen: 8080, reason: "occupied", holder: { holder: "nginx" } },
      https: { preferred: 443, chosen: 443, reason: undefined, holder: {} },
    });
    // Then: one warning names both chosen ports and claims only 80 is in use.
    expect(notices).toHaveLength(1);
    const message = notices[0]?.message ?? "";
    expect(message).toContain("Port 80 is in use");
    expect(message).toContain("using 8080");
    expect(message).toContain("HTTPS stays on port 443");
    expect(message).not.toContain("Port 443 is in use");
  });

  test("names the unchanged HTTP port when only HTTPS hopped", () => {
    // Given: only HTTPS hopped, so HTTP keeps its preferred port.
    // When: fallbackPortNotices runs.
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: { preferred: 80, chosen: 80, reason: undefined, holder: {} },
      https: { preferred: 443, chosen: 8443, reason: "occupied", holder: { holder: "caddy" } },
    });
    // Then: the warning names both chosen ports and claims only 443 is in use.
    expect(notices).toHaveLength(1);
    const message = notices[0]?.message ?? "";
    expect(message).toContain("Port 443 is in use");
    expect(message).toContain("using 8443");
    expect(message).toContain("HTTP stays on port 80");
    expect(message).not.toContain("Port 80 is in use");
  });

  test("explains a refused bind in the same notice as a true occupancy warning", () => {
    // Given: HTTP hopped because nginx holds 80, and HTTPS hopped because 443 refused the bind.
    // When: fallbackPortNotices runs.
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: { preferred: 80, chosen: 8080, reason: "occupied", holder: { holder: "nginx" } },
      https: { preferred: 443, chosen: 8443, reason: "permission-denied", holder: {} },
    });
    // Then: the one warning names the occupied port and both chosen ports.
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("occupied");
    const message = notices[0]?.message ?? "";
    expect(message).toMatch(/\b80\b.*nginx.*\b8080\b/);
    expect(message).toMatch(/host.*bind.*\b443\b.*127\.0\.0\.1.*\b8443\b/i);
    expect(message).not.toContain("Port 443 is in use");
  });

  test("reports denied binds as info and omits only the scheme already explained by the helper", () => {
    const notices = fallbackPortNotices({
      bindAddress: "::1",
      http: {
        preferred: 80,
        chosen: 8080,
        reason: "permission-denied",
        holder: {},
        skipPermissionDetail: true,
      },
      https: { preferred: 443, chosen: 8443, reason: "permission-denied", holder: {} },
    });

    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("info");
    const message = notices[0]?.message ?? "";
    expect(message).toMatch(/host.*Lando.*bind.*\b443\b.*::1.*\b8443\b/i);
    expect(message).toMatch(/\b8080\b/);
    expect(message).not.toMatch(/\b80\b/);
    expect(message).toContain("lando info");
  });

  test.each([
    { reason: "unknown" },
    { reason: "retained" },
    { reason: "permission-denied", skipPermissionDetail: true },
  ] as const)("reports a neutral port selection for $reason without separate detail", (fallback) => {
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: { preferred: 80, chosen: 8080, holder: { holder: "caddy" }, ...fallback },
      https: { preferred: 443, chosen: 443, reason: undefined, holder: {} },
    });

    expect(notices).toMatchObject([
      { kind: "info", message: expect.stringMatching(/^Using ports 8080 and 443\..*lando info/) },
    ]);
  });
});

describe("Lando socket proxy holder labeling", () => {
  test("names another Lando install only for lando-proxy units", () => {
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      systemdUnit: "lando-proxy-http",
      socketProxyMarked: true,
      identity: { comm: "systemd-socket-", pid: 9 },
    });
    expect(body).toContain("another Lando install's socket proxy");
    expect(body).not.toContain("systemd-socket-");
  });

  test("does not mislabel truncated systemd-socket- without a lando-proxy unit", () => {
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      identity: { comm: "systemd-socket-", pid: 9 },
    });
    expect(body).toContain('process "systemd-socket-"');
    expect(body).not.toContain("another Lando install");
  });
  test("keeps a marked Lando socket proxy label over a peer container row", () => {
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      systemdUnit: "lando-proxy-http",
      socketProxyMarked: true,
      identity: { comm: "systemd-socket-", pid: 9 },
      peer: {
        kind: "container",
        containerName: "lando-global-peer--traefik",
        dataRoot: "/roots/peer",
        dataRootState: "present",
      },
    });
    expect(body).toContain("another Lando install's socket proxy");
    expect(body).not.toContain("Lando container");
  });

  test("does not call an unmarked lando-proxy unit a Lando install", () => {
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      systemdUnit: "lando-proxy-http",
      socketProxyMarked: false,
      identity: { comm: "user-proxy", pid: 9 },
    });
    expect(body).toContain('process "user-proxy"');
    expect(body).not.toContain("another Lando install");
  });
});

describe("occupied fallback peer attribution", () => {
  test("names a peer Lando container with its data root state", () => {
    const body = formatOccupiedPortWarning({
      preferred: 80,
      chosen: 8080,
      kind: "unknown",
      identity: { comm: "rootlessport", pid: 42 },
      peer: {
        kind: "container",
        containerName: "lando-global-peer--traefik",
        dataRoot: "/roots/peer",
        dataRootState: "present",
      },
    });
    expect(body).toBe(
      "Port 80 is in use by Lando container lando-global-peer--traefik (data root /roots/peer, present); using 8080. The alternate URL is available; run lando info to see it.",
    );
    expect(body).not.toContain("rootlessport");
  });

  test("names a peer Lando runtime with its data root state", () => {
    const body = formatOccupiedPortWarning({
      preferred: 443,
      chosen: 8443,
      kind: "unknown",
      identity: { comm: "rootlessport", pid: 42 },
      peer: { kind: "runtime", dataRoot: "/roots/peer", dataRootState: "missing" },
    });
    expect(body).toBe(
      "Port 443 is in use by another Lando install's runtime (data root /roots/peer, missing); using 8443. The alternate URL is available; run lando info to see it.",
    );
  });

  test("carries a peer holder through fallbackPortNotices", () => {
    const notices = fallbackPortNotices({
      bindAddress: "127.0.0.1",
      http: {
        preferred: 80,
        chosen: 8080,
        reason: "occupied",
        holder: {
          holder: "rootlessport",
          holderPid: 42,
          peer: { kind: "runtime", dataRoot: "/roots/peer", dataRootState: "unknown" },
        },
      },
      https: { preferred: 443, chosen: 443, reason: undefined, holder: {} },
    });
    expect(notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringContaining(
          "Port 80 is in use by another Lando install's runtime (data root /roots/peer, unknown); using 8080.",
        ),
      },
    ]);
  });
});

describe("warningFromHolder", () => {
  test("classifies nginx from comm", () => {
    // Given: holder comm is nginx.
    // When: warningFromHolder runs.
    const body = warningFromHolder(80, 8080, { holder: "nginx" });
    // Then: the known-service nginx identity is shown with the alternate URL.
    expect(body).toContain("nginx");
    expect(body).toContain("alternate URL is available");
  });
});
