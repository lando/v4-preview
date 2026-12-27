import { describe, expect, test } from "bun:test";
import type { LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type BindOutcome,
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  DEFAULT_HTTPS_TRY_LIST,
  DEFAULT_HTTP_TRY_LIST,
} from "../src/port-acquisition.ts";
import type { ProcWalk } from "../src/proc-walk.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import { activeHelper } from "./port-acquisition-record-fixture.ts";
import { config, harness, installedHelper } from "./socket-proxy-plan-fixture.ts";

const EVERY_CANDIDATE = new Set([
  ...DEFAULT_HTTP_TRY_LIST,
  ...DEFAULT_BACKEND_HTTP_TRY_LIST,
  ...DEFAULT_HTTPS_TRY_LIST,
  ...DEFAULT_BACKEND_HTTPS_TRY_LIST,
]);
const BACKENDS = [...DEFAULT_BACKEND_HTTP_TRY_LIST, ...DEFAULT_BACKEND_HTTPS_TRY_LIST];

/** `/proc` as systemd's lando-proxy socket units listening on 80 and 443 leave it. */
const helperListeningProc = (listening: boolean, reads: string[]): ProcWalk => {
  const listen = (port: number, inode: number) =>
    `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode}`;
  const files = new Map<string, string>([
    ["/proc/net/tcp", `  sl  local_address\n${listening ? `${listen(80, 801)}\n${listen(443, 4431)}` : ""}`],
    ["/proc/1/comm", "systemd\n"],
    ["/proc/1/cgroup", "0::/system.slice/lando-proxy-http.service\n"],
  ]);
  const links = new Map([
    ["/proc/1/fd/3", "socket:[801]"],
    ["/proc/1/fd/4", "socket:[4431]"],
  ]);
  return {
    names: async (path) => {
      reads.push(path);
      return path === "/proc" ? ["1"] : path === "/proc/1/fd" ? ["3", "4"] : undefined;
    },
    text: async (path) => files.get(path),
    link: async (path) => links.get(path),
  };
};

const router = async (setup: {
  readonly helper: "owned" | "absent";
  /** Whether `/proc` shows the helper's sockets on 80/443; defaults to whether it is installed. */
  readonly listening?: "owned" | "absent";
  readonly record: object;
  readonly occupied: readonly number[];
  readonly denied?: readonly number[];
  readonly owned: readonly number[];
}) => {
  const { dependencies, files, paths } = harness(setup.helper === "owned" ? await installedHelper() : {});
  const { classifyOverride: _realProbes, ...socketProxy } = dependencies.socketProxy;
  files.set(acquisitionStateFile(paths), `${JSON.stringify(setup.record)}\n`);
  const probedPorts: number[] = [];
  const events: LandoEvent[] = [];
  const bind = (port: number): BindOutcome =>
    setup.denied?.includes(port) === true
      ? { kind: "EACCES", code: "EACCES" }
      : setup.occupied.includes(port)
        ? { kind: "EADDRINUSE", code: "EADDRINUSE" }
        : { kind: "success" };
  const owned = (ports: readonly number[]) => ports.filter((port) => setup.owned.includes(port));
  const procReads: string[] = [];
  const service = makeTraefikRouterService({
    ...dependencies,
    events: { publish: (event) => Effect.sync(() => void events.push(event)) },
    socketProxy,
    procWalk: helperListeningProc((setup.listening ?? setup.helper) === "owned", procReads),
    probeBind: (_host, port) =>
      Effect.sync(() => {
        probedPorts.push(port);
        return bind(port);
      }),
    globalApp: {
      ...dependencies.globalApp,
      ownedPublishPorts: (_service, ports) => Effect.succeed(owned(ports)),
      observePublishPorts: (_service, ports) =>
        Effect.succeed({ owned: owned(ports), running: owned(ports) }),
    },
  });
  const prepare = service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");
  return {
    probedPorts,
    procReads,
    events,
    service,
    prepare: () => Effect.runPromise(prepare(config)),
    selection: () => Effect.runPromise(service.portSelection ?? Effect.succeed(undefined)),
  };
};

