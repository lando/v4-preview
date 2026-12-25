import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { composeProjectLandofileDocument } from "@lando/landofile/root-compile";
import { loadLandofileFile } from "@lando/landofile/service";
import { PluginRegistry, type ServiceType, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Context, Effect, Layer, Schema } from "effect";
import { withHostStepApproval } from "../../src/operations/event-host-admission.ts";
import { invocationAuthorityForPlan } from "../../src/planner/invocation-authority.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectEventApprovalLayer, requireProjectEvent } from "../../src/project-approval/events.ts";
import { admitProjectHostCode, projectHostCodeGrants } from "../../src/project-approval/host-code.ts";
import { admitProjectScripts } from "../../src/project-approval/scripts.ts";
import { HostApprovals } from "../../src/project-approval/store.ts";
import { planApp } from "../plan-app.ts";

const root = "/fixture/project";
const file = join(root, ".lando.yml");
const base = `name: fixture
toolingDefaults:
  service: web
  env:
    LEVEL: 1
tooling:
  inside: echo inside
  deploy:
    service: ":host"
    cmd: echo deploy
    env:
      TOKEN: "\${secret:TOKEN}"
`;
const event = (step: string) => `events:\n  post-start:\n    - ${step}\n`;

const compose = async (content: string) => {
  const paths = landofileLayerPaths(root).find(({ layer }) => layer === "canonical");
  if (paths === undefined) throw new Error("Expected the canonical layer");
  return Effect.runPromise(
    composeProjectLandofileDocument(root, [{ layer: { ...paths, filePath: paths.yamlPath }, content }], () =>
      Effect.die("unexpected include"),
    ),
  );
};
const grants = async (content: string, scripts: readonly string[] = []) =>
  projectHostCodeGrants({
    document: { ...(await compose(content)), sites: [] },
    appRoot: root,
    file,
    scripts,
    outsideFiles: new Map(),
  });
const scopes = async (...input: Parameters<typeof grants>) =>
  (await grants(...input)).map(({ scope }) => scope);

