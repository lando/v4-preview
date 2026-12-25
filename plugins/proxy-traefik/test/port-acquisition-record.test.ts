import { expect, test } from "bun:test";
import { makeTestPrivilegeService } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { resolveTraefikPublication } from "../src/global-services/traefik.ts";
import {
  AcquisitionState,
  persistPortAcquisition,
  readAcquisitionState,
} from "../src/port-acquisition-state.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import { serveRouterPorts } from "../src/serve-router-ports.ts";
import { socketProxyPolkitHeader, socketProxyUnitHeader } from "../src/socket-proxy-helper.ts";
import { POLKIT_RULE_PATH, SOCKET_UNIT_PATHS } from "../src/socket-proxy-units.ts";
import {
  activeHelper,
  common,
  currentRecords,
  direct,
  fallback,
  httpFallback,
  needsHelper,
} from "./port-acquisition-record-fixture.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

test.each(currentRecords)("reads existing $mode records without changing their contents", async (record) => {
  const { dependencies, files } = makeHarness();
  files.set(acquisitionStateFile(dependencies.paths), JSON.stringify(record));

  const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

  expect(state).toEqual(record);
  expect(Schema.decodeUnknownSync(AcquisitionState)(record)).toEqual(record);
});

test("reads recorded router bind addresses in the spelling the router resolves now", async () => {
  const { dependencies, files } = makeHarness();
  const expanded = { ...common.fingerprint, bindAddress: "0:0:0:0:0:0:0:1" };
  const record = { ...direct, fingerprint: expanded, appliedFingerprint: expanded };
  files.set(acquisitionStateFile(dependencies.paths), JSON.stringify(record));

  const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

  const canonical = { ...common.fingerprint, bindAddress: "::1" };
  expect(state).toEqual({ ...direct, fingerprint: canonical, appliedFingerprint: canonical });
});

test.each([
  { ...common, mode: "socket-helper", helperInstalled: true, socketsActive: true },
  { ...activeHelper, helperInstalled: false },
  { ...activeHelper, socketsActive: false },
  { ...direct, socketsActive: true },
  { ...fallback, bindHttpPort: 38080 },
  { ...needsHelper, bindHttpsPort: 38443 },
])("rejects contradictory $mode records and safely re-acquires", async (record) => {
  const { dependencies, files } = makeHarness();
  files.set(acquisitionStateFile(dependencies.paths), JSON.stringify(record));

  const previous = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));
  const decision = await Effect.runPromise(persistPortAcquisition(dependencies));
  const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

  expect(previous).toBeUndefined();
  expect(decision).toEqual({
    ...direct,
    notices: [],
    routerServing: false,
    publishPorts: [80, 443],
    speculative: [],
  });
  expect(state).toEqual({ ...direct, helperInstalled: false, socketsActive: false });
  expect(resolveTraefikPublication(state, "127.0.0.1")).toEqual({
    http: 80,
    https: 443,
    advertised: { http: 80, https: 443 },
    bindAddress: "127.0.0.1",
  });
});

test.each([
  { label: "missing reasons", record: { ...httpFallback, fallbackReasons: undefined } },
  { label: "empty reasons", record: { ...httpFallback, fallbackReasons: {} } },
  {
    label: "reason for the wrong scheme",
    record: { ...httpFallback, fallbackReasons: { https: "occupied" } },
  },
  {
    label: "reason for only one of two changed schemes",
    record: { ...fallback, fallbackReasons: { http: "occupied" } },
  },
  {
    label: "reason for an unchanged scheme",
    record: { ...httpFallback, fallbackReasons: fallback.fallbackReasons },
  },
  { label: "reason on direct", record: { ...direct, fallbackReasons: httpFallback.fallbackReasons } },
  {
    label: "reason on needs-helper",
    record: { ...needsHelper, fallbackReasons: httpFallback.fallbackReasons },
  },
  {
    label: "reason on socket-helper",
    record: { ...activeHelper, fallbackReasons: httpFallback.fallbackReasons },
  },
])("reads a record with $label as absent", async ({ record }) => {
  const { dependencies, files } = makeHarness();
  files.set(acquisitionStateFile(dependencies.paths), JSON.stringify(record));

  const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

  expect(state).toBeUndefined();
});

test.each([
  { expected: direct, denied: [], noticeKinds: [] },
  {
    expected: { ...fallback, fallbackReasons: { http: "permission-denied", https: "permission-denied" } },
    denied: [80, 443],
    noticeKinds: ["info"],
  },
] as const)("round-trips fresh $expected.mode acquisition", async ({ expected, denied, noticeKinds }) => {
  const harness = makeHarness();
  const dependencies = {
    ...harness.dependencies,
    probeBind: (_host: string, port: number) =>
      Effect.succeed(
        denied.some((deniedPort) => deniedPort === port)
          ? { kind: "EACCES" as const, code: "EACCES" as const }
          : { kind: "success" as const },
      ),
  };

  const decision = await Effect.runPromise(persistPortAcquisition(dependencies));
  const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

  expect(decision).toEqual({
    ...expected,
    notices: noticeKinds.map((kind) => expect.objectContaining({ kind })),
    routerServing: false,
    publishPorts: [expected.httpPort, expected.httpsPort],
    speculative: [],
  });
  expect(state).toEqual({
    ...expected,
    helperInstalled: false,
    socketsActive: false,
  });
  const raw = harness.files.get(acquisitionStateFile(dependencies.paths));
  expect(JSON.parse(raw ?? "null")).not.toHaveProperty("notices");
  expect(resolveTraefikPublication(state, "127.0.0.1")).toEqual({
    http: expected.httpPort,
    https: expected.httpsPort,
    advertised: { http: expected.httpPort, https: expected.httpsPort },
    bindAddress: "127.0.0.1",
  });
});

