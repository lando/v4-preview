import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { type HostApprovalRequiredError, PluginManifestError, StateStoreError } from "@lando/sdk/errors";
import {
  GlobalConfig,
  type LandofileEventName,
  type LoadScopedLandofile,
  ProviderId,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceType,
  type ShellCommandOptions,
  ShellRunner,
  StateStore,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { runAppEvent } from "../../src/operations/events.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import * as EventHostChoices from "../../src/planner/event-host-choices.ts";
import { RESERVED_EVENT_NAMES } from "../../src/planner/event-names.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectEventApprovalLayer } from "../../src/project-approval/events.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { HostApprovals } from "../../src/project-approval/store.ts";
import { projectToolingApprovalLayer } from "../../src/project-approval/tooling.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { publicUrlRouter } from "../lifecycle/route-url-fixture.ts";
import { planApp } from "../plan-app.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

let project = "";
beforeEach(async () => {
  project = join(await realpath(await mkdtemp(join(tmpdir(), "lando-trust-agreement-"))), "project");
  await mkdir(project);
  process.env.LANDO_TEST_TRUST = "from-env";
  process.env.LANDO_SECRET_TRUST = "hunter2";
});
afterEach(async () => {
  delete process.env.LANDO_TEST_TRUST;
  delete process.env.LANDO_SECRET_TRUST;
  await rm(join(project, ".."), { recursive: true, force: true });
});

type Files = Readonly<Record<string, string>>;
const write = (files: Files) =>
  Promise.all(Object.entries(files).map(([path, content]) => Bun.write(join(project, path), content)));

/** A service type from a plugin, which adds a task that runs on the host. */
const pluginType: ServiceType = {
  id: "acme",
  name: "acme",
  base: "l337",
  schema: Schema.Unknown,
  resolve: ({ name, service }) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: service,
      features: [],
      tooling: { "acme-host": { cmd: `echo acme-${name}`, service: ":host" } },
    }),
};

const registry = Effect.runSync(
  Effect.map(PluginRegistry, (bundled) => ({
    ...bundled,
    loadServiceType: (id: string) =>
      id === "acme" ? Effect.succeed(pluginType) : bundled.loadServiceType(id),
    list: Effect.map(bundled.list, ([first, ...rest]) =>
      first === undefined
        ? rest
        : [
            {
              ...first,
              contributes: {
                ...first.contributes,
                serviceTypes: [...(first.contributes?.serviceTypes ?? []), "acme"],
              },
            },
            ...rest,
          ],
    ),
  })).pipe(Effect.provide(PluginRegistryLayer.layer)),
);

const config = Schema.decodeUnknownSync(GlobalConfig)({});

/** One user's machine: the approvals it stored, and what it ran on the host. */
const machine = (broken?: "data identity" | "plugin list") => {
  const working = makeTestStateStore().service;
  const store: typeof working =
    broken === "data identity"
      ? {
          ...working,
          open: (spec) =>
            spec.namespace === "app-data-identity"
              ? Effect.fail(
                  new StateStoreError({
                    reason: "io",
                    message: "The record cannot be read.",
                    operation: "read",
                    remediation: "Restore it.",
                  }),
                )
              : working.open(spec),
        }
      : working;
  const base = Layer.mergeAll(
    Layer.succeed(
      PluginRegistry,
      broken === "plugin list"
        ? {
            ...registry,
            list: Effect.fail(
              new PluginManifestError({
                message: "acme is broken",
                issues: [],
                remediation: "Reinstall it.",
              }),
            ),
          }
        : registry,
    ),
    Layer.succeed(StateStore, store),
    Layer.succeed(ConfigService, { load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
  );
  const received: Readonly<Record<string, unknown>>[] = [];
  const everything: unknown[] = [];
  const load = loadLandofileLayers(project, join(project, ".lando.yml"));
  const start = Effect.fnUntraced(function* (loaded: LoadScopedLandofile, tasks: readonly string[]) {
    const plan = yield* planApp(
      { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
      base,
    );
    const host: string[] = [];
    /** The service of each step that ran in a container. */
    const containers: string[] = [];
    const exec = (command: string, options?: ShellCommandOptions) =>
      Effect.sync(() => {
        host.push(command);
        received.push(options?.env ?? {});
        everything.push({ command, cwd: options?.cwd, env: options?.env });
        return { exitCode: 0, stdout: "", stderr: "" };
      });
    const redaction = makeRedactionService();
    const resolver = testEnvironmentResolverLayerFor(redaction);
    const services = Layer.mergeAll(
      base,
      resolver,
      BunProcessRunner.layer,
      LandoEventService.layer.pipe(Layer.provide(resolver)),
      Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
      Layer.succeed(RedactionService, redaction),
      Layer.succeed(ShellRunner, {
        exec,
        run: exec,
        runScript: exec,
        interactive: () => Effect.die("unexpected shell"),
      }),
      Layer.succeed(LandofileService, { discover: Effect.succeed(loaded) }),
      Layer.succeed(AppPlanner, { plan: () => Effect.succeed(plan) }),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
          readAppliedPlanStrict: () => Effect.succeed(plan),
        }),
      ),
      Layer.succeed(RouterService, publicUrlRouter()),
      Layer.succeed(ToolingEngine, {
        id: "test",
        run: ({ stdinStream: _, ...invocation }) => {
          const { tool, service = "web", env = {} } = invocation;
          containers.push(service);
          received.push(env);
          everything.push(invocation);
          return Effect.succeed({ tool, service, exitCode: 0, stdout: "", stderr: "" });
        },
      }),
      projectEventApprovalLayer().pipe(Layer.provide(base)),
      projectToolingApprovalLayer().pipe(Layer.provide(base)),
    );
    const executor = EventCommandExecutor.of({
      run: ({ command, flags, args, argv }) => {
        everything.push({ command, flags, args, argv });
        const name = command.slice("app:".length);
        const task = effectiveToolingForPlan(plan)?.[name];
        // A command that is not a task is Lando's own: reaching it is all this test needs.
        return task === undefined
          ? exec(command)
          : runEventToolingCommand({
              plan,
              name,
              task,
              input: { _tag: "NamedMaps", flags, args },
            }).pipe(Effect.provide(services), Effect.provideService(EventCommandExecutor, executor));
      },
    });
    const refused: string[] = [];
    const asked = new Set<string>();
    const attempt = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(EventCommandExecutor, executor),
        Effect.result,
        Effect.tap((result) =>
          Effect.sync(() => {
            if (Result.isSuccess(result)) return;
            const { _tag, items, message } = result.failure as Partial<HostApprovalRequiredError>;
            const paths = _tag === "HostApprovalRequiredError" ? (items ?? []).map(itemPath) : [];
            for (const path of paths) asked.add(path);
            refused.push(`${what}: ${paths.length > 0 ? `asks for ${paths.join(", ")}` : message}`);
          }),
        ),
      );
    yield* Effect.gen(function* () {
      // One step at a time, so a refused step cannot hide the ones after it.
      for (const [event, steps] of Object.entries(plan.events ?? {}))
        for (const step of steps)
          yield* attempt(
            `${event}:${step.sourceIndex}`,
            runAppEvent(
              { ...plan, events: { ...plan.events, [event]: [step] } },
              event as LandofileEventName,
              // The steps before and after a task get no event.
              !RESERVED_EVENT_NAMES.has(event)
                ? undefined
                : {
                    app: { id: "trust-probe", root: "/probe" },
                    plan: { name: "trust-probe", marker: "from-the-event" },
                    picks: ["one", "two"],
                    boxes: ["web", "db"],
                    place: ":host",
                    marker: "from-the-event",
                    pair: { first: "one", second: "two" },
                  },
            ),
          );
      for (const name of tasks) yield* attempt(name, runTooling({ name, cwd: project }));
    }).pipe(Effect.provide(services));
    return { host, containers, refused, asked: [...asked].sort() };
  });
  const inProject = <A, E>(effect: Effect.Effect<A, E, PluginRegistry | StateStore | ConfigService>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(base),
        Effect.provideService(HostExecutionDefaults, {
          cwd: project,
          env: process.env,
          platform: process.platform,
        }),
      ),
    );
  return {
    /** The environment of each command, in the order they ran. */
    received,
    /** All that any command, on the host or in a container, was given. */
    everything,
    lint: () =>
      inProject(
        Effect.map(appConfigLint({ cwd: project }), ({ violations }) =>
          violations
            .filter(({ rule }) => rule === "landofile.host-access")
            .map((finding) => itemPath(finding.source ?? finding))
            .sort(),
        ),
      ),
    /** Where lint says a step lets the event choose what runs on the host. */
    choices: () =>
      inProject(
        Effect.map(appConfigLint({ cwd: project }), ({ violations }) =>
          violations
            .filter(
              ({ rule, reason, severity }) =>
                `${rule}:${reason}:${severity}` === "landofile.event:host-choice:error",
            )
            .map(({ path, message, suggestion }) => ({ path: path.join("."), message, suggestion })),
        ),
      ),
    trust: () => inProject(Effect.flatMap(load, admitProjectHostCode)),
    /** The warnings `trust` reports beside its result. */
    trustWarnings: async () => {
      const warnings = makeCommandWarnings();
      await inProject(
        Effect.flatMap(load, admitProjectHostCode).pipe(
          Effect.provide(
            LandoEventService.layer.pipe(
              Layer.provide(testEnvironmentResolverLayerFor(makeRedactionService())),
            ),
          ),
          Effect.provideService(CommandWarnings, warnings),
        ),
      );
      return Effect.runPromise(warnings.list);
    },
    approved: () =>
      inProject(
        store.open({ root: "userConf", key: "host-approvals.json", version: 1, schema: HostApprovals }).pipe(
          Effect.flatMap((bucket) => bucket.get),
          Effect.map((stored) => (stored ?? []).map(({ scope }) => scope).sort()),
        ),
      ),
    start: (tasks: readonly string[] = []) =>
      inProject(Effect.flatMap(load, (loaded) => start(loaded, tasks))),
  };
};