describe("projectHostCodeGrants", () => {
  test("an added event step on an approved host task needs one new grant and changes no other", async () => {
    const before = await grants(base);
    const after = await grants(base + event("task: deploy"));
    expect(before.map(({ scope }) => scope)).toEqual(["tooling:deploy"]);
    expect(after.slice(0, 1)).toEqual([...before]);
    expect(after.slice(1)).toEqual([
      {
        scope: "event:post-start:0",
        digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
        items: [
          {
            kind: "event-command",
            file,
            path: ["events", "post-start", 0],
            detail:
              "Run the task deploy after the app starts\n    echo deploy\n  with these values:\n    LEVEL=1\n    TOKEN=${secret:TOKEN}",
          },
        ],
      },
    ]);
  });

  test("a changed task or step changes only its own digest", async () => {
    const digests = async (content: string) => (await grants(content)).map(({ digest }) => digest);
    const [task, step] = await digests(base + event("task: deploy"));
    const [changedTask, sameStep] = await digests(
      base.replace("echo deploy", "echo changed") + event("task: deploy"),
    );
    const [sameTask, changedStep] = await digests(base + event("command: app:deploy"));
    expect([changedTask === task, sameStep === step]).toEqual([false, true]);
    expect([sameTask === task, changedStep === step]).toEqual([true, false]);
  });

  test("container tasks and steps that cannot run need no event grant", async () => {
    expect(await scopes(base + event("task: inside"))).toEqual(["tooling:deploy"]);
    expect(await scopes(`${base}${event("task: deploy")}      if: false\n`)).toEqual(["tooling:deploy"]);
  });

  test("a step names a script only when the project has it", async () => {
    const content = base + event("task: greet");
    expect(await scopes(content)).toEqual(["tooling:deploy"]);
    expect(await scopes(content, [join(root, ".lando/scripts/greet.bun.sh")])).toEqual([
      "tooling:deploy",
      "event:post-start:0",
    ]);
  });

  test("a command needs a grant for a file outside the project or data the app does not own", async () => {
    for (const [step, asks] of [
      ["command: db:import\n      args:\n        file: dumps/shop.sql.gz", false],
      ["command: db:import\n      args:\n        file: ../other/shop.sql", true],
      ["command: db:import\n      args:\n        file: /home/me/shop.sql", true],
      ["command: db:import\n      args:\n        file: ~/shop.sql", true],
      ['command: db:import\n      args:\n        file: "{{ env.DUMP }}"', true],
      ["command: db:seed\n      args:\n        file: shop.sql", false],
      ["command: db:seed\n      flags:\n        from-app: other", true],
      ["command: db:import\n      args:\n        file: D:shop.sql", true],
      ["command: db:export\n      args:\n        file: shop.sql", false],
      [
        "command: db:export\n      args:\n        file: /home/me/.profile\n      flags:\n        yes: true",
        true,
      ],
      ["command: app:destroy", false],
      ["command: app:destroy\n      flags:\n        root: /home/me/old", true],
      ["command: db:snapshots:prune\n      flags:\n        keep-latest: 3", false],
      ["command: db:snapshots:prune\n      flags:\n        from-app: other", true],
    ] as const)
      expect((await scopes(base + event(step))).includes("event:post-start:0"), step).toBe(asks);
  });

  test("a target only a run can decide needs a grant", async () => {
    expect(await scopes(base + event('task: "{{ event.name }}"'))).toContain("event:post-start:0");
  });

  test("app:trust stores the grants the composed document needs, up to loaded expressions", async () => {
    const project = await realpath(await mkdtemp(join(tmpdir(), "lando-host-code-")));
    try {
      const landofile = join(project, ".lando.yml");
      // Loading resolves the secret reference, which alone would change the task's digest.
      const content = base.replace(/ {4}env:\n {6}TOKEN: .*\n$/u, "") + event("task: deploy");
      expect(content).not.toContain("TOKEN");
      await Bun.write(landofile, content);
      const store = makeTestStateStore().service;
      const stored = await Effect.runPromise(
        Effect.gen(function* () {
          const loaded = yield* loadLandofileFile(landofile);
          expect(yield* admitProjectHostCode(loaded)).toMatchObject([
            { kind: "tooling-command", file: landofile },
            { kind: "event-command", file: landofile },
          ]);
          const bucket = yield* store.open({
            root: "userConf",
            key: "host-approvals.json",
            version: 1,
            schema: HostApprovals,
          });
          return yield* bucket.get;
        }).pipe(Effect.provide(PluginRegistryLayer.layer), Effect.provideService(StateStore, store)),
      );
      expect(stored).toEqual(
        (await grants(content)).map(({ scope, digest }) => ({ canonicalRoot: project, scope, digest })),
      );
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  test("app:trust covers what each event step reaches, including tasks a service type adds", async () => {
    const project = await realpath(await mkdtemp(join(tmpdir(), "lando-host-code-")));
    const serviceType: ServiceType = {
      id: "contributing",
      name: "contributing",
      base: "l337",
      schema: Schema.Unknown,
      resolve: ({ name, service }) =>
        Effect.succeed({
          base: "l337" as const,
          normalizedConfig: service,
          features: [],
          tooling: {
            inside: { cmd: `inside ${name}` },
            outside: { cmd: `outside ${name}`, service: ":host" },
          },
        }),
    };
    try {
      const file = join(project, ".lando.yml");
      await mkdir(join(project, ".lando/scripts"), { recursive: true });
      await Bun.write(join(project, ".lando/scripts/greet.bun.sh"), "# ---\n# desc: Greet\n# ---\necho hi\n");
      await Bun.write(
        file,
        `name: fixture
services:
  web:
    type: contributing
    image: alpine:3.22
    home: false
toolingDefaults:
  env:
    LEVEL: 1
events:
  pre-inside:
    - cmd: echo hook
      service: ":host"
  post-start:
    - task: inside
    - command: app:inside
    - task: outside
    - command: app:outside
    - command: app:greet
    - command: app:from-a-plugin
    - command: app:nobody-has-this
`,
      );
      const store = makeTestStateStore().service;
      const refusedSteps = await Effect.runPromise(
        Effect.gen(function* () {
          const loaded = yield* loadLandofileFile(file);
          const registry = {
            ...(yield* PluginRegistry),
            loadServiceType: () => Effect.succeed(serviceType),
          };
          const plan = yield* planApp(
            { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
            Layer.succeed(PluginRegistry, registry),
          );
          const refused = Effect.gen(function* () {
            const authorize = yield* requireProjectEvent;
            if (authorize === undefined) return yield* Effect.die("missing event approval");
            const steps = plan.events?.["post-start"] ?? [];
            const planSites = invocationAuthorityForPlan(plan)?.sites ?? [];
            const results = yield* Effect.forEach(steps, ({ step }, index) => {
              if (typeof step === "string") return Effect.die("unexpected step");
              const base = {
                authoredIndex: index,
                source: "project" as const,
                silent: false,
                ignoreError: false,
              };
              const leaf =
                step.command === undefined
                  ? { ...base, kind: "task" as const, task: String(step.task), vars: {} }
                  : {
                      ...base,
                      kind: "command" as const,
                      command: step.command,
                      flags: {},
                      args: {},
                      raw: [],
                    };
              return withHostStepApproval(
                plan,
                "post-start",
                leaf,
                (at, reached) =>
                  authorize({
                    appRoot: project,
                    file,
                    event: "post-start",
                    index: at,
                    step,
                    sites: sitesUnder(planSites, ["events", "post-start", at]),
                    ...(reached === undefined ? {} : { reached }),
                  }),
                () => Effect.void,
              ).pipe(Effect.result);
            });
            return results.flatMap(({ _tag }, index) => (_tag === "Failure" ? [index] : []));
          }).pipe(Effect.provide(projectEventApprovalLayer()));
          const before = yield* refused;
          yield* admitProjectScripts(project, () => Effect.succeed(true));
          yield* admitProjectHostCode(loaded).pipe(Effect.provideService(PluginRegistry, registry));
          return { before, after: yield* refused };
        }).pipe(
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provideService(StateStore, store),
          Effect.provideService(PluginContributionGraph, {
            plugins: [],
            globalPlugins: [],
            certificateAuthorities: [],
            commands: [
              {
                id: "app:from-a-plugin",
                pluginName: "acme",
                source: "user",
                descriptor: { id: "app:from-a-plugin", summary: "Acme" },
                load: () => Promise.reject(new Error("not loaded")),
              },
            ],
            hostContext: Context.empty(),
          }),
        ),
      );
      expect(refusedSteps).toEqual({ before: [1, 2, 3, 4, 5], after: [] });
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});
