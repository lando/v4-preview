import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeApproval } from "@lando/landofile/approval-text";
import { loadLandofileFile, loadLandofileLayers } from "@lando/landofile/service";
import { type AppPlan, AppliedAppPlan, PortablePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { HostEnvironment, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { EnvFileReader } from "../../src/planner/env-file-reader.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import {
  admitProjectExposures,
  lintProjectHostAccess,
  lintProjectInputs,
  recheckProjectExposure,
  rememberProjectExposure,
} from "../../src/project-approval/exposure.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { loadLandofileLayers as loadProject } from "../../src/services/landofile-live.ts";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import { planApp } from "../plan-app.ts";
import { itemPath, makeMachine } from "./machine.ts";

let temp = "";
let landofile = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-derived-exposure-")));
  landofile = join(temp, "project/.lando.yml");
  for (const directory of ["project", "outside", "elsewhere"]) await mkdir(join(temp, directory));
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const app = async (
  services: string,
  file = landofile,
  store = makeTestStateStore().service,
  definitions = "",
) => {
  await Bun.write(
    landofile,
    `name: derived-exposure\n${definitions}services:\n${services}`.replaceAll(
      "OUTSIDE",
      JSON.stringify(join(temp, "outside")),
    ),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(StateStore, store)));
  const loaded = await run(
    file === landofile ? loadLandofileLayers(join(temp, "project"), file) : loadLandofileFile(file),
  );
  const plan = await Effect.runPromise(
    planApp(
      {
        purpose: "create",
        landofile: loaded,
        providerCapabilities: {
          ...TestRuntimeProvider.capabilities,
          artifactBuild: true,
          buildSecrets: true,
          composeKnobs: {
            ...TestRuntimeProvider.capabilities.composeKnobs,
            supported: [
              "cap_add",
              "cap_drop",
              "privileged",
              "devices",
              "security_opt",
              "gpus",
              "deploy.resources.reservations.devices",
              "logging",
              "read_only",
              "sysctls",
              "group_add",
            ],
          },
        },
      },
      Layer.merge(PluginRegistryLayer.layer, BunFileSystem.layer),
    ),
  );
  /** What a start of these services still asks to review. */
  const asked = (services: AppPlan["services"]) => {
    const started = { ...plan, metadata: { ...plan.metadata }, services };
    rememberProjectExposure(started, { landofile: loaded });
    return run(
      recheckProjectExposure(started).pipe(Effect.provide(projectApprovalLayer()), Effect.result),
    ).then((result) =>
      Result.isSuccess(result)
        ? []
        : result.failure._tag === "HostApprovalRequiredError"
          ? result.failure.items.map(({ path, detail }) => ({
              setting: path.join("."),
              detail: detail?.join("\n"),
            }))
          : [{ setting: result.failure.message, detail: undefined }],
    );
  };
  const review = (services: AppPlan["services"]) =>
    asked(services).then((items) => items.map(({ setting }) => setting));
  /** What a command that only has the plan a provider recorded still asks to review. */
  const recorded = (env?: Readonly<Record<string, string>>) =>
    run(
      Effect.gen(function* () {
        const codec = Schema.fromJsonString(Schema.toCodecJson(AppliedAppPlan));
        const text = yield* Schema.encodeEffect(codec)(plan);
        // Without services it waits for none, so only the check is left.
        yield* waitForServiceReadiness({
          provider: TestRuntimeProvider,
          plan: yield* Schema.decodeEffect(codec)(text),
          services: [],
        });
      }).pipe(
        Effect.provide(projectApprovalLayer()),
        Effect.provideService(HostEnvironment, env),
        Effect.result,
      ),
    ).then((result) =>
      Result.isSuccess(result)
        ? []
        : result.failure._tag === "HostApprovalRequiredError"
          ? result.failure.items.map(({ path }) => path.join("."))
          : [result.failure.message],
    );
  /** The settings lint says need approval. */
  const findings = async () => [
    ...(await run(lintProjectHostAccess(loaded, landofile))),
    ...(await run(lintProjectInputs({ landofile: loaded }, landofile))),
  ];
  const lint = () => findings().then((found) => found.map(({ path }) => path.join(".")));
  return {
    plan,
    asked,
    recorded,
    review,
    lint,
    findings,
    trust: async () =>
      (await run(admitProjectExposures({ landofile: loaded }))).map((item) => writeApproval(item)),
  };
};

test("a recorded plan still checks a granted environment secret before reading it", async () => {
  const { recorded } = await app(
    "  web:\n    type: compose\n    image: alpine\n    secrets: [example]\n",
    landofile,
    makeTestStateStore().service,
    "secrets:\n  example: { environment: REVIEW_SETTING }\n",
  );
  expect(await recorded({ REVIEW_SETTING: "sample-value" })).toEqual(["secrets.example.environment"]);
});

