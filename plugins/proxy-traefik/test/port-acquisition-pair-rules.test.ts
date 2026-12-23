import { describe, expect, test } from "bun:test";
import { ProxySetupError, RouterPortPinMismatch, RouterPortsExhausted } from "@lando/sdk/errors";
import { DEFAULT_ROUTER_HTTPS_PORTS, DEFAULT_ROUTER_HTTP_PORTS } from "@lando/sdk/schema";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { type BindOutcome, LOOPBACK_HOST, classifyAcquisition } from "../src/port-acquisition.ts";
import { noticeText } from "../src/port-acquisition-notices.ts";
import { persistPortAcquisition, writeAcquisitionState } from "../src/port-acquisition-state.ts";
import type { TraefikProxyDependencies } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const free: BindOutcome = { kind: "success" };
const busy: BindOutcome = { kind: "EADDRINUSE", code: "EADDRINUSE" };
const failureForward = { kind: "failure" } as const;

const memoryFileSystem = () => {
  const files = new Map<string, string>();
  return {
    files,
    fileSystem: {
      mkdir: () => Effect.void,
      exists: (path: string) => Effect.succeed(files.has(path)),
      readDir: () => Effect.succeed([]),
      readText: (path: string) =>
        files.has(path) ? Effect.succeed(files.get(path) ?? "") : Effect.fail(new Error(path)),
      writeAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      remove: (path: string) => Effect.sync(() => void files.delete(path)),
    },
  };
};

const makeDeps = (
  overrides: Partial<TraefikProxyDependencies> & {
    readonly occupied?: ReadonlySet<number>;
    readonly owned?: ReadonlySet<number>;
    readonly traefikState?: "running" | "stopped";
  } = {},
) => {
  const { fileSystem } = memoryFileSystem();
  const occupied = overrides.occupied ?? new Set<number>();
  const owned = overrides.owned ?? new Set<number>();
  const deps: TraefikProxyDependencies = {
    stateStore: makeAckStore([]),
    certificateAuthority: makeTestCertificateAuthority(),
    fileSystem,
    paths: overrides.paths ?? { platform: "linux", globalAppRoot: "/lando/global" },
    globalApp: {
      ensureRunning: () => Effect.succeed([]),
      observePublishPorts: (_service, ports) => {
        const list = ports.filter((port) => owned.has(port));
        return Effect.succeed({ owned: list, running: list });
      },
      ownedPublishPorts: (_service, ports) => Effect.succeed(ports.filter((port) => owned.has(port))),
    },
    readTraefikState: () => Effect.succeed(overrides.traefikState ?? "stopped"),
    probeBind: (_host, port) => Effect.succeed(occupied.has(port) ? busy : free),
    ...overrides,
  };
  return { deps, fileSystem };
};

