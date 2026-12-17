import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RouterPortsExhausted } from "@lando/sdk/errors";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { enrichRouterPortsExhausted } from "../src/exhausted-port-holders.ts";
import type { BindOutcome, EngineVerdict } from "../src/port-acquisition.ts";
import {
  bindAddressesOverlap,
  containerPublishCandidates,
  dataRootStateOf,
} from "../src/port-acquisition-holders.ts";
import { withPortFailureReasons } from "../src/port-acquisition-types.ts";
import type { ProcWalk } from "../src/proc-walk.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { ContainerPortHolder, TraefikProxyDependencies } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const bind = (kind: BindOutcome["kind"]): BindOutcome => {
  switch (kind) {
    case "success":
      return { kind: "success" };
    case "EADDRINUSE":
      return { kind: "EADDRINUSE", code: "EADDRINUSE" };
    case "EACCES":
      return { kind: "EACCES", code: "EACCES" };
    case "other-error":
      return { kind: "other-error" };
    default: {
      const exhaustive: never = kind;
      throw new Error(`unexpected bind kind: ${String(exhaustive)}`);
    }
  }
};

type ProcFixture = {
  readonly names?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly texts?: Readonly<Record<string, string>>;
  readonly links?: Readonly<Record<string, string>>;
};

const procWalk = (fixture: ProcFixture = {}): ProcWalk => ({
  names: async (path) => fixture.names?.[path],
  text: async (path) => fixture.texts?.[path] ?? "",
  link: async (path) => fixture.links?.[path],
});

const listenerProc = (input: {
  readonly port: number;
  readonly comm: string;
  readonly pid?: string;
  readonly exe?: string;
  readonly cgroup?: string;
  readonly cmdline?: string;
  readonly unitFile?: { readonly path: string; readonly text: string };
  readonly onNames?: () => void;
}): ProcWalk => {
  const pid = input.pid ?? "42";
  const address = input.port.toString(16).toUpperCase().padStart(4, "0");
  const inode = "808080";
  return {
    names: async (path) => {
      input.onNames?.();
      if (path === "/proc") return [pid];
      if (path === `/proc/${pid}/fd`) return ["3"];
      return undefined;
    },
    text: async (path) => {
      if (path === "/proc/net/tcp") {
        return `  sl  local_address\n   0: 00000000:${address} 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 ${inode}`;
      }
      if (path === `/proc/${pid}/comm`) return `${input.comm}\n`;
      if (path === `/proc/${pid}/cmdline`) return input.cmdline;
      if (path === `/proc/${pid}/cgroup`) return input.cgroup;
      if (input.unitFile !== undefined && path === input.unitFile.path) return input.unitFile.text;
      return undefined;
    },
    link: async (path) => {
      if (path === `/proc/${pid}/fd/3`) return `socket:[${inode}]`;
      if (path === `/proc/${pid}/exe`) return input.exe;
      return undefined;
    },
  };
};

const memoryFileSystem = () => {
  const files = new Map<string, string>();
  return {
    files,
    fileSystem: {
      mkdir: () => Effect.void,
      exists: (path: string) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path: string) =>
        Effect.succeed(
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path: string) =>
        files.has(path)
          ? Effect.succeed(files.get(path) ?? "")
          : Effect.fail(new Error("missing fixture file")),
      writeAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      remove: (path: string) => Effect.sync(() => void files.delete(path)),
    },
  };
};

const deps = (overrides: Partial<TraefikProxyDependencies> = {}): TraefikProxyDependencies => ({
  stateStore: makeAckStore([]),
  certificateAuthority: makeTestCertificateAuthority(),
  fileSystem: memoryFileSystem().fileSystem,
  paths: {
    platform: "linux",
    globalAppRoot: "/lando/global",
    userDataRoot: "/lando/user-data",
  },
  globalApp: { ensureRunning: () => Effect.succeed([]) },
  procWalk: procWalk(),
  ...overrides,
});

const failure = (
  fields: Partial<{
    httpTried: ReadonlyArray<number>;
    httpsTried: ReadonlyArray<number>;
    exhausted: "http" | "https" | "both";
    portReasons: RouterPortsExhausted["portReasons"];
  }> = {},
): RouterPortsExhausted =>
  new RouterPortsExhausted({
    message: "No free host port remained on the router try list.",
    proxyId: "traefik",
    bindAddress: "127.0.0.1",
    httpTried: [...(fields.httpTried ?? [80, 8080])],
    httpsTried: [...(fields.httpsTried ?? [443, 8443])],
    exhausted: fields.exhausted ?? "both",
    ...(fields.portReasons === undefined ? {} : { portReasons: fields.portReasons }),
    remediation:
      "Set router.httpPort, router.httpsPort, or router.httpFallbacks / router.httpsFallbacks to unused host ports.",
  });