describe("in a project that reads the user's environment", () => {
  const given = { REVIEW_SETTING: "sample-value", REVIEW_OTHER: "other-value" };
  beforeEach(() => {
    Object.assign(process.env, given);
  });
  afterEach(() => {
    for (const name of Object.keys(given)) delete process.env[name];
  });
  const SETTING = "secrets:\n  example: { environment: REVIEW_SETTING }\n";
  const WEB_WITH = (rest: string) => `  web:\n    type: compose\n    image: alpine\n${rest}`;

  test("an approval of the whole environment covers the variable of a secret, and later a single one", async () => {
    const store = makeTestStateStore().service;
    const computed = await app(
      WEB_WITH(
        `    secrets: [example]\n    environment: { A: "{{ env[default(env.REVIEW_UNSET, 'HOME')] }}" }\n`,
      ),
      landofile,
      store,
      SETTING,
    );
    expect((await computed.trust()).map(({ detail }) => detail[0])).toEqual([
      "Read any variable from your environment",
    ]);
    expect(await computed.recorded(given)).toEqual([]);
    const plain = await app(
      WEB_WITH("    secrets: [example]\n    environment: { A: '{{ env.REVIEW_OTHER }}' }\n"),
      landofile,
      store,
      SETTING,
    );
    expect(await plain.review(plain.plan.services)).toEqual([]);
  });

  const DEFAULTS = "toolingDefaults:\n  env: { A: '{{ env.REVIEW_SETTING }}', B: '${secret:DEFAULT}' }\n";
  test.each<[string, string, string, readonly string[]]>([
    ["the defaults of no task", WEB_WITH(""), DEFAULTS, []],
    [
      "the defaults of tasks on this computer",
      WEB_WITH(""),
      `${DEFAULTS}tooling:\n  build: { service: ':host', cmd: echo }\n`,
      [],
    ],
    [
      "a default that every container task replaces",
      WEB_WITH(""),
      `${DEFAULTS}tooling:\n  build: { service: web, cmd: echo, env: { A: own, B: own } }\n`,
      [],
    ],
    [
      "the defaults of a container task",
      WEB_WITH(""),
      `${DEFAULTS}tooling:\n  build: { service: web, cmd: echo }\n`,
      ["toolingDefaults.env.A", "toolingDefaults.env.B"],
    ],
    [
      "the defaults of a task that a service type adds",
      "  web: { type: postgres }\n",
      DEFAULTS,
      ["toolingDefaults.env.A", "toolingDefaults.env.B"],
    ],
    [
      "the variable of a secret that no service uses",
      WEB_WITH(""),
      "secrets:\n  example: { environment: '{{ env.REVIEW_OTHER }}' }\n",
      [],
    ],
    [
      "the variable of a secret that a service gets by the app's name",
      WEB_WITH("    secrets: ['{{ app.name }}']\n"),
      "secrets:\n  derived-exposure: { environment: REVIEW_SETTING }\n",
      ["secrets.derived-exposure.environment"],
    ],
  ])("a start, app:trust and lint list the same for %s", async (_name, services, top, expected) => {
    const questions: string[] = [];
    const machine = makeMachine(join(temp, "project"), {
      decide: ({ items }) => {
        questions.push(...items.map(itemPath));
        return Effect.succeed(true);
      },
    });
    await Bun.write(landofile, `name: derived-exposure\n${top}services:\n${services}`);
    const wanted = [...expected].sort();
    expect((await machine.lint()).filter((path) => !path.startsWith("tooling."))).toEqual(wanted);
    const trusted = await makeMachine(join(temp, "project")).trust();
    expect(
      trusted
        .map(itemPath)
        .filter((path) => !path.startsWith("tooling."))
        .sort(),
    ).toEqual(wanted);
    await machine.start([], { events: false });
    expect(questions.sort()).toEqual(wanted);
  });

  test("a proxy that no service gets is in no list", async () => {
    process.env.HTTP_PROXY = "http://user:example@proxy.test:3128";
    try {
      const inherits = (environment: string) =>
        `${WEB_WITH("").replace("compose", "lando")}    outboundProxy: { inherit: true }\n    environment: { ${environment} }\n`;
      const own = await app(inherits("ALL_PROXY: 'http://own.test:3128'"));
      expect({ review: await own.review(own.plan.services), lint: await own.lint() }).toEqual({
        review: [],
        lint: [],
      });
      expect(await own.trust()).toEqual([]);
      const given = await app(inherits("OTHER: value"));
      expect(await given.lint()).toEqual(["services.web.outboundProxy.inherit"]);
    } finally {
      delete process.env.HTTP_PROXY;
    }
  });
});

test("a recorded plan still checks each secret reference it holds, until the project is approved", async () => {
  const { recorded, trust } = await app(
    `  web:
    type: compose
    build: { context: ., secrets: ['\${secret:BUILD}'] }
    environment: { ONE: '\${secret:ONE}', TWO: 'x-\${secret:TWO}-\${secret:ONE}' }
    secrets: [example, '\${secret:FILE}']
tooling:
  inside: { service: web, cmd: 'echo \${secret:TASK}' }
  outside: { service: ':host', cmd: 'echo \${secret:HOST_TASK}' }
`,
    landofile,
    makeTestStateStore().service,
    "secrets:\n  example: { content: '${secret:TABLE}' }\n  unused: { content: '${secret:UNUSED}' }\n",
  );
  expect((await recorded({})).sort()).toEqual([
    "services.web.build.secrets.0",
    "services.web.environment.ONE",
    "services.web.environment.TWO",
    "services.web.secrets.0",
    "services.web.secrets.1",
    "tooling.inside",
  ]);
  expect((await trust()).filter(({ kind }) => kind === "secret-reference")).toHaveLength(6);
  expect(await recorded({})).toEqual([]);
});