test.each([
  { record: direct, expected: direct },
  {
    record: fallback,
    expected: { ...fallback, fallbackReasons: { http: "retained", https: "retained" } },
  },
  { record: needsHelper, expected: needsHelper },
] as const)(
  "round-trips an owned $record.mode pair through the reuse writer",
  async ({ record, expected }) => {
    const harness = makeHarness();
    const path = acquisitionStateFile(harness.dependencies.paths);
    harness.files.set(path, JSON.stringify({ ...record, notices: ["Old port notice"] }));
    const ownedPorts = new Set<number>([record.httpPort, record.httpsPort]);
    const dependencies = {
      ...harness.dependencies,
      probeBind: (_host: string, port: number) =>
        Effect.succeed(
          ownedPorts.has(port)
            ? { kind: "EADDRINUSE" as const, code: "EADDRINUSE" as const }
            : { kind: "success" as const },
        ),
      globalApp: {
        ...harness.dependencies.globalApp,
        ownedPublishPorts: (_service, ports) => Effect.succeed(ports.filter((port) => ownedPorts.has(port))),
      },
    } satisfies typeof harness.dependencies;

    const decision = await Effect.runPromise(persistPortAcquisition(dependencies));
    const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

    expect(decision).toMatchObject({
      mode: expected.mode,
      httpPort: expected.httpPort,
      httpsPort: expected.httpsPort,
    });
    expect(state).toEqual({
      ...expected,
      helperInstalled: false,
    });
    expect(JSON.parse(harness.files.get(path) ?? "null")).toEqual(state);
  },
);

test.each([
  { previous: fallback, advertised: [[80, 443]] },
  { previous: activeHelper, advertised: [] },
])(
  "reconciles advertised ports when reusing an active helper over $previous.mode",
  async ({ previous, advertised }) => {
    const harness = makeHarness();
    harness.files.set(acquisitionStateFile(harness.dependencies.paths), JSON.stringify(previous));
    const ensured: Array<readonly [number, number]> = [];
    const root = "/lando";
    const units = new Map<string, string>(
      SOCKET_UNIT_PATHS.map((path) => [
        path,
        `${socketProxyUnitHeader(root)}\nExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${path.includes("https") ? 38443 : 38080}\n`,
      ]),
    );
    units.set(POLKIT_RULE_PATH, socketProxyPolkitHeader(root));
    const dependencies = {
      ...harness.dependencies,
      globalApp: {
        ...harness.dependencies.globalApp,
        observePublishPorts: () => Effect.succeed({ owned: [38080, 38443], running: [38080, 38443] }),
        ensureRunning: () =>
          Effect.gen(function* () {
            const state = yield* readAcquisitionState(
              harness.dependencies.fileSystem,
              harness.dependencies.paths,
            );
            if (state === undefined) throw new Error("Missing staged acquisition");
            ensured.push([state.httpPort, state.httpsPort]);
            return [];
          }),
      },
      socketProxy: {
        user: "test",
        userDataRoot: root,
        hasHostSystemd: () => true,
        exists: (path: string) => Effect.succeed(units.has(path)),
        readText: (path: string) => Effect.succeed(units.get(path) ?? ""),
        processRunner: {
          run: () => {
            throw new Error("active helper must not run commands");
          },
          stream: () => {
            throw new Error("unused stream");
          },
          streamWithExit: () => {
            throw new Error("unused stream");
          },
        },
        privilege: makeTestPrivilegeService({
          elevate: () => {
            throw new Error("active helper must not elevate");
          },
        }),
        classifyOverride: {
          http: {
            bind: { kind: "EADDRINUSE" as const, code: "EADDRINUSE" as const },
            forward: { kind: "failure" as const },
            holderSystemdUnit: "lando-proxy-http.socket",
          },
          https: {
            bind: { kind: "EADDRINUSE" as const, code: "EADDRINUSE" as const },
            forward: { kind: "failure" as const },
            holderSystemdUnit: "lando-proxy-https.socket",
          },
        },
      },
    };

    await Effect.runPromise(
      serveRouterPorts(dependencies, {
        rescan: false,
        engine: undefined,
        prepareConfig: Effect.void,
        helperPolicy: "enabled",
      }),
    );
    const state = await Effect.runPromise(readAcquisitionState(dependencies.fileSystem, dependencies.paths));

    expect(state).toEqual(activeHelper);
    expect<ReadonlyArray<readonly [number, number]>>(ensured).toEqual(advertised);
    expect(resolveTraefikPublication(state, "127.0.0.1")).toEqual({
      http: 38080,
      https: 38443,
      advertised: { http: 80, https: 443 },
      bindAddress: "127.0.0.1",
    });
  },
);