const containerHolder = (overrides: Partial<ContainerPortHolder> = {}): ContainerPortHolder => ({
  port: 80,
  containerName: "lando-global-abc--traefik",
  containerId: "abcdef1234567890",
  app: "global",
  service: "traefik",
  bindAddress: "0.0.0.0",
  dataRoot: "/tmp/old-root",
  dataRootState: "missing",
  ...overrides,
});

describe("withPortFailureReasons", () => {
  test("keeps host bind outcomes distinct from engine refusal per exhausted port", () => {
    const httpBinds = {
      80: bind("EADDRINUSE"),
      8080: bind("EACCES"),
    };
    const httpsBinds = {
      443: bind("success"),
      8443: bind("other-error"),
    };
    const verdicts = new Map<number, EngineVerdict>([
      [80, "occupied"],
      [443, "permission-denied"],
    ]);

    const stamped = withPortFailureReasons(failure({ exhausted: "both" }), {
      httpBinds,
      httpsBinds,
      verdicts,
    });

    expect(stamped.portReasons).toEqual([
      { port: 80, scheme: "http", reason: "engine-refused", hostBind: "occupied", engineVerdict: "occupied" },
      { port: 8080, scheme: "http", reason: "permission-denied", hostBind: "permission-denied" },
      { port: 443, scheme: "https", reason: "engine-refused", engineVerdict: "permission-denied" },
      { port: 8443, scheme: "https", reason: "unknown", hostBind: "unknown" },
    ]);
  });

  test("records only the exhausted scheme's tried ports", () => {
    const stamped = withPortFailureReasons(failure({ exhausted: "http" }), {
      httpBinds: { 80: bind("EADDRINUSE"), 8080: bind("EADDRINUSE") },
      httpsBinds: { 443: bind("EADDRINUSE"), 8443: bind("EADDRINUSE") },
      verdicts: new Map(),
    });

    expect(stamped.portReasons?.map(({ scheme, port }) => [scheme, port])).toEqual([
      ["http", 80],
      ["http", 8080],
    ]);
  });

  test("marks guest-occupied ports as engine-refused without claiming host occupancy", () => {
    const stamped = withPortFailureReasons(failure({ exhausted: "http" }), {
      httpBinds: { 80: bind("EADDRINUSE"), 8080: bind("success") },
      httpsBinds: {},
      verdicts: new Map(),
      guestOccupied: [80],
    });

    expect(stamped.portReasons).toEqual([
      { port: 80, scheme: "http", reason: "engine-refused", engineVerdict: "occupied" },
      { port: 8080, scheme: "http", reason: "unknown" },
    ]);
  });
});