test("trust saves the approval of a secret that a TypeScript layer takes from the environment", async () => {
  const store = makeTestStateStore().service;
  const project = join(temp, "project");
  const file = join(project, ".lando.local.ts");
  const env = { REVIEW_SETTING: "sample-value", REVIEW_OTHER: "other-value" };
  await Bun.write(landofile, "name: typed\nservices:\n  web: { type: compose, image: alpine }\n");
  await Bun.write(
    file,
    `export default (ctx) => ({
  secrets: { example: { environment: "REVIEW_SETTING" } },
  services: { web: { secrets: ["example"], labels: { seen: ctx.env.REVIEW_OTHER ?? "" } } },
});
`,
  );
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(HostExecutionDefaults, {
          cwd: project,
          env,
          platform: "linux",
        }),
        Effect.provideService(StateStore, store),
      ),
    );
  const loaded = await run(
    loadProject(project, landofile).pipe(Effect.provide(approvedTypeScriptFixture(project))),
  );
  expect((await run(admitProjectExposures({ landofile: loaded }))).map(({ path }) => path.join("."))).toEqual(
    ["secrets.example.environment"],
  );
});

const WEB = `  web:
    type: TYPE
    mounts:
      - type: bind
        source: OUTSIDE
        target: /fixture
        readOnly: true
`;

test.each([
  [
    "a prepare job",
    "web-prepare",
    "lando\n    image: alpine:3.22",
    "    build:\n      prepare:\n        - 'true'\n",
  ],
  ["a dependency environment job", "python-env", "python:3.12", ""],
  [
    "a schedule sidecar",
    "web-schedule",
    "lando\n    image: alpine:3.22",
    "    schedule:\n      - name: tick\n        every: '@hourly'\n        run: 'true'\n",
  ],
  [
    "a from: clone",
    "worker",
    "lando\n    image: alpine:3.22",
    "  worker:\n    from: web\n    command: sleep 1\n",
  ],
])("approving a project covers %s", async (_label, derived, type, rest) => {
  const { plan, review, trust } = await app(WEB.replace("TYPE", type) + rest);
  expect(Object.keys(plan.services)).toContain(derived);
  expect(await review(plan.services)).toEqual(["services.web.mounts.0"]);

  await trust();

  expect(await review(plan.services)).toEqual([]);
  // A start can apply its services in several steps, so each one is also reviewed without the others.
  for (const [name, service] of Object.entries(plan.services))
    expect(await review({ [name]: service })).toEqual([]);
});

test("approving covers a copied relative mount when the project is opened through a link", async () => {
  await symlink(join(temp, "project"), join(temp, "link"));
  const { plan, review, trust } = await app(
    `${WEB.replace("OUTSIDE", "../outside")}  worker:\n    from: web\n    command: sleep 1\n`.replace(
      "TYPE",
      "lando\n    image: alpine:3.22",
    ),
    join(temp, "link/.lando.yml"),
  );
  await trust();
  expect(await review(plan.services)).toEqual([]);
});

test("a derived service answers for every mount its source does not have", async () => {
  const { plan, review, trust } = await app(
    `${WEB.replace("TYPE", "lando\n    image: alpine:3.22")}    build:\n      prepare:\n        - 'true'\n`,
  );
  await trust();
  const name = ServiceName.make("web-prepare");
  const job = plan.services[name];
  const mount = job?.mounts.find(({ target }) => target === "/fixture");
  if (job === undefined || mount?.type !== "bind") throw new Error("Expected the job's copy of the mount.");
  const withMount = (changed: ServicePlan["mounts"][number]) =>
    review({
      ...plan.services,
      [name]: { ...job, mounts: [...job.mounts.filter((each) => each !== mount), changed] },
    });

  expect(await withMount(mount)).toEqual([]);
  for (const changed of [
    { ...mount, source: join(temp, "elsewhere") },
    { ...mount, readOnly: false },
    { ...mount, target: PortablePath.make("/other") },
  ])
    expect(await withMount(changed)).toEqual(["services.web-prepare.mounts"]);
});

const SECURED = (fields: string) => `  web:
    type: compose
    image: alpine:3.22
    command: sleep infinity
${fields}`;
const PROFILE = '{ "defaultAction": "SCMP_ACT_ERRNO", "syscalls": [] }';
const SCHEDULE = `    schedule:
      - name: tick
        every: '@hourly'
        run: 'true'
`;
const WORKER = `  worker:
    from: web
    command: sleep 1
`;

