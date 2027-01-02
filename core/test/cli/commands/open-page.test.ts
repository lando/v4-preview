import { describe, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { invokeOperation } from "@lando/core/cli/operations";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  LoadScopedLandofile,
  type PagePlan,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import {
  AppPlanner,
  EventService,
  LandofileService,
  ProcessRunner,
  RouterService,
  RuntimeCwd,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import { openSpec } from "../../../src/cli/command-specs/app-lifecycle.ts";
import { type OpenAppOptions, openApp } from "../../../src/cli/commands/open.ts";
import {
  commandServices,
  makePlan,
  route,
  silentEventLayer,
} from "../../_support/host-proxy-open-fixtures.ts";

const routes = [
  { ...route({ hostname: "web.test", scheme: "https", service: "web" }), pathPrefix: "/shop" },
  route({ hostname: "mail.test", scheme: "https", service: "mail" }),
  route({ hostname: "intranet", scheme: "https", service: "web" }),
  route({ hostname: "*.pattern.test", scheme: "https", service: "web" }),
];

const mail = ServiceName.make("mail");
const pages: readonly PagePlan[] = [
  { name: "admin", path: "/wp-admin/" },
  { name: "home", path: "" },
  { name: "inbox", service: mail, path: "messages?view=new#top" },
  { name: "mail", service: mail, path: "" },
  { name: "docs", service: ServiceName.make("docs"), path: "" },
  { name: "typo", service: ServiceName.make("mial"), path: "" },
];

const engineIdentity = {
  fingerprint: `podman-storage-v1:${"a".repeat(64)}`,
  endpoint: "/run/podman/podman.sock",
};

/** A started app. Nothing may load its Landofile, which a container can edit. */
const world = async (
  state: {
    readonly pages?: readonly PagePlan[];
    /** Opened before the app's first start, when only its Landofile names the pages. */
    readonly unstarted?: boolean;
    readonly stopped?: readonly string[];
  } = {},
) => {
  const root = AbsolutePath.make(await realpath(tmpdir()));
  const plan = { ...makePlan(routes, ["web", "mail"]), root, pages: state.pages ?? pages };
  const inspected: string[] = [];
  const opened: string[] = [];
  const events: unknown[] = [];
  const provider = {
    ...TestRuntimeProvider,
    engineIdentity,
    readEngineIdentity: Effect.succeed(engineIdentity),
    inspect: ({ app, service }: Parameters<typeof TestRuntimeProvider.inspect>[0]) => {
      inspected.push(service);
      return Effect.succeed({
        app,
        service,
        providerId: plan.provider,
        status: state.stopped?.includes(service) ? ("exited" as const) : ("running" as const),
        publications: { status: "present" as const, bindings: [] },
      });
    },
  };
  const publications = routes.map((route) => ({
    route,
    authority: { hostname: route.hostname, scheme: "https" as const, port: 8443 },
  }));
  const landofile = LoadScopedLandofile.make({
    stage: "load-scoped",
    document: { name: "myapp", services: {} },
    pendingSites: [],
    context: { appRoot: root, env: {} },
  });
  const layer = Layer.mergeAll(
    commandServices(silentEventLayer(), 8443, provider),
    Layer.effect(
      EventService,
      Effect.map(EventService, (service) =>
        EventService.of({ ...service, publish: (event) => Effect.sync(() => void events.push(event)) }),
      ),
    ).pipe(Layer.provide(silentEventLayer())),
    Layer.succeed(
      ProcessRunner,
      ProcessRunner.of({
        run: ({ args }) =>
          Effect.sync(() => {
            opened.push(...(args ?? []));
            return { exitCode: 0, stdout: "", stderr: "" };
          }),
        stream: () => Stream.die("unused process stream"),
        streamWithExit: () => Stream.die("unused process stream"),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: () =>
          state.unstarted === true
            ? Effect.succeed(makeExecutableAppPlanFixture(plan))
            : Effect.die("must use the applied plan"),
      }),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover:
          state.unstarted === true ? Effect.succeed(landofile) : Effect.die("must not load the Landofile"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
    ),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...makeTestRouterService(),
        observeRoutes: (_owner, requested) =>
          Effect.succeed({
            configuredAuthorities: publications.map(({ authority }) => authority),
            observation: {
              status: "present",
              publications: publications.filter(({ route }) =>
                requested.some(({ hostname }) => hostname === route.hostname),
              ),
            },
          }),
      }),
    ),
  );
  const app = { kind: "user", id: plan.id, root } as const;
  const target = {
    phase: "applied",
    app,
    plan: makeAppliedAppPlanFixture({ ...appliedPlanRecord(plan), engineIdentity }),
    root,
  } as const;
  const open = (options: OpenAppOptions) =>
    Effect.runPromise(
      invokeOperation(openApp(options, state.unstarted === true ? undefined : target)).pipe(
        Effect.provideService(RuntimeCwd, root),
        Effect.provide(layer),
      ),
    );
  const failure = async (options: OpenAppOptions) => {
    const outcome = await open({ print: true, ...options });
    if (outcome.ok) throw new Error(`expected a refusal, opened ${JSON.stringify(outcome.value.targets)}`);
    return outcome.error;
  };
  return { layer, target, open, failure, inspected, opened, events };
};

