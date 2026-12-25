import { describe, expect, test } from "bun:test";
import type { LandoEvent } from "@lando/sdk/services";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Cause, Effect, type Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import {
  type BindOutcome,
  DEFAULT_HTTPS_TRY_LIST,
  DEFAULT_HTTP_TRY_LIST,
  type ForwardOutcome,
  LOOPBACK_HOST,
  type SchemeProbe,
} from "../src/port-acquisition.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "../src/ports.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile, routingStateFile } from "../src/proxy-paths.ts";
import type { TraefikProxyDependencies } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const LOOPBACK = LOOPBACK_HOST;
const HTTP_TRY_LIST = DEFAULT_HTTP_TRY_LIST;
const HTTPS_TRY_LIST = DEFAULT_HTTPS_TRY_LIST;
const USER_DATA_ROOT = "/lando/user-data";
const paths = { platform: "linux" as const, globalAppRoot: "/lando/global", userDataRoot: USER_DATA_ROOT };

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

const forward = (kind: ForwardOutcome["kind"]): ForwardOutcome => ({ kind });

const portBinds = (list: readonly number[], firstFree: number): Readonly<Record<number, BindOutcome>> => {
  const binds: Record<number, BindOutcome> = {};
  let seenFree = false;
  for (const port of list) {
    if (!seenFree && port === firstFree) {
      binds[port] = bind("success");
      seenFree = true;
      continue;
    }
    binds[port] = seenFree ? bind("success") : bind("EADDRINUSE");
  }
  return binds;
};

const unusedRunner = {
  run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
  stream: () => {
    throw new Error("stream is unused");
  },
  streamWithExit: () => {
    throw new Error("streamWithExit is unused");
  },
};

const memoryFiles = () => {
  const files = new Map<string, string>();
  return {
    files,
    fileSystem: {
      mkdir: () => Effect.void,
      writeAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path: string, content: string | Uint8Array) =>
        Effect.sync(() => void files.set(path, String(content))),
      remove: (path: string) => Effect.sync(() => void files.delete(path)),
      exists: (path: string) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path: string) =>
        Effect.succeed(
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path: string) =>
        files.has(path) ? Effect.succeed(files.get(path) ?? "") : Effect.fail(new Error(path)),
    },
  };
};

const defaultFingerprint = {
  http: [...HTTP_TRY_LIST],
  https: [...HTTPS_TRY_LIST],
  bindAddress: LOOPBACK,
} as const;

const seedAcquisition = (
  files: Map<string, string>,
  fields: {
    readonly httpPort: number;
    readonly httpsPort: number;
  },
) => {
  files.set(
    acquisitionStateFile(paths),
    `${JSON.stringify({
      mode: "fallback",
      fallbackReasons: { http: "occupied", https: "occupied" },
      httpPort: fields.httpPort,
      httpsPort: fields.httpsPort,
      notices: [],
      fingerprint: defaultFingerprint,
      helperInstalled: false,
      socketsActive: false,
    })}\n`,
  );
};

type ClassifyOverride = {
  readonly http: SchemeProbe;
  readonly https: SchemeProbe;
  readonly httpBinds: Readonly<Record<number, BindOutcome>>;
  readonly httpsBinds: Readonly<Record<number, BindOutcome>>;
};

const own8080Override = (): ClassifyOverride => {
  const httpBinds = { ...portBinds(HTTP_TRY_LIST, 8000) };
  const httpsBinds = { ...portBinds(HTTPS_TRY_LIST, 4443) };
  httpBinds[8080] = bind("EADDRINUSE");
  httpsBinds[8443] = bind("EADDRINUSE");
  return {
    http: {
      bind: bind("EADDRINUSE"),
      forward: forward("failure"),
      holder: "traefik",
    },
    https: {
      bind: bind("EADDRINUSE"),
      forward: forward("failure"),
      holder: "traefik",
    },
    httpBinds,
    httpsBinds,
  };
};

