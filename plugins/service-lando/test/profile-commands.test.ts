import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  AppliedAppPlan,
  type EngineIdentity,
  LoadScopedLandofile,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  type ExecTarget,
  type CommandSpec as ProviderCommandSpec,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect, Layer, Schema } from "effect";

import { spec as listSpec } from "../src/profile/commands/list.ts";
import { spec as showSpec } from "../src/profile/commands/show.ts";
import { ProfileListResult, ProfileShowResult } from "../src/profile/schemas.ts";

const appRoot = AbsolutePath.make("/srv/shop");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-24T12:00:00Z"),
  source: "profile-commands.test",
  runtime: 4 as const,
};

type Services = Readonly<Record<string, "php" | "xhgui">>;
const demo: Services = { app: "php", profiler: "xhgui" };

const noArgv = { argv: [], parsedArgv: [] };
const managedEngine: EngineIdentity = {
  endpoint: "unix:///managed/podman.sock",
  fingerprint: `podman-storage-v1:${"a".repeat(64)}`,
};

const storedRun = {
  id: "6b2d63c344092f1f7433b45c",
  method: "GET",
  url: "/shop?token=*",
  wallMicroseconds: 121_000,
  cpuMicroseconds: 2110,
  peakMemoryBytes: 167_496,
  startedAtSeconds: 1_798_136_771.6724,
};
const totals = [{ totalCalls: 2468, totalFunctions: 16 }];
const storedFunction = {
  name: "shop_page",
  calls: 1,
  selfWallMicroseconds: 900,
  wallMicroseconds: 120_900,
  selfCpuMicroseconds: 8,
  cpuMicroseconds: 2000,
  selfMemoryBytes: -200,
  memoryBytes: 400,
};

interface Situation {
  readonly declared?: Services;
  /** The services of the applied plan; `null` when the app never started. */
  readonly applied?: Services | null;
  readonly state?: "running" | "exited";
  readonly managed?: boolean;
  readonly answer?: unknown;
  readonly output?: { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
}

const makeApp = ({
  declared = demo,
  applied = declared,
  state = "running",
  managed = false,
  answer = { status: "read", total: 1, runs: [storedRun] },
  output = { exitCode: 0, stdout: JSON.stringify(answer), stderr: "" },
}: Situation = {}) => {
  const execs: Array<{ readonly target: ExecTarget; readonly command: ProviderCommandSpec }> = [];
  const landofile = LoadScopedLandofile.make({
    stage: "load-scoped",
    pendingSites: [],
    context: { appRoot, env: {} },
    document: {
      name: "shop",
      services: Object.fromEntries(
        Object.entries(declared).map(([name, type]) => [ServiceName.make(name), { type }]),
      ),
    },
  });
  const plan = AppliedAppPlan.make({
    id: AppId.make("shop"),
    name: "shop",
    slug: "shop",
    root: appRoot,
    provider: ProviderId.make(managed ? "lando" : "test"),
    ...(managed ? { engineIdentity: managedEngine } : {}),
    services: Object.fromEntries(
      Object.entries(applied ?? {}).map(([name, type]) => [
        ServiceName.make(name),
        makeServicePlanFixture({ name: ServiceName.make(name), type, metadata }),
      ]),
    ),
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });
  // Anything else a command did to the app, such as starting it, would fail the test.
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: plan.provider,
    ...(managed ? { readEngineIdentity: Effect.succeed(managedEngine) } : {}),
    restart: () => Effect.die("a read-only command must not restart a service"),
    apply: () => Effect.die("a read-only command must not apply a plan"),
    inspect: ({ app, service }) =>
      Effect.succeed({
        app,
        service,
        providerId: plan.provider,
        status: state,
        publications: { status: "unknown" },
      }),
    exec: (target, command) =>
      Effect.sync(() => {
        execs.push({ target, command });
        return output;
      }),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(
      UserAppResolver,
      UserAppResolver.of({ current: Effect.succeed(landofile), load: () => Effect.succeed(landofile) }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        appliedPlansFor: () => Effect.die("unused"),
        select: () => Effect.succeed(provider),
        resolveAppliedPlan: () => Effect.succeed(applied === null ? undefined : plan),
        readAppliedPlanStrict: () => Effect.succeed(plan),
      }),
    ),
  );
  return {
    execs,
    list: (flags = {}) =>
      listSpec.run({ ...noArgv, args: {}, flags: { limit: 20, ...flags } }).pipe(Effect.provide(layer)),
    show: (args = {}, flags = {}) =>
      showSpec.run({ ...noArgv, args, flags: { limit: 25, ...flags } }).pipe(Effect.provide(layer)),
  };
};

