import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdkErrors from "@lando/sdk/errors";
import { ProviderId, type ServiceName } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { makeTestCertificateAuthority, makeTestPrivilegeService } from "@lando/sdk/test";
import { Cause, Effect, type Exit } from "effect";
import { buildTraefikServiceConfig } from "../src/global-services/traefik.ts";
import {
  type BindOutcome,
  DEFAULT_HTTPS_TRY_LIST,
  DEFAULT_HTTP_TRY_LIST,
  type ForwardOutcome,
  LOOPBACK_HOST,
  type SchemeProbe,
} from "../src/port-acquisition.ts";
import { stillOwnPersisted } from "../src/port-acquisition-helpers.ts";
import { persistPortAcquisition } from "../src/port-acquisition-state.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "../src/ports.ts";
import type { ProcWalk } from "../src/proc-walk.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile, routingStateFile } from "../src/proxy-paths.ts";
import type { PublishPortHolderReadInput, TraefikProxyDependencies } from "../src/proxy-types.ts";
import { resolvePublishedRouterBindAddress } from "../src/router-bind-address.ts";
import {
  LANDO_SOCKET_PROXY_HOLDER_LABEL,
  socketProxyPolkitHeader,
  socketProxyUnitHeader,
} from "../src/socket-proxy-helper.ts";
import { SOCKET_UNIT_PATHS } from "../src/socket-proxy-units.ts";
import { socketProxyControlCommands } from "./_support/socket-proxy-commands.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";
import { type ApprovingDependencies, withApprovedHelper } from "./socket-helper-approval.ts";

const LOOPBACK = LOOPBACK_HOST;
const HTTP_TRY_LIST = DEFAULT_HTTP_TRY_LIST;
const HTTPS_TRY_LIST = DEFAULT_HTTPS_TRY_LIST;
const USER_DATA_ROOT = "/lando/user-data";
const paths = { platform: "linux" as const, globalAppRoot: "/lando/global", userDataRoot: USER_DATA_ROOT };
const UNIT_HEADER = socketProxyUnitHeader(USER_DATA_ROOT);
const POLKIT_HEADER = socketProxyPolkitHeader(USER_DATA_ROOT);
const POLKIT_PATH = "/etc/polkit-1/rules.d/10-lando-proxy.rules";
const OWNED_UNIT_PATHS = [
  "/etc/systemd/system/lando-proxy-http.socket",
  "/etc/systemd/system/lando-proxy-http.service",
  "/etc/systemd/system/lando-proxy-https.socket",
  "/etc/systemd/system/lando-proxy-https.service",
] as const;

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

const unusedPrivilege = makeTestPrivilegeService({
  elevate: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
});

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
    readonly mode?: "direct" | "fallback" | "needs-helper" | "socket-helper";
    readonly fingerprint?: {
      readonly http: readonly number[];
      readonly https: readonly number[];
      readonly bindAddress: string;
    };
    readonly notices?: readonly string[];
  },
) => {
  const fingerprint = fields.fingerprint ?? defaultFingerprint;
  const httpChanged = fields.httpPort !== fingerprint.http[0];
  const httpsChanged = fields.httpsPort !== fingerprint.https[0];
  const mode = fields.mode ?? (httpChanged || httpsChanged ? "fallback" : "direct");
  files.set(
    acquisitionStateFile(paths),
    `${JSON.stringify({
      mode,
      ...(mode === "fallback"
        ? {
            fallbackReasons: {
              ...(httpChanged ? { http: "occupied" } : {}),
              ...(httpsChanged ? { https: "occupied" } : {}),
            },
          }
        : {}),
      httpPort: fields.httpPort,
      httpsPort: fields.httpsPort,
      notices: fields.notices ?? [],
      fingerprint,
      helperInstalled: false,
      socketsActive: false,
    })}\n`,
  );
};

const seedOwnedHelperUnits = (
  files: Map<string, string>,
  hops: { readonly http: number; readonly https: number } = { http: 8080, https: 8443 },
) => {
  files.set(OWNED_UNIT_PATHS[0], `${UNIT_HEADER}\n`);
  files.set(
    OWNED_UNIT_PATHS[1],
    `${UNIT_HEADER}\nExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${hops.http}\n`,
  );
  files.set(OWNED_UNIT_PATHS[2], `${UNIT_HEADER}\n`);
  files.set(
    OWNED_UNIT_PATHS[3],
    `${UNIT_HEADER}\nExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${hops.https}\n`,
  );
  files.set(POLKIT_PATH, `${POLKIT_HEADER}\n`);
  files.set("/usr/lib/systemd/systemd-socket-proxyd", "ok");
};

const ownedPublishPorts =
  (ports: readonly number[]) =>
  (_service: ReturnType<typeof ServiceName.make>, requested: readonly number[]) =>
    Effect.succeed(requested.filter((port) => ports.includes(port)));

type ClassifyOverride = {
  readonly http: SchemeProbe;
  readonly https: SchemeProbe;
  readonly httpBinds: Readonly<Record<number, BindOutcome>>;
  readonly httpsBinds: Readonly<Record<number, BindOutcome>>;
};