const makeDeps = (
  store: ReturnType<typeof memoryFiles>,
  classifyOverride: ClassifyOverride,
): TraefikProxyDependencies => ({
  stateStore: makeAckStore([]),
  probeForward: () => Effect.succeed({ kind: "success" }),
  certificateAuthority: makeTestCertificateAuthority(),
  fileSystem: store.fileSystem,
  paths,
  globalApp: {
    ensureRunning: () =>
      Effect.succeed([
        {
          name: "traefik",
          state: "running",
          endpoints: ["http://127.0.0.1:38080", "https://127.0.0.1:38443"],
        },
      ]),
  },
  socketProxy: {
    user: "test",
    userDataRoot: USER_DATA_ROOT,
    hasHostSystemd: () => false,
    exists: () => Effect.succeed(false),
    readText: () => Effect.fail(new Error("missing")),
    processRunner: unusedRunner,
    classifyOverride,
  },
});

const readJson = (files: Map<string, string>): Record<string, unknown> => {
  const raw = files.get(acquisitionStateFile(paths));
  return JSON.parse(raw ?? "null") as Record<string, unknown>;
};

const failureTag = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (exit._tag !== "Failure") return undefined;
  const squashed = Cause.squash(exit.cause);
  if (typeof squashed === "object" && squashed !== null && "_tag" in squashed) {
    return String(squashed._tag);
  }
  return undefined;
};

const squashedFields = (exit: Exit.Exit<unknown, unknown>): Record<string, unknown> => {
  if (exit._tag !== "Failure") return {};
  const squashed = Cause.squash(exit.cause);
  if (typeof squashed === "object" && squashed !== null) {
    return squashed as Record<string, unknown>;
  }
  return {};
};

const makeStartupService = (store: ReturnType<typeof memoryFiles>, failure: "watcher" | "forward") => {
  let running = false;
  const dependencies = makeDeps(store, own8080Override());
  return makeTraefikRouterService({
    ...dependencies,
    globalApp: {
      ...dependencies.globalApp,
      ensureRunning: (services) =>
        dependencies.globalApp.ensureRunning(services).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              running = true;
            }),
          ),
        ),
    },
    readTraefikState: () => Effect.sync(() => (running ? "running" : "stopped")),
    readTraefikLogs: () =>
      Effect.succeed({
        providerId: "lando",
        text:
          failure === "watcher"
            ? 'ERR Cannot start the provider *file.Provider error="error adding file watcher: no space left on device"'
            : "Healthy startup",
      }),
    probeForward: () => Effect.succeed({ kind: failure === "forward" ? "failure" : "success" }),
  });
};

