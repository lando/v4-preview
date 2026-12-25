import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeApproval } from "@lando/landofile/approval-text";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import {
  admitProjectExposures,
  lintProjectHostAccess,
  recheckProjectExposure,
  rememberProjectExposure,
} from "../../src/project-approval/exposure.ts";
import {
  HOST_APPROVAL_VERSION,
  HostApprovals,
  coveredContentDigest,
} from "../../src/project-approval/store.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import { planApp } from "../plan-app.ts";

let temp = "";
let project = "";
const file = (name: string) => join(project, name);
const outside = (name: string) => join(temp, "outside", name);
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-declared-location-")));
  project = join(temp, "project");
  await mkdir(project);
  for (const name of ["main", "local", "included", "replaced"])
    await mkdir(outside(name), { recursive: true });
  await Bun.write(outside("token"), "a token");
  await Bun.write(outside("app.conf"), "a setting");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const open = async () => {
  const store = makeTestStateStore().service;
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(StateStore, store)));
  const loaded = await run(loadLandofileLayers(project, file(".lando.yml")));
  const plan = await Effect.runPromise(
    planApp(
      { purpose: "create", landofile: loaded, providerCapabilities: TestRuntimeProvider.capabilities },
      Layer.merge(PluginRegistryLayer.layer, BunFileSystem.layer),
    ),
  );
  rememberProjectExposure(plan, { landofile: loaded });
  return {
    refused: () =>
      run(recheckProjectExposure(plan).pipe(Effect.provide(projectApprovalLayer()), Effect.flip)),
    accepted: () => run(recheckProjectExposure(plan).pipe(Effect.provide(projectApprovalLayer()))),
    trust: async () => (await run(admitProjectExposures(loaded))).map((item) => writeApproval(item)),
    lint: () => run(lintProjectHostAccess(loaded, file(".lando.yml"))),
    saved: () =>
      run(
        Effect.gen(function* () {
          const bucket = yield* (yield* StateStore).open({
            root: "userConf",
            key: "host-approvals.json",
            version: HOST_APPROVAL_VERSION,
            schema: HostApprovals,
          });
          return (yield* bucket.get) ?? [];
        }),
      ),
  };
};

test("a mount, config, or secret is reported in the file that declares it, under an unchanged approval", async () => {
  const main = `name: declared-location
includes: [./services.yml]
services:
  web:
    type: compose
    image: alpine:3.22
    schedule:
      - name: tick
        every: "@hourly"
        run: "true"
  base:
    type: compose
    image: alpine:3.22
    mounts: ["../outside/main:/main"]
`;
  await Bun.write(file(".lando.yml"), main);
  await Bun.write(
    file("services.yml"),
    `configs:
  settings:
    file: ../outside/app.conf
services:
  web:
    configs: [settings]
  other:
    type: compose
    image: alpine:3.22
    mounts: ["../outside/included:/included"]
`,
  );
  await Bun.write(
    file(".lando.local.yml"),
    `services:
  web:
    mounts: ["../outside/local:/local"]
    secrets: [token]
secrets:
  token:
    file: ../outside/token
`,
  );
  const declared = [
    ["main", ".lando.yml", ["services", "base", "mounts", 0]],
    ["local", ".lando.local.yml", ["services", "web", "mounts", 0]],
    ["included", "services.yml", ["services", "other", "mounts", 0]],
    ["app.conf", "services.yml", ["configs", "settings", "file"]],
    ["token", ".lando.local.yml", ["secrets", "token", "file"]],
  ] as const;
  const app = await open();

  const refused = await app.refused();
  expect(refused.items).toHaveLength(declared.length);
  for (const [target, name, path] of declared)
    expect(refused.items).toContainEqual({
      kind: target === "token" ? "secret-file" : "bind-mount",
      file: file(name),
      path: [...path],
      detail: expect.arrayContaining([expect.stringContaining(outside(target))]),
      outside: [{ path: outside(target), leadsTo: { kind: "path", target: outside(target) } }],
    });

  const linted = await app.lint();
  expect(linted).toHaveLength(declared.length);
  const layers = { ".lando.yml": "canonical", "services.yml": "canonical", ".lando.local.yml": "local" };
  for (const [target, name, path] of declared)
    expect(linted).toContainEqual(
      expect.objectContaining({
        detail: expect.arrayContaining([expect.stringContaining(outside(target))]),
        line: expect.any(Number),
        source: { file: file(name), layer: layers[name], path: [...path] },
      }),
    );

  const approved = await app.trust();
  expect(approved).toHaveLength(declared.length);
  expect(approved).toEqual(expect.arrayContaining([...refused.items]));
  await app.accepted();

  // An approval saved by an earlier version covers the bytes of the main Landofile, and still counts.
  const digest = (content: unknown) => coveredContentDigest("exposure", [content, [sha256Hex(main)]]);
  const bind = (service: string, target: string, source: string, readOnly = false) => ({
    canonicalRoot: project,
    scope: `bind:${service}:${target}`,
    digest: digest([target, outside(source), readOnly]),
  });
  const saved = await app.saved();
  expect(saved).toHaveLength(declared.length);
  for (const approval of [
    bind("base", "/main", "main"),
    bind("web", "/local", "local"),
    bind("other", "/included", "included"),
    bind("web", "/settings", "app.conf", true),
  ])
    expect(saved).toContainEqual(approval);
});

test("a mount from a variant is reported where the variant writes it", async () => {
  await Bun.write(
    file(".lando.yml"),
    `name: declared-location
services:
  web:
    type: compose
    image: alpine:3.22
variants:
  - config:
      services:
        web:
          mounts: ["../outside/main:/main"]
`,
  );
  const app = await open();
  const path = ["variants", 0, "config", "services", "web", "mounts", 0];
  expect((await app.refused()).items).toMatchObject([{ file: file(".lando.yml"), path }]);
  // Lint also has the place in the composed Landofile.
  expect(await app.lint()).toMatchObject([
    { path: ["services", "web", "mounts", 0], source: { file: file(".lando.yml"), path } },
  ]);
});

test("a mount that a local layer replaces is reported in that layer", async () => {
  const mount = (source: string) =>
    `    mounts:\n      - type: bind\n        source: ../outside/${source}\n        target: /data\n`;
  await Bun.write(
    file(".lando.yml"),
    `name: declared-location\nservices:\n  web:\n    type: compose\n    image: alpine:3.22\n${mount("main")}`,
  );
  await Bun.write(file(".lando.local.yml"), `services:\n  web:\n${mount("replaced")}`);
  const app = await open();
  expect((await app.refused()).items).toMatchObject([
    {
      kind: "bind-mount",
      file: file(".lando.local.yml"),
      path: ["services", "web", "mounts", 0],
      detail: expect.arrayContaining([expect.stringContaining(outside("replaced"))]),
    },
  ]);
});

test("an app mount include is reported in the file that declares it", async () => {
  await symlink(outside("local"), file("linked"));
  await Bun.write(
    file(".lando.yml"),
    "name: declared-location\nservices:\n  web:\n    type: compose\n    image: alpine:3.22\n",
  );
  await Bun.write(
    file(".lando.local.yml"),
    "services:\n  web:\n    appMount:\n      target: /srv/app\n      includes: [./linked/]\n",
  );
  const app = await open();
  expect((await app.refused()).items).toMatchObject([
    { file: file(".lando.local.yml"), path: ["services", "web", "appMount", "includes", 0] },
  ]);
});