const overrideFor = (fields: {
  readonly httpFirstFree: number;
  readonly httpsFirstFree: number;
  readonly httpHolder?: string;
  readonly httpsHolder?: string;
  readonly httpHolderPid?: number;
  readonly httpsHolderPid?: number;
  readonly httpUnit?: string;
  readonly httpsUnit?: string;
  readonly httpForward?: ForwardOutcome;
  readonly httpsForward?: ForwardOutcome;
}): ClassifyOverride => {
  const httpBinds = portBinds(HTTP_TRY_LIST, fields.httpFirstFree);
  const httpsBinds = portBinds(HTTPS_TRY_LIST, fields.httpsFirstFree);
  return {
    http: {
      bind: httpBinds[80] ?? bind("EADDRINUSE"),
      forward: fields.httpForward ?? forward("failure"),
      ...(fields.httpHolder === undefined ? {} : { holder: fields.httpHolder }),
      ...(fields.httpHolderPid === undefined ? {} : { holderPid: fields.httpHolderPid }),
      ...(fields.httpUnit === undefined ? {} : { holderSystemdUnit: fields.httpUnit }),
    },
    https: {
      bind: httpsBinds[443] ?? bind("EADDRINUSE"),
      forward: fields.httpsForward ?? forward("failure"),
      ...(fields.httpsHolder === undefined ? {} : { holder: fields.httpsHolder }),
      ...(fields.httpsHolderPid === undefined ? {} : { holderPid: fields.httpsHolderPid }),
      ...(fields.httpsUnit === undefined ? {} : { holderSystemdUnit: fields.httpsUnit }),
    },
    httpBinds,
    httpsBinds,
  };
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
  extra: Record<string, unknown> = {},
): TraefikProxyDependencies => ({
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
  probeForward: () => Effect.succeed({ kind: "success" as const }),
  socketProxy: {
    user: "test",
    userDataRoot: USER_DATA_ROOT,
    hasHostSystemd: () => false,
    exists: () => Effect.succeed(false),
    readText: () => Effect.fail(new Error("missing")),
    processRunner: unusedRunner,
    classifyOverride,
  },
  ...extra,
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

describe("persistPortAcquisition reuse", () => {
  test("selects 48080 when provider ownership lookup fails for occupied helper backends", async () => {
    const store = memoryFiles();
    seedOwnedHelperUnits(store.files);
    const calls: string[] = [];
    const override: ClassifyOverride = {
      http: { bind: bind("EACCES"), forward: forward("failure"), holder: "rootlessport" },
      https: { bind: bind("EACCES"), forward: forward("failure"), holder: "rootlessport" },
      httpBinds: { 80: bind("EACCES"), 38080: bind("EADDRINUSE"), 48080: bind("success") },
      httpsBinds: { 443: bind("EACCES"), 38443: bind("EADDRINUSE"), 48443: bind("success") },
    };
    const dependencies = makeDeps(store, override);
    const decision = await Effect.runPromise(
      Effect.flatMap(
        withApprovedHelper({
          ...dependencies,
          globalApp: {
            ...dependencies.globalApp,
            ownedPublishPorts: () => Effect.fail(new Error("provider unavailable")),
          },
          socketProxy: {
            user: "test",
            userDataRoot: USER_DATA_ROOT,
            hasHostSystemd: () => true,
            exists: (path) => Effect.succeed(store.files.has(path)),
            readText: (path) => Effect.succeed(store.files.get(path) ?? ""),
            processRunner: unusedRunner,
            privilege: makeTestPrivilegeService({
              elevate: (command) =>
                Effect.sync(() => {
                  calls.push(command[2] ?? "");
                  return { exitCode: 0, stdout: "", stderr: "" };
                }),
            }),
            classifyOverride: override,
            probeForward: () => Effect.succeed({ kind: "success" }),
          },
        }),
        persistPortAcquisition,
      ),
    );
    expect(decision.mode).toBe("socket-helper");
    expect(readJson(store.files).bindHttpPort).toBe(48080);
    expect(readJson(store.files).bindHttpsPort).toBe(48443);
    expect(calls).toHaveLength(1);
  });

  test("Given matching fingerprint and owned binds, When persisting, Then the chosen pair is reused", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const deps = makeDeps(store, own8080Override(), {
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([8080, 8443]),
      },
    });

    // When: persist runs.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: reuse 8080/8443 instead of walking to the next free port.
    expect(decision.httpPort).toBe(8080);
    expect(decision.httpsPort).toBe(8443);
    expect(readJson(store.files).fingerprint).toEqual(defaultFingerprint);
  });

  test("does not reuse persisted ports outside the current candidate lists", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 9999, httpsPort: 9998 });
    const deps = makeDeps(store, overrideFor({ httpFirstFree: 8080, httpsFirstFree: 8443 }));

    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    expect(decision.httpPort).toBe(8080);
    expect(decision.httpsPort).toBe(8443);
  });

  test("Given persisted fallback and owned binds, When reusing, Then occupancy details are refreshed", async () => {
    // Given: prior acquisition stored an occupancy notice; pair is still owned.
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      notices: ["stale"],
    });
    const deps = makeDeps(store, own8080Override(), {
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([8080, 8443]),
      },
    });

    // When: persist reuses the pair.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: reuse still warns that preferred ports are not advertised.
    expect(decision.httpPort).toBe(8080);
    expect(decision.httpsPort).toBe(8443);
    expect(decision.notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringContaining("8080"),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
  });

  test("rewrites a stale 0.0.0.0 fingerprint before Traefik publishes a narrowed bind", async () => {
    // Given: setup already published on every interface; global config now asks for loopback.
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      fingerprint: {
        http: [...HTTP_TRY_LIST],
        https: [...HTTPS_TRY_LIST],
        bindAddress: "0.0.0.0",
      },
    });
    const deps = makeDeps(store, overrideFor({ httpFirstFree: 8080, httpsFirstFree: 8443 }), {
      fingerprint: {
        http: [...HTTP_TRY_LIST],
        https: [...HTTPS_TRY_LIST],
        bindAddress: "0.0.0.0",
      },
      router: { bindAddress: "127.0.0.1" },
    });

    // When: start-path persist runs with the narrowed router bind.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));
    const persisted = readJson(store.files);
    const fingerprint = persisted.fingerprint as { bindAddress: string };
    const published = buildTraefikServiceConfig({
      http: decision.httpPort,
      https: decision.httpsPort,
      advertised: { http: decision.httpPort, https: decision.httpsPort },
      bindAddress: resolvePublishedRouterBindAddress(fingerprint.bindAddress, "0.0.0.0"),
    });

    // Then: the rewritten fingerprint, not the stale 0.0.0.0 state, is what Traefik publishes.
    expect(decision.fingerprint.bindAddress).toBe("127.0.0.1");
    expect(fingerprint.bindAddress).toBe("127.0.0.1");
    expect(
      (published.endpoints ?? [])
        .filter((endpoint) => endpoint.kind === "published")
        .map((endpoint) => endpoint.publication.bindAddress),
    ).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  test("Given a changed fingerprint, When persisting, Then acquisition rescans the new try list", async () => {
    // Given: persisted 8080/8443 under the default fingerprint; lists now start at 8888/4443.
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8888,
      httpsFirstFree: 4443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const deps = makeDeps(store, classifyOverride, {
      fingerprint: {
        http: [8888, 38080],
        https: [4443, 38443],
        bindAddress: LOOPBACK,
      },
    });

    // When: persist runs against the new lists.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: rescan chooses 8888/4443, not the stale 8080 pair.
    expect(decision.httpPort).toBe(8888);
    expect(decision.httpsPort).toBe(4443);
  });

  test("Given chosen 8080 is not owned, When persisting, Then acquisition rescans", async () => {
    // Given: persisted 8080/8443, fingerprint matches, but 8080 is a foreign bind.
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8000,
      httpsFirstFree: 4443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const deps = makeDeps(store, classifyOverride);

    // When: persist cannot re-acquire the persisted pair.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: walk to the next free ports instead of keeping 8080.
    expect(decision.httpPort).toBe(8000);
    expect(decision.httpsPort).toBe(4443);
  });
});

describe("router pin mismatch", () => {
  test.each([
    { observed: "running", refused: true },
    { observed: "unknown", refused: true },
    { observed: "observation failure", refused: true },
    { observed: "stopped", refused: false },
  ] as const)(
    "Given routing-state, a Landofile pin that differs from the persisted pair, and a router observed $observed, When persisting, Then the pin is refused: $refused",
    async ({ observed, refused }) => {
      // Given: persisted pair is 8080/8443; Landofile pins 80/443; a routing-state marker exists.
      const store = memoryFiles();
      seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
      store.files.set(
        routingStateFile(paths),
        `http://127.0.0.1:${TRAEFIK_HTTP_PORT}\nhttps://127.0.0.1:${TRAEFIK_HTTPS_PORT}`,
      );
      const deps = makeDeps(store, own8080Override(), {
        routerPin: { httpPort: 80, httpsPort: 443 },
        readTraefikState: () =>
          observed === "observation failure"
            ? Effect.fail(new Error("global app paths unavailable"))
            : Effect.succeed(observed),
      });

      // When: persist evaluates the pin against the persisted pair.
      const exit = await Effect.runPromiseExit(persistPortAcquisition(deps));

      // Then: only a router positively observed stopped lets the pin replace the pair.
      if (refused) expect(failureTag(exit)).toBe("RouterPortPinMismatch");
      else expect(exit._tag).toBe("Success");
    },
  );

  test("Given fallbacks-only override, When persisting, Then it is not a pin", async () => {
    // Given: no httpPort/httpsPort pin; only fallback arrays replace the rest of each list.
    const store = memoryFiles();
    const classifyOverride = overrideFor({
      httpFirstFree: 8888,
      httpsFirstFree: 4443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const deps = makeDeps(store, classifyOverride, {
      router: { httpFallbacks: [8888, 38080], httpsFallbacks: [4443, 38443] },
    });

    // When: persist runs.
    const exit = await Effect.runPromiseExit(persistPortAcquisition(deps));

    // Then: fallbacks-only is not RouterPortPinMismatch; 8888 is chosen.
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") {
      expect(exit.value.httpPort).toBe(8888);
      expect(exit.value.httpsPort).toBe(4443);
    }
  });
});

describe("RouterPortsExhausted", () => {
  test("Given every try-list port is occupied, When persisting, Then the error lists tried ports", async () => {
    // Given: every HTTP and HTTPS candidate is EADDRINUSE.
    const store = memoryFiles();
    const httpBinds = Object.fromEntries(HTTP_TRY_LIST.map((port) => [port, bind("EADDRINUSE")]));
    const httpsBinds = Object.fromEntries(HTTPS_TRY_LIST.map((port) => [port, bind("EADDRINUSE")]));
    const classifyOverride: ClassifyOverride = {
      http: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
      https: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
      httpBinds,
      httpsBinds,
    };
    const deps = makeDeps(store, classifyOverride);

    // When: persist walks both lists to exhaustion.
    const exit = await Effect.runPromiseExit(persistPortAcquisition(deps));

    // Then: fail closed naming the tried ports; do not silently hop to 38080.
    expect(exit._tag).toBe("Failure");
    expect(failureTag(exit)).toBe("RouterPortsExhausted");
    expect(sdkErrors.RouterPortsExhausted).toBeDefined();
    if (exit._tag === "Failure") {
      const squashed = Cause.squash(exit.cause);
      const dumped = JSON.stringify(squashed);
      for (const port of HTTP_TRY_LIST) {
        expect(dumped).toContain(String(port));
      }
      for (const port of HTTPS_TRY_LIST) {
        expect(dumped).toContain(String(port));
      }
    }
  });
});

describe("ownership without HTTP GET", () => {
  test("Given EADDRINUSE+ours or helper TCP forward, When checking reuse, Then HTTP GET is not the ownership probe", async () => {
    // Given: persisted 8080 answers HTTP GET via a foreign holder; TCP says we do not own it.
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8000,
      httpsFirstFree: 4443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
      httpForward: forward("success"),
      httpsForward: forward("success"),
    });
    const deps = makeDeps(store, classifyOverride);

    // When: persist decides whether 8080 is still ours.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: GET success does not count as ownership; rescan to 8000/4443.
    expect(decision.httpPort).toBe(8000);
    expect(decision.httpsPort).toBe(4443);
  });

  test("Given provider-owned EADDRINUSE on the persisted pair, When persisting, Then the pair is reused", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const httpBinds = { ...portBinds(HTTP_TRY_LIST, 8000) };
    const httpsBinds = { ...portBinds(HTTPS_TRY_LIST, 4443) };
    httpBinds[8080] = bind("EADDRINUSE");
    httpsBinds[8443] = bind("EADDRINUSE");
    const classifyOverride: ClassifyOverride = {
      http: {
        bind: bind("EADDRINUSE"),
        forward: forward("failure"),
        holder: "rootlessport",
      },
      https: {
        bind: bind("EADDRINUSE"),
        forward: forward("failure"),
        holder: "rootlessport",
      },
      httpBinds,
      httpsBinds,
    };
    const deps = makeDeps(store, classifyOverride, {
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([8080, 8443]),
      },
    });

    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    expect(decision.httpPort).toBe(8080);
    expect(decision.httpsPort).toBe(8443);
  });
});