describe("lando open <page>", () => {
  test.each([
    ["admin", "https://web.test:8443/shop/wp-admin/", "web"],
    ["home", "https://web.test:8443/shop", "web"],
    ["inbox", "https://mail.test:8443/messages?view=new#top", "mail"],
    ["mail", "https://mail.test:8443", "mail"],
  ])("%s opens %s", async (target, url, service) => {
    const { open, inspected } = await world();
    expect(await open({ target, print: true })).toMatchObject({
      ok: true,
      value: { launch: "printed", targets: [{ url, service }] },
    });
    expect(inspected).toEqual([service]);
  });

  test("launches the browser with the full URL and keeps the page path out of events", async () => {
    const { open, opened, events } = await world();
    const outcome = await open({ target: "inbox", platform: "linux", env: { DISPLAY: ":0" } });
    expect(outcome).toMatchObject({ ok: true, value: { launch: "opened" } });
    expect(opened).toContain("https://mail.test:8443/messages?view=new#top");
    expect(events).toMatchObject([{ url: "https://mail.test:8443" }, { url: "https://mail.test:8443" }]);
    expect(JSON.stringify(events)).not.toContain("messages");
  });

  test("a page wins over a route hostname, and other names still reach routes", async () => {
    const named = await world({ pages: [{ name: "intranet", service: mail, path: "" }] });
    expect(await named.open({ target: "intranet", print: true })).toMatchObject({
      value: { targets: [{ url: "https://mail.test:8443" }] },
    });
    const { open } = await world();
    expect(await open({ target: "intranet", path: "staff", print: true })).toMatchObject({
      value: { targets: [{ url: "https://intranet:8443/staff" }] },
    });
  });

  test("before the first start, opens the pages the Landofile plans", async () => {
    const { open, failure } = await world({ unstarted: true });
    expect(await open({ target: "inbox", print: true })).toMatchObject({
      ok: true,
      value: { targets: [{ url: "https://mail.test:8443/messages?view=new#top" }] },
    });
    expect(await open({ print: true })).toMatchObject({
      ok: true,
      value: { targets: [{ url: "https://web.test:8443/shop" }] },
    });
    expect(await failure({ target: "admn" })).not.toMatchObject({
      remediation: expect.stringContaining("just added"),
    });
  });

  test("refuses --path beside a page before it contacts the provider", async () => {
    const { failure, inspected } = await world();
    expect(await failure({ target: "admin", path: "x" })).toMatchObject({
      _tag: "CommandInputValidationError",
      target: "app:open",
      field: "path",
      kind: "flag",
      reason: "conflict",
    });
    expect(inspected).toEqual([]);
  });

  test("an unknown name lists the pages and suggests the closest", async () => {
    const { failure } = await world();
    expect(await failure({ target: "admn" })).toMatchObject({
      _tag: "OpenTargetUnresolvedError",
      message: expect.stringMatching(/Pages: admin, home, inbox, mail, docs, typo\./u),
      remediation: expect.stringMatching(/Did you mean "admin"\?.*just added this page.*`lando start`/u),
    });
  });

  test.each([
    ["admin", true],
    ["nope.test", false],
  ])("an app with no pages: %s mentions a page just added: %j", async (target, hinted) => {
    const error = await (await world({ pages: [] })).failure({ target });
    expect(error).toMatchObject({
      _tag: "OpenTargetUnresolvedError",
      message: expect.stringMatching(/^No route of myapp matches/u),
    });
    expect(JSON.stringify(error).includes("just added this page")).toBe(hinted);
  });

  test.each([[[]], [[{ name: "other", path: "x" }]]])(
    "a service name points to --service with pages %j",
    async (pages) => {
      const { failure } = await world({ pages });
      expect(await failure({ target: "web" })).toMatchObject({
        _tag: "OpenTargetUnresolvedError",
        remediation: expect.stringContaining("lando open --service web"),
      });
    },
  );

  test("a name every object has is not a page", async () => {
    const { failure } = await world();
    expect(await failure({ target: "constructor" })).toMatchObject({ _tag: "OpenTargetUnresolvedError" });
  });

  test("explains a page whose service is stopped", async () => {
    const { failure } = await world({ stopped: ["mail"] });
    expect(await failure({ target: "inbox" })).toMatchObject({
      _tag: "OpenTargetUnresolvedError",
      message: expect.stringMatching(/page inbox of myapp, .*service mail\b/u),
      remediation: expect.stringContaining("Start the app"),
    });
  });

  test.each([
    ["docs", "docs", "lando start"],
    ["typo", "mial", 'Did you mean "mail"?'],
  ])("explains page %s on a service the running app lacks", async (target, service, remedy) => {
    const { failure, inspected } = await world();
    expect(await failure({ target })).toMatchObject({
      _tag: "OpenTargetUnresolvedError",
      services: ["web", "mail"],
      message: expect.stringContaining(`service ${service}`),
      remediation: expect.stringContaining(remedy),
    });
    expect(inspected).toEqual([]);
  });

  const settle = async (options: OpenAppOptions, login: string, secret: string) => {
    const { layer, target } = await world({ pages: [{ name: "login", path: login }] });
    const redaction = makeRedactionService();
    return Effect.runPromise(
      redaction
        .registerValues([secret])
        .pipe(
          Effect.andThen(invokeOperation(openApp({ platform: "linux", env: {}, ...options }, target))),
          Effect.provideService(RedactionService, redaction),
          Effect.provide(layer),
        ),
    );
  };

  // `a/../canary` is only in the path as written: the URL parser drops the part that matches.
  const secretPages = [
    ["reset?t=s3cr3t/canary", "s3cr3t/canary"],
    ["reset?t=p%40ss+canary", "p@ss canary"],
    ["a/../canary", "a/../canary"],
  ] as const;

  test.each(secretPages)("refuses to print page path %j holding the secret %j", async (path, secret) => {
    for (const options of [{ print: true }, { qr: true }, {}]) {
      const outcome = await settle({ target: "login", ...options }, path, secret);
      expect(outcome).toMatchObject({
        ok: false,
        error: { _tag: "CommandInputValidationError", field: "target", kind: "arg", reason: "masked" },
      });
      expect(JSON.stringify(outcome)).not.toContain("canary");
    }
  });

  test.each(secretPages)("hides page path %j once the browser has it", async (path, secret) => {
    const outcome = await settle({ target: "login", env: { DISPLAY: ":0" } }, path, secret);
    expect(outcome).toMatchObject({
      ok: true,
      value: { launch: "opened", targets: [{ url: `https://web.test:8443/${REDACTED}` }] },
    });
  });

  test("a secret in --path is refused as the flag", async () => {
    expect(await settle({ path: "s3cr3t/canary", print: true }, "x", "s3cr3t/canary")).toMatchObject({
      error: { field: "path", kind: "flag", reason: "masked" },
    });
  });
});

describe("open target validation", () => {
  const check = (argv: readonly string[]) =>
    openSpec.validateInput?.(compiledCommandInputFromArgv("app:open", [...argv]));

  test.each([[["admin"]], [["sign_up-2"]], [["docs.shop.test"]], [["admin", "--path", "x"]]])(
    "accepts %j",
    (argv) => {
      expect(check(argv)).toBeUndefined();
    },
  );

  test.each([
    [["admin", "--service", "web"], { field: "service", kind: "flag", reason: "conflict" }],
    [["admin", "--all"], { field: "all", kind: "flag", reason: "conflict" }],
    [["user/login"], { field: "target", kind: "arg", reason: "invalid" }],
  ])("refuses %j", (argv, expected) => {
    expect(check(argv)).toMatchObject({ target: "app:open", ...expected });
  });
});