test.each([
  ["cap_add", "    cap_add: [NET_ADMIN]\n"],
  ["cap_add with a limit", "    cap_add: [ALL]\n    cap_drop: [SYS_ADMIN]\n"],
  ["logging", "    logging: { driver: syslog, options: { syslog-address: 'udp://192.0.2.1' } }\n"],
  ["a seccomp profile", "    security_opt: ['seccomp:./profile.json']\n"],
  ["privileged", "    privileged: true\n"],
  ["privileged text", '    privileged: "yes"\n'],
  ["devices", "    devices: [/dev/null:/dev/fixture]\n"],
  ["security_opt", "    security_opt: ['label=disable']\n"],
  ["gpus", "    gpus: all\n"],
  [
    "deploy",
    "    deploy:\n      resources:\n        reservations:\n          devices:\n            - capabilities: [gpu]\n",
  ],
])("approving %s covers the sidecar and clone that copy it, and nothing else", async (_label, fields) => {
  await Bun.write(join(temp, "project/profile.json"), PROFILE);
  const { plan, review, trust } = await app(SECURED(fields) + SCHEDULE + WORKER);
  const names = ["web-schedule", "worker"].map((name) => ServiceName.make(name));
  expect(await review(plan.services)).toHaveLength(1);

  await trust();

  expect(await review(plan.services)).toEqual([]);
  for (const name of names) {
    const service = plan.services[name];
    if (service === undefined) throw new Error(`Expected ${name}.`);
    expect(await review({ [name]: service })).toEqual([]);
    const extensions = {
      ...service.extensions,
      compose: { ...Object(service.extensions.compose), cap_add: ["SYS_ADMIN"] },
    };
    expect(await review({ [name]: { ...service, extensions } })).toEqual([`services.${name}.cap_add`]);
  }
});

test.each([
  ["a writable app mount", "lando\n    image: alpine:3.22", ""],
  ["an app mount its type makes read-only", "static", ""],
  ["a read-only app mount", "lando\n    image: alpine:3.22", "      readOnly: true\n"],
])("approving covers an include that leads outside the project from %s", async (_label, type, access) => {
  const link = join(temp, "project/linked");
  await symlink(join(temp, "outside"), link);
  const { plan, review, trust, lint } = await app(
    `  web:\n    type: ${type}\n    appMount:\n      target: /srv/app\n${access}      includes: [./linked/]\n${SCHEDULE}${WORKER}`,
  );
  const include = "services.web.appMount.includes.0";
  expect(await review(plan.services)).toEqual([include]);
  expect(await lint()).toEqual([include]);

  await trust();
  expect(await review(plan.services)).toEqual([]);

  await rm(link);
  await symlink(join(temp, "elsewhere"), link);
  expect(await review(plan.services)).toEqual([include]);
});

test("lint and app:trust name outside secret files the way they name an outside mount", async () => {
  await Bun.write(join(temp, "outside/token"), "a token");
  const { plan, asked, review, trust, findings } = await app(`  web:
    type: compose
    image: alpine:3.22
    command: sleep infinity
    mounts:
      - type: bind
        source: OUTSIDE
        target: /srv/outside
    secrets: [runtime]
    build:
      secrets: [build_only]
      artifact: ["true"]
secrets:
  runtime:
    file: ../outside/token
  build_only:
    file: ../outside/token
  unused:
    file: ../outside/token
`);
  const finding = (reason: string, line: number, ...path: (string | number)[]) => ({
    severity: "info",
    rule: "landofile.host-access",
    reason,
    scopes: ["effective"],
    line,
    path,
    source: { file: landofile, layer: "canonical", path },
  });
  const found = await findings();
  expect(found).toHaveLength(3);
  expect(found).toMatchObject([
    finding("bind-mount", 8, "services", "web", "mounts", 0),
    finding("secret-file", 17, "secrets", "runtime", "file"),
    finding("secret-file", 19, "secrets", "build_only", "file"),
  ]);

  const outside = join(await realpath(temp), "outside");
  const shown = await asked(plan.services);
  for (const [index, setting, ...texts] of [
    [0, "services.web.mounts.0", outside, "/srv/outside"],
    [1, "secrets.runtime.file", join(outside, "token"), "/run/secrets/runtime"],
    [2, "secrets.build_only.file", join(outside, "token"), "build_only"],
  ] as const) {
    expect(shown[index]?.setting).toBe(setting);
    for (const text of texts) expect(shown[index]?.detail).toContain(text);
  }
  expect(shown).toHaveLength(3);
  await trust();
  expect(await review(plan.services)).toEqual([]);
});