describe("setup router lists", () => {
  test("Given the Linux bind needs the helper, When only prepare runs, Then the helper warning explains the new fallback", async () => {
    const store = memoryFiles();
    const notices: LandoEvent[] = [];
    const denied = { bind: bind("EACCES"), forward: forward("failure") };
    const deps = makeDeps(store, {
      http: denied,
      https: denied,
      httpBinds: { 80: bind("EACCES") },
      httpsBinds: { 443: bind("EACCES") },
    });
    if (deps.socketProxy === undefined) throw new Error("socket proxy fixture is unavailable");
    const service = makeTraefikRouterService({
      ...deps,
      socketProxy: { ...deps.socketProxy, hasHostSystemd: () => true },
      events: {
        publish: (event) => Effect.sync(() => void notices.push(event)),
      },
    });
    if (service.prepare === undefined) throw new Error("prepare is unavailable");

    await Effect.runPromise(service.prepare({ defaultDomain: "lndo.site" }));

    expect(notices.filter((event) => event._tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
        context: { reason: "setup-needed", httpPort: "8080", httpsPort: "8443" },
      },
    ]);
    expect(notices.filter((event) => event._tag === "message.info")).toMatchObject([
      { body: expect.stringMatching(/^Using ports 8080 and 8443\./u) },
    ]);
  });

  test.each(["setup", "prepare before setup"] as const)(
    "Given macOS denies preferred loopback binds, When %s runs, Then one info event explains the persisted fallback",
    async (entry) => {
      // Given
      const store = memoryFiles();
      const events: LandoEvent[] = [];
      const service = makeTraefikRouterService({
        paths: { ...paths, platform: "darwin" },
        stateStore: makeAckStore([]),
        certificateAuthority: makeTestCertificateAuthority(),
        fileSystem: store.fileSystem,
        globalApp: { ensureRunning: () => Effect.succeed([]) },
        probeBind: (host, port) =>
          Effect.succeed(bind(host === LOOPBACK && (port === 80 || port === 443) ? "EACCES" : "success")),
        probeForward: () => Effect.succeed({ kind: "success" }),
        events: { publish: (event: LandoEvent) => Effect.sync(() => void events.push(event)) },
      });

      // When
      const config = { defaultDomain: "lndo.site" };
      if (entry === "prepare before setup") {
        if (service.prepare === undefined) throw new Error("prepare is unavailable");
        await Effect.runPromise(service.prepare(config));
        expect(events.filter((event) => event._tag === "message.info")).toHaveLength(1);
      }
      await Effect.runPromise(Effect.scoped(service.setup(config)));

      // Then
      expect(readJson(store.files)).toMatchObject({
        mode: "fallback",
        httpPort: 8080,
        httpsPort: 8443,
        fallbackReasons: { http: "permission-denied", https: "permission-denied" },
      });
      expect(events.filter((event) => event._tag === "message.info")).toMatchObject([
        { body: expect.stringMatching(/80\b.*127\.0\.0\.1.*8080[\s\S]*443\b.*127\.0\.0\.1.*8443/u) },
      ]);
      expect(events.filter((event) => event._tag === "message.warn")).toEqual([]);
    },
  );

  test("Given occupied 80/443 and free 9090/9443, When setup receives router lists, Then acquisition chooses 9090/9443", async () => {
    // Given: 80/443 occupied; custom try lists [9090,9091] and [9443,9444] bind.
    const store = memoryFiles();
    const classifyOverride: ClassifyOverride = {
      http: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
      https: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
      httpBinds: {
        ...portBinds(HTTP_TRY_LIST, 8080),
        ...portBinds([9090, 9091], 9090),
      },
      httpsBinds: {
        ...portBinds(HTTPS_TRY_LIST, 8443),
        ...portBinds([9443, 9444], 9443),
      },
    };
    const service = makeTraefikRouterService(makeDeps(store, classifyOverride));

    // When: setup is given router lists, not deps.router.
    await Effect.runPromise(
      Effect.scoped(
        service.setup({
          defaultDomain: "lndo.site",
          router: {
            httpPort: 9090,
            httpFallbacks: [9091],
            httpsPort: 9443,
            httpsFallbacks: [9444],
          },
        }),
      ),
    );

    // Then: chosen ports come from config.router, not compiled defaults.
    expect(readJson(store.files).httpPort).toBe(9090);
    expect(readJson(store.files).httpsPort).toBe(9443);
  });

  test("Given httpPort without fallbacks, When setup runs, Then acquisition prefers that port not 80", async () => {
    // Given: 80/443 and 9080/9443 all bind; router names 9080/9443 with no fallback arrays.
    const store = memoryFiles();
    const classifyOverride: ClassifyOverride = {
      http: { bind: bind("success"), forward: forward("failure") },
      https: { bind: bind("success"), forward: forward("failure") },
      httpBinds: { ...portBinds(HTTP_TRY_LIST, 80), 9080: bind("success") },
      httpsBinds: { ...portBinds(HTTPS_TRY_LIST, 443), 9443: bind("success") },
    };
    const service = makeTraefikRouterService(makeDeps(store, classifyOverride));

    // When: setup receives preferred ports only.
    await Effect.runPromise(
      Effect.scoped(
        service.setup({
          defaultDomain: "lndo.site",
          router: { httpPort: 9080, httpsPort: 9443 },
        }),
      ),
    );

    // Then: httpPort replaced the preferred candidate; 80 was not chosen.
    expect(readJson(store.files).httpPort).toBe(9080);
    expect(readJson(store.files).httpsPort).toBe(9443);
  });
});