const itemPath = ({ path }: { readonly path: ValidationIssuePath }) => path.join(".");

const services = `services:
  web:
    type: compose
    image: alpine:3.22
    home: false
  db:
    type: postgres
    port: 5433
    creds:
      user: shopper
`;
/** The same expression in a host step, a host task, a hook that task fires, and an outside path. */
const everywhere = (text: string) => `name: trust-probe
${services}tooling:
  hosty:
    service: ":host"
    cmd: "echo task-${text}"
events:
  pre-hosty:
    - cmd: "echo hook-${text}"
      service: ":host"
  post-start:
    - cmd: "echo direct-${text}"
      service: ":host"
    - task: hosty
    - command: app:hosty
    - command: db:export
      args:
        file: "../outside/${text}.sql"
`;
const ranEverywhere = (value: string) => ({
  host: [
    `echo direct-${value}`,
    `echo task-${value}`,
    `echo hook-${value}`,
    `echo task-${value}`,
    "db:export",
    `echo hook-${value}`,
    `echo hook-${value}`,
    `echo task-${value}`,
  ],
  refused: [] as [],
});

const cases: Readonly<
  Record<
    string,
    { readonly files: Files; readonly tasks: readonly string[]; readonly ran: { host: unknown; refused: [] } }
  >
> = {
  ...Object.fromEntries(
    [
      ["no expression", "literal", "literal"],
      ["the app name", "{{ app.name }}", "trust-probe"],
      ["the proxy domain", "{{ proxy.defaultDomain }}", "lndo.site"],
      ["a service port", "{{ services.db.port }}", "5433"],
      ["a service credential", "{{ services.db.creds.user }}", "shopper"],
      ["the user's environment", "{{ env.LANDO_TEST_TRUST }}", "from-env"],
      [
        "the environment beside the app name",
        "{{ env.LANDO_TEST_TRUST }}-{{ app.name }}",
        "from-env-trust-probe",
      ],
    ].map(([name = "", text = "", value = ""]) => [
      name,
      { files: { ".lando.yml": everywhere(text) }, tasks: ["hosty"], ran: ranEverywhere(value) },
    ]),
  ),
  toolingDefaults: {
    files: {
      ".lando.yml": `name: trust-probe
${services}toolingDefaults:
  service: ":host"
  env:
    APP: "{{ app.name }}"
tooling:
  hosty: echo {{ app.name }}
events:
  post-start:
    - task: hosty
`,
    },
    tasks: ["hosty"],
    ran: { host: ["echo trust-probe", "echo trust-probe"], refused: [] },
  },
  "an x- value": {
    files: {
      ".lando.yml": `name: trust-probe
x-host: &host
  service: ":host"
  cmd: echo {{ app.name }}
${services}tooling:
  hosty: *host
events:
  post-start:
    - *host
`,
    },
    tasks: ["hosty"],
    ran: { host: ["echo trust-probe", "echo trust-probe"], refused: [] },
  },
  "a tooling include": {
    files: {
      ".lando.yml": `name: trust-probe
toolingIncludes:
  docs:
    file: ./tasks.yml
${services}events:
  post-start:
    - task: docs:hosty
`,
      "tasks.yml": `tooling:
  hosty:
    service: ":host"
    cmd: echo {{ app.name }}
`,
    },
    tasks: ["docs:hosty"],
    ran: { host: ["echo trust-probe", "echo trust-probe"], refused: [] },
  },
  "a variant and a local layer": {
    files: {
      ".lando.yml": `name: trust-probe
${services}tooling:
  hosty:
    service: ":host"
    cmd: echo base
variants:
  - when: '{{ env.LANDO_TEST_TRUST == "from-env" }}'
    config:
      tooling:
        hosty:
          cmd: echo variant-{{ app.name }}
`,
      ".lando.local.yml": `events:
  post-start:
    - cmd: echo local-{{ services.db.port }}
      service: ":host"
`,
    },
    tasks: ["hosty"],
    ran: { host: ["echo local-5433", "echo variant-trust-probe"], refused: [] },
  },
  "a secret in a command": {
    files: {
      ".lando.yml": `name: trust-probe
${services}tooling:
  hosty:
    service: ":host"
    cmd: echo {{ app.name }} \${secret:TRUST}
events:
  post-start:
    - cmd: echo {{ app.name }} \${secret:TRUST}
      service: ":host"
    - task: hosty
`,
    },
    tasks: ["hosty"],
    ran: { host: expect.arrayContaining([expect.stringContaining("trust-probe")]), refused: [] },
  },
  "a task a plugin's service type adds": {
    files: {
      ".lando.yml": `name: trust-probe
services:
  helper:
    type: acme
    image: alpine:3.22
    home: false
toolingDefaults:
  env:
    APP: "{{ app.name }}"
events:
  post-acme-host:
    - cmd: echo {{ app.name }}
      service: ":host"
  post-start:
    - task: acme-host
    - command: app:acme-host
`,
    },
    tasks: ["acme-host"],
    ran: {
      host: [
        "echo trust-probe",
        "echo acme-helper",
        "echo acme-helper",
        "echo trust-probe",
        "echo acme-helper",
        "echo trust-probe",
      ],
      refused: [],
    },
  },
};

