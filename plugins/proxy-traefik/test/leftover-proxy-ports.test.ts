import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { HostPlatform } from "@lando/sdk/schema";
import { Effect } from "effect";

import {
  type LoopbackPortReaders,
  type LoopbackPortSnapshot,
  makeLeftoverProxyPortsCheck,
} from "../src/leftover-proxy-ports.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "../src/ports.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";

const LOOPBACK_HOST = "127.0.0.1" as const;

const snapshot = (
  port: number,
  fields: Omit<LoopbackPortSnapshot, "port" | "host">,
): LoopbackPortSnapshot => ({
  port,
  host: LOOPBACK_HOST,
  ...fields,
});

const free = (port: number): LoopbackPortSnapshot => snapshot(port, { listening: false });

const leftover = (port: number): LoopbackPortSnapshot =>
  snapshot(port, { listening: true, comm: "rootlessport", kind: "leftover-rootlessport" });

const healthy = (port: number): LoopbackPortSnapshot =>
  snapshot(port, { listening: true, comm: "rootlessport", kind: "healthy-proxy" });

const foreign = (port: number): LoopbackPortSnapshot =>
  snapshot(port, { listening: true, comm: "nginx", kind: "foreign" });

const otherDataRoot = (
  port: number,
  ownerRuntimeBinDir = "/other/share/lando/runtime/bin",
): LoopbackPortSnapshot =>
  snapshot(port, {
    listening: true,
    comm: "rootlessport",
    kind: "other-data-root-forwarder",
    ownerRuntimeBinDir,
    pid: 4242,
    exe: `${ownerRuntimeBinDir}/rootlessport`,
  });

const unknown = (port: number): LoopbackPortSnapshot => snapshot(port, { listening: true, kind: "unknown" });

const chosenPair = { httpPort: 8080, httpsPort: 8443 } as const;

const readersFor = (ports: Readonly<Record<number, LoopbackPortSnapshot>>): LoopbackPortReaders => ({
  readPort: async (port) => ports[port] ?? free(port),
});

const runCheck = (
  readers: LoopbackPortReaders,
  platform: HostPlatform = "linux",
  ports?: { readonly httpPort: number; readonly httpsPort: number },
  userDataRoot?: string,
) =>
  Effect.runPromise(
    makeLeftoverProxyPortsCheck(readers, ports).run({
      providerId: "lando",
      platform,
      env: {},
      userDataRoot,
      binDir: undefined,
      stateDir: undefined,
    }),
  );