test("approving a secret covers the grants at that moment, not one another layer adds later", async () => {
  await Bun.write(join(temp, "outside/token"), "a token");
  const store = makeTestStateStore().service;
  const layer = join(temp, "project/.lando.local.yml");
  const secret = ["secrets.token.file"];
  const load = async (extra: string) => {
    await Bun.write(layer, `services:\n${extra}`);
    return app(
      `  web:
    type: compose
    image: alpine:3.22
    command: sleep infinity
    secrets: [token]
    schedule:
      - name: tick
        every: "@hourly"
        run: "true"
  worker:
    type: compose
    image: alpine:3.22
    command: sleep infinity
secrets:
  token:
    file: ../outside/token
`,
      landofile,
      store,
    );
  };
  const worker = (fields: string) => `  worker:\n${fields}`;
  const unchanged = worker("    environment:\n      A: b\n");
  const first = await load(unchanged);
  expect(await first.review(first.plan.services)).toEqual(secret);
  await first.trust();
  // Every derived job, and each part of a start, is covered by the one approval.
  expect(await first.review(first.plan.services)).toEqual([]);
  for (const [name, service] of Object.entries(first.plan.services))
    expect(await first.review({ [name]: service })).toEqual([]);

  for (const extra of [
    worker("    secrets: [token]\n"),
    worker("    secrets:\n      - source: token\n        target: other\n"),
    worker("    secrets:\n      - source: token\n        mode: 0400\n"),
    worker("    build:\n      secrets: [token]\n      artifact:\n        - 'true'\n"),
    "  copy:\n    from: web\n    command: sleep 1\n",
  ]) {
    const changed = await load(extra);
    expect(await changed.review(changed.plan.services)).toEqual(secret);
  }

  // A secret-store reference of the same name reads no host file, so only the reference is asked about.
  const references: readonly [extra: string, reads: string][] = [
    [worker("    secrets:\n      - '${secret:token}'\n"), "Read the secret token"],
    [
      worker("    secrets:\n      - source: '${secret:op://team/npm/key}'\n        target: /etc/app/token\n"),
      "Read op://team/npm/key from your secret store",
    ],
    [
      worker("    build:\n      secrets: ['${secret:token}']\n      artifact:\n        - 'true'\n"),
      "Read the secret token",
    ],
  ];
  for (const [extra, reads] of references) {
    const reference = await load(extra);
    expect((await reference.asked(reference.plan.services)).map(({ detail }) => detail)).toEqual([reads]);
  }

  const again = await load(unchanged);
  expect(await again.review(again.plan.services)).toEqual([]);
});

test("a secret whose path is broken does not hide an outside mount from lint", async () => {
  await symlink(join(temp, "nowhere"), join(temp, "project/dangling"));
  const { lint } = await app(`  web:
    type: compose
    image: alpine:3.22
    mounts:
      - type: bind
        source: OUTSIDE
        target: /srv/outside
    secrets: [token]
secrets:
  token:
    file: ./dangling
`);
  expect(await lint()).toEqual(["services.web.mounts.0"]);
});

test("the prompt, app:trust, and lint name where a link outside the project leads", async () => {
  const outside = join(temp, "outside");
  await Bun.write(join(outside, "token"), "a token");
  await Bun.write(join(outside, "app.conf"), "a setting");
  await symlink(outside, join(temp, "project/data"));
  await symlink(join(outside, "token"), join(temp, "project/token"));
  await symlink(join(outside, "app.conf"), join(temp, "project/app.conf"));
  const { plan, asked, findings, trust } = await app(`  web:
    type: compose
    image: alpine:3.22
    command: sleep infinity
    appMount:
      target: /srv/app
      includes: [./data/]
    mounts:
      - ./data:/data
      - type: bind
        source: OUTSIDE
        target: /direct
    configs:
      - source: settings
        target: /etc/app.conf
    secrets: [token]
configs:
  settings:
    file: ./app.conf
secrets:
  token:
    file: ./token
`);
  const reached = [
    { setting: "services.web.mounts.0", path: "data", target: outside },
    { setting: "services.web.mounts.1", path: outside, target: outside },
    { setting: "configs.settings.file", path: "app.conf", target: join(outside, "app.conf") },
    { setting: "services.web.appMount.includes.0", path: "data", target: outside },
    { setting: "secrets.token.file", path: "token", target: join(outside, "token") },
  ];
  // One item names the real place, and the project's own name for it when that differs.
  const says = ({ path, target }: (typeof reached)[number]) =>
    path === target ? [target] : [target, `The project calls it ${path}, which leads there.`];
  const expected = reached.map((item) => ({ setting: item.setting, texts: says(item) }));
  const shows = (found: readonly { readonly setting: string; readonly detail: string | undefined }[]) => {
    expect(found).toHaveLength(expected.length);
    for (const { setting, texts } of expected) {
      const detail = found.find((item) => item.setting === setting)?.detail;
      for (const text of texts) expect(detail).toContain(text);
      expect(detail?.includes("The project calls it")).toBe(texts.length > 1);
    }
  };

  shows(await asked(plan.services));
  shows(
    (await findings()).map(({ path, detail }) => ({ setting: path.join("."), detail: detail?.join("\n") })),
  );

  const approved = await trust();
  shows(approved.map(({ path, detail }) => ({ setting: path.join("."), detail: detail.join("\n") })));
  expect(approved.map(({ file }) => file)).toEqual(reached.map(() => landofile));
  for (const { setting, path, target } of reached)
    expect(approved.find((item) => item.path.join(".") === setting)?.outside).toEqual([
      { path, leadsTo: { kind: "path", target } },
    ]);
});