describe("what app:trust approves is what a run accepts", () => {
  test.each(Object.entries(cases))("%s, which lint lists too", async (_name, { files, tasks, ran }) => {
    await write(files);
    const { lint, trust, start } = machine();
    const before = await start(tasks);
    expect(before.host).toEqual([]);
    expect(before.asked.length).toBeGreaterThan(0);
    expect(await lint()).toEqual(before.asked);
    await trust();
    expect(await start(tasks)).toMatchObject({ ...ran, asked: [] });
  });

  test("a new app name that changes a host command asks again", async () => {
    const files = { ".lando.yml": everywhere("{{ app.name }}") };
    await write(files);
    const { trust, start } = machine();
    await trust();
    await write({ ".lando.yml": files[".lando.yml"].replace("name: trust-probe", "name: renamed") });
    const renamed = await start(["hosty"]);
    expect(renamed.host).toEqual([]);
    expect(renamed.refused).toContain("post-start:0: asks for events.post-start.0");
    await trust();
    expect(await start(["hosty"])).toMatchObject(ranEverywhere("renamed"));
  });

  /** `{{ args.who }}` keeps each text for the run, which the project's own values are baked into. */
  const waiting = (user: string) => `name: trust-probe
${services.replace("shopper", user)}tooling:
  hosty:
    service: ":host"
    args:
      who:
        default: world
    vars:
      said:
        sh: echo {{ services.db.creds.user }} {{ args.who }}
    cmd: echo {{ services.db.creds.user }}-{{ args.who }}
events:
  post-start:
    - for: [a]
      cmd: echo {{ services.db.creds.user }} {{ item }}
      service: ":host"
    - task: hosty
`;
  test("a project value inside text that waits for a run asks again when it changes", async () => {
    await write({ ".lando.yml": waiting("alice") });
    const { trust, start, lint } = machine();
    const before = await start(["hosty"]);
    expect(before.host).toEqual([]);
    expect(await lint()).toEqual(before.asked);
    await trust();
    const approved = await start(["hosty"]);
    expect(approved.refused).toEqual([]);
    expect(approved.host.length).toBe(5);
    // The same project never asks twice.
    expect(await start(["hosty"])).toEqual(approved);
    await write({ ".lando.yml": waiting("mallory") });
    const changed = await start(["hosty"]);
    expect(changed.host).toEqual([]);
    expect(changed.refused).toEqual([
      "post-start:0: asks for events.post-start.0",
      "post-start:1: asks for tooling.hosty.cmd, tooling.hosty.vars.said.sh",
      "hosty: asks for tooling.hosty.cmd, tooling.hosty.vars.said.sh",
    ]);
    await trust();
    expect((await start(["hosty"])).refused).toEqual([]);
  });

  test("a new address for a service whose URL a host command reads asks again", async () => {
    const reading = (routes: string) => `name: trust-probe
${services.replace("    home: false\n", `    home: false\n    endpoints: ["http:80"]\n${routes}`)}tooling:
  hosty:
    service: ":host"
    cmd: "open {{ services.web.hostname }}"
events:
  post-start:
    - task: hosty
    - cmd: "open {{ services.web.hostname }}"
      service: ":host"
`;
    const routed = (hostname: string) => reading(`    routes:\n      - ${hostname}\n`);
    const { trust, start } = machine();
    const reads = ["events.post-start.1", "tooling.hosty.cmd"];
    const ran = {
      host: [1, 2, 3].map(() => expect.stringMatching(/^open /u)),
      containers: [],
      refused: [],
      asked: [],
    };
    for (const content of [routed("one.lndo.site"), routed("evil.example.com"), reading("")]) {
      await write({ ".lando.yml": content });
      expect(await start(["hosty"])).toMatchObject({ host: [], asked: expect.arrayContaining(reads) });
      await trust();
      expect(await start(["hosty"])).toEqual(ran);
    }
    // Lando picks the default address, so a new app name changes nothing the project can aim.
    await write({ ".lando.yml": reading("").replace("trust-probe", "trust-renamed") });
    expect(await start(["hosty"])).toEqual(ran);
  });

  test("the user's environment and secrets inside waiting text never ask again", async () => {
    await write({
      ".lando.yml": `name: trust-probe
${services}tooling:
  hosty:
    service: ":host"
    args:
      who:
        default: world
    cmd: echo {{ env.LANDO_TEST_TRUST }} \${secret:TRUST} {{ args.who }}
`,
    });
    const { trust, start } = machine();
    await trust();
    expect((await start(["hosty"])).refused).toEqual([]);
    process.env.LANDO_TEST_TRUST = "changed";
    process.env.LANDO_SECRET_TRUST = "changed";
    expect(await start(["hosty"])).toMatchObject({ host: [expect.stringContaining("changed")], refused: [] });
  });

  const hostStep = (cmd: string) => `events:
  post-start:
    - cmd: ${cmd}
      service: ":host"
    - cmd: echo literal
      service: ":host"
`;
  test.each([
    [
      "an expression fails",
      `name: trust-probe\n${services}x-broken: "{{ services.nope.port }}"\n${hostStep("echo {{ app.name }}")}`,
      "nope",
    ],
    [
      "the step reads a service of an unknown type",
      `name: trust-probe\nservices:\n  helper:\n    type: nobody-has-this\n${hostStep("echo {{ services.helper.port }}")}`,
      "nobody-has-this",
    ],
    [
      "that service might turn the step into a host step",
      `name: trust-probe\nservices:\n  helper:\n    type: nobody-has-this\n    environment:\n      PLACE: ":host"\nevents:\n  post-start:\n    - cmd: echo first\n      service: "{{ services.helper.environment.PLACE }}"\n`,
      "nobody-has-this",
    ],
  ])("trust approves nothing and names the step when %s", async (_name, content, reason) => {
    await write({ ".lando.yml": content });
    await expect(machine().trust()).rejects.toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [{ kind: "event-command", path: ["events", "post-start", 0] }],
      message: expect.stringContaining(reason),
      remediation: expect.stringContaining("lando app:config:lint"),
    });
  });

  test("trust still approves known content in a project that cannot be planned", async () => {
    const helper = "services:\n  helper:\n    type: nobody-has-this\n";
    const content = `name: trust-probe\n${helper}${hostStep("echo {{ app.name }}")}`;
    await write({ ".lando.yml": content });
    const { trust, start } = machine();
    expect(await trust()).toMatchObject([
      { path: ["events", "post-start", 0], detail: expect.stringContaining("echo trust-probe") },
      { path: ["events", "post-start", 1], detail: expect.stringContaining("echo literal") },
    ]);
    await write({ ".lando.yml": content.replace(helper, "") });
    expect(await start()).toMatchObject({ host: ["echo trust-probe", "echo literal"], refused: [] });
  });

  const unknownType = "services:\n  helper:\n    type: nobody-has-this\n";
  test.each([
    [
      "a service has an unknown type",
      unknownType,
      "nobody-has-this",
      ["event:post-start:0", "event:post-start:1"],
    ],
    [
      "an expression elsewhere has no value",
      `${services}x-broken: "{{ services.nope.port }}"\n`,
      "services.nope.port is not available",
      ["event:post-start:0", "event:post-start:1"],
    ],
  ])("trust says its approval is incomplete when %s", async (_name, broken, reason, scopes) => {
    await write({ ".lando.yml": `name: trust-probe\n${broken}${hostStep("echo first")}` });
    const { trustWarnings, approved } = machine();
    expect(await trustWarnings()).toEqual([
      {
        code: "LANDO_TRUST_INCOMPLETE",
        message: expect.stringMatching(
          new RegExp(`doesn't include tasks that service types add.*${reason}`, "u"),
        ),
        remediation: expect.stringMatching(/lando app:config:lint.*lando app:trust/u),
        context: { appRoot: project, reason: expect.stringContaining(reason) },
      },
    ]);
    expect(await approved()).toEqual(scopes);
  });

  test("trust has nothing to warn about when the error leaves every service resolved", async () => {
    const route = "proxy:\n  gone:\n    - trust.lndo.site\n";
    await write({ ".lando.yml": `name: trust-probe\n${services}${route}${hostStep("echo first")}` });
    expect(await machine().trustWarnings()).toEqual([]);
  });

  test.each([
    ["data identity", "AppDataIdentityError", "data identity could not be read", "Restore"],
    ["plugin list", "LandofileValidationError", "acme is broken", "Repair the failing plugin"],
  ] as const)(
    "trust approves nothing when Lando cannot read the %s",
    async (broken, _tag, message, remedy) => {
      await write({ ".lando.yml": `name: trust-probe\n${services}${hostStep("echo first")}` });
      const { trust, approved } = machine(broken);
      await expect(trust()).rejects.toMatchObject({
        _tag,
        message: expect.stringContaining(message),
        remediation: expect.stringContaining(remedy),
      });
      expect(await approved()).toEqual([]);
    },
  );

  const importStep = (file: string) => `name: trust-probe
${services}events:
  post-start:
    - command: db:import
      for: [a, b]
      args:
        file: ${JSON.stringify(file)}
`;
  test.each([
    "${LANDO_TEST_TRUST}/shop.sql",
    "${LANDO_TEST_TRUST:-/backups}/shop.sql",
    "${LANDO_TEST_TRUST}/{{ item }}.sql",
    "${LANDO_TEST_TRUST:-/backups}/{{ item }}.sql",
    "${LANDO_TEST_TRUST:-{{ item }}}/shop.sql",
    "${UNSET_A:-${LANDO_TEST_TRUST:-/backups}}/{{ item }}.sql",
    "${secret:TRUST}/{{ item }}.sql",
  ])("%s is refused by trust and by a run alike", async (file) => {
    await write({ ".lando.yml": importStep(file) });
    const { trust, start, approved } = machine();
    const refused = { _tag: "LandofileValidationError" };
    await expect(start()).rejects.toMatchObject(refused);
    await expect(trust()).rejects.toMatchObject(refused);
    expect(await approved()).toEqual([]);
  });

  test("trust and a run accept the user's environment beside an item", async () => {
    await write({ ".lando.yml": importStep("../{{ env.LANDO_TEST_TRUST }}/{{ item }}.sql") });
    const { trust, start } = machine();
    await trust();
    expect(await start()).toMatchObject({ host: ["db:import", "db:import"], refused: [] });
  });

  test("a project value beside an item cannot name a file outside the project, approved or not", async () => {
    await write({ ".lando.yml": importStep("../{{ services.db.port }}/{{ item }}.sql") });
    const { trust, start } = machine();
    await trust();
    expect(await start()).toMatchObject({
      host: [],
      asked: [],
      refused: [expect.stringContaining("does not cover that file")],
    });
  });
});