describe("router port pair rules in acquisition", () => {
  test.each([
    { label: "equal preferred ports 8080/8080", httpTryList: [8080, 8000], httpsTryList: [8080, 8443] },
    { label: "swapped 443/80", httpTryList: [443, 8080], httpsTryList: [80, 8443] },
    { label: "httpPort 443 with custom httpsPort", httpTryList: [443, 8080], httpsTryList: [8443, 4443] },
    { label: "httpsPort 80 with custom httpPort", httpTryList: [8080, 8000], httpsTryList: [80, 8443] },
  ])(
    "classifyAcquisition refuses $label with ProxySetupError naming both keys",
    ({ httpTryList, httpsTryList }) => {
      let caught: unknown;
      try {
        classifyAcquisition({
          platform: "linux",
          helperInstalled: false,
          socketsActive: false,
          http: { bind: free, forward: failureForward },
          https: { bind: free, forward: failureForward },
          httpTryList,
          httpsTryList,
          bindAddress: LOOPBACK_HOST,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProxySetupError);
      if (caught instanceof ProxySetupError) {
        expect(caught.message).toContain("router.httpPort");
        expect(caught.message).toContain("router.httpsPort");
      }
    },
  );

  test("httpsPort 8080 with 80 busy gives HTTP 8000 and HTTPS 8080, keeping HTTPS on its preferred port", () => {
    const decision = classifyAcquisition({
      platform: "linux",
      helperInstalled: false,
      socketsActive: false,
      http: { bind: busy, forward: failureForward },
      https: { bind: free, forward: failureForward },
      httpBinds: { 80: busy, 8080: free, 8000: free },
      httpsBinds: { 8080: free, 8443: free },
      httpTryList: [...DEFAULT_ROUTER_HTTP_PORTS],
      httpsTryList: [8080, ...DEFAULT_ROUTER_HTTPS_PORTS.slice(1)],
      bindAddress: LOOPBACK_HOST,
    });
    expect({ httpPort: decision.httpPort, httpsPort: decision.httpsPort }).toEqual({
      httpPort: 8000,
      httpsPort: 8080,
    });
    expect(decision.fingerprint.http).toEqual([...DEFAULT_ROUTER_HTTP_PORTS]);
    expect(decision.fingerprint.https).toEqual([8080, ...DEFAULT_ROUTER_HTTPS_PORTS.slice(1)]);
    expect(decision.notices.map(noticeText).join("\n")).not.toContain("8080 is in use");
  });

  test("HTTP [80 busy, 8080] and HTTPS [8080, 8443] gives 8080/8443 without claiming 8080 is occupied", () => {
    const decision = classifyAcquisition({
      platform: "linux",
      helperInstalled: false,
      socketsActive: false,
      http: { bind: busy, forward: failureForward },
      https: { bind: free, forward: failureForward },
      httpBinds: { 80: busy, 8080: free },
      httpsBinds: { 8080: free, 8443: free },
      httpTryList: [80, 8080],
      httpsTryList: [8080, 8443],
      bindAddress: LOOPBACK_HOST,
    });
    expect({ httpPort: decision.httpPort, httpsPort: decision.httpsPort }).toEqual({
      httpPort: 8080,
      httpsPort: 8443,
    });
    expect(decision.fallbackReasons?.https).not.toBe("occupied");
    const text = decision.notices.map(noticeText).join("\n");
    expect(text).toContain("Port 80 is in use");
    expect(text).not.toContain("Port 8080 is in use");
  });

  test("fallback selection skips 443 for HTTP and 80 for HTTPS", () => {
    const decision = classifyAcquisition({
      platform: "linux",
      helperInstalled: false,
      socketsActive: false,
      http: { bind: busy, forward: failureForward },
      https: { bind: busy, forward: failureForward },
      httpBinds: { 80: busy, 443: free, 8080: free },
      httpsBinds: { 443: busy, 80: free, 8443: free },
      httpTryList: [80, 443, 8080],
      httpsTryList: [443, 80, 8443],
      bindAddress: LOOPBACK_HOST,
    });
    expect({ httpPort: decision.httpPort, httpsPort: decision.httpsPort }).toEqual({
      httpPort: 8080,
      httpsPort: 8443,
    });
  });

  test("exhausts when the only free fallback port is identical for both schemes", () => {
    expect(() =>
      classifyAcquisition({
        platform: "linux",
        helperInstalled: false,
        socketsActive: false,
        http: { bind: busy, forward: failureForward },
        https: { bind: busy, forward: failureForward },
        httpBinds: { 80: busy, 9000: free },
        httpsBinds: { 443: busy, 9000: free },
        httpTryList: [80, 9000],
        httpsTryList: [443, 9000],
        bindAddress: LOOPBACK_HOST,
      }),
    ).toThrow(RouterPortsExhausted);
  });

  test("persistPortAcquisition fails fresh merged clash and names both keys and sources", async () => {
    const { deps } = makeDeps({
      router: { httpPort: 8443, httpsPort: 8443 },
      routerPin: { httpPort: 8443 },
    });
    const result = await Effect.runPromise(Effect.result(persistPortAcquisition(deps)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(result.failure).toBeInstanceOf(ProxySetupError);
    if (result.failure instanceof ProxySetupError) {
      expect(result.failure.message).toContain("router.httpPort");
      expect(result.failure.message).toContain("router.httpsPort");
      expect(result.failure.message).toContain("Landofile");
      expect(result.failure.message).toContain("global config");
    }
  });

  test("persistPortAcquisition checks Landofile pin against running pair before rejecting merged clash", async () => {
    const { deps, fileSystem } = makeDeps({
      router: { httpPort: 8443, httpsPort: 8443 },
      routerPin: { httpPort: 8443 },
      occupied: new Set([8080, 4443]),
      owned: new Set([8080, 4443]),
      traefikState: "running",
    });
    await Effect.runPromise(
      writeAcquisitionState(fileSystem, deps.paths, {
        mode: "fallback",
        httpPort: 8080,
        httpsPort: 4443,
        fallbackReasons: { http: "occupied", https: "occupied" },
        fingerprint: {
          http: [...DEFAULT_ROUTER_HTTP_PORTS],
          https: [8443, ...DEFAULT_ROUTER_HTTPS_PORTS.slice(1)],
          bindAddress: LOOPBACK_HOST,
        },
        helperInstalled: false,
        socketsActive: false,
      }),
    );
    const result = await Effect.runPromise(Effect.result(persistPortAcquisition(deps)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(RouterPortPinMismatch);
    }
  });

  test("persistPortAcquisition reuses a valid running 8443/4443 pair matching a Landofile pin despite merged clash", async () => {
    const { deps, fileSystem } = makeDeps({
      router: { httpPort: 8443, httpsPort: 8443 },
      routerPin: { httpPort: 8443 },
      occupied: new Set([8443, 4443]),
      owned: new Set([8443, 4443]),
      traefikState: "running",
    });
    await Effect.runPromise(
      writeAcquisitionState(fileSystem, deps.paths, {
        mode: "fallback",
        httpPort: 8443,
        httpsPort: 4443,
        fallbackReasons: { https: "occupied" },
        fingerprint: {
          http: [8443, ...DEFAULT_ROUTER_HTTP_PORTS.slice(1)],
          https: [8443, ...DEFAULT_ROUTER_HTTPS_PORTS.slice(1)],
          bindAddress: LOOPBACK_HOST,
        },
        helperInstalled: false,
        socketsActive: false,
      }),
    );
    const result = await Effect.runPromise(Effect.result(persistPortAcquisition(deps)));
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect({ httpPort: result.success.httpPort, httpsPort: result.success.httpsPort }).toEqual({
        httpPort: 8443,
        httpsPort: 4443,
      });
    }
  });

  test("persistPortAcquisition does not reuse a retained recorded pair that breaks the rules", async () => {
    const { deps, fileSystem } = makeDeps({
      occupied: new Set([8080]),
      owned: new Set([8080]),
      traefikState: "running",
    });
    await Effect.runPromise(
      writeAcquisitionState(fileSystem, deps.paths, {
        mode: "fallback",
        httpPort: 8080,
        httpsPort: 8080,
        fallbackReasons: { http: "occupied", https: "occupied" },
        fingerprint: {
          http: [...DEFAULT_ROUTER_HTTP_PORTS],
          https: [...DEFAULT_ROUTER_HTTPS_PORTS],
          bindAddress: LOOPBACK_HOST,
        },
        helperInstalled: false,
        socketsActive: false,
      }),
    );
    const result = await Effect.runPromise(persistPortAcquisition(deps));
    expect(result.httpPort).not.toBe(result.httpsPort);
    expect({ httpPort: result.httpPort, httpsPort: result.httpsPort }).toEqual({
      httpPort: 80,
      httpsPort: 443,
    });
  });

  test("Windows extra candidates participate in distinct-pair fallback selection", async () => {
    const allDefaultHttpOccupied = new Set<number>(DEFAULT_ROUTER_HTTP_PORTS);
    const { deps } = makeDeps({
      paths: { platform: "win32", globalAppRoot: "C:\\lando\\global" },
      router: { httpsPort: 48081 },
      occupied: allDefaultHttpOccupied,
    });
    const result = await Effect.runPromise(persistPortAcquisition(deps));
    expect({ httpPort: result.httpPort, httpsPort: result.httpsPort }).toEqual({
      httpPort: 58081,
      httpsPort: 48081,
    });
    expect(result.fingerprint.http).toContain(48081);
    expect(result.fingerprint.http).toContain(58081);
  });
});