describe("finding the profiler", () => {
  test.each([
    [
      "an app without an XHGui service",
      { declared: { app: "php" } },
      { _tag: "ProfilerServiceError", services: [], remediation: expect.stringContaining("type: xhgui") },
    ],
    [
      "an app that never started",
      { applied: null },
      { _tag: "AppNotRunningError", remediation: expect.stringContaining("`lando start`") },
    ],
    [
      "an XHGui service added after the last start",
      { applied: { app: "php" } },
      {
        _tag: "ProfilerNotRunningError",
        service: "profiler",
        remediation: expect.stringContaining("`lando start`"),
      },
    ],
    [
      "a stopped XHGui service",
      { state: "exited" },
      {
        _tag: "ProfilerNotRunningError",
        service: "profiler",
        state: "exited",
        remediation: expect.stringContaining("`lando start -s profiler`"),
      },
    ],
    [
      "two XHGui services",
      { declared: { one: "xhgui", two: "xhgui" } },
      { _tag: "ProfilerServiceError", services: ["one", "two"] },
    ],
  ] as const)("fails for %s, and runs nothing", async (_name, situation, expected) => {
    const app = makeApp(situation);

    expect(await Effect.runPromise(Effect.flip(app.list()))).toMatchObject(expected);
    expect(await Effect.runPromise(Effect.flip(app.show()))).toMatchObject(expected);
    expect(app.execs).toEqual([]);
  });

  test("reads the XHGui service of the running app, whatever its name", async () => {
    const app = makeApp({ declared: { app: "php", "slow-pages": "xhgui" } });

    expect(await Effect.runPromise(app.list())).toMatchObject({ service: "slow-pages" });
    expect(app.execs.map(({ target }) => String(target.service))).toEqual(["slow-pages"]);
  });

  test("reads profiles when the managed engine proves ownership on demand", async () => {
    const app = makeApp({ managed: true });

    expect(await Effect.runPromise(app.list())).toMatchObject({ service: "profiler", total: 1 });
  });
});

describe("reading the answer", () => {
  test("names storage that only XHGui itself can show", async () => {
    const app = makeApp({ answer: { status: "unsupported", storage: "mongodb" } });

    const failure = await Effect.runPromise(Effect.flip(app.list()));
    expect(failure).toMatchObject({
      _tag: "ProfileStorageUnsupportedError",
      storage: "mongodb",
      message: expect.stringContaining("(mongodb)"),
      remediation: expect.stringContaining("`lando info`"),
    });
  });

  test.each([
    ["PHP failed", { exitCode: 1, stdout: "", stderr: "database disk image is malformed\n" }, "malformed"],
    ["PHP was killed", { exitCode: 137, stdout: "", stderr: "" }, "137"],
    ["the answer is cut off", { exitCode: 0, stdout: '{"status":"read"', stderr: "" }, "expected form"],
  ])("reports a read error when %s", async (_name, output, reason) => {
    const failure = await Effect.runPromise(Effect.flip(makeApp({ output }).show()));
    expect(failure).toMatchObject({
      _tag: "ProfileReadError",
      service: "profiler",
      exitCode: output.exitCode,
      message: expect.stringContaining(reason),
      remediation: expect.stringContaining("`lando logs -s profiler`"),
    });
  });

  test("lists nothing as a success, while showing a run then fails", async () => {
    const app = makeApp({ answer: { status: "read", total: 0, runs: [] } });

    expect(await Effect.runPromise(app.list())).toEqual({ service: "profiler", total: 0, runs: [] });
    expect(await Effect.runPromise(Effect.flip(app.show()))).toMatchObject({
      _tag: "ProfileNotFoundError",
      remediation: expect.stringContaining("`lando xhprof status`"),
    });
    expect(await Effect.runPromise(Effect.flip(app.show({ id: "gone" })))).toMatchObject({
      _tag: "ProfileNotFoundError",
      id: "gone",
      remediation: expect.stringContaining("`lando profile:list`"),
    });
  });

  test("returns runs and functions that fit the published schemas", async () => {
    const app = makeApp({
      answer: {
        status: "read",
        total: 7,
        runs: [{ ...storedRun, method: null }],
        profile: { totals, functions: [storedFunction] },
      },
    });

    const listed = await Effect.runPromise(app.list());
    const shown = await Effect.runPromise(app.show({}, { sort: "memory" }));

    const { method: _method, startedAtSeconds: _started, ...run } = storedRun;
    const expectedRun = { ...run, startedAt: "2026-12-24T18:26:11.672Z" };
    expect(Schema.encodeSync(ProfileListResult)(listed)).toEqual({
      service: "profiler",
      total: 7,
      runs: [expectedRun],
    });
    expect(Schema.encodeSync(ProfileShowResult)(shown)).toEqual({
      service: "profiler",
      run: expectedRun,
      sort: "memory",
      totalCalls: 2468,
      totalFunctions: 16,
      functions: [storedFunction],
    });
  });
});