const withAcquisitionFile = (state: {
  readonly mode: string;
  readonly httpPort?: number;
  readonly httpsPort?: number;
  readonly bindHttpPort?: number;
  readonly bindHttpsPort?: number;
}): { readonly userDataRoot: string; readonly cleanup: () => void } => {
  const userDataRoot = mkdtempSync(join(tmpdir(), "lando-leftover-acq-"));
  const paths = makeLandoPaths({ userDataRoot, platform: "linux" });
  const stateFile = acquisitionStateFile({
    platform: paths.platform,
    globalAppRoot: paths.globalAppRoot,
  });
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(state)}\n`);
  return {
    userDataRoot,
    cleanup: () => rmSync(userDataRoot, { recursive: true, force: true }),
  };
};

const joinedSolutions = (
  solutions: ReadonlyArray<{ readonly description: string; readonly command?: string | undefined }>,
) => solutions.map((solution) => `${solution.description} ${solution.command ?? ""}`).join(" ");

describe("makeLeftoverProxyPortsCheck", () => {
  test("warns when HTTP loopback is held by leftover rootlessport", async () => {
    // Given: 127.0.0.1:TRAEFIK_HTTP_PORT is listening as leftover rootlessport.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: one warn names the leftover HTTP port and offers three remediations.
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      name: "proxy-loopback-ports",
      status: "warn",
      severity: "warn",
    });
    expect(reports[0]?.context.host).toBe(LOOPBACK_HOST);
    expect(reports[0]?.context.ports).toContain(String(TRAEFIK_HTTP_PORT));
    expect(reports[0]?.solutions).toHaveLength(3);
    const remediation = joinedSolutions(reports[0]?.solutions ?? []);
    expect(remediation).toContain("lando global:stop");
    expect(remediation).toContain("rootlessport");
    expect(remediation).toContain("lando setup");
  });

  test("collapses leftover HTTP and TLS ports into one report", async () => {
    // Given: both Traefik loopback ports are leftover rootlessport holders.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: leftover(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: a single report lists both ports in HTTP-then-TLS order.
    expect(reports).toHaveLength(1);
    expect(reports[0]?.context.ports).toEqual([String(TRAEFIK_HTTP_PORT), String(TRAEFIK_HTTPS_PORT)]);
  });

  test("reports leftover TLS without listing the free HTTP port", async () => {
    // Given: only the TLS loopback port is leftover rootlessport.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: free(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: leftover(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: the report names only the TLS port.
    expect(reports).toHaveLength(1);
    expect(reports[0]?.context.ports).toEqual([String(TRAEFIK_HTTPS_PORT)]);
    expect(reports[0]?.context.ports).not.toContain(String(TRAEFIK_HTTP_PORT));
  });

  test("returns no reports when both loopback ports are free", async () => {
    // Given: neither Traefik loopback port is listening.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: free(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: leftover-port warning is absent.
    expect(reports).toEqual([]);
  });

  test("returns no reports when a foreign process holds the ports", async () => {
    // Given: nginx is listening on both Traefik loopback ports.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: foreign(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: foreign(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: a foreign holder is not a leftover-proxy warning.
    expect(reports).toEqual([]);
  });

  test("returns no reports when a healthy proxy holds the ports", async () => {
    // Given: a healthy proxy is listening even though comm is rootlessport.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: healthy(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: healthy(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: a classified healthy proxy is not leftover.
    expect(reports).toEqual([]);
  });

  test("returns no reports when the holder is unknown", async () => {
    // Given: both ports are listening with an unknown holder.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: unknown(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: unknown(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs.
    const reports = await runCheck(readers);

    // Then: an unknown holder never creates a leftover warning.
    expect(reports).toEqual([]);
  });

  test("still reports leftover ports on darwin", async () => {
    // Given: leftover rootlessport on darwin loopback.
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs on darwin.
    const reports = await runCheck(readers, "darwin");

    // Then: platform does not suppress an injected leftover.
    expect(reports).toHaveLength(1);
    expect(reports[0]?.name).toBe("proxy-loopback-ports");
    expect(reports[0]?.context.ports).toContain(String(TRAEFIK_HTTP_PORT));
  });

  test("exposes a always-relevant proxy-loopback-ports contribution", () => {
    // Given: leftover-port readers for contribution metadata.
    const readers = readersFor({});

    // When: the doctor contribution is constructed.
    const check = makeLeftoverProxyPortsCheck(readers);

    // Then: the contribution id is fixed and relevant is unset.
    expect(check.id).toBe("proxy-loopback-ports");
    expect(check.relevant).toBeUndefined();
  });

  test("probes persisted HTTPS with https role, not last-fallback port identity", async () => {
    // Given: a persisted 8080/8443 pair and a reader that records the role.
    const probed: Array<{ readonly port: number; readonly role: string | undefined }> = [];
    const readers: LoopbackPortReaders = {
      readPort: async (port, _platform, role) => {
        probed.push({ port, role });
        return free(port);
      },
    };

    // When: the doctor contribution runs against the persisted pair.
    await runCheck(readers, "linux", chosenPair);

    // Then: HTTPS is probed by role on 8443, not by port===38443.
    expect(probed).toHaveLength(2);
    expect(probed).toContainEqual({ port: chosenPair.httpPort, role: "http" });
    expect(probed).toContainEqual({ port: chosenPair.httpsPort, role: "https" });
  });

  test("warns when leftover rootlessport holds the persisted HTTP port", async () => {
    // Given: 127.0.0.1:8080 is leftover rootlessport and last-fallback 38080 is also leftover.
    const readers = readersFor({
      [chosenPair.httpPort]: leftover(chosenPair.httpPort),
      [chosenPair.httpsPort]: free(chosenPair.httpsPort),
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs against the persisted pair.
    const reports = await runCheck(readers, "linux", chosenPair);

    // Then: one warn names only the persisted HTTP port.
    expect(reports).toHaveLength(1);
    expect(reports[0]?.context.ports).toEqual([String(chosenPair.httpPort)]);
    expect(reports[0]?.context.ports).not.toContain(String(TRAEFIK_HTTP_PORT));
  });

  test("collapses leftover persisted HTTP and TLS ports into one report", async () => {
    // Given: both persisted Traefik ports are leftover rootlessport holders.
    const readers = readersFor({
      [chosenPair.httpPort]: leftover(chosenPair.httpPort),
      [chosenPair.httpsPort]: leftover(chosenPair.httpsPort),
    });

    // When: the doctor contribution runs against the persisted pair.
    const reports = await runCheck(readers, "linux", chosenPair);

    // Then: a single report lists both persisted ports in HTTP-then-TLS order.
    expect(reports).toHaveLength(1);
    expect(reports[0]?.context.ports).toEqual([String(chosenPair.httpPort), String(chosenPair.httpsPort)]);
  });

  test("does not warn when leftover is only on last-fallback ports", async () => {
    // Given: leftover rootlessport on 38080/38443 while Traefik publishes 8080/8443.
    const readers = readersFor({
      [chosenPair.httpPort]: free(chosenPair.httpPort),
      [chosenPair.httpsPort]: free(chosenPair.httpsPort),
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: leftover(TRAEFIK_HTTPS_PORT),
    });

    // When: the doctor contribution runs against the persisted pair.
    const reports = await runCheck(readers, "linux", chosenPair);

    // Then: last-fallback leftover is not this check.
    expect(reports).toEqual([]);
  });

  test("does not warn when a healthy Traefik answers on persisted ports", async () => {
    // Given: another instance's healthy Traefik is listening via rootlessport on 8080/8443.
    const readers = readersFor({
      [chosenPair.httpPort]: healthy(chosenPair.httpPort),
      [chosenPair.httpsPort]: healthy(chosenPair.httpsPort),
    });

    // When: the doctor contribution runs against the persisted pair.
    const reports = await runCheck(readers, "linux", chosenPair);

    // Then: a classified healthy proxy is not leftover rootlessport.
    expect(reports).toEqual([]);
  });

  test("does not warn when a foreign or unknown holder occupies persisted ports", async () => {
    // Given: nginx and an unknown holder occupy the persisted pair.
    const readers = readersFor({
      [chosenPair.httpPort]: foreign(chosenPair.httpPort),
      [chosenPair.httpsPort]: unknown(chosenPair.httpsPort),
    });

    // When: the doctor contribution runs against the persisted pair.
    const reports = await runCheck(readers, "linux", chosenPair);

    // Then: foreign and unknown holders are not leftover-proxy warnings.
    expect(reports).toEqual([]);
  });

  test("probes fallback ports from the acquisition file without an override", async () => {
    // Given: persisted fallback 8080/8443 on disk; leftover on 8080 and last-fallback 38080.
    const acquisition = withAcquisitionFile({
      mode: "fallback",
      httpPort: 8080,
      httpsPort: 8443,
    });
    const readers = readersFor({
      8080: leftover(8080),
      8443: free(8443),
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    try {
      // When: the production check reads the acquisition file (no ports override).
      const reports = await runCheck(readers, "linux", undefined, acquisition.userDataRoot);

      // Then: leftover is the persisted HTTP port, not last-fallback 38080.
      expect(reports).toHaveLength(1);
      expect(reports[0]?.context.ports).toEqual(["8080"]);
      expect(reports[0]?.context.ports).not.toContain(String(TRAEFIK_HTTP_PORT));
    } finally {
      acquisition.cleanup();
    }
  });

  test("probes socket-helper bind hops from the acquisition file", async () => {
    // Given: socket-helper advertises 80/443 and binds 8080/8443; leftover on the bind hop and on 80.
    const acquisition = withAcquisitionFile({
      mode: "socket-helper",
      httpPort: 80,
      httpsPort: 443,
      bindHttpPort: 8080,
      bindHttpsPort: 8443,
    });
    const readers = readersFor({
      80: leftover(80),
      443: free(443),
      8080: leftover(8080),
      8443: free(8443),
    });

    try {
      // When: the production check reads the acquisition file (no ports override).
      const reports = await runCheck(readers, "linux", undefined, acquisition.userDataRoot);

      // Then: leftover is the bind hop, not the advertised 80/443 listen ports.
      expect(reports).toHaveLength(1);
      expect(reports[0]?.context.ports).toEqual(["8080"]);
    } finally {
      acquisition.cleanup();
    }
  });
  test("reports another data root live forwarder without leftover kill remediation", async () => {
    const ownerBin = "/home/user/.local/share/lando-other/runtime/bin";
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: otherDataRoot(TRAEFIK_HTTP_PORT, ownerBin),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });

    const thisRoot = mkdtempSync(join(tmpdir(), "lando-leftover-this-"));
    try {
      const reports = await runCheck(readers, "linux", undefined, thisRoot);

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        name: "proxy-loopback-ports",
        status: "warn",
        severity: "warn",
        runtimeStatus: "other-data-root-forwarder",
        runtime: { running: true },
      });
      expect(reports[0]?.context.ports).toEqual([String(TRAEFIK_HTTP_PORT)]);
      expect(reports[0]?.context.ownerRuntimeBinDir).toBe(ownerBin);
      const remediation = joinedSolutions(reports[0]?.solutions ?? []);
      expect(remediation).toContain("Another Lando data root");
      expect(remediation).toContain(ownerBin);
      expect(remediation).not.toContain("lando global:stop");
      expect(remediation).not.toContain("terminate the leftover");
      expect(remediation).not.toContain("lando setup");
    } finally {
      rmSync(thisRoot, { recursive: true, force: true });
    }
  });

  test("keeps leftover kill remediation when exe is under this runtimeBinDir", async () => {
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: free(TRAEFIK_HTTPS_PORT),
    });
    const thisRoot = mkdtempSync(join(tmpdir(), "lando-leftover-ours-"));
    try {
      const reports = await runCheck(readers, "linux", undefined, thisRoot);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.runtimeStatus).toBe("leftover-rootlessport");
      const remediation = joinedSolutions(reports[0]?.solutions ?? []);
      expect(remediation).toContain("lando global:stop");
      expect(remediation).toContain("rootlessport");
    } finally {
      rmSync(thisRoot, { recursive: true, force: true });
    }
  });

  test("emits both leftover and other-data-root reports when ports differ in origin", async () => {
    const ownerBin = "/var/tmp/other-lando/runtime/bin";
    const readers = readersFor({
      [TRAEFIK_HTTP_PORT]: leftover(TRAEFIK_HTTP_PORT),
      [TRAEFIK_HTTPS_PORT]: otherDataRoot(TRAEFIK_HTTPS_PORT, ownerBin),
    });

    const reports = await runCheck(readers);
    expect(reports).toHaveLength(2);
    expect(reports[0]?.runtimeStatus).toBe("leftover-rootlessport");
    expect(reports[0]?.context.ports).toEqual([String(TRAEFIK_HTTP_PORT)]);
    expect(reports[1]?.runtimeStatus).toBe("other-data-root-forwarder");
    expect(reports[1]?.context.ports).toEqual([String(TRAEFIK_HTTPS_PORT)]);
    const otherRemediation = joinedSolutions(reports[1]?.solutions ?? []);
    expect(otherRemediation).not.toContain("lando global:stop");
  });

  test("system reader classifies other-root exe via runtimeBinDir from makeLandoPaths", async () => {
    const seen: Array<string | undefined> = [];
    const ownerBin = "/isolated/other/runtime/bin";
    const readers: LoopbackPortReaders = {
      readPort: async (port, _platform, _role, runtimeBinDir) => {
        seen.push(runtimeBinDir);
        if (port === TRAEFIK_HTTP_PORT) return otherDataRoot(port, ownerBin);
        return free(port);
      },
    };
    const thisRoot = mkdtempSync(join(tmpdir(), "lando-leftover-derive-"));
    try {
      const reports = await runCheck(readers, "linux", undefined, thisRoot);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toBe(join(thisRoot, "runtime", "bin"));
      expect(reports).toHaveLength(1);
      expect(reports[0]?.runtimeStatus).toBe("other-data-root-forwarder");
    } finally {
      rmSync(thisRoot, { recursive: true, force: true });
    }
  });
});