describe("dataRootStateOf", () => {
  test("proves present, missing, malformed, and non-directory roots truthfully", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-holder-root-"));
    try {
      const dataRoot = join(root, "data");
      await mkdir(dataRoot);
      const file = join(root, "file");
      await writeFile(file, "x");
      expect(await Effect.runPromise(dataRootStateOf(dataRoot, "linux"))).toBe("present");
      expect(await Effect.runPromise(dataRootStateOf(join(root, "missing"), "linux"))).toBe("missing");
      expect(await Effect.runPromise(dataRootStateOf(join(file, "child"), "linux"))).toBe("missing");
      expect(await Effect.runPromise(dataRootStateOf(file, "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("relative/root", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("//server/share", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("C:\\lando", "linux"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf("\\server\\share", "win32"))).toBe("unknown");
      expect(await Effect.runPromise(dataRootStateOf(undefined, "linux"))).toBe("unknown");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("bindAddressesOverlap", () => {
  test.each([
    ["0.0.0.0", "127.0.0.1", true],
    ["0.0.0.0", "10.1.2.3", true],
    ["0.0.0.0", "::", true],
    ["0.0.0.0", "::1", false],
    ["::", "127.0.0.1", true],
    ["::", "::1", true],
    ["127.0.0.1", "127.0.0.1", true],
    ["0:0:0:0:0:0:0:1", "::1", true],
    ["127.0.0.1", "127.0.0.2", false],
  ])("%s overlaps %s: %s", (left, right, expected) => {
    expect(bindAddressesOverlap(left, right)).toBe(expected);
  });
});

describe("containerPublishCandidates", () => {
  test("selects running containers with matching TCP publications and overlapping binds", () => {
    const rows = [
      {
        app: AppId.make("global"),
        service: ServiceName.make("traefik"),
        providerId: ProviderId.make("lando"),
        status: "running" as const,
        containerId: "1234567890abcdef",
        nativeName: "lando-global-abc--traefik",
        labels: { "dev.lando.data-root": "/roots/peer" },
        publications: {
          status: "present" as const,
          bindings: [
            { port: 80, transport: "tcp" as const, bindAddress: "0.0.0.0", hostPort: 80 },
            { port: 53, transport: "udp" as const, bindAddress: "0.0.0.0", hostPort: 80 },
            { port: 443, transport: "tcp" as const, bindAddress: "::1", hostPort: 443 },
          ],
        },
      },
      {
        app: AppId.make("app"),
        service: ServiceName.make("web"),
        providerId: ProviderId.make("lando"),
        status: "exited" as const,
        exitCode: 0,
        containerId: "ffffffffffffffff",
        publications: {
          status: "present" as const,
          bindings: [{ port: 80, transport: "tcp" as const, bindAddress: "0.0.0.0", hostPort: 80 }],
        },
      },
      {
        app: AppId.make("app"),
        service: ServiceName.make("worker"),
        providerId: ProviderId.make("lando"),
        status: "running" as const,
        containerId: "0000000000000000",
        publications: { status: "unknown" as const },
      },
    ];

    const candidates = containerPublishCandidates({
      rows,
      ports: [80],
      bindAddress: "127.0.0.1",
    });

    expect(candidates).toEqual([
      {
        port: 80,
        containerName: "lando-global-abc--traefik",
        containerId: "1234567890abcdef",
        app: "global",
        service: "traefik",
        bindAddress: "0.0.0.0",
        dataRoot: "/roots/peer",
      },
    ]);
  });

  test("falls back to the short container id when the container has no native name", () => {
    const candidates = containerPublishCandidates({
      rows: [
        {
          app: AppId.make("app"),
          service: ServiceName.make("web"),
          providerId: ProviderId.make("lando"),
          status: "running",
          containerId: "1234567890abcdef",
          publications: {
            status: "present",
            bindings: [{ port: 80, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 80 }],
          },
        },
      ],
      ports: [80],
      bindAddress: "127.0.0.1",
    });

    expect(candidates[0]?.containerName).toBe("1234567890ab");
  });
});

describe("enrichRouterPortsExhausted", () => {
  test("reports an orphaned Lando container and advises removing only orphaned containers", async () => {
    const stamped = withPortFailureReasons(failure({ exhausted: "http", httpsTried: [] }), {
      httpBinds: { 80: bind("EADDRINUSE"), 8080: bind("EADDRINUSE") },
      httpsBinds: {},
      verdicts: new Map(),
    });
    const calls: Array<{ readonly ports: ReadonlyArray<number>; readonly bindAddress: string }> = [];
    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          readPublishPortHolders: (input) => {
            calls.push({ ports: input.ports, bindAddress: input.bindAddress });
            return Effect.succeed([containerHolder()]);
          },
        }),
        stamped,
      ),
    );

    expect(calls).toEqual([{ ports: [80, 8080], bindAddress: "127.0.0.1" }]);
    expect(enriched.holders).toContainEqual({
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
    });
    expect(enriched.message).toContain("lando-global-abc--traefik");
    expect(enriched.remediation).toContain("Orphaned Lando container");
    expect(enriched.remediation).toContain("remove only the ones you no longer need");
    expect(enriched.remediation).not.toContain("rm -f");
    expect(enriched.remediation).toContain("router.httpPort");
    expect(enriched.portReasons).toEqual(stamped.portReasons);
  });

  test("prefers a container holder over a rootlessport listener on the same port", async () => {
    const cachedFailure = failure({ exhausted: "http", httpsTried: [] });
    let procNames = 0;
    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          readPublishPortHolders: () => Effect.succeed([containerHolder({ port: 80 })]),
          procWalk: listenerProc({
            port: 80,
            comm: "rootlessport",
            onNames: () => {
              procNames += 1;
            },
          }),
        }),
        cachedFailure,
      ),
    );

    const holders = enriched.holders ?? [];
    expect(holders.filter((holder) => holder.port === 80)).toHaveLength(1);
    expect(holders[0]?.kind).toBe("lando-container");
    expect(procNames).toBe(0);
  });

  test("names a conflicting host process without exposing its raw cmdline", async () => {
    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          procWalk: listenerProc({
            port: 80,
            comm: "nginx",
            cmdline: "nginx --api-token=raw-cmdline-secret",
          }),
        }),
        failure({ exhausted: "http", httpTried: [80], httpsTried: [], portReasons: [] }),
      ),
    );

    expect(enriched.holders).toEqual([
      { kind: "process", port: 80, scheme: "http", label: "nginx", process: "nginx", pid: 42 },
    ]);
    expect(JSON.stringify(enriched)).not.toContain("raw-cmdline-secret");
    expect(enriched.remediation).toContain("Stop the conflicting host process");
  });

  test("reports a peer Lando rootlessport with its derived data root and state", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-peer-root-"));
    try {
      const enriched = await Effect.runPromise(
        enrichRouterPortsExhausted(
          deps({
            paths: { platform: "linux", globalAppRoot: "/lando/global", userDataRoot: "/lando/current" },
            procWalk: listenerProc({
              port: 8080,
              comm: "rootlessport",
              exe: join(root, "runtime", "bin", "rootlessport"),
            }),
          }),
          failure({ exhausted: "http", httpTried: [8080], httpsTried: [] }),
        ),
      );

      expect(enriched.holders).toEqual([
        {
          kind: "lando-runtime",
          port: 8080,
          scheme: "http",
          process: "rootlessport",
          pid: 42,
          dataRoot: root,
          dataRootState: "present",
        },
      ]);
      expect(enriched.remediation).toContain("live Lando root");
      expect(enriched.remediation).toContain(root);
      expect(enriched.remediation).toContain("LANDO_USER_DATA_ROOT");
      expect(enriched.remediation).toContain("lando global:stop");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a symlinked data root's own runtime under the configured root", async () => {
    const outer = await mkdtemp(join(tmpdir(), "lando-holder-symlink-"));
    try {
      const realRoot = join(outer, "real-root");
      await mkdir(join(realRoot, "runtime", "bin"), { recursive: true });
      const aliasRoot = join(outer, "alias-root");
      await symlink(realRoot, aliasRoot, "dir");
      const enriched = await Effect.runPromise(
        enrichRouterPortsExhausted(
          deps({
            paths: { platform: "linux", globalAppRoot: "/lando/global", userDataRoot: aliasRoot },
            procWalk: listenerProc({
              port: 8080,
              comm: "rootlessport",
              exe: join(realRoot, "runtime", "bin", "rootlessport"),
            }),
          }),
          failure({ exhausted: "http", httpTried: [8080], httpsTried: [] }),
        ),
      );

      expect(enriched.holders).toEqual([
        {
          kind: "lando-runtime",
          port: 8080,
          scheme: "http",
          process: "rootlessport",
          pid: 42,
          dataRoot: aliasRoot,
          dataRootState: "present",
        },
      ]);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  test("advises stopping a live non-global app without suggesting lando global:stop", async () => {
    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          readPublishPortHolders: () =>
            Effect.succeed([
              containerHolder({
                port: 8080,
                containerName: "lando-myapp--web",
                app: "myapp",
                service: "web",
                dataRoot: "/roots/live",
                dataRootState: "present",
              }),
            ]),
        }),
        failure({ exhausted: "http", httpTried: [8080], httpsTried: [] }),
      ),
    );

    expect(enriched.holders).toContainEqual(
      expect.objectContaining({ kind: "lando-container", app: "myapp", service: "web" }),
    );
    expect(enriched.remediation).toContain("stop app myapp/web under /roots/live");
    expect(enriched.remediation).not.toContain("lando global:stop");
  });

  test("returns the original failure when the /proc lookup times out", async () => {
    const original = failure({ exhausted: "http", httpTried: [80], httpsTried: [] });
    const hanging: ProcWalk = {
      names: async () => undefined,
      text: async (path) =>
        path === "/proc/net/tcp" ? new Promise<string | undefined>(() => {}) : undefined,
      link: async () => undefined,
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          enrichRouterPortsExhausted(deps({ procWalk: hanging }), original),
        );
        yield* TestClock.adjust(1000);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toBe(original);
  });

  test("reports a labeled Lando socket proxy from its marked systemd unit", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-helper-root-"));
    try {
      const missingRoot = join(root, "removed-root");
      const enriched = await Effect.runPromise(
        enrichRouterPortsExhausted(
          deps({
            procWalk: listenerProc({
              port: 80,
              comm: "systemd-socket-",
              cgroup: "0::/system.slice/lando-proxy-http.service",
              unitFile: {
                path: "/etc/systemd/system/lando-proxy-http.service",
                text: `# lando-proxy-socket-helper\n# lando-data-root: ${JSON.stringify(missingRoot)}`,
              },
            }),
          }),
          failure({ exhausted: "http", httpTried: [80], httpsTried: [] }),
        ),
      );

      expect(enriched.holders).toEqual([
        {
          kind: "lando-socket-proxy",
          port: 80,
          scheme: "http",
          systemdUnit: "lando-proxy-http",
          dataRoot: missingRoot,
          dataRootState: "missing",
        },
      ]);
      expect(enriched.remediation).toContain("Lando socket proxy");
      expect(enriched.remediation).toContain("lando setup");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("treats an unmarked or unreadable lando-proxy systemd unit as a plain host process", async () => {
    const unmarked = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          procWalk: listenerProc({
            port: 80,
            comm: "custom-proxy",
            cgroup: "0::/system.slice/lando-proxy-http.service",
            unitFile: {
              path: "/etc/systemd/system/lando-proxy-http.service",
              text: "[Unit]\nDescription=User proxy mentioning lando-proxy-socket-helper in text\n",
            },
          }),
        }),
        failure({ exhausted: "http", httpTried: [80], httpsTried: [] }),
      ),
    );
    expect(unmarked.holders).toEqual([
      {
        kind: "process",
        port: 80,
        scheme: "http",
        process: "custom-proxy",
        pid: 42,
        systemdUnit: "lando-proxy-http",
      },
    ]);

    const unreadable = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          procWalk: listenerProc({
            port: 80,
            comm: "custom-proxy",
            cgroup: "0::/system.slice/lando-proxy-http.service",
          }),
        }),
        failure({ exhausted: "http", httpTried: [80], httpsTried: [] }),
      ),
    );
    expect(unreadable.holders?.[0]?.kind).toBe("process");
  });

  test("redacts and bounds holder text and advises inspecting unknown-root containers", async () => {
    const longName = `secret-host-${"x".repeat(240)}`;
    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          redactDiagnostic: (text) => text.replaceAll("secret-host", "[redacted]"),
          readPublishPortHolders: () =>
            Effect.succeed([
              containerHolder({
                containerName: longName,
                dataRoot: `/roots/${"y".repeat(240)}`,
                dataRootState: "unknown",
              }),
            ]),
        }),
        failure({ exhausted: "http", httpTried: [80], httpsTried: [] }),
      ),
    );

    const holder = enriched.holders?.[0];
    if (holder?.kind !== "lando-container") throw new Error("Expected a Lando container holder");
    expect(holder.containerName).toContain("[redacted]");
    expect(holder.containerName.length).toBeLessThanOrEqual(160);
    expect(holder.dataRoot?.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(enriched)).not.toContain("secret-host");
    expect(enriched.remediation).toContain("Inspect the listed Lando container");
  });

  test("handles helper-bind exhaustion that arrives without port reasons", async () => {
    const helperFailure = new RouterPortsExhausted({
      message: "No free host port remained on the router try list.",
      proxyId: "traefik",
      bindAddress: "127.0.0.1",
      httpTried: [38080, 48080],
      httpsTried: [38443],
      exhausted: "both",
      remediation: "Set router.httpPort or router.httpsPort to unused host ports.",
    });

    const enriched = await Effect.runPromise(
      enrichRouterPortsExhausted(
        deps({
          readPublishPortHolders: () =>
            Effect.succeed([
              containerHolder({
                port: 38080,
                containerName: "lando-peer--traefik",
                dataRoot: "/roots/live",
                dataRootState: "present",
              }),
            ]),
        }),
        helperFailure,
      ),
    );

    expect(enriched.holders).toContainEqual(
      expect.objectContaining({ kind: "lando-container", port: 38080, scheme: "http" }),
    );
    expect(enriched.portReasons).toBeUndefined();
  });

  test("enriches only at the final router setup exhaustion failure", async () => {
    const service = makeTraefikRouterService(
      deps({
        probeBind: () => Effect.succeed(bind("EADDRINUSE")),
        probeForward: () => Effect.succeed({ kind: "success" }),
        readPublishPortHolders: () => Effect.succeed([containerHolder()]),
      }),
    );

    const exit = await Effect.runPromiseExit(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const squashed = Cause.squash(exit.cause);
    expect(squashed).toBeInstanceOf(RouterPortsExhausted);
    const exhausted = squashed as RouterPortsExhausted;
    expect(exhausted.holders).toContainEqual(
      expect.objectContaining({ kind: "lando-container", port: 80, scheme: "http" }),
    );
    expect(exhausted.portReasons).toContainEqual({
      port: 80,
      scheme: "http",
      reason: "occupied",
      hostBind: "occupied",
    });
  });
});