describe("fallback notice", () => {
  test("Given occupied preferred and a chosen fallback, When persisting, Then the notice names occupied, chosen, holder, and lando info", async () => {
    // Given: 80/443 held by nginx; 8080/8443 are the first free binds.
    const store = memoryFiles();
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const deps = makeDeps(store, classifyOverride);

    // When: persist chooses the fallback pair.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: notice body carries occupied preferred, chosen fallback, holder, and restart.
    expect(decision.notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringMatching(/80.*nginx.*8080[\s\S]*443.*nginx.*8443/),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
  });

  test("Given occupied preferred, When setup runs, Then message.warn names occupied, chosen, holder, and lando info", async () => {
    // Given: 80/443 held by nginx; EventService captures acquisition-time warn.
    const store = memoryFiles();
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const warnings: LandoEvent[] = [];
    const service = makeTraefikRouterService(
      makeDeps(store, classifyOverride, {
        events: {
          publish: (event: LandoEvent) =>
            Effect.sync(() => {
              if (event._tag === "message.warn") {
                warnings.push(event);
              }
            }),
        },
      }),
    );

    // When: setup acquires the fallback pair.
    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: the warn body is the user-visible notice, not only decision.notices.
    expect(warnings).toMatchObject([
      {
        code: "LANDO_ROUTER_PORT_OCCUPIED",
        context: { httpPort: "8080", httpsPort: "8443" },
        body: expect.stringMatching(/80.*nginx.*8080[\s\S]*443.*nginx.*8443/),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
  });

  test("Given occupied HTTP and permission-denied HTTPS, When setup falls back, Then one warning explains both choices", async () => {
    const store = memoryFiles();
    const classifyOverride = {
      http: { bind: bind("EADDRINUSE"), forward: forward("failure"), holder: "nginx" },
      https: { bind: bind("EACCES"), forward: forward("failure") },
      httpBinds: { 80: bind("EADDRINUSE"), 8080: bind("success") },
      httpsBinds: { 443: bind("EACCES"), 8443: bind("success") },
    };
    const events: LandoEvent[] = [];
    const service = makeTraefikRouterService(
      makeDeps(store, classifyOverride, {
        events: {
          publish: (event: LandoEvent) =>
            Effect.sync(() => {
              events.push(event);
            }),
        },
      }),
    );

    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    expect(events.filter((event) => event._tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_ROUTER_PORT_OCCUPIED",
        body: expect.stringMatching(/80.*nginx.*8080[\s\S]*443\b.*127\.0\.0\.1.*8443/u),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
    expect(events.filter((event) => event._tag === "message.info")).toEqual([]);
    expect(readJson(store.files).fallbackReasons).toEqual({ http: "occupied", https: "permission-denied" });
  });

  test("ensure suppresses the warning and does not rewrite a selection solely to refresh notice text", async () => {
    const store = memoryFiles();
    const persistedNotice =
      "Port 80 is occupied by nginx. Lando is using 8080 instead.\nRun lando info for the alternate URL.";
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      mode: "fallback",
      notices: [persistedNotice],
    });
    const before = store.files.get(acquisitionStateFile(paths));
    const warnings: LandoEvent[] = [];
    const service = makeTraefikRouterService(
      makeDeps(store, own8080Override(), {
        globalApp: {
          ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
          ownedPublishPorts: ownedPublishPorts([8080, 8443]),
        },
        events: {
          publish: (event: LandoEvent) =>
            Effect.sync(() => {
              if (event._tag === "message.warn") {
                warnings.push(event);
              }
            }),
        },
      }),
    );

    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    expect(warnings).toEqual([]);
    const persisted = readJson(store.files);
    expect(persisted.mode).toBe("fallback");
    expect(persisted.httpPort).toBe(8080);
    expect(persisted.httpsPort).toBe(8443);
    expect(store.files.get(acquisitionStateFile(paths))).toBe(before);
  });

  test("Given changed persisted pair, When ensure setup runs, Then message.warn publishes the new fallback", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      mode: "fallback",
      notices: ["stale pair"],
    });
    const warnings: LandoEvent[] = [];
    const service = makeTraefikRouterService(
      makeDeps(
        store,
        overrideFor({
          httpFirstFree: 8000,
          httpsFirstFree: 4443,
          httpHolder: "nginx",
          httpsHolder: "nginx",
        }),
        {
          events: {
            publish: (event: LandoEvent) =>
              Effect.sync(() => {
                if (event._tag === "message.warn") {
                  warnings.push(event);
                }
              }),
          },
        },
      ),
    );

    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    const persisted = readJson(store.files);
    expect(persisted.httpPort).toBe(8000);
    expect(persisted.httpsPort).toBe(4443);
    expect(persisted.mode).toBe("fallback");
    expect(warnings).toMatchObject([
      {
        code: "LANDO_ROUTER_PORT_OCCUPIED",
        context: { httpPort: "8000", httpsPort: "4443" },
        body: expect.stringContaining("8000"),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
  });

  test("Given unchanged fallback pair, When configure setup runs, Then message.warn always publishes", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      mode: "fallback",
      notices: ["prior occupancy notice with lando info"],
    });
    const warnings: LandoEvent[] = [];
    const service = makeTraefikRouterService(
      makeDeps(store, own8080Override(), {
        globalApp: {
          ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
          ownedPublishPorts: ownedPublishPorts([8080, 8443]),
        },
        events: {
          publish: (event: LandoEvent) =>
            Effect.sync(() => {
              if (event._tag === "message.warn") {
                warnings.push(event);
              }
            }),
        },
      }),
    );

    await Effect.runPromise(
      Effect.scoped(service.setup({ defaultDomain: "lndo.site" }, { intent: "configure" })),
    );

    expect(warnings).toMatchObject([
      {
        code: "LANDO_ROUTER_PORT_OCCUPIED",
        context: { httpPort: "8080", httpsPort: "8443" },
        body: expect.stringContaining("8080"),
        remediation: expect.stringContaining("lando info"),
      },
    ]);
  });
});

describe("fallback occupied peer attribution", () => {
  test("attributes an occupied fallback to a running Lando container and passes the publish engine", async () => {
    const store = memoryFiles();
    const calls: PublishPortHolderReadInput[] = [];
    const deps = makeDeps(
      store,
      overrideFor({
        httpFirstFree: 8080,
        httpsFirstFree: 443,
        httpHolder: "rootlessport",
        httpHolderPid: 4242,
      }),
      {
        readPublishPortHolders: (input: PublishPortHolderReadInput) => {
          calls.push(input);
          return Effect.succeed([
            {
              port: 80,
              containerName: "lando-global-peer--traefik",
              dataRoot: "/roots/peer",
              dataRootState: "present" as const,
            },
          ]);
        },
      },
    );
    const engine = { providerId: ProviderId.make("lando"), rootless: true };

    const decision = await Effect.runPromise(persistPortAcquisition(deps, { engine }));

    expect(calls).toEqual([{ engine, ports: [80], bindAddress: LOOPBACK }]);
    expect(decision.notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringContaining(
          "Port 80 is in use by Lando container lando-global-peer--traefik (data root /roots/peer, present); using 8080.",
        ),
      },
    ]);
  });

  test("keeps a peer Lando container when the engine refuses the preferred port as occupied", async () => {
    const store = memoryFiles();
    const deps = makeDeps(store, overrideFor({ httpFirstFree: 8080, httpsFirstFree: 443 }), {
      readPublishPortHolders: () =>
        Effect.succeed([
          {
            port: 80,
            containerName: "lando-global-peer--traefik",
            dataRoot: "/roots/peer",
            dataRootState: "present" as const,
          },
        ]),
    });

    const decision = await Effect.runPromise(
      persistPortAcquisition(deps, { verdicts: new Map([[80, "occupied"]]) }),
    );

    expect(decision.refusedBy?.http).toBe("engine");
    expect(decision.fallbackReasons?.http).toBe("occupied");
    expect(decision.notices).toMatchObject([
      {
        kind: "occupied",
        message: expect.stringContaining(
          "Port 80 is in use by Lando container lando-global-peer--traefik (data root /roots/peer, present); using 8080.",
        ),
      },
    ]);
  });

  test("attributes a peer managed rootlessport via /proc exe and redacts its data root", async () => {
    const outer = await mkdtemp(join(tmpdir(), "lando-fallback-peer-"));
    try {
      const dataRoot = join(outer, "peer-secret-root");
      await mkdir(dataRoot, { recursive: true });
      const store = memoryFiles();
      const deps = makeDeps(
        store,
        overrideFor({
          httpFirstFree: 8080,
          httpsFirstFree: 443,
          httpHolder: "rootlessport",
          httpHolderPid: 4242,
        }),
        {
          paths: { platform: "linux", globalAppRoot: "/lando/global", userDataRoot: "/lando/current" },
          procWalk: {
            names: async () => undefined,
            text: async () => undefined,
            link: async (path: string) =>
              path === "/proc/4242/exe" ? join(dataRoot, "runtime", "bin", "rootlessport") : undefined,
          },
          redactDiagnostic: (text: string) => text.replaceAll("peer-secret-root", "[redacted-root]"),
        },
      );

      const decision = await Effect.runPromise(persistPortAcquisition(deps));
      const message = decision.notices[0]?.message ?? "";

      expect(message).toContain("Port 80 is in use by another Lando install's runtime (data root ");
      expect(message).toContain("/[redacted-root], present); using 8080.");
      expect(message).not.toContain("peer-secret-root");
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  test("keeps the plain process label when rootlessport runs from this data root's runtime", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-fallback-own-"));
    try {
      const store = memoryFiles();
      const deps = makeDeps(
        store,
        overrideFor({
          httpFirstFree: 8080,
          httpsFirstFree: 443,
          httpHolder: "rootlessport",
          httpHolderPid: 4242,
        }),
        {
          paths: { platform: "linux", globalAppRoot: "/lando/global", userDataRoot: root },
          procWalk: {
            names: async () => undefined,
            text: async () => undefined,
            link: async (path: string) =>
              path === "/proc/4242/exe" ? join(root, "runtime", "bin", "rootlessport") : undefined,
          },
        },
      );

      const decision = await Effect.runPromise(persistPortAcquisition(deps));
      const message = decision.notices[0]?.message ?? "";

      expect(message).toContain('Port 80 is in use by process "rootlessport" (pid 4242); using 8080.');
      expect(message).not.toContain("another Lando install's runtime");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not mislabel this data root's symlinked runtime as a peer Lando install", async () => {
    const outer = await mkdtemp(join(tmpdir(), "lando-fallback-symlink-"));
    try {
      const realRoot = join(outer, "real-data-root");
      await mkdir(join(realRoot, "runtime", "bin"), { recursive: true });
      const aliasRoot = join(outer, "alias-data-root");
      await symlink(realRoot, aliasRoot, "dir");
      const store = memoryFiles();
      const deps = makeDeps(
        store,
        overrideFor({
          httpFirstFree: 8080,
          httpsFirstFree: 443,
          httpHolder: "rootlessport",
          httpHolderPid: 4242,
        }),
        {
          paths: { platform: "linux", globalAppRoot: "/lando/global", userDataRoot: aliasRoot },
          procWalk: {
            names: async () => undefined,
            text: async () => undefined,
            link: async (path: string) =>
              path === "/proc/4242/exe" ? join(realRoot, "runtime", "bin", "rootlessport") : undefined,
          },
        },
      );

      const decision = await Effect.runPromise(persistPortAcquisition(deps));
      const message = decision.notices[0]?.message ?? "";

      expect(message).toContain('Port 80 is in use by process "rootlessport" (pid 4242); using 8080.');
      expect(message).not.toContain("another Lando install's runtime");
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  test("does no peer lookup for direct ports, permission-denied fallbacks, or reused pairs", async () => {
    const readerCalls: PublishPortHolderReadInput[] = [];
    const exeReads: string[] = [];
    const procWalk: ProcWalk = {
      names: async () => undefined,
      text: async () => undefined,
      link: async (path) => {
        if (path.endsWith("/exe")) exeReads.push(path);
        return undefined;
      },
    };
    const readPublishPortHolders = (input: PublishPortHolderReadInput) => {
      readerCalls.push(input);
      return Effect.succeed([]);
    };

    const direct = await Effect.runPromise(
      persistPortAcquisition(
        makeDeps(memoryFiles(), overrideFor({ httpFirstFree: 80, httpsFirstFree: 443 }), {
          procWalk,
          readPublishPortHolders,
        }),
      ),
    );
    expect(direct.mode).toBe("direct");

    const deniedStore = memoryFiles();
    const deniedOverride: ClassifyOverride = {
      http: { bind: bind("EACCES"), forward: forward("failure"), holder: "rootlessport", holderPid: 4242 },
      https: { bind: bind("EACCES"), forward: forward("failure") },
      httpBinds: { 80: bind("EACCES"), 8080: bind("success") },
      httpsBinds: { 443: bind("EACCES"), 8443: bind("success") },
    };
    const denied = await Effect.runPromise(
      persistPortAcquisition(makeDeps(deniedStore, deniedOverride, { procWalk, readPublishPortHolders })),
    );
    expect(denied.fallbackReasons).toEqual({ http: "permission-denied", https: "permission-denied" });

    expect(readerCalls).toEqual([]);
    expect(exeReads).toEqual([]);
  });

  test("reuses an owned fallback pair without reading /proc/<pid>/exe", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443, mode: "fallback" });
    const exeReads: string[] = [];
    const proc: ProcWalk = {
      names: async (path) => {
        if (path === "/proc") return ["4242"];
        if (path === "/proc/4242/fd") return ["3", "4"];
        return undefined;
      },
      text: async (path) => {
        if (path === "/proc/net/tcp") {
          return [
            "  sl  local_address",
            "   0: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 808080",
            "   1: 00000000:01BB 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 443443",
          ].join("\n");
        }
        if (path === "/proc/4242/comm") return "rootlessport\n";
        return undefined;
      },
      link: async (path) => {
        if (path === "/proc/4242/fd/3") return "socket:[808080]";
        if (path === "/proc/4242/fd/4") return "socket:[443443]";
        if (path === "/proc/4242/exe") {
          exeReads.push(path);
          return "/other/runtime/bin/rootlessport";
        }
        return undefined;
      },
    };
    const readerCalls: PublishPortHolderReadInput[] = [];
    const base = makeDeps(store, own8080Override(), {
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([8080, 8443]),
      },
      procWalk: proc,
      readPublishPortHolders: (input: PublishPortHolderReadInput) => {
        readerCalls.push(input);
        return Effect.succeed([]);
      },
    });
    const { socketProxy: _socketProxy, ...deps } = base;
    const probing: TraefikProxyDependencies = {
      ...deps,
      probeBind: (_host, port) =>
        Effect.succeed([80, 443, 8080, 8443].includes(port) ? bind("EADDRINUSE") : bind("success")),
      probeForward: () => Effect.succeed({ kind: "success" as const }),
    };

    const reused = await Effect.runPromise(persistPortAcquisition(probing));

    expect(reused.httpPort).toBe(8080);
    expect(reused.httpsPort).toBe(8443);
    expect(readerCalls).toEqual([]);
    expect(exeReads).toEqual([]);
  });
});

describe("bind narrowing on start and setup", () => {
  test("prepare rewrites a stale 0.0.0.0 fingerprint so Traefik would publish loopback", async () => {
    // Given: a running router published on every interface.
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      fingerprint: {
        http: [...HTTP_TRY_LIST],
        https: [...HTTPS_TRY_LIST],
        bindAddress: "0.0.0.0",
      },
    });
    const service = makeTraefikRouterService(
      makeDeps(store, overrideFor({ httpFirstFree: 8080, httpsFirstFree: 8443 })),
    );
    const prepare = service.prepare;
    if (prepare === undefined) throw new TypeError("Traefik router prepare is missing");

    // When: start-path prepare runs with the narrowed global bind.
    await Effect.runPromise(
      Effect.scoped(prepare({ defaultDomain: "lndo.site", router: { bindAddress: "127.0.0.1" } })),
    );
    const persisted = readJson(store.files);
    const fingerprint = persisted.fingerprint as { bindAddress: string };
    const published = buildTraefikServiceConfig({
      http: 8080,
      https: 8443,
      advertised: { http: 8080, https: 8443 },
      bindAddress: resolvePublishedRouterBindAddress(fingerprint.bindAddress, "0.0.0.0"),
    });

    // Then: the file Traefik reads during ensureGlobalServicesRunning is already loopback.
    expect(fingerprint.bindAddress).toBe("127.0.0.1");
    expect(
      (published.endpoints ?? [])
        .filter((endpoint) => endpoint.kind === "published")
        .map((endpoint) => endpoint.publication.bindAddress),
    ).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  test("setup persist rewrites the bind before ensureRunning builds Traefik", async () => {
    // Given: stale every-interface state; setup ensureRunning snapshots acquisition after persist.
    const store = memoryFiles();
    seedAcquisition(store.files, {
      httpPort: 8080,
      httpsPort: 8443,
      fingerprint: {
        http: [...HTTP_TRY_LIST],
        https: [...HTTPS_TRY_LIST],
        bindAddress: "0.0.0.0",
      },
    });
    const applied: Array<{ bindAddress?: string }> = [];
    const service = makeTraefikRouterService(
      makeDeps(store, overrideFor({ httpFirstFree: 8080, httpsFirstFree: 8443 }), {
        globalApp: {
          ensureRunning: () => {
            const persisted = readJson(store.files);
            applied.push((persisted.fingerprint as { bindAddress?: string }) ?? {});
            return Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]);
          },
        },
      }),
    );

    // When: setup re-acquires the narrowed bind and then starts Traefik.
    await Effect.runPromise(
      Effect.scoped(service.setup({ defaultDomain: "lndo.site", router: { bindAddress: "127.0.0.1" } })),
    );

    // Then: ensureRunning already sees 127.0.0.1, so publication cannot keep 0.0.0.0.
    expect(applied).toEqual([expect.objectContaining({ bindAddress: "127.0.0.1" })]);
  });
});