test("app:trust reports no outside path for a project that stays inside", async () => {
  await mkdir(join(temp, "project/data"));
  const { trust, findings } = await app(`  web:
    type: compose
    image: alpine:3.22
    privileged: true
    mounts: ["./data:/data"]
`);
  expect(await findings()).toHaveLength(1);
  const [approved, ...rest] = await trust();
  expect(rest).toEqual([]);
  expect(approved).toMatchObject({ kind: "container-security", file: landofile });
  expect(approved).not.toHaveProperty("outside");
});

test.each([
  [
    "an outside mount, for a clone and a job too",
    `    mounts: ["../outside:/outside:ro"]\n${SCHEDULE}${WORKER}`,
  ],
  [
    "a mount with excluded paths",
    "    mounts:\n      - source: ../outside\n        target: /outside\n        excludes: [./a/, b]\n",
  ],
  ["an include of the app mount", "    appMount:\n      target: /srv/app\n      includes: [./linked]\n"],
  [
    "an include of a read-only app mount",
    "    appMount:\n      target: /srv/app\n      readOnly: true\n      includes: [./linked]\n",
  ],
  ["added capabilities, for a clone and a job too", `    cap_add: [NET_ADMIN]\n${SCHEDULE}${WORKER}`],
  ["a privileged container", '    privileged: "yes"\n'],
  ["a device", "    devices: [/dev/null:/dev/fixture]\n"],
  ["added capabilities with a limit", "    cap_add: [ALL]\n    cap_drop: [SYS_ADMIN]\n"],
  ["output that leaves this computer", "    logging: { driver: fluentd }\n"],
  ["a seccomp profile", "    security_opt: ['seccomp:../outside/profile.json']\n"],
  ["a readiness command on the host", "    readiness:\n      target: host\n      command: echo ready\n"],
  [
    "an argv readiness command on the host",
    '    readiness:\n      target: host\n      command: ["echo", "ready"]\n',
  ],
  [
    "outside secret files, for a clone and a job too",
    `    secrets:
      - token
      - source: other
        target: /two
        mode: 0400
    build:
      secrets: [token]
      artifact: ["true"]
${SCHEDULE}${WORKER}  db:
    type: compose
    image: alpine:3.22
    command: sleep 1
    secrets: [token]
secrets:
  token:
    file: ../outside/token
  other:
    file: ../outside/token
`,
  ],
])("the approval of %s holds for the plan that a provider recorded", async (_label, fields) => {
  await Bun.write(join(temp, "outside/token"), "a token");
  await Bun.write(join(temp, "outside/profile.json"), PROFILE);
  await symlink(join(temp, "outside"), join(temp, "project/linked"));
  const { recorded, trust } = await app(SECURED(fields));
  expect(await recorded()).not.toEqual([]);
  await trust();
  expect(await recorded()).toEqual([]);
});

test("nothing asks about settings that keep a container apart, or leave it as it was", async () => {
  const { plan, review, lint, recorded } = await app(
    SECURED(`    cap_drop: [ALL]
    cap_add: [CHOWN, cap_setuid, CAP_NET_BIND_SERVICE]
    security_opt: ["no-new-privileges:true"]
    read_only: true
    sysctls: { net.core.somaxconn: 1024 }
    group_add: [video]
    logging: { driver: json-file, options: { max-size: 10m } }
`),
  );
  expect(await review(plan.services)).toEqual([]);
  expect(await lint()).toEqual([]);
  expect(await recorded()).toEqual([]);
});

test("added powers are asked about together with the limit on them", async () => {
  const store = makeTestStateStore().service;
  const limited = (dropped: string) =>
    app(SECURED(`    cap_add: [ALL]\n    cap_drop: [${dropped}]\n`), landofile, store);
  const first = await limited("SYS_ADMIN, SYS_PTRACE");
  const [item, ...rest] = await first.asked(first.plan.services);
  expect(rest).toEqual([]);
  expect(item?.setting).toBe("services.web.cap_add");
  expect(item?.detail).toContain('cap_add: ["ALL"]');
  expect(item?.detail).toContain('cap_drop: ["SYS_ADMIN","SYS_PTRACE"]');
  await first.trust();
  expect(await first.review(first.plan.services)).toEqual([]);

  const loosened = await limited("SYS_PTRACE");
  expect(await loosened.review(loosened.plan.services)).toEqual(["services.web.cap_add"]);
});

test("a config file that a service type mounts asks once a link leads it out of the project", async () => {
  const config = join(temp, "project/php.ini");
  await Bun.write(config, "memory_limit = 1G\n");
  await Bun.write(join(temp, "outside/php.ini"), "secret\n");
  const { plan, review } = await app(
    "  web:\n    type: php:8.4\n    via: cli\n    configFiles:\n      php: php.ini\n",
  );
  expect(Object.values(plan.services).flatMap(({ mounts }) => mounts)).toContainEqual(
    expect.objectContaining({ source: config, origin: "service" }),
  );
  expect(await review(plan.services)).toEqual([]);

  await rm(config);
  await symlink(join(temp, "outside/php.ini"), config);
  expect(await review(plan.services)).toEqual(["services.web.mounts"]);
});