describe("event.* reaches a host step only in if, for, and LANDO_EVENT_ variables", () => {
  const tooling = `tooling:
  hosty:
    service: ":host"
    flags:
      tool:
        default: echo
    args:
      word:
        default: hello
    vars:
      said: text
    cmd: "echo {{ args.word }}"
  boxed:
    service: web
    args:
      word:
        default: hello
    vars:
      said: text
    cmd: "echo {{ event.app.id }} {{ vars.said }}"
  plain:
    service: web
    args:
      word:
        default: hello
    cmd: "echo {{ args.word }}"
  reads:
    service: ":host"
    cmd: "echo {{ event.app.root }}"
  shorthand:
    service: ":host"
    cmds:
      - echo first
      - "echo {{ event.app.root }}"
  placed:
    vars:
      where: web
      said: text
    service: " {{- vars.where }}"
    cmd: "echo {{ vars.said }}"
  carries:
    service: ":host"
    env:
      LANDO_EVENT_APP: "{{ event.app.id }}"
    cmds:
      - cmd: echo carried
        env:
          LANDO_EVENT_PICK: "{{ event.picks[0] }}"
`;
  const app = (steps: string) => `name: trust-probe\n${services}${tooling}events:\n${steps}`;
  const literal = '    - cmd: echo first\n      service: ":host"\n';
  const id = "{{ event.app.id }}";
  const root = "{{ event.app.root }}";
  const step = (...lines: readonly string[]) => `    - ${lines.join("\n      ")}\n`;
  const host = 'service: ":host"';
  const parts = (path: string) => path.split(".").map((part) => (/^\d+$/u.test(part) ? Number(part) : part));

  /** Lint, a start, and trust all name the same place in the same words, and nothing is approved. */
  const refusedAlike = async (steps: string) => {
    await write({ ".lando.yml": app(steps) });
    const { choices, start, trust, approved } = machine();
    const found = await choices();
    const failure = {
      _tag: "LandofileValidationError",
      issues: found.map(({ path, message, suggestion }) => ({
        rule: "landofile.event",
        reason: "host-choice",
        path: parts(path),
        message,
        suggestion,
      })),
    };
    await expect(start()).rejects.toMatchObject(failure);
    await expect(trust()).rejects.toMatchObject(failure);
    expect(await approved()).toEqual([]);
    return found;
  };

  // The one place that pins the wording. Every other test checks paths, or applies the fix.
  test("each message says why, and what to write instead", async () => {
    const asStep = `\`cmd\` step that has \`service: ":host"\` and \`LANDO_EVENT_APP_ROOT: "${root}"\` in \`env\`, and use \`$LANDO_EVENT_APP_ROOT\` in its command.`;
    const changes = "the value could change after you approve the step.";
    const found = await refusedAlike(
      `  post-start:\n${[
        step(`cmd: "echo ${root}"`, host),
        step(`cmd: "echo ${id}"`, host),
        step('cmd: "echo {{ event.plan.name }}"', host),
        step("task: boxd", "vars:", `  said: "${root}"`),
        step("command: app:plian", "args:", `  word: "${root}"`),
        step("task: nobody", "vars:", `  said: "${root}"`),
        step("command: app:reads", "flags:", "  yes: true"),
        step("task: reads"),
        step(`task: "${id}"`),
        step("cmd: echo hi", 'for: [":host"]', 'service: "{{ item }}"'),
        step(`cmd: "echo ${root}"`, host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      ].join("")}`,
    );
    expect(Object.fromEntries(found.map(({ path, ...text }) => [path, text]))).toEqual({
      "events.post-start.0.cmd": {
        message: `This step runs on your computer, so \`cmd\` can't use \`event.app.root\`: ${changes}`,
        suggestion: `Add \`LANDO_EVENT_APP_ROOT: "${root}"\` to the step's \`env\`, and use \`$LANDO_EVENT_APP_ROOT\` in the command.`,
      },
      "events.post-start.1.cmd": {
        message: `This step runs on your computer, so \`cmd\` can't use \`event.app.id\`: ${changes}`,
        suggestion: "Use `{{ app.name }}`, which is the same value.",
      },
      "events.post-start.2.cmd": {
        message:
          "This step runs on your computer, so `cmd` can't use `event.plan.name`: it holds project settings, which could change after you approve the step.",
        suggestion:
          "Use the setting itself, such as `{{ app.name }}`. Lando asks you again when a setting you approved changes.",
      },
      "events.post-start.3.vars.said": {
        message: `No task is called \`boxd\`, so it's a script or a typo. Scripts run on your computer, so \`vars.said\` can't use \`event.app.root\`: ${changes}`,
        suggestion: `Write it as text, or replace this step with a ${asStep} If you meant \`boxed\`, fix the name instead.`,
      },
      "events.post-start.4.args.word": {
        message: `No task is called \`plian\`, so it's a script, a plugin command, or a typo. Scripts and plugin commands run on your computer, so \`args.word\` can't use \`event.app.root\`: ${changes}`,
        suggestion: `Write it as text, or replace this step with a ${asStep} If you meant \`app:plain\`, fix the name instead.`,
      },
      "events.post-start.5.vars.said": {
        message: `No task is called \`nobody\`, so it's a script or a typo. Scripts run on your computer, so \`vars.said\` can't use \`event.app.root\`: ${changes}`,
        suggestion: `Write it as text, or replace this step with a ${asStep}`,
      },
      // Two steps reach this one, and the first one gives the advice.
      "tooling.reads.cmd": {
        message: `\`events.post-start[6]\` runs this task, which uses your computer, so \`cmd\` can't use \`event.app.root\`: ${changes}`,
        suggestion: `Add \`LANDO_EVENT_APP_ROOT: "${root}"\` to the task's \`env\`, and use \`$LANDO_EVENT_APP_ROOT\` in the command. Also run the task with \`task: reads\` in \`events.post-start[6]\`, because \`command:\` doesn't give it \`event.*\`. A \`task:\` step takes \`vars\` but not \`flags\`, so set those values in the task.`,
      },
      "events.post-start.8.task": {
        message: "Lando can't tell which task this is before the step runs, so you couldn't review it first.",
        suggestion: "Write the name as text, or as `{{ item }}` with the names listed as text in `for`.",
      },
      "events.post-start.9.service": {
        message:
          'An expression can\'t choose `":host"`, because the project could change it after you approve the step.',
        suggestion: 'Write `service: ":host"` as text, in a step of its own.',
      },
      "events.post-start.10.cmd": {
        message: `This step runs on your computer, so \`cmd\` can't use \`event.app.root\`: ${changes}`,
        suggestion: "Use `$LANDO_EVENT_APP_ROOT` in the command.",
      },
    });
    expect(found).toHaveLength(10);
  });

  test.each<readonly [name: string, field: string, step: string]>([
    ["an argument", "cmd", step(`cmd: "echo ${root}"`, host)],
    ["a deferred command", "defer", step(`defer: "echo ${root}"`, host)],
    ["an item from the event", "cmd", step(`for: ["${root}"]`, 'cmd: "echo {{ item }}"', host)],
    ["the folder", "dir", step("cmd: echo hi", host, `dir: "${root}"`)],
    ["another variable", "env.FOO", step("cmd: echo hi", host, "env:", `  FOO: "${root}"`)],
    ["a variable from a list", "env.PATH", step("cmd: echo hi", host, "env:", `  - "PATH=${root}"`)],
    ["the whole plan", "cmd", step('cmd: "echo {{ event.plan.name }}"', host)],
    [
      "the plan in a variable",
      "env.LANDO_EVENT_NAME",
      step("cmd: echo hi", host, "env:", '  LANDO_EVENT_NAME: "{{ event.plan.name }}"'),
    ],
    [
      "a member that an expression picks",
      "env.LANDO_EVENT_X",
      step("for: [app]", "cmd: echo hi", host, "env:", '  LANDO_EVENT_X: "{{ event[item].id }}"'),
    ],
    ["the input of a host command", "raw.0", step("command: meta:bun", "raw:", `  - "${root}"`)],
    ["a flag of a host task", "flags.tool", step("command: app:hosty", "flags:", `  tool: "${root}"`)],
    ["an argument of a host task", "args.word", step("command: app:hosty", "args:", `  word: "${root}"`)],
    ["a var of a host task", "vars.said", step("task: hosty", "vars:", `  said: "${root}"`)],
    [
      "a var of a host task that an item names",
      "vars.said",
      step("for: [boxed, hosty]", 'task: "{{ item }}"', "vars:", `  said: "${root}"`),
    ],
    [
      "the input of a command that nothing in the project claims",
      "args.word",
      step("command: app:nobody", "args:", `  word: "${root}"`),
    ],
    ["the command", "command", step(`command: "app:${id}"`)],
    ["the task", "task", step(`task: "${id}"`)],
    ["a task name the items don't settle", "task", step("for: [boxed]", 'task: "{{ item.name }}"')],
    [
      "a task name that a project value may replace",
      "task",
      step(
        "for: [boxed]",
        'task: "{{ default(event.missing, services.db.creds.user) }}"',
        "vars:",
        `  said: "${root}"`,
      ),
    ],
    [
      "a task that a project value picks over the item",
      "vars.said",
      step(
        "for: [boxed]",
        "task: \"{{ default(app.name == 'trust-probe' ? 'hosty' : '', item) }}\"",
        "vars:",
        `  said: "${root}"`,
      ),
    ],
    [
      "a task picked by an item that is an expression",
      "task",
      step(
        'for: ["{{ event.place }}"]',
        "task: \"{{ item == ':host' ? 'hosty' : 'boxed' }}\"",
        "vars:",
        `  said: "${root}"`,
      ),
    ],
    [
      "the service of a task behind a tag that trims",
      "vars.where",
      step("task: placed", "vars:", '  where: "{{ event.place }}"'),
    ],
    [":host in a list", "service", step("cmd: echo hi", 'for: [web, ":host"]', 'service: "{{ item }}"')],
    [
      ":host in a list with a condition",
      "service",
      step("cmd: echo hi", 'for: [web, ":host"]', 'service: "{{ item }}"', "if: \"{{ item != 'x' }}\""),
    ],
    [
      ":host from an item and text",
      "service",
      step("cmd: echo hi", "for: [web, host]", "service: \"{{ item == 'host' ? ':host' : item }}\""),
    ],
  ])("%s is refused by lint, trust and a start alike", async (_name, field, refused) => {
    const found = await refusedAlike(`  post-start:\n${literal}${refused}`);
    expect(found.map(({ path }) => path)).toEqual([`events.post-start.1.${field}`]);
  });

  test("a host task that reads the event is refused at the task's own field, once", async () => {
    const found = await refusedAlike(
      `  post-start:\n${step("task: reads")}${step("for: [shorthand, boxed]", 'task: "{{ item }}"')}${step("command: app:reads")}${step("command: app:shorthand")}`,
    );
    expect(found.map(({ path }) => path)).toEqual(["tooling.reads.cmd", "tooling.shorthand.cmds.1"]);
  });

  test("a task with any part on the host is refused in every part", async () => {
    const mixed = `  mixed:
    service: ":host"
    dir: "${root}"
    vars:
      said:
        sh: ./run.sh
    cmds:
      - cmd: "echo ${root} {{ vars.said }}"
        service: web
        env:
          FOO: "${root}"
`;
    await write({
      ".lando.yml": app(`  post-start:\n${step("task: mixed")}`).replace(tooling, `${tooling}${mixed}`),
    });
    const { choices, start, approved } = machine();
    expect((await choices()).map(({ path }) => path).sort()).toEqual([
      "tooling.mixed.cmds.0.cmd",
      "tooling.mixed.cmds.0.env.FOO",
      "tooling.mixed.dir",
    ]);
    await expect(start()).rejects.toMatchObject({ _tag: "LandofileValidationError" });
    expect(await approved()).toEqual([]);
  });

  test("a step before a task has no event, so only a fallback gives it a value", async () => {
    await write({
      ".lando.yml": app(
        `  pre-hosty:\n${step(`cmd: "echo ${root}"`, host)}${step("cmd: \"echo {{ default(event.app.root, 'none') }}\"", host)}`,
      ),
    });
    const { choices, start, trust, received } = machine();
    expect(await choices()).toEqual([]);
    await trust();
    expect(await start()).toMatchObject({
      host: [expect.stringContaining("LANDO_BOUND_VALUE_0")],
      refused: [expect.stringContaining("event.app.root is not available")],
    });
    expect(received).toMatchObject([{ LANDO_BOUND_VALUE_0: "none" }]);
  });

  test("a step before a task still can't let an item choose the host", async () => {
    const found = await refusedAlike(
      `  pre-hosty:\n${step("cmd: echo hi", 'for: [":host"]', 'service: "{{ item }}"')}`,
    );
    expect(found.map(({ path }) => path)).toEqual(["events.pre-hosty.0.service"]);
  });

  test("an event variable, a condition and a loop give the step its data", async () => {
    await write({
      ".lando.yml": app(
        `  post-start:\n${step(
          `for: ["${id}"]`,
          "cmd: echo step",
          host,
          "if: \"{{ event.plan.name == 'trust-probe' }}\"",
          "env:",
          '  LANDO_EVENT_ITEM: "{{ item }}"',
          '  LANDO_EVENT_PICK: "{{ event.picks[1] }}"',
        )}${step("task: carries")}`,
      ),
    });
    const { choices, start, trust, received } = machine();
    expect(await choices()).toEqual([]);
    await trust();
    expect(await start()).toMatchObject({ host: ["echo step", "echo carried"], refused: [] });
    expect(received).toMatchObject([
      { LANDO_EVENT_ITEM: "trust-probe", LANDO_EVENT_PICK: "two" },
      { LANDO_EVENT_APP: "trust-probe", LANDO_EVENT_PICK: "one" },
    ]);
  });

  test("a task that reads the event with a fallback also runs by hand", async () => {
    await write({
      ".lando.yml": `name: trust-probe
${services}tooling:
  greet:
    service: ":host"
    cmd: echo hi
    env:
      LANDO_EVENT_APP_ROOT: "{{ default(event.app.root, '') }}"
events:
  post-start:
${step("task: greet")}`,
    });
    const { start, trust, received } = machine();
    await trust();
    expect(await start(["greet"])).toMatchObject({ host: ["echo hi", "echo hi"], refused: [] });
    expect(received.map(({ LANDO_EVENT_APP_ROOT }) => LANDO_EVENT_APP_ROOT)).toEqual(["/probe", ""]);
  });

  test("container steps may read the event anywhere, and nothing asks for approval", async () => {
    await write({
      ".lando.yml": app(
        `  post-start:\n${step(`cmd: "${root} hi"`, "service: web", `dir: "/${id}"`)}${step(
          "for: [boxed]",
          'task: "{{ item }}"',
          "vars:",
          `  said: "${root}"`,
        )}${step("command: app:plain", "args:", `  word: "${root}"`)}${step(
          "command: app:info",
          "flags:",
          `  service: "${root}"`,
        )}`,
      ),
    });
    const { choices, start } = machine();
    expect(await choices()).toEqual([]);
    expect(await start()).toMatchObject({ containers: ["web", "web", "web"], asked: [] });
  });

  test("a name made of project values and items is settled before the run", async () => {
    await write({
      ".lando.yml": `name: trust-probe
${services}tooling:
  shopper-hosty:
    service: ":host"
    cmd: echo hosty
  shopper-boxed:
    service: web
    vars:
      said: text
    cmd: "echo {{ vars.said }}"
events:
  post-start:
${step("for: [boxed]", 'task: "{{ services.db.creds.user }}-{{ item }}"', "vars:", `  said: "${root}"`)}${step(
  "for: [hosty]",
  'task: "{{ services.db.creds.user }}-{{ item }}"',
)}`,
    });
    const { choices, start, trust } = machine();
    expect(await choices()).toEqual([]);
    expect(await start()).toMatchObject({
      host: [],
      containers: ["web"],
      asked: ["events.post-start.1", "tooling.shopper-hosty.cmd"],
    });
    await trust();
    expect(await start()).toMatchObject({ host: ["echo hosty"], containers: ["web"], refused: [] });
  });

  test("a command gives its input to a container task, whatever the hooks of that task run", async () => {
    await write({
      ".lando.yml": app(
        `  pre-plain:\n${literal}  post-start:\n${step("command: app:plain", "args:", `  word: "${root}"`)}`,
      ),
    });
    const { choices, start, trust } = machine();
    expect(await choices()).toEqual([]);
    expect(await start()).toMatchObject({ host: [], asked: expect.arrayContaining(["events.pre-plain.0"]) });
    await trust();
    expect(await start()).toMatchObject({ containers: ["web"], refused: [] });
  });

  const only = (...lines: readonly string[]) => `events:\n  post-start:\n${step(...lines)}`;
  /** A host task `reading` with `lines` in it, or tooling defaults before one that runs in a container. */
  const inTask = (...lines: readonly string[]) =>
    `tooling:\n  reading:\n    ${lines.join("\n    ")}\nevents:\n  post-start:\n${step("task: reading")}`;
  const hosted =
    (...lines: readonly string[]) =>
    (value: string) =>
      inTask(host, ...lines.map((line) => line.replace("VALUE", value)));
  const inDefaults =
    (...lines: readonly string[]) =>
    (value: string) =>
      `toolingDefaults:\n  ${host}\n  ${lines.map((line) => line.replace("VALUE", value)).join("\n  ")}\n${inTask("cmd: echo hi")}`;
  const inStep =
    (...lines: readonly string[]) =>
    (value: string) =>
      `tooling:\n  hosty:\n    ${host}\n    flags:\n      tool:\n        default: echo\n    args:\n      word:\n        default: hi\n    vars:\n      said: text\n    cmd: echo hi\nevents:\n  post-start:\n${step(
        ...lines.map((line) => line.replace("VALUE", value)),
      )}`;
  const fields: readonly (readonly [name: string, body: (value: string) => string])[] = [
    ["a step's cmd", inStep('cmd: "echo VALUE"', host)],
    ["a step's cmd through its item", inStep('for: ["VALUE"]', 'cmd: "echo {{ item }}"', host)],
    ["a step's defer", inStep('defer: "echo VALUE"', host)],
    ["a step's dir", inStep("cmd: echo hi", host, 'dir: "/VALUE"')],
    ["a step's env", inStep("cmd: echo hi", host, "env:", '  FOO: "VALUE"')],
    ["a step's env list", inStep("cmd: echo hi", host, "env:", '  - "FOO=VALUE"')],
    [
      "a step's service",
      (value) =>
        inStep("cmd: echo hi", 'service: "VALUE"')(`{{ ${value.slice(3, -3)} == '' ? 'web' : ':host' }}`),
    ],
    ["a host task's var in a step", inStep("task: hosty", "vars:", '  said: "VALUE"')],
    [
      "a host task's var through the item",
      inStep('for: ["VALUE"]', "task: hosty", "vars:", '  said: "{{ item }}"'),
    ],
    ["a host task's arg in a step", inStep("command: app:hosty", "args:", '  word: "VALUE"')],
    ["a host task's flag in a step", inStep("command: app:hosty", "flags:", '  tool: "VALUE"')],
    ["a host command's raw input", inStep("command: meta:bun", "raw:", '  - "VALUE"')],
    ["a host command's flag", inStep("command: meta:bun", "flags:", '  cwd: "VALUE"')],
    ["the raw input of an import", inStep("command: db:import", "raw:", '  - "VALUE"')],
    ["a step's var with the prefix", inStep("task: hosty", "vars:", '  LANDO_EVENT_X: "VALUE"')],
    ["a step's flag with the prefix", inStep("command: app:hosty", "flags:", '  LANDO_EVENT_F: "VALUE"')],
    ["a task's var with the prefix", hosted("vars:", '  LANDO_EVENT_X: "VALUE"', "cmd: echo hi")],
    ["a script's var", inStep("task: nobody", "vars:", '  said: "VALUE"')],
    ["a plugin command's arg", inStep("command: app:nobody", "args:", '  said: "VALUE"')],
    ["a task's cmd", hosted('cmd: "echo VALUE"')],
    ["a task's cmd list", hosted('cmd: [echo, "VALUE"]')],
    ["a task's cmds", hosted("cmds:", "  - echo first", '  - "echo VALUE"')],
    ["a cmds part's cmd", hosted("cmds:", '  - cmd: "echo VALUE"')],
    ["a cmds part's env", hosted("cmds:", "  - cmd: echo hi", "    env:", '      FOO: "VALUE"')],
    ["a cmds part's dir", hosted("cmds:", "  - cmd: echo hi", '    dir: "/VALUE"')],
    [
      "a container part's cmd",
      hosted("cmds:", "  - echo first", '  - cmd: "echo VALUE"', "    service: web"),
    ],
    [
      "a container part's user",
      hosted("cmds:", "  - echo first", "  - cmd: echo hi", "    service: web", '    user: "VALUE"'),
    ],
    ["a task's dir", hosted('dir: "/VALUE"', "cmd: echo hi")],
    [
      "a task's dir that only a var uses",
      hosted(
        'dir: "/VALUE"',
        "vars:",
        "  said:",
        "    sh: ./run.sh",
        "cmds:",
        '  - cmd: "echo {{ vars.said }}"',
        "    service: web",
      ),
    ],
    ["a task's env", hosted("env:", '  FOO: "VALUE"', "cmd: echo hi")],
    ["a task's var", hosted("vars:", '  said: "VALUE"', 'cmd: "echo {{ vars.said }}"')],
    ["a var's sh", hosted("vars:", "  said:", '    sh: "echo VALUE"', "cmd: echo hi")],
    [
      "a var's env",
      hosted("vars:", "  said:", "    sh: echo hi", "    env:", '      FOO: "VALUE"', "cmd: echo hi"),
    ],
    [
      "the sh of a var in a container",
      hosted("vars:", "  said:", '    sh: "echo VALUE"', "    service: web", "cmd: echo hi"),
    ],
    [
      "a task's service",
      hosted(
        "vars:",
        '  where: "VALUE"',
        "cmds:",
        "  - cmd: echo hi",
        "    service: \"{{ vars.where == '' ? 'web' : ':host' }}\"",
      ),
    ],
    ["a default var", inDefaults("vars:", '  said: "VALUE"')],
    ["a default env", inDefaults("env:", '  FOO: "VALUE"')],
    ["a default dir", inDefaults('dir: "/VALUE"')],
  ];
  test.each([
    // `for` may read the rest of the event.
    [
      "a step's for, from the plan",
      only('for: ["{{ event.plan.marker }}"]', "cmd: echo hi", host, "env:", '  LANDO_EVENT_X: "{{ item }}"'),
    ] as const,
    ...fields.flatMap(([name, body]) => [
      [name, body("{{ event.marker }}")] as const,
      [`${name}, with a fallback`, body("{{ default(event.marker, 'other') }}")] as const,
      [`${name}, from the plan`, body("{{ event.plan.marker }}")] as const,
    ]),
  ])("a run gives the host nothing from the event in %s, even if planning missed it", async (_name, body) => {
    const planning = spyOn(EventHostChoices, "eventHostChoiceIssues").mockReturnValue([]);
    try {
      await write({ ".lando.yml": `name: trust-probe\n${services}${body}` });
      const { start, trust, everything } = machine();
      await trust();
      expect((await start()).refused).toHaveLength(1);
      expect(everything).toEqual([]);
    } finally {
      planning.mockRestore();
    }
  });

  test("a folder in the project may be named by a project value and an item", async () => {
    await mkdir(join(project, "shopper-dumps"));
    const folder = "{{ services.db.creds.user }}-{{ item }}";
    await write({
      ".lando.yml": app(
        `  post-start:\n${step("for: [dumps]", "command: db:seed", "flags:", `  from-path: "${folder}"`)}`,
      ),
    });
    const { trust, start, everything } = machine();
    await trust();
    expect(await start()).toMatchObject({ host: ["db:seed"], refused: [] });
    expect(everything[0]).toMatchObject({ flags: { "from-path": join(project, "shopper-dumps") } });
  });

  test("a file in the project may have a name from the event, but not one outside it", async () => {
    const exportTo = (file: string) =>
      app(`  post-start:\n${step("command: db:export", "args:", `  file: "${file}"`)}`);
    await write({ ".lando.yml": exportTo("backups/{{ event.marker }}.sql") });
    const inside = machine();
    expect(await inside.choices()).toEqual([]);
    await inside.trust();
    expect(await inside.start()).toMatchObject({ host: ["db:export"], refused: [] });
    expect(inside.everything[0]).toMatchObject({ args: { file: "backups/from-the-event.sql" } });

    await write({ ".lando.yml": exportTo("../{{ event.marker }}.sql") });
    const outside = machine();
    await outside.trust();
    expect(await outside.start()).toMatchObject({
      host: [],
      refused: [expect.stringContaining("does not cover that file")],
    });
  });

  const reading = (...lines: readonly string[]) => `tooling:
  reading:
    service: ":host"
    ${lines.join("\n    ")}
events:
  post-start:
`;
  const boxed = `tooling:
  reading:
    service: web
    vars:
      said: text
    cmd: "echo {{ vars.said }}"
events:
  post-start:
`;
  const looped = (items: string) => ["for:", ...items.split("\n").map((line) => `  ${line}`), host];
  const matrix = `matrix:\n  a: ["${id}"]\n  b: [text]`;
  type Fix = readonly [name: string, broken: string, fixed: string, gets: Readonly<Record<string, string>>];
  test.each<Fix>([
    [
      "two members of a list",
      only('cmd: "echo {{ event.picks[0] }} {{ event.picks[1] }}"', host),
      only(
        'cmd: "echo $LANDO_EVENT_PICKS_0 $LANDO_EVENT_PICKS_1"',
        host,
        "env:",
        '  LANDO_EVENT_PICKS_0: "{{ event.picks[0] }}"',
        '  LANDO_EVENT_PICKS_1: "{{ event.picks[1] }}"',
      ),
      { LANDO_EVENT_PICKS_0: "one", LANDO_EVENT_PICKS_1: "two" },
    ],
    [
      "a list",
      only('cmd: "echo {{ event.picks }}"', host),
      only('cmd: "echo $LANDO_EVENT_PICKS"', host, "env:", '  LANDO_EVENT_PICKS: "{{ event.picks }}"'),
      { LANDO_EVENT_PICKS: '["one","two"]' },
    ],
    [
      "an object in a task",
      `${reading('cmd: "echo {{ event.pair }}"')}${step("task: reading")}`,
      `${reading('cmd: "echo $LANDO_EVENT_PAIR"', "env:", '  LANDO_EVENT_PAIR: "{{ event.pair }}"')}${step("task: reading")}`,
      { LANDO_EVENT_PAIR: '{"first":"one","second":"two"}' },
    ],
    [
      "a list in a variable that a command fills",
      `${reading("cmd: echo hi", "vars:", "  said:", '    sh: "echo {{ event.picks }}"')}${step("task: reading")}`,
      `${reading("cmd: echo hi", "vars:", "  said:", '    sh: "echo $LANDO_EVENT_PICKS"', "    env:", '      LANDO_EVENT_PICKS: "{{ event.picks }}"')}${step("task: reading")}`,
      { LANDO_EVENT_PICKS: '["one","two"]' },
    ],
    [
      "two members of an item",
      only('cmd: "echo {{ item.a }} {{ item.b }}"', ...looped(matrix)),
      only(
        'cmd: "echo $LANDO_EVENT_ITEM_A $LANDO_EVENT_ITEM_B"',
        ...looped(matrix),
        "env:",
        '  LANDO_EVENT_ITEM_A: "{{ item.a }}"',
        '  LANDO_EVENT_ITEM_B: "{{ item.b }}"',
      ),
      { LANDO_EVENT_ITEM_A: "trust-probe", LANDO_EVENT_ITEM_B: "text" },
    ],
    [
      "an item and its key",
      only('cmd: "echo {{ item }}-{{ key }}"', ...looped(`- "${root}"`)),
      only(
        'cmd: "echo $LANDO_EVENT_ITEM-$LANDO_EVENT_KEY"',
        ...looped(`- "${root}"`),
        "env:",
        '  LANDO_EVENT_ITEM: "{{ item }}"',
        '  LANDO_EVENT_KEY: "{{ key }}"',
      ),
      { LANDO_EVENT_ITEM: "/probe", LANDO_EVENT_KEY: "0" },
    ],
    [
      "a variable that the step has but doesn't use",
      only(`defer: "echo ${root}"`, host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      only('defer: "echo $LANDO_EVENT_APP_ROOT"', host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a variable with the prefix in small letters",
      only("cmd: echo $lando_event_x", host, "env:", `  lando_event_x: "${root}"`),
      only("cmd: echo $LANDO_EVENT_X", host, "env:", `  LANDO_EVENT_X: "${root}"`),
      { LANDO_EVENT_X: "/probe" },
    ],
    [
      "a folder",
      only("cmd: pwd", host, `dir: "${root}"`),
      only('cmd: cd "$LANDO_EVENT_APP_ROOT" && pwd', host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "the input of a command",
      only("command: meta:bun", "raw:", `  - "${root}"`),
      only('cmd: "bun $LANDO_EVENT_APP_ROOT"', host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "the app id",
      only(`cmd: "echo ${id}"`, host, "env:", '  LANDO_EVENT_X: "{{ event.picks[0] }}"'),
      only('cmd: "echo {{ app.name }}"', host, "env:", '  LANDO_EVENT_X: "{{ event.picks[0] }}"'),
      { LANDO_EVENT_X: "one" },
    ],
    [
      "a project setting",
      only("cmd: echo hi", host, "env:", '  LANDO_EVENT_X: "{{ event.plan.name }}"'),
      only("cmd: echo hi", host, "env:", '  LANDO_EVENT_X: "{{ app.name }}"'),
      { LANDO_EVENT_X: "trust-probe" },
    ],
    [
      "the command of a task",
      `${reading(`cmd: "echo ${root}"`)}${step("task: reading")}`,
      `${reading('cmd: "echo $LANDO_EVENT_APP_ROOT"', "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a container part of a task",
      `${reading("cmds:", "  - echo hi", `  - cmd: "echo ${root}"`, "    service: web")}${step("task: reading")}`,
      `${reading("env:", `  LANDO_EVENT_APP_ROOT: "${root}"`, "cmds:", "  - echo hi", '  - cmd: "echo $LANDO_EVENT_APP_ROOT"', "    service: web")}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a task command written as a list",
      `${reading(`cmd: [echo, "${root}"]`)}${step("task: reading")}`,
      `${reading('cmd: "echo $LANDO_EVENT_APP_ROOT"', "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a variable of a task that a command fills",
      `${reading("cmd: echo hi", "vars:", "  said:", `    sh: "echo ${root}"`)}${step("task: reading")}`,
      `${reading("cmd: echo hi", "vars:", "  said:", '    sh: "echo $LANDO_EVENT_APP_ROOT"', "    env:", `      LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a variable of a task",
      `${reading('cmd: "echo {{ vars.said }}"', "vars:", `  said: "${root}"`)}${step("task: reading")}`,
      `${reading('cmd: "echo $LANDO_EVENT_APP_ROOT"', "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a task run as a command",
      `${reading(`cmd: "echo ${root}"`)}${step("command: app:reading")}`,
      `${reading('cmd: "echo $LANDO_EVENT_APP_ROOT"', "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a task name from the event",
      `${reading("cmd: echo hi", "env:", "  FOO: found")}${step('task: "{{ event.picks[0] }}"')}`,
      `${reading("cmd: echo hi", "env:", "  FOO: found")}${step('task: "{{ item }}"', "for: [reading]")}`,
      { FOO: "found" },
    ],
    [
      "a service that an item names",
      only("cmd: echo hi", 'for: [":host"]', 'service: "{{ item }}"', "env:", "  FOO: found"),
      only("cmd: echo hi", 'service: ":host"', "env:", "  FOO: found"),
      { FOO: "found" },
    ],
    [
      "a task run as a command with input",
      `${reading(`cmd: "echo ${root} {{ args.word }}"`, "args:", "  word:", "    default: hi")}${step("command: app:reading", "args:", "  word: there")}`,
      `${reading('cmd: "echo $LANDO_EVENT_APP_ROOT {{ args.word }}"', "args:", "  word:", "    default: there", "vars:", "  unused: text", "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`)}${step("task: reading")}`,
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
    [
      "a misspelled task",
      `${boxed}${step("task: raeding", "vars:", `  said: "${root}"`)}`,
      `${boxed}${step("task: reading", "vars:", `  said: "${root}"`)}`,
      { LANDO_BOUND_VALUE_0: "/probe" },
    ],
    [
      "a name that no task has",
      only("task: nobody", "vars:", `  said: "${root}"`),
      only('cmd: "nobody $LANDO_EVENT_APP_ROOT"', host, "env:", `  LANDO_EVENT_APP_ROOT: "${root}"`),
      { LANDO_EVENT_APP_ROOT: "/probe" },
    ],
  ])("the fix for %s works as written", async (_name, broken, fixed, gets) => {
    const document = (body: string) => `name: trust-probe\n${services}${body}`;
    await write({ ".lando.yml": document(broken) });
    const found = await machine().choices();
    expect(found).toHaveLength(1);
    // Everything the fix quotes is in the fixed file, apart from what it says to replace. A close name is a
    // second fix.
    const replaced = ["command:", "event.*", "events.post-start[0]", "task:", "args"];
    const missing = (found[0]?.suggestion ?? "")
      .split(" If you meant")
      .map((fix) =>
        [...fix.matchAll(/`([^`]+)`/gu)].flatMap(([, quoted = ""]) =>
          replaced.includes(quoted) || fixed.includes(quoted) ? [] : [quoted],
        ),
      );
    expect(missing).toContainEqual([]);

    await write({ ".lando.yml": document(fixed) });
    const { choices, start, trust, received } = machine();
    expect(await choices()).toEqual([]);
    await trust();
    expect((await start()).refused).toEqual([]);
    expect(received).toContainEqual(expect.objectContaining(gets));
  });

  test("a step that can't run, and the hooks of a disabled task, are left alone", async () => {
    await write({
      ".lando.yml": `name: trust-probe
${services}tooling:
  off:
    disabled: true
    service: ":host"
    cmd: echo off
events:
  pre-off:
${step(`cmd: "echo ${root}"`, host)}  post-start:
${step(`cmd: "echo ${root}"`, host, "if: false")}`,
    });
    const { choices, start } = machine();
    expect(await choices()).toEqual([]);
    expect((await start()).host).toEqual([]);
  });

  test("a service type Lando can't load brings no finding about the task it might add", async () => {
    await write({
      ".lando.yml": `name: trust-probe\nservices:\n  helper:\n    type: nobody-has-this\nevents:\n  post-start:\n${step(
        "command: app:helper-task",
        "args:",
        `  word: "${root}"`,
      )}`,
    });
    expect(await machine().choices()).toEqual([]);
  });

  test.each([
    ["listed as text", "[web, db]", "{{ item }}"],
    ["listed by the event", '["{{ event.boxes[0] }}", "{{ event.boxes[1] }}"]', "{{ item }}"],
    ["picked by the event for each item", "[0, 1]", "{{ event.boxes[item] }}"],
  ])("a loop over containers %s runs, and nothing asks for approval", async (_name, items, service) => {
    const lines = [`for: ${items}`, `service: "${service}"`];
    await write({
      ".lando.yml": app(
        `  post-start:\n${step("cmd: echo hi", ...lines)}${step("defer: echo bye", ...lines)}`,
      ).replace(tooling, ""),
    });
    const { choices, lint, start, trust, trustWarnings, approved } = machine();
    // Deferred steps run last to first.
    const ran = { host: [], containers: ["web", "db", "db", "web"], refused: [], asked: [] };
    expect(await choices()).toEqual([]);
    expect(await lint()).toEqual([]);
    expect(await start()).toEqual(ran);
    await trust();
    expect(await approved()).toEqual([]);
    expect(await trustWarnings()).toEqual([]);
    expect(await start()).toEqual(ran);
  });

  test.each(
    [
      ["an item from the event", 'for: [web, "{{ event.place }}"]', 'service: "{{ item }}"'],
      ["the event", 'service: "{{ event.place }}"'],
    ].flatMap(([name = "", ...lines]) =>
      ["cmd", "defer"].flatMap((kind) => [
        [`${name} in a ${kind}`, [`${kind}: echo hi`, ...lines]] as const,
        [
          `${name} in a ${kind} with ignoreError`,
          [`${kind}: echo hi`, ...lines, "ignoreError: true"],
        ] as const,
      ]),
    ),
  )(":host from %s is refused before any item runs, approved or not", async (_name, lines) => {
    await write({ ".lando.yml": app(`  post-start:\n${step(...lines)}`) });
    const { start, trust, approved } = machine();
    const refusal = {
      host: [],
      containers: [],
      asked: [],
      refused: [expect.stringMatching(/events\.post-start\[0\]\.service.*":host"/u)],
    };
    expect(await start()).toEqual(refusal);
    await trust();
    expect(await approved()).not.toContain("event:post-start:0");
    expect(await start()).toEqual(refusal);
  });

  test("a project value that planning turns into :host is approved like text", async () => {
    const chosen = "{{ app.name == 'trust-probe' ? ':host' : 'web' }}";
    await write({ ".lando.yml": app(`  post-start:\n${step("cmd: echo hi", `service: "${chosen}"`)}`) });
    const { start, trust } = machine();
    expect(await start()).toMatchObject({ host: [], asked: ["events.post-start.0"] });
    await trust();
    expect(await start()).toMatchObject({ host: ["echo hi"], refused: [] });
  });
});