describe("setup routing-state", () => {
  test("Given ensureRunning fails, When setup runs, Then routing-state is not written", async () => {
    // Given: acquisition can choose ports, but Traefik start fails.
    const store = memoryFiles();
    const deps = makeDeps(store, {
      http: { bind: bind("success"), forward: forward("failure") },
      https: { bind: bind("success"), forward: forward("failure") },
      httpBinds: portBinds(HTTP_TRY_LIST, 80),
      httpsBinds: portBinds(HTTPS_TRY_LIST, 443),
    });
    const service = makeTraefikRouterService({
      ...deps,
      globalApp: {
        ensureRunning: () => Effect.fail(new Error("traefik start failed")),
      },
    });

    // When: setup fails during ensureRunning.
    const exit = await Effect.runPromiseExit(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: a failed start must not publish ingress readiness.
    expect(exit._tag).toBe("Failure");
    expect(store.files.has(routingStateFile(paths))).toBe(false);
  });
});

describe("setup router pin", () => {
  test.each([
    { prior: "none", state: "running", routerPin: { httpPort: 80, httpsPort: 443 } },
    { prior: "revalidateStartup", state: "unknown", routerPin: { httpPort: 8000, httpsPort: 4443 } },
    { prior: "stop", state: "running", routerPin: { httpPort: 8000, httpsPort: 4443 } },
    { prior: "stop", state: "unknown", routerPin: { httpPort: 8000, httpsPort: 4443 } },
  ] as const)(
    "setup refuses a differing pin when the router is $state after $prior",
    async ({ prior, state, routerPin }) => {
      const store = memoryFiles();
      seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
      store.files.set(
        routingStateFile(paths),
        `http://127.0.0.1:${TRAEFIK_HTTP_PORT}\nhttps://127.0.0.1:${TRAEFIK_HTTPS_PORT}`,
      );
      const service = makeTraefikRouterService({
        ...makeDeps(store, own8080Override()),
        readTraefikState: () => Effect.succeed(state),
      });
      if (prior !== "none") await Effect.runPromise(service[prior]);
      if (prior === "stop") {
        expect(store.files.has(routingStateFile(paths))).toBe(false);
        expect(readJson(store.files)).toMatchObject({ httpPort: 8080, httpsPort: 8443 });
      }

      const exit = await Effect.runPromiseExit(
        Effect.scoped(service.setup({ defaultDomain: "lndo.site", routerPin })),
      );

      expect(exit._tag).toBe("Failure");
      expect(failureTag(exit)).toBe("RouterPortPinMismatch");
      expect(squashedFields(exit).runningHttp).toBe(8080);
      expect(squashedFields(exit).runningHttps).toBe(8443);
      if (state === "running") {
        expect(squashedFields(exit)).toMatchObject({
          message: "Landofile router pin does not match the persisted host-router pair.",
          remediation: expect.stringContaining("Align router.httpPort/httpsPort with the running pair"),
        });
      }
    },
  );

  test.each([
    { operation: "setup", state: "unknown" },
    { operation: "prepare", state: "unknown" },
    { operation: "setup", state: "stopped" },
    { operation: "prepare", state: "stopped" },
  ] as const)(
    "$operation requires a stopped observation for a differing pin without a marker ($state)",
    async ({ operation, state }) => {
      const store = memoryFiles();
      seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
      const service = makeTraefikRouterService({
        ...makeDeps(store, own8080Override()),
        readTraefikState: () => Effect.succeed(state),
      });

      const acquire = service[operation];
      if (acquire === undefined) throw new TypeError(`Missing ${operation}`);
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          acquire({
            defaultDomain: "lndo.site",
            routerPin: { httpPort: 8000, httpsPort: 4443 },
          }),
        ),
      );

      if (state === "unknown") {
        expect(squashedFields(exit)).toMatchObject({
          _tag: "RouterPortPinMismatch",
          message: expect.stringContaining("could not confirm that Traefik is stopped"),
          remediation: expect.stringContaining("lando global:stop --service=traefik"),
        });
        expect(readJson(store.files)).toMatchObject({ httpPort: 8080, httpsPort: 8443 });
      } else {
        expect(exit._tag).toBe("Success");
        expect(readJson(store.files)).toMatchObject({ httpPort: 8000, httpsPort: 4443 });
      }
    },
  );

  test.each([false, true])(
    "first setup and setup after confirmed stop accept a pin without observing (after stop: %s)",
    async (afterStop) => {
      const store = memoryFiles();
      const dependencies = makeDeps(store, own8080Override());
      if (afterStop) {
        seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
        const stopped = makeTraefikRouterService({
          ...dependencies,
          readTraefikState: () => Effect.succeed("stopped"),
        });
        await Effect.runPromise(stopped.stop);
      }
      const service = makeTraefikRouterService({
        ...dependencies,
        readTraefikState: () => Effect.die("No saved port pair should require a runtime observation"),
      });

      await Effect.runPromise(
        Effect.scoped(
          service.setup({
            defaultDomain: "lndo.site",
            routerPin: { httpPort: 8000, httpsPort: 4443 },
          }),
        ),
      );

      expect(readJson(store.files)).toMatchObject({ httpPort: 8000, httpsPort: 4443 });
    },
  );

  test("a first-time watcher failure does not let a later pin replace the live pair", async () => {
    const store = memoryFiles();
    const service = makeStartupService(store, "watcher");
    const first = await Effect.runPromiseExit(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));
    expect(failureTag(first)).toBe("RouterWatcherError");
    expect(store.files.has(routingStateFile(paths))).toBe(false);

    const exit = await Effect.runPromiseExit(
      Effect.scoped(service.setup({ defaultDomain: "lndo.site", routerPin: { httpPort: 8888 } })),
    );

    expect(failureTag(exit)).toBe("RouterPortPinMismatch");
    expect(readJson(store.files)).toMatchObject({ httpPort: 8000, httpsPort: 4443 });
  });
});