const MOUNT = (readOnly: boolean) =>
  `    mounts:\n      - { source: ../outside, target: /outside, readOnly: ${readOnly} }\n`;
const GPUS = (count: number) =>
  `    deploy: { resources: { reservations: { devices: [${Array.from({ length: count }, (_, at) => `{ capabilities: [gpu], device_ids: ["${at}"] }`).join(", ")}] } } }\n`;
const TOKEN = (services: string) => `    secrets: [token]
${services}secrets:
  token:
    file: ../outside/token
`;

test.each([
  [
    "a capability",
    "    cap_add: [SYS_PTRACE, NET_ADMIN]\n    cap_drop: [CHOWN]\n",
    "    cap_add: [cap_net_admin, CHOWN]\n",
  ],
  [
    "a device",
    "    devices: [/dev/null:/dev/one, /dev/zero:/dev/two]\n",
    "    devices: [/dev/zero:/dev/two]\n",
  ],
  ["a reserved device", GPUS(2), GPUS(1)],
  [
    "a loosened limit",
    '    security_opt: ["label=disable", "no-new-privileges", "seccomp=unconfined"]\n',
    '    security_opt: ["seccomp=unconfined"]\n',
  ],
  ["the right to change a mount", MOUNT(false), MOUNT(true)],
  [
    "one of the services that get a secret",
    TOKEN("  api: { type: compose, image: alpine:3.22, command: sleep 1, secrets: [token] }\n"),
    TOKEN(""),
  ],
])("a project that gives up %s asks nothing, and asks to get it back", async (_label, more, less) => {
  await Bun.write(join(temp, "outside/token"), "a token");
  const store = makeTestStateStore().service;
  const all = await app(SECURED(more), landofile, store);
  expect(await all.review(all.plan.services)).toHaveLength(1);
  await all.trust();
  const reduced = await app(SECURED(less), landofile, store);
  expect(await reduced.review(reduced.plan.services)).toEqual([]);

  const other = makeTestStateStore().service;
  await (await app(SECURED(less), landofile, other)).trust();
  const extended = await app(SECURED(more), landofile, other);
  expect(await extended.review(extended.plan.services)).toHaveLength(1);
});

test("an edit of a seccomp profile asks again, and a new layout does not", async () => {
  const store = makeTestStateStore().service;
  const profile = join(temp, "project/profile.json");
  const web = () => app(SECURED("    security_opt: ['seccomp:./profile.json']\n"), landofile, store);
  await Bun.write(profile, PROFILE);
  const first = await web();
  const [item] = await first.asked(first.plan.services);
  expect(item?.detail).toContain('security_opt: ["seccomp:./profile.json"]');
  expect(item?.detail).toContain("Lando asks again when ./profile.json changes.");
  await first.trust();
  expect(await first.review(first.plan.services)).toEqual([]);

  await Bun.write(profile, JSON.stringify(JSON.parse(PROFILE), null, 4));
  const reformatted = await web();
  expect(await reformatted.review(reformatted.plan.services)).toEqual([]);

  await Bun.write(profile, '{ "defaultAction": "SCMP_ACT_ALLOW" }');
  const edited = await web();
  expect(await edited.review(edited.plan.services)).toEqual(["services.web.security_opt"]);
});

const READS_OUTSIDE = `  web:
    type: compose
    build: ./linked
    command: sleep infinity
    env_file: [.env, ../outside/web.env]
  api:
    type: compose
    image: alpine:3.22
    env_file: .env
serviceDefaults:
  env_file: ../outside/shared.env
`;

/** The project of `READS_OUTSIDE`, whose `linked` leads to a folder outside. */
const readsOutside = async () => {
  await Bun.write(join(temp, "outside/shared.env"), "SHARED=1\n");
  await Bun.write(join(temp, "outside/web.env"), "WEB=1\n");
  await Bun.write(join(temp, "outside/Dockerfile"), "FROM alpine:3.22\n");
  await Bun.write(join(temp, "project/.env"), "INSIDE=1\n");
  await symlink(join(temp, "outside"), join(temp, "project/linked"));
};