describe("chosen 8080 vs routing-state", () => {
  test("Given fallback 8080, When setup persists, Then 8080 is in acquisition JSON and routing-state", async () => {
    // Given: preferred 80/443 occupied; 8080/8443 bind.
    const store = memoryFiles();
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const service = makeTraefikRouterService(makeDeps(store, classifyOverride));

    // When: setup writes acquisition JSON and routing-state.
    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: chosen 8080/8443 are in acquisition JSON and advertised in routing-state.
    expect(readJson(store.files).httpPort).toBe(8080);
    expect(readJson(store.files).httpsPort).toBe(8443);
    const routing = store.files.get(routingStateFile(paths)) ?? "";
    expect(routing).toContain(":8080");
    expect(routing).toContain(":8443");
  });

  test("Given chosen 8080, When setup writes routing-state, Then advertised ports are the chosen pair", async () => {
    // Given: try-list fallback chose 8080/8443.
    const store = memoryFiles();
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "nginx",
      httpsHolder: "nginx",
    });
    const service = makeTraefikRouterService(makeDeps(store, classifyOverride));

    // When: setup persists advertised authorities.
    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

    // Then: routing-state advertises the chosen pair, not the default Traefik ports.
    const routing = store.files.get(routingStateFile(paths)) ?? "";
    expect(readJson(store.files).httpPort).toBe(8080);
    expect(routing).toContain(":8080");
    expect(routing).toContain(":8443");
    expect(routing).not.toContain(`:${TRAEFIK_HTTP_PORT}`);
    expect(routing).not.toContain(`:${TRAEFIK_HTTPS_PORT}`);
  });
});