describe("router port probes on socket-helper reuse (#3112)", () => {
  test("reusing a verified helper probes only its public ports and recorded hops", async () => {
    // Given
    const f = await router({
      helper: "owned",
      record: activeHelper,
      occupied: [80, 443, 38080, 38443],
      owned: [38080, 38443],
    });
    // When
    await f.prepare();
    // Then
    expect(new Set(f.probedPorts)).toEqual(new Set([80, 443, 38080, 38443]));
    expect(await f.selection()).toMatchObject({ mode: "helper", http: { port: 80 }, https: { port: 443 } });
  });

  test("a helper whose recorded hop this router no longer owns falls back to probing every candidate", async () => {
    // Given
    const f = await router({
      helper: "owned",
      record: activeHelper,
      occupied: [80, 443, 38080, 38443],
      owned: [38080],
    });
    // When
    await f.prepare();
    // Then
    expect(f.procReads).toEqual(["/proc", "/proc/1/fd"]);
    expect(new Set(f.probedPorts)).toEqual(EVERY_CANDIDATE);
    expect(await f.selection()).toMatchObject({
      mode: "fallback",
      http: { port: 8080 },
      https: { port: 8443 },
    });
  });
});

describe("router port probes on reuse while ports 80 and 443 need a helper (#3112)", () => {
  const deniedFallback = {
    mode: "fallback",
    httpPort: 8080,
    httpsPort: 8443,
    fingerprint: activeHelper.fingerprint,
    fallbackReasons: { http: "permission-denied", https: "permission-denied" },
    helperInstalled: false,
    socketsActive: false,
  };

  test("app start probes the reused pair, the preferred ports, and only the helper's backend candidates", async () => {
    // Given
    const f = await router({
      helper: "absent",
      record: deniedFallback,
      denied: [80, 443],
      occupied: [8080, 8443],
      owned: [8080, 8443],
    });
    // When
    await f.prepare();
    // Then
    expect(new Set(f.probedPorts)).toEqual(new Set([80, 443, 8080, 8443, ...BACKENDS]));
    expect(await f.selection()).toMatchObject({
      mode: "fallback",
      http: { port: 8080, fallbackReason: "permission-denied" },
      https: { port: 8443, fallbackReason: "permission-denied" },
    });
    expect(f.events).toContainEqual(
      expect.objectContaining({
        code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
        context: expect.objectContaining({ reason: "setup-needed" }),
      }),
    );
  });

  test("doctor --fix (configure) probes every candidate even when the pair is reusable", async () => {
    // Given
    const f = await router({
      helper: "absent",
      record: deniedFallback,
      denied: [80, 443],
      occupied: [8080, 8443],
      owned: [8080, 8443],
    });
    // When
    await Effect.runPromise(Effect.scoped(f.service.setup(config, { intent: "configure" })));
    // Then
    expect(new Set(f.probedPorts)).toEqual(EVERY_CANDIDATE);
  });
});

describe("helper planning names the holder of a refused preferred port", () => {
  test.each([
    { name: "this root's helper serves 80 and 443", listening: "owned", planned: 0 },
    { name: "nothing serves 80 and 443", listening: "absent", planned: 1 },
  ] as const)(
    "an unprivileged EACCES on 80/443 plans no helper change only when $name",
    async ({ listening, planned }) => {
      // Given: an unprivileged bind to a port the helper's socket already holds fails with EACCES.
      const f = await router({
        helper: "owned",
        listening,
        record: activeHelper,
        denied: [80, 443],
        occupied: [38080, 38443],
        owned: [38080, 38443],
      });
      // When
      const changes = await Effect.runPromise(f.service.planHostChanges?.(config) ?? Effect.succeed([]));
      // Then
      expect(changes).toHaveLength(planned);
    },
  );
});