test.each(["watcher", "forward"] as const)(
  "setup does not advertise a pair after changing ports and encountering a %s failure",
  async (failure) => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const marker = routingStateFile(paths);
    store.files.set(marker, "http://127.0.0.1:8080\nhttps://127.0.0.1:8443");
    const service = makeStartupService(store, failure);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const setup = Effect.scoped(
          service.setup({
            defaultDomain: "lndo.site",
            routerPin: { httpPort: 8000, httpsPort: 4443 },
          }),
        );
        const fiber = yield* Effect.forkChild(Effect.exit(setup));
        yield* TestClock.adjust(10_000);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    if (failure === "watcher") expect(failureTag(exit)).toBe("RouterWatcherError");
    else expect(exit._tag).toBe("Success");
    expect(readJson(store.files)).toMatchObject({ httpPort: 8000, httpsPort: 4443 });
    expect(store.files.has(marker)).toBe(false);
    expect((await Effect.runPromise(service.status)).ports).toBeUndefined();
  },
);

describe("setup exhausted lists", () => {
  test("Given every try-list port is occupied, When setup runs, Then _tag is RouterPortsExhausted", async () => {
    // Given: every HTTP and HTTPS candidate is EADDRINUSE.
    const store = memoryFiles();
    const httpBinds = Object.fromEntries(HTTP_TRY_LIST.map((port) => [port, bind("EADDRINUSE")]));
    const httpsBinds = Object.fromEntries(HTTPS_TRY_LIST.map((port) => [port, bind("EADDRINUSE")]));
    const service = makeTraefikRouterService(
      makeDeps(store, {
        http: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
        https: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
        httpBinds,
        httpsBinds,
      }),
    );

    // When: setup walks both lists to exhaustion.
    const exit = await Effect.runPromiseExit(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: proxy start fails closed with the tried ports; it is not silently disabled.
    expect(exit._tag).toBe("Failure");
    expect(failureTag(exit)).toBe("RouterPortsExhausted");
    const dumped = JSON.stringify(squashedFields(exit));
    for (const port of HTTP_TRY_LIST) {
      expect(dumped).toContain(String(port));
    }
    for (const port of HTTPS_TRY_LIST) {
      expect(dumped).toContain(String(port));
    }
  });
});

describe("setup try-list probe walk", () => {
  test("Given probeBind records ports, When setup runs, Then default HTTP then HTTPS lists are probed in order", async () => {
    // Given: no classifyOverride, so setup walks probeBind over the production lists.
    const store = memoryFiles();
    const probed: number[] = [];
    const service = makeTraefikRouterService({
      probeForward: () => Effect.succeed({ kind: "success" }),
      stateStore: makeAckStore([]),
      certificateAuthority: makeTestCertificateAuthority(),
      fileSystem: store.fileSystem,
      paths,
      globalApp: {
        ensureRunning: () =>
          Effect.succeed([
            {
              name: "traefik",
              state: "running",
              endpoints: ["http://127.0.0.1:38080", "https://127.0.0.1:38443"],
            },
          ]),
      },
      probeBind: (_host, port) => {
        probed.push(port);
        return Effect.succeed(bind("success"));
      },
    });

    // When: setup acquires ports through persistPortAcquisition → probeTryList.
    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: every default candidate is probed in order; first success wins.
    expect(probed).toEqual([...HTTP_TRY_LIST, 48080, 58080, ...HTTPS_TRY_LIST, 48443, 58443]);
    expect(readJson(store.files).httpPort).toBe(80);
    expect(readJson(store.files).httpsPort).toBe(443);
  });
});