describe("ownership probe bind address", () => {
  test("Given fingerprint bindAddress 0.0.0.0, When checking reuse, Then probeBind uses that address", async () => {
    // Given: persisted pair under bindAddress 0.0.0.0; no classifyOverride so ownership uses probeBind.
    const store = memoryFiles();
    const fingerprint = {
      http: [...HTTP_TRY_LIST],
      https: [...HTTPS_TRY_LIST],
      bindAddress: "0.0.0.0",
    } as const;
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443, fingerprint });
    const probedHosts: string[] = [];
    const { socketProxy: _unusedSocketProxy, ...deps } = makeDeps(store, own8080Override(), {
      fingerprint,
      probeBind: (host: string) => {
        probedHosts.push(host);
        return Effect.succeed(bind("success"));
      },
    });

    // When: persist checks whether the previous pair is still owned.
    await Effect.runPromiseExit(persistPortAcquisition(deps));

    // Then: ownership probes 0.0.0.0, not loopback.
    expect(probedHosts.includes("0.0.0.0")).toBe(true);
    expect(probedHosts.includes("127.0.0.1")).toBe(false);
  });
});

describe("stillOwnPersisted hop ports", () => {
  test("rejects reuse when a socket-helper hop port is held without provider ownership", async () => {
    const probeBind = (_host: string, port: number) => {
      if (port === 80 || port === 443 || port === 8080 || port === 8443) {
        return Effect.succeed(bind("EADDRINUSE"));
      }
      return Effect.succeed(bind("success"));
    };
    const { socketProxy: _socketProxy, ...deps } = makeDeps(memoryFiles(), own8080Override(), {
      probeBind,
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([80, 443]),
      },
    });

    // When: ownership includes persisted bind ports.
    const owned = await Effect.runPromise(
      stillOwnPersisted(
        deps,
        {
          httpPort: 80,
          httpsPort: 443,
          helperInstalled: true,
          socketsActive: true,
          bindHttpPort: 8080,
          bindHttpsPort: 8443,
        },
        own8080Override(),
        LOOPBACK,
      ),
    );

    expect(owned).toBe(false);
  });

  test("stillOwnPersisted is false for a foreign holder without provider proof", async () => {
    const probeBind = (_host: string, port: number) =>
      port === 8080 || port === 8443 ? Effect.succeed(bind("EADDRINUSE")) : Effect.succeed(bind("success"));
    const { socketProxy: _socketProxy, ...deps } = makeDeps(memoryFiles(), own8080Override(), {
      probeBind,
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([]),
      },
    });

    const owned = await Effect.runPromise(
      stillOwnPersisted(
        deps,
        {
          httpPort: 8080,
          httpsPort: 8443,
          helperInstalled: false,
          socketsActive: false,
        },
        own8080Override(),
        LOOPBACK,
      ),
    );

    expect(owned).toBe(false);
  });
});

