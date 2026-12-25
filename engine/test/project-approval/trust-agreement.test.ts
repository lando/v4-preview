import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
  RuntimeProviderRegistry,
  type ServiceType,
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
  const load = loadLandofileLayers(project, join(project, ".lando.yml"));
  const start = Effect.fnUntraced(function* (loaded: LoadScopedLandofile, tasks: readonly string[]) {
    const plan = yield* planApp(
      { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
      base,
    );
    const host: string[] = [];
    const exec = (command: string) =>
      Effect.sync(() => {
        host.push(command);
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
        makeTestRuntimeProviderRegistry({ list: Effect.succeed([ProviderId.make("test")]) }),
      ),
      Layer.succeed(ToolingEngine, {
        id: "test",
        run: ({ tool }) => Effect.succeed({ tool, service: "web", exitCode: 0, stdout: "", stderr: "" }),
      }),
      projectEventApprovalLayer().pipe(Layer.provide(base)),
      projectToolingApprovalLayer().pipe(Layer.provide(base)),
    );
    const executor = EventCommandExecutor.of({
      run: ({ command }) => {
        const name = command.slice("app:".length);
        const task = effectiveToolingForPlan(plan)?.[name];
        // A command that is not a task is Lando's own: reaching it is all this test needs.
        return task === undefined
          ? exec(command)
          : runEventToolingCommand({
              plan,
              name,
              task,
              input: { _tag: "NamedMaps", flags: {}, args: {} },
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
            ),
          );
      for (const name of tasks) yield* attempt(name, runTooling({ name, cwd: project }));
    }).pipe(Effect.provide(services));
    return { host, refused, asked: [...asked].sort() };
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
    lint: () =>
      inProject(
        Effect.map(appConfigLint({ cwd: project }), ({ violations }) =>
          violations
            .filter(({ rule }) => rule === "landofile.host-access")
            .map((finding) => itemPath(finding.source ?? finding))
            .sort(),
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
    expect(await trust()).toEqual({ files: [join(project, ".lando.yml")], outsideFiles: [] });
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
});