test("env files and image folders outside the project ask, and a yes covers where they lead", async () => {
  await readsOutside();
  const store = makeTestStateStore().service;
  const load = () => app(READS_OUTSIDE, landofile, store);
  const { plan, asked, review, lint, trust, recorded } = await load();
  const shown = await asked(plan.services);
  expect(shown.map(({ setting }) => setting)).toEqual([
    "serviceDefaults.env_file",
    "services.web.env_file.1",
    "services.web.build",
  ]);
  const [shared, envFile, folder] = shown;
  expect(shared?.detail).toContain(`Let every service of the app read ${join(temp, "outside/shared.env")}`);
  expect(envFile?.detail).toContain(`Let service web read ${join(temp, "outside/web.env")}`);
  expect(folder?.detail).toContain(`Build the image of service web from ${join(temp, "outside")}`);
  expect(folder?.detail).toContain("The project calls it linked, which leads there.");
  expect(await lint()).toEqual([
    "serviceDefaults.env_file.0",
    "services.web.env_file.1",
    "services.web.build.context",
  ]);
  // The record of a plan has the values and the image, so nothing is read from there again.
  expect(await recorded()).toEqual([]);

  const at = (path: string, target = path) => [{ path, leadsTo: { kind: "path", target } }] as const;
  const approved = await trust();
  expect(approved.map(({ kind, outside }) => [kind, outside])).toEqual([
    ["env-file", at(join(temp, "outside/shared.env"))],
    ["env-file", at(join(temp, "outside/web.env"))],
    ["build-context", at("linked", join(temp, "outside"))],
  ]);
  expect(await review(plan.services)).toEqual([]);

  // Another value in the same file is no news. Another place is.
  await Bun.write(join(temp, "outside/web.env"), "WEB=2\n");
  await rm(join(temp, "project/linked"));
  await symlink(join(temp, "elsewhere"), join(temp, "project/linked"));
  await Bun.write(join(temp, "elsewhere/Dockerfile"), "FROM alpine:3.22\n");
  const relinked = await load();
  expect(await relinked.review(relinked.plan.services)).toEqual(["services.web.build"]);
});

test("lint lists an outside env file beside a build folder that leads nowhere", async () => {
  await Bun.write(join(temp, "outside/web.env"), "WEB=1\n");
  await symlink("loop", join(temp, "project/loop"));
  const { lint } = await app(
    "  web:\n    type: compose\n    build: ./loop\n    env_file: [../outside/web.env]\n",
  );
  expect(await lint()).toEqual(["services.web.env_file.0"]);
});

const WEB_ENV =
  "name: derived-exposure\nservices:\n  web:\n    type: compose\n    image: alpine:3.22\n    env_file: .env\n";

/** Plans the app to start it. `meanwhile` happens right after planning read an env file, before anyone is asked. */
const startWithEnvFile = async (meanwhile: () => Promise<unknown> = async () => {}) => {
  await Bun.write(landofile, WEB_ENV);
  const questions: string[] = [];
  const failure = await Effect.runPromise(
    Effect.gen(function* () {
      const read = yield* EnvFileReader;
      const approvals = projectApprovalLayer(undefined, ({ items }) =>
        Effect.sync(() => {
          questions.push(...items.map(({ path }) => path.join(".")));
          return true;
        }),
      ).pipe(Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)));
      return yield* planApp(
        {
          purpose: "create",
          landofile: yield* loadLandofileFile(landofile),
          providerCapabilities: TestRuntimeProvider.capabilities,
        },
        Layer.mergeAll(PluginRegistryLayer.layer, approvals),
      ).pipe(
        Effect.provideService(EnvFileReader, (path) =>
          Effect.tap(read(path), () => Effect.promise(meanwhile)),
        ),
        Effect.flip,
        Effect.option,
      );
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
  return { questions, failure: Option.getOrUndefined(failure) };
};

test("the question is about the env file Lando read, not about the one its path leads to by then", async () => {
  const file = join(temp, "project/.env");
  await Bun.write(join(temp, "outside/web.env"), "WEB=secret\n");
  await symlink(join(temp, "outside/web.env"), file);
  expect(await startWithEnvFile()).toEqual({ questions: ["services.web.env_file"], failure: undefined });

  const swapped = await startWithEnvFile(async () => {
    await rm(file);
    await Bun.write(file, "WEB=harmless\n");
  });
  expect(swapped).toEqual({ questions: ["services.web.env_file"], failure: undefined });
});

test("an env file that Windows PowerShell saved as UTF-16 starts without a question", async () => {
  const text = Buffer.from("WEB=\u00e9t\u00e9\n", "utf16le");
  await Bun.write(join(temp, "project/.env"), Buffer.concat([Buffer.from([0xff, 0xfe]), text]));
  expect(await startWithEnvFile()).toEqual({ questions: [], failure: undefined });
});

test.skipIf(process.platform === "win32")(
  "an env file that a password manager offers as a named pipe asks only when it is outside the project",
  async () => {
    const served = async (pipe: string) => {
      expect(await Bun.spawn(["mkfifo", pipe]).exited).toBe(0);
      const writer = Bun.spawn([
        "sh",
        "-c",
        'while true; do echo "WEB=secret" > "$0"; sleep 0.05; done',
        pipe,
      ]);
      try {
        return await startWithEnvFile();
      } finally {
        writer.kill();
        await writer.exited;
      }
    };
    const file = join(temp, "project/.env");
    expect(await served(file)).toEqual({ questions: [], failure: undefined });

    await rm(file);
    await symlink(join(temp, "outside/web.env"), file);
    expect(await served(join(temp, "outside/web.env"))).toEqual({
      questions: ["services.web.env_file"],
      failure: undefined,
    });
  },
);