describe("persistPortAcquisition helper-owned preferred ports", () => {
  test("Given helper installed and systemd-socket-proxyd on 80/443, When persisting, Then advertised ports are 80/443", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    seedOwnedHelperUnits(store.files, { http: 8080, https: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "systemd-socket-proxyd",
      httpsHolder: "systemd-socket-proxyd",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const deps = makeDeps(store, classifyOverride, {
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(store.files.has(path)),
        readText: (path: string) =>
          store.files.has(path) ? Effect.succeed(store.files.get(path) ?? "") : Effect.fail(new Error(path)),
        processRunner: unusedRunner,
        classifyOverride,
        probeForward: () => Effect.succeed({ kind: "success" as const }),
      },
    });

    // When: persist sees our helper owning 80/443.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: advertise 80/443 (socket-helper) instead of fallback 8080/8443.
    expect(decision.mode).toBe("socket-helper");
    expect(decision.httpPort).toBe(80);
    expect(decision.httpsPort).toBe(443);
    expect(readJson(store.files).bindHttpPort).toBe(8080);
    expect(readJson(store.files).bindHttpsPort).toBe(8443);
  });

  test.each([false, true])(
    "probes custom unit hop targets before fast reuse (provider owned: %s)",
    async (owned) => {
      const store = memoryFiles();
      seedOwnedHelperUnits(store.files, { http: 60900, https: 60943 });
      const override = overrideFor({
        httpFirstFree: 8080,
        httpsFirstFree: 8443,
        httpHolder: "systemd-socket-",
        httpsHolder: "systemd-socket-",
        httpUnit: "lando-proxy-http",
        httpsUnit: "lando-proxy-https",
      });
      const dependencies = makeDeps(store, override);
      const probed: number[] = [];
      const commands: string[][] = [];
      const configured = await Effect.runPromise(
        withApprovedHelper({
          ...dependencies,
          probeBind: (_host, port) =>
            Effect.sync(() => {
              probed.push(port);
              return bind("EADDRINUSE");
            }),
          globalApp: {
            ...dependencies.globalApp,
            ownedPublishPorts: ownedPublishPorts(owned ? [60900, 60943] : []),
          },
          socketProxy: {
            user: "test",
            userDataRoot: USER_DATA_ROOT,
            hasHostSystemd: () => true,
            exists: (path) => Effect.succeed(store.files.has(path)),
            readText: (path) => Effect.succeed(store.files.get(path) ?? ""),
            processRunner: {
              ...unusedRunner,
              run: (input) =>
                Effect.sync(() => {
                  commands.push([...input.args]);
                  return { exitCode: 0, stdout: "", stderr: "" };
                }),
            },
            privilege: makeTestPrivilegeService({
              elevate: (command) =>
                Effect.sync(() => {
                  commands.push([...command]);
                  for (const match of (command[2] ?? "").matchAll(
                    /cat > (\S+) <<'LANDO_PROXY_EOF'\n([\s\S]*?)LANDO_PROXY_EOF/gu,
                  )) {
                    if (match[1] !== undefined && match[2] !== undefined) store.files.set(match[1], match[2]);
                  }
                  return { exitCode: 0, stdout: "", stderr: "" };
                }),
            }),
            classifyOverride: override,
            probeForward: () => Effect.succeed({ kind: "success" }),
          },
        }),
      );
      probed.length = 0;
      commands.length = 0;
      const decision = await Effect.runPromise(persistPortAcquisition(configured));
      // Applying an approved retarget re-checks the same targets before it writes anything.
      expect(probed).toEqual(owned ? [60900, 60943] : [60900, 60943, 60900, 60943]);
      expect(decision.mode).toBe("socket-helper");
      expect(readJson(store.files).bindHttpPort).toBe(owned ? 60900 : 38080);
      expect(store.files.get(OWNED_UNIT_PATHS[1])).toContain(`127.0.0.1:${owned ? 60900 : 38080}`);
      // The retarget rewrites the helper in place; nothing stops it first.
      expect(commands.flatMap(socketProxyControlCommands).map((command) => command[0])).toEqual(
        owned ? [] : ["start"],
      );
    },
  );

  test("Given helper backends occupied by Traefik, When persisting, Then bind ports stay on unit hop targets", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 80, httpsPort: 443 });
    seedOwnedHelperUnits(store.files, { http: 8080, https: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8000,
      httpsFirstFree: 4443,
      httpHolder: "systemd-socket-",
      httpsHolder: "systemd-socket-",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const deps = makeDeps(store, classifyOverride, {
      globalApp: {
        ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
        ownedPublishPorts: ownedPublishPorts([8080, 8443]),
      },
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(store.files.has(path)),
        readText: (path: string) =>
          store.files.has(path) ? Effect.succeed(store.files.get(path) ?? "") : Effect.fail(new Error(path)),
        processRunner: unusedRunner,
        classifyOverride,
        probeForward: () => Effect.succeed({ kind: "success" as const }),
      },
    });

    // When: persist keeps socket-helper mode.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: Traefik bind ports stay on the helper backends, not the next free pair.
    expect(decision.mode).toBe("socket-helper");
    expect(decision.httpPort).toBe(80);
    expect(readJson(store.files).bindHttpPort).toBe(8080);
    expect(readJson(store.files).bindHttpsPort).toBe(8443);
  });

  test.each(["refused", "exhausted"] as const)(
    "falls back when helper repair is %s, leaving the helper serving until the approved change rewrites it",
    async (reason) => {
      const store = memoryFiles();
      seedOwnedHelperUnits(store.files, { http: 60900, https: 60943 });
      const override = overrideFor({
        httpFirstFree: 8080,
        httpsFirstFree: 8443,
        httpHolder: "systemd-socket-",
        httpsHolder: "systemd-socket-",
        httpUnit: "lando-proxy-http",
        httpsUnit: "lando-proxy-https",
      });
      const unavailable = {
        ...override,
        httpBinds: {
          ...override.httpBinds,
          ...Object.fromEntries([38080, 48080, 58080].map((port) => [port, bind("EADDRINUSE")])),
        },
        httpsBinds: {
          ...override.httpsBinds,
          ...Object.fromEntries([38443, 48443, 58443].map((port) => [port, bind("EADDRINUSE")])),
        },
      };
      const selected = reason === "exhausted" ? unavailable : override;
      const dependencies = makeDeps(store, selected);
      const controlled: (readonly string[])[] = [];
      const elevations: (readonly string[])[] = [];
      const decision = await Effect.runPromise(
        Effect.flatMap(
          withApprovedHelper({
            ...dependencies,
            probeBind: () => Effect.succeed(bind("EADDRINUSE")),
            socketProxy: {
              user: "test",
              userDataRoot: USER_DATA_ROOT,
              hasHostSystemd: () => true,
              exists: (path) => Effect.succeed(store.files.has(path)),
              readText: (path) => Effect.succeed(store.files.get(path) ?? ""),
              processRunner: {
                ...unusedRunner,
                run: (input) =>
                  Effect.sync(() => {
                    controlled.push(input.args);
                    return { exitCode: 0, stdout: "", stderr: "" };
                  }),
              },
              privilege: makeTestPrivilegeService({
                elevate: (command) =>
                  Effect.sync(() => {
                    elevations.push(command);
                    return { exitCode: 1, stdout: "", stderr: "refused" };
                  }),
              }),
              classifyOverride: selected,
              probeForward: () => Effect.succeed({ kind: "failure" }),
            },
          }),
          persistPortAcquisition,
        ),
      );
      expect(decision.mode).toBe("fallback");
      // Nothing stops the helper: the approved change retargets it in place, as root, and with no
      // hops left setup plans no change, so the helper keeps serving.
      expect(controlled.flatMap(socketProxyControlCommands)).toEqual([]);
      expect(elevations.map((command) => command[2]?.includes("systemctl try-restart"))).toEqual(
        reason === "refused" ? [true] : [],
      );
      expect(readJson(store.files).helperInstalled).toBe(true);
      expect(readJson(store.files).socketsActive).toBe(false);
    },
  );

  /** An owned helper on 80/443 whose hops point at ports this data root cannot use. */
  const ownedHelperElsewhere = (runResult: { readonly exitCode: number }) => {
    const store = memoryFiles();
    seedOwnedHelperUnits(store.files, { http: 60900, https: 60943 });
    const override = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "systemd-socket-",
      httpsHolder: "systemd-socket-",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const controlled: (readonly string[])[] = [];
    const elevations: (readonly string[])[] = [];
    const dependencies: ApprovingDependencies = {
      ...makeDeps(store, override),
      probeBind: () => Effect.succeed(bind("EADDRINUSE")),
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path) => Effect.succeed(store.files.has(path)),
        readText: (path) => Effect.succeed(store.files.get(path) ?? ""),
        processRunner: {
          ...unusedRunner,
          run: (input) =>
            Effect.sync(() => {
              controlled.push(input.args);
              return { exitCode: runResult.exitCode, stdout: "", stderr: "refused" };
            }),
        },
        privilege: makeTestPrivilegeService({
          elevate: (command) =>
            Effect.sync(() => {
              elevations.push(command);
              return { exitCode: 1, stdout: "", stderr: "refused" };
            }),
        }),
        classifyOverride: override,
        probeForward: () => Effect.succeed({ kind: "failure" }),
      },
    };
    return { store, dependencies, controlled, elevations };
  };

  test("setup retargets an owned helper only through the approved change, never a separate stop", async () => {
    // Given an owned helper on other hops, setup approved to retarget it, and a polkit grant that
    // refuses every unprivileged start or stop.
    const { dependencies, controlled, elevations } = ownedHelperElsewhere({ exitCode: 1 });

    // When the router acquires its ports.
    const decision = await Effect.runPromise(
      Effect.flatMap(withApprovedHelper(dependencies), persistPortAcquisition),
    );

    // Then nothing stopped the helper, and root ran only the planned install script, which
    // retargets it in place.
    expect(controlled.flatMap(socketProxyControlCommands)).toEqual([]);
    expect(elevations).toHaveLength(1);
    expect(elevations[0]?.[2]).toContain(
      "systemctl try-restart lando-proxy-http.service lando-proxy-https.service",
    );
    expect(elevations.flatMap(socketProxyControlCommands).map((command) => command[0])).toEqual(["start"]);
    expect(decision.mode).not.toBe("socket-helper");
  });

  test("lando start leaves an owned helper on other hops serving and says how to point it here", async () => {
    // Given an owned helper on 80/443 whose hops this data root cannot use, at `lando start`.
    const { store, dependencies, controlled, elevations } = ownedHelperElsewhere({ exitCode: 0 });
    const units = new Map([...store.files].filter(([path]) => path.startsWith("/etc/")));

    // When the router acquires its ports with the default `ensure` intent.
    const decision = await Effect.runPromise(persistPortAcquisition(dependencies));

    // Then nothing stops or rewrites the helper, nothing elevates, and the notice names setup.
    expect(elevations).toEqual([]);
    expect(controlled.flatMap(socketProxyControlCommands)).toEqual([]);
    expect(new Map([...store.files].filter(([path]) => path.startsWith("/etc/")))).toEqual(units);
    expect(decision.mode).not.toBe("socket-helper");
    expect(decision.notices).toContainEqual(
      expect.objectContaining({
        kind: "helper",
        reason: "wrong-hops",
        message: expect.stringContaining("Lando leaves it running and keeps its fallback ports"),
        remediation: expect.stringContaining("doctor --fix"),
      }),
    );
  });

  test.each(["setup", "prepare"] as const)(
    "each %s repeats the unresolved helper warning without repeating port selection",
    async (entry) => {
      // Given an owned helper on other hops while Traefik already publishes the fallback pair.
      const store = memoryFiles();
      seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
      seedOwnedHelperUnits(store.files, { http: 60900, https: 60943 });
      const override = overrideFor({
        httpFirstFree: 8080,
        httpsFirstFree: 8443,
        httpHolder: "systemd-socket-",
        httpsHolder: "systemd-socket-",
        httpUnit: "lando-proxy-http",
        httpsUnit: "lando-proxy-https",
      });
      const ownFallbackPair = {
        ...override,
        httpBinds: { ...override.httpBinds, 8080: bind("EADDRINUSE") },
        httpsBinds: { ...override.httpsBinds, 8443: bind("EADDRINUSE") },
      };
      const notices: LandoEvent[] = [];
      const service = makeTraefikRouterService(
        makeDeps(store, ownFallbackPair, {
          // The helper's hops look held by something else, so its own pair cannot be reused.
          probeBind: () => Effect.succeed(bind("EADDRINUSE")),
          events: {
            publish: (event: LandoEvent) =>
              Effect.sync(() => {
                if (event._tag === "message.warn" || event._tag === "message.info") notices.push(event);
              }),
          },
          globalApp: {
            ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
            ownedPublishPorts: ownedPublishPorts([8080, 8443]),
          },
          socketProxy: {
            user: "test",
            userDataRoot: USER_DATA_ROOT,
            hasHostSystemd: () => true,
            exists: (path: string) => Effect.succeed(store.files.has(path)),
            readText: (path: string) =>
              store.files.has(path)
                ? Effect.succeed(store.files.get(path) ?? "")
                : Effect.fail(new Error(path)),
            processRunner: unusedRunner,
            classifyOverride: ownFallbackPair,
            probeForward: () => Effect.succeed({ kind: "success" as const }),
          },
        }),
      );

      const operation = service[entry];
      if (operation === undefined) throw new Error(`${entry} is unavailable`);
      // When two invocations reuse that pair while the helper stays unresolved.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        notices.length = 0;
        await Effect.runPromise(Effect.scoped(operation({ defaultDomain: "lndo.site" })));

        // Then each start warns once about the helper and repeats no port-selection notice.
        expect(notices).toEqual([
          expect.objectContaining({
            code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
            context: { reason: "wrong-hops", httpPort: "8080", httpsPort: "8443" },
          }),
        ]);
      }
    },
  );

  test("Given truncated systemd-socket- comm with lando-proxy units on 80/443, When persisting, Then advertised ports are 80/443", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    seedOwnedHelperUnits(store.files, { http: 8080, https: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "systemd-socket-",
      httpsHolder: "systemd-socket-",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const deps = makeDeps(store, classifyOverride, {
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(store.files.has(path)),
        readText: (path: string) =>
          store.files.has(path) ? Effect.succeed(store.files.get(path) ?? "") : Effect.fail(new Error(path)),
        processRunner: unusedRunner,
        classifyOverride,
        probeForward: () => Effect.succeed({ kind: "success" as const }),
      },
    });

    // When: persist sees the truncated helper comm.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: still classified as socket-helper on 80/443.
    expect(decision.mode).toBe("socket-helper");
    expect(decision.httpPort).toBe(80);
    expect(decision.httpsPort).toBe(443);
  });
});

