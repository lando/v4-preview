import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeApproval } from "@lando/landofile/approval-text";
import { loadLandofileFile, loadLandofileLayers } from "@lando/landofile/service";
import { type AppPlan, AppliedAppPlan, PortablePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result, Schema } from "effect";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import {
  admitProjectExposures,
  lintProjectHostAccess,
  recheckProjectExposure,
  rememberProjectExposure,
} from "../../src/project-approval/exposure.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { planApp } from "../plan-app.ts";

let temp = "";
let landofile = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-derived-exposure-")));
  landofile = join(temp, "project/.lando.yml");
  for (const directory of ["project", "outside", "elsewhere"]) await mkdir(join(temp, directory));
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const app = async (services: string, file = landofile, store = makeTestStateStore().service) => {
  await Bun.write(
    landofile,
    `name: derived-exposure\nservices:\n${services}`.replaceAll(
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
              "privileged",
              "devices",
              "security_opt",
              "gpus",
              "deploy.resources.reservations.devices",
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
  const recorded = () =>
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
      }).pipe(Effect.provide(projectApprovalLayer()), Effect.result),
    ).then((result) =>
      Result.isSuccess(result)
        ? []
        : result.failure._tag === "HostApprovalRequiredError"
          ? result.failure.items.map(({ path }) => path.join("."))
          : [result.failure.message],
    );
  /** The settings lint says need approval. */
  const findings = () => run(lintProjectHostAccess(loaded, landofile));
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
  ["cap_add", "    cap_add: [NET_BIND_SERVICE]\n"],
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

  // A secret-store reference of the same name reads no host file, so it asks nothing.
  for (const extra of [
    worker("    secrets:\n      - '${secret:token}'\n"),
    worker("    secrets:\n      - source: '${secret:op://team/npm/key}'\n        target: /etc/app/token\n"),
    worker("    build:\n      secrets: ['${secret:token}']\n      artifact:\n        - 'true'\n"),
  ]) {
    const reference = await load(extra);
    expect(await reference.review(reference.plan.services)).toEqual([]);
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
  await symlink(join(temp, "outside"), join(temp, "project/linked"));
  const { recorded, trust } = await app(SECURED(fields));
  expect(await recorded()).not.toEqual([]);
  await trust();
  expect(await recorded()).toEqual([]);
});