describe("profile:show --function", () => {
  const call = { calls: 3, wallMicroseconds: 700, cpuMicroseconds: 60, memoryBytes: 512 };
  const answerWith = (profile: object) => ({
    answer: { status: "read", total: 1, runs: [storedRun], profile: { totals, ...profile } },
  });

  test("returns the function with its callers and callees", async () => {
    const app = makeApp(
      answerWith({
        functions: [storedFunction],
        callers: [{ name: "main()", ...call, total: 4 }],
        callees: [],
        similar: [{ name: "shop_page" }],
      }),
    );

    const shown = Schema.encodeSync(ProfileShowResult)(
      await Effect.runPromise(app.show({}, { function: "shop_page", limit: 1 })),
    );

    expect(shown).toMatchObject({
      sort: "wall",
      functions: [storedFunction],
      totalCallers: 4,
      callers: [{ name: "main()", ...call }],
      totalCallees: 0,
      callees: [],
    });
  });

  test.each([
    {
      similar: [{ name: "App\\Repo::load" }, { name: "App\\Repo::loadAll" }],
      message: "App\\Repo::load, App\\Repo::loadAll",
      remediation: `lando profile:show ${storedRun.id} --function 'App\\Repo::load'`,
    },
    // Neither name may reach the command: the quote would end the argument, the mark would not match.
    ...["cache/a';touch pwned;'.php", "eval()'d code", "load\u202e"].map((name) => ({
      similar: [{ name }],
      message: name.replace("\u202e", "\\u{202e}"),
      remediation: `\`lando profile:show ${storedRun.id} --function '<name>'\``,
    })),
    { similar: [], message: "AppRepo::load", remediation: `\`lando profile:show ${storedRun.id}\`` },
  ])("fails for a function the run does not have, suggesting $similar", async (expected) => {
    const app = makeApp(answerWith({ functions: [], callers: [], callees: [], similar: expected.similar }));

    expect(await Effect.runPromise(Effect.flip(app.show({}, { function: "AppRepo::load" })))).toMatchObject({
      _tag: "ProfileFunctionNotFoundError",
      function: "AppRepo::load",
      similar: expected.similar.map(({ name }) => name),
      message: expect.stringContaining(expected.message),
      remediation: expect.stringContaining(expected.remediation),
    });
  });

  test("refuses --sort, which would have no effect", async () => {
    const app = makeApp();

    expect(
      await Effect.runPromise(Effect.flip(app.show({}, { function: "shop_page", sort: "self" }))),
    ).toMatchObject({ _tag: "CommandInputValidationError", field: "sort" });
    expect(app.execs).toEqual([]);
  });
});

test.each(["0", "1001", "1.5", "ten", "-1"])("refuses --limit %s", (value) => {
  expect(() => listSpec.flags.limit.parse(value)).toThrow(RangeError);
  expect(() => showSpec.flags.limit.parse(value)).toThrow(RangeError);
});