describe("persistPortAcquisition helperOwnsPreferred", () => {
  test("Given helperInstalled and rootlessport on 80, When persisting, Then do not claim socket-helper", async () => {
    // Given: stale helperInstalled and another stack publishing 80 via rootlessport.
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const raw = store.files.get(acquisitionStateFile(paths));
    const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    parsed.helperInstalled = true;
    store.files.set(acquisitionStateFile(paths), `${JSON.stringify(parsed)}\n`);
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "rootlessport",
      httpsHolder: "rootlessport",
    });
    const deps = makeDeps(store, classifyOverride);
    // When
    const decision = await Effect.runPromise(persistPortAcquisition(deps));
    // Then: foreign rootlessport triggers fallback, not our helper.
    expect(decision.mode).not.toBe("socket-helper");
  });

  test("Given stale helperInstalled without owned units, When preferred holders look like the helper, Then do not claim socket-helper", async () => {
    const store = memoryFiles();
    seedAcquisition(store.files, { httpPort: 8080, httpsPort: 8443 });
    const raw = store.files.get(acquisitionStateFile(paths));
    const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    parsed.helperInstalled = true;
    store.files.set(acquisitionStateFile(paths), `${JSON.stringify(parsed)}\n`);
    const classifyOverride = overrideFor({
      httpFirstFree: 8080,
      httpsFirstFree: 8443,
      httpHolder: "systemd-socket-proxyd",
      httpsHolder: "systemd-socket-proxyd",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const deps = makeDeps(store, classifyOverride);
    const decision = await Effect.runPromise(persistPortAcquisition(deps));
    expect(decision.mode).not.toBe("socket-helper");
    expect(readJson(store.files).helperInstalled).toBe(false);
  });

  test("Given an installed helper and preferred ports that bind directly, When persisting, Then do not claim socket-helper", async () => {
    // Given: this root's helper units are installed, but 80 and 443 bind without it, so no
    // bind evidence says the helper holds them.
    const store = memoryFiles();
    seedOwnedHelperUnits(store.files, { http: 8080, https: 8443 });
    const classifyOverride = overrideFor({
      httpFirstFree: 80,
      httpsFirstFree: 443,
      httpHolder: "systemd-socket-",
      httpsHolder: "systemd-socket-",
      httpUnit: "lando-proxy-http",
      httpsUnit: "lando-proxy-https",
    });
    const deps = makeDeps(store, classifyOverride, {
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(store.files.has(path)),
        readText: (path: string) =>
          store.files.has(path) ? Effect.succeed(store.files.get(path) ?? "") : Effect.fail(new Error(path)),
        processRunner: unusedRunner,
        classifyOverride,
        probeForward: () => Effect.succeed({ kind: "success" as const }),
      },
    });

    // When: persist acquires ports.
    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    // Then: it serves the preferred pair directly instead of trusting the helper units.
    expect(decision.mode).toBe("direct");
    expect(decision.httpPort).toBe(80);
    expect(decision.httpsPort).toBe(443);
  });
});

describe("persistPortAcquisition EACCES helper install", () => {
  test("Given 80/443 EACCES and 8080 free, When installing helper, Then backends are 38080/38443", async () => {
    // Given: privileged ports fail with EACCES; 8080/8443 are free.
    const store = memoryFiles();
    const classifyOverride = {
      http: { bind: bind("EACCES"), forward: forward("failure") },
      https: { bind: bind("EACCES"), forward: forward("failure") },
      httpBinds: {
        80: bind("EACCES"),
        8080: bind("success"),
      },
      httpsBinds: {
        443: bind("EACCES"),
        8443: bind("success"),
      },
    };
    store.files.set("/usr/lib/systemd/systemd-socket-proxyd", "ok");
    const deps = makeDeps(store, classifyOverride, {
      socketProxy: {
        user: "test",
        userDataRoot: USER_DATA_ROOT,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(store.files.has(path)),
        readText: (path: string) =>
          store.files.has(path) ? Effect.succeed(store.files.get(path) ?? "") : Effect.fail(new Error(path)),
        processRunner: unusedRunner,
        privilege: unusedPrivilege,
        classifyOverride,
        probeForward: () => Effect.succeed({ kind: "success" as const }),
      },
    });

    // When: persist installs the approved socket helper.
    const decision = await Effect.runPromise(
      Effect.flatMap(withApprovedHelper(deps), persistPortAcquisition),
    );

    // Then: advertised 80/443, Traefik backends stay on 38080/38443 not 8080/8443.
    expect(decision.mode).toBe("socket-helper");
    expect(decision.httpPort).toBe(80);
    expect(readJson(store.files).bindHttpPort).toBe(38080);
    expect(readJson(store.files).bindHttpsPort).toBe(38443);
  });

  test.each([
    ["other-root", "EACCES"],
    ["missing-root", "EACCES"],
    ["unattributed", "EACCES"],
    ["mixed", "EACCES"],
    ["missing-root", "success"],
  ] as const)(
    "foreign helper %s reports a warning only when preferred ports cannot bind (%s)",
    async (reason, preferred) => {
      const store = memoryFiles();
      const otherRoot = "/other/lando-root";
      const foreignHeader = socketProxyUnitHeader(otherRoot);
      const foreignPolkit = socketProxyPolkitHeader(otherRoot);
      for (const path of OWNED_UNIT_PATHS) {
        store.files.set(path, `${foreignHeader}\n`);
      }
      store.files.set(POLKIT_PATH, `${foreignPolkit}\n`);
      if (reason === "other-root") store.files.set(otherRoot, "dir");
      if (reason === "unattributed") {
        for (const path of OWNED_UNIT_PATHS) store.files.set(path, "# lando-proxy-socket-helper\n");
        store.files.set(POLKIT_PATH, "// lando-proxy-socket-helper\n");
      }
      if (reason === "mixed") store.files.set(OWNED_UNIT_PATHS[0], `${UNIT_HEADER}\n`);
      store.files.set("/usr/lib/systemd/systemd-socket-proxyd", "ok");
      const classifyOverride = {
        http: { bind: bind(preferred), forward: forward("failure") },
        https: { bind: bind(preferred), forward: forward("failure") },
        httpBinds: {
          80: bind(preferred),
          8080: bind("success"),
        },
        httpsBinds: {
          443: bind(preferred),
          8443: bind("success"),
        },
      };
      const mutations: string[] = [];
      const warnings: LandoEvent[] = [];
      const deps = makeDeps(store, classifyOverride, {
        events: {
          publish: (event: LandoEvent) =>
            Effect.sync(() => {
              if (event._tag === "message.warn") warnings.push(event);
            }),
        },
        socketProxy: {
          user: "test",
          userDataRoot: USER_DATA_ROOT,
          hasHostSystemd: () => true,
          exists: (path: string) => Effect.succeed(store.files.has(path)),
          readText: (path: string) =>
            store.files.has(path)
              ? Effect.succeed(store.files.get(path) ?? "")
              : Effect.fail(new Error(path)),
          processRunner: {
            ...unusedRunner,
            run: () =>
              Effect.sync(() => {
                mutations.push("process");
                return { exitCode: 0, stdout: "", stderr: "" };
              }),
          },
          classifyOverride,
          probeForward: () => Effect.succeed({ kind: "success" as const }),
        },
      });

      const service = makeTraefikRouterService(deps);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        warnings.length = 0;
        await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));
        // A plain copy: `toMatchObject` rewrites the values it compared.
        const published = warnings.flatMap((event) =>
          event._tag === "message.warn"
            ? [{ code: event.code, body: event.body, context: event.context, remediation: event.remediation }]
            : [],
        );
        const rendered = JSON.stringify(published);
        expect(published).toMatchObject(
          preferred === "success"
            ? []
            : [
                {
                  code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
                  context: { reason, httpPort: "8080", httpsPort: "8443" },
                  body: reason === "other-root" ? expect.stringContaining(otherRoot) : expect.any(String),
                },
              ],
        );
        // Neither the helper reason nor a removal recipe may claim what the bind never proved.
        if (preferred === "EACCES") expect(rendered).not.toMatch(/held by|sudo systemctl/u);
        expect(readJson(store.files).mode).toBe(preferred === "success" ? "direct" : "fallback");
      }
      expect(readJson(store.files).helperInstalled).toBe(false);
      expect(mutations).toEqual([]);
    },
  );

  test.each([
    ["80 and 443", [80, 443] as const, [8080, 8443] as const, true],
    ["81 and 444", [81, 444] as const, [8080, 8443] as const, false],
  ])(
    "a denied preferred port the helper cannot serve never blames the helper (%s)",
    async (_label, preferred, fallbacks, warns) => {
      // Given a foreign helper's unit files and denied preferred ports.
      const store = memoryFiles();
      const otherRoot = "/other/lando-root";
      for (const path of OWNED_UNIT_PATHS) store.files.set(path, `${socketProxyUnitHeader(otherRoot)}\n`);
      store.files.set(POLKIT_PATH, `${socketProxyPolkitHeader(otherRoot)}\n`);
      store.files.set(otherRoot, "dir");
      store.files.set("/usr/lib/systemd/systemd-socket-proxyd", "ok");
      const [preferredHttp, preferredHttps] = preferred;
      const [httpPort, httpsPort] = fallbacks;
      const classifyOverride = {
        http: { bind: bind("EACCES"), forward: forward("failure") },
        https: { bind: bind("EACCES"), forward: forward("failure") },
        httpBinds: { [preferredHttp]: bind("EACCES"), [httpPort]: bind("success") },
        httpsBinds: { [preferredHttps]: bind("EACCES"), [httpsPort]: bind("success") },
      };
      const warnings: LandoEvent[] = [];
      const service = makeTraefikRouterService(
        makeDeps(store, classifyOverride, {
          fingerprint: {
            http: [preferredHttp, httpPort],
            https: [preferredHttps, httpsPort],
            bindAddress: LOOPBACK,
          },
          events: {
            publish: (event: LandoEvent) =>
              Effect.sync(() => {
                if (event._tag === "message.warn") warnings.push(event);
              }),
          },
          socketProxy: {
            user: "test",
            userDataRoot: USER_DATA_ROOT,
            hasHostSystemd: () => true,
            exists: (path: string) => Effect.succeed(store.files.has(path)),
            readText: (path: string) =>
              store.files.has(path)
                ? Effect.succeed(store.files.get(path) ?? "")
                : Effect.fail(new Error(path)),
            processRunner: unusedRunner,
            classifyOverride,
            probeForward: () => Effect.succeed({ kind: "success" as const }),
          },
        }),
      );

      // When the router acquires its ports.
      await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));

      // Then the helper warning appears only for a port the helper's units actually listen on.
      expect(warnings).toMatchObject(
        warns
          ? [
              {
                code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
                context: {
                  reason: "other-root",
                  httpPort: String(httpPort),
                  httpsPort: String(httpsPort),
                },
              },
            ]
          : [],
      );
      expect(readJson(store.files).httpPort).toBe(httpPort);
      expect(readJson(store.files).httpsPort).toBe(httpsPort);
    },
  );
});

describe("fresh acquisition holder labeling", () => {
  test("names an older Lando build's socket proxy as the holder when the pair is acquired fresh", async () => {
    const units = new Map<string, string>(
      SOCKET_UNIT_PATHS.map((path) => [path, "# lando-proxy-socket-helper\n[Unit]\n"]),
    );
    const base = makeDeps(
      memoryFiles(),
      overrideFor({
        httpFirstFree: 8080,
        httpsFirstFree: 8443,
        httpsHolder: "systemd-socket-",
        httpsUnit: "lando-proxy-https",
      }),
    );
    const deps: TraefikProxyDependencies = {
      ...base,
      ...(base.socketProxy === undefined
        ? {}
        : {
            socketProxy: {
              ...base.socketProxy,
              exists: (path: string) => Effect.succeed(units.has(path)),
              readText: (path: string) => {
                const text = units.get(path);
                return text === undefined ? Effect.fail(new Error(path)) : Effect.succeed(text);
              },
            },
          }),
    };

    const decision = await Effect.runPromise(persistPortAcquisition(deps));

    expect(decision.notices).toContainEqual(
      expect.objectContaining({
        kind: "occupied",
        message: expect.stringContaining(LANDO_SOCKET_PROXY_HOLDER_LABEL),
      }),
    );
  });
});
