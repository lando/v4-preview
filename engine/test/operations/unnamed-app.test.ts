import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { AbsolutePath, ServiceName, normalizeAppSlug } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { appConfigView } from "../../src/operations/app-config-view.ts";
import { appConfigSet, appConfigUnset } from "../../src/operations/app-config-write.ts";
import { checkApp } from "../../src/operations/check.ts";
import { resolveAppIdentity } from "../../src/planner/app-identity.ts";
import { recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { buildStepFor } from "../../src/services/build-artifact-cache.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import * as TestLandofileServiceLayer from "../services/landofile-layer.ts";
import { plan as harnessPlan, makeHarness } from "./start-progress-topology-support.ts";

const web = ServiceName.make("web");
const unnamed = "services:\n  web:\n    type: node:22\n";

const builtWithSecret = `runtime: 4
secrets:
  token:
    file: ./token
services:
  web:
    type: lando
    image: alpine:3.22
    appMount: false
    home: false
    build:
      secrets: [token]
      artifact: ["true"]
`;

const withFolder = async (folder: string, landofile: string, run: (root: string) => Promise<void>) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-unnamed-app-")));
  const root = join(parent, folder);
  try {
    await mkdir(root);
    await writeFile(join(root, ".lando.yml"), landofile);
    await run(root);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
};

const services = (store = makeTestStateStore()) =>
  AppPlannerLayer.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        PluginRegistryLayer.layer,
        store.layer,
        BunFileSystem.layer,
        pathsServiceLayer(),
        PrivateFileAccessService.layer,
        TestLandofileServiceLayer.layer,
      ),
    ),
  );

const planIn = (cwd: string, store = makeTestStateStore(), capabilities = TestRuntimeProvider.capabilities) =>
  Effect.runPromise(
    withDiscoveryCwd(
      cwd,
      Effect.flatMap(LandofileService, ({ discover }) => discover),
    ).pipe(
      Effect.flatMap((landofile) => planWithCapabilities(landofile, capabilities)),
      Effect.provide(services(store)),
    ),
  );

const namesIn = async (cwd: string) => {
  const plan = await planIn(cwd);
  const view = (source: "resolved" | "merged" | "raw") =>
    Effect.runPromise(withDiscoveryCwd(cwd, appConfigView({ source, cwd })).pipe(Effect.provide(services())));
  const lint = await Effect.runPromise(appConfigLint({ cwd }).pipe(Effect.provide(services())));
  const check = await Effect.runPromise(
    Effect.flip(
      withDiscoveryCwd(cwd, checkApp()).pipe(
        Effect.provide(TestLandofileServiceLayer.layer),
        Effect.provide(
          makeHarness({ plannedApp: harnessPlan, resolveAppliedPlan: () => Effect.succeed(undefined) }).layer,
        ),
      ),
    ),
  );
  return {
    plan,
    resolved: await view("resolved"),
    merged: await view("merged"),
    raw: await view("raw"),
    lint,
    check,
  };
};

describe("an app whose Landofile sets no name", () => {
  test.each([
    ["shop", "shop", false],
    ["My Client Site", "my-client-site", false],
    ["shop", "shop", true],
    ["日本語", undefined, false],
  ])("is called %s everywhere, with id %s (through a symlink: %s)", (folder, words, linked) =>
    withFolder(folder, unnamed, async (root) => {
      const cwd = linked ? join(root, "..", "current") : root;
      if (linked) await symlink(root, cwd);

      const { plan, resolved, merged, raw, lint, check } = await namesIn(cwd);

      const slug = words ?? normalizeAppSlug(folder, AbsolutePath.make(root));
      expect(slug).toMatch(/^[a-z0-9-]+$/u);
      expect({ id: String(plan.id), name: plan.name, dataName: plan.identity?.dataName }).toEqual({
        id: slug,
        name: folder,
        dataName: folder,
      });
      expect(plan.services[web]?.environment.LANDO_APP_NAME).toBe(folder);
      expect(plan.routes.map(({ hostname }) => hostname)).toContain(`web.${slug}.lndo.site`);
      expect(resolved).toMatchObject({ app: folder, landofile: { name: folder } });
      expect(merged).toMatchObject({ app: folder });
      expect(lint.app).toBe(folder);
      expect(check).toMatchObject({ _tag: "AppNotRunningError", app: folder });
      for (const authored of [merged, raw]) expect(JSON.stringify(authored)).not.toContain('"name"');
    }),
  );

  test("keeps the data it recorded as `app` when its id becomes the folder's name", () =>
    withFolder("shop", unnamed, async (root) => {
      const store = makeTestStateStore();
      const identity = await Effect.runPromise(resolveAppIdentity(root));
      await Effect.runPromise(recordAppDataIdentity(identity, "app").pipe(Effect.provide(store.layer)));

      const plan = await planIn(root, store);

      expect({ id: String(plan.id), dataName: plan.identity?.dataName }).toEqual({
        id: "shop",
        dataName: "app",
      });
    }));

  test.each([
    ["never, when only a like-named folder names both", "", false],
    ["when both set the same name", "name: web\n", true],
  ])("shares an image built with a project secret file %s", (_label, name, shared) =>
    withFolder("one", unnamed, async (parent) => {
      const capabilities = { ...TestRuntimeProvider.capabilities, buildSecrets: true, artifactBuild: true };
      const buildKeyIn = async (project: string) => {
        const root = join(parent, project, "web");
        await mkdir(root, { recursive: true });
        await writeFile(join(root, ".lando.yml"), `${name}${builtWithSecret}`);
        const plan = await planIn(root, makeTestStateStore(), capabilities);
        const service = plan.services[web];
        if (service === undefined) throw new Error("web was not planned");
        const step = await Effect.runPromise(
          buildStepFor({ ...TestRuntimeProvider, capabilities }, service, plan),
        );
        return step.buildKey;
      };

      const [first, second] = [await buildKeyIn("acme"), await buildKeyIn("globex")];
      expect(first === second).toBe(shared);
    }),
  );

  test("does not gain a name when another key is written", () =>
    withFolder("shop", unnamed, async (root) => {
      await Effect.runPromise(
        appConfigSet({ cwd: root, key: "services.web.type", value: "node:24" }).pipe(
          Effect.provide(services()),
        ),
      );

      expect(await readFile(join(root, ".lando.yml"), "utf8")).toBe(unnamed.replace("node:22", "node:24"));
    }));
});

describe("an unnamed app in a folder whose name is reserved", () => {
  test.each([
    ["global", "app-global"],
    ["scratch-shop-a1b2c3", "shop-a1b2c3"],
  ])("cannot be made by a config write in %s", (folder, suggested) =>
    withFolder(folder, `name: mine\n${unnamed}`, async (root) => {
      const file = join(root, ".lando.yml");
      const before = await readFile(file, "utf8");
      const refusal = {
        _tag: "LandofileWriteValidationError",
        issues: [
          expect.objectContaining({
            path: ["name"],
            suggestion: expect.stringMatching(
              new RegExp(`named after its folder, "${folder}".*name: ${suggested}`, "u"),
            ),
          }),
        ],
      };

      await expect(
        Effect.runPromise(appConfigUnset({ cwd: root, key: "name" }).pipe(Effect.provide(services()))),
      ).rejects.toMatchObject(refusal);
      await expect(
        Effect.runPromise(
          appConfigSet({ cwd: root, key: "name", value: folder }).pipe(Effect.provide(services())),
        ),
      ).rejects.toMatchObject({ _tag: "LandofileWriteValidationError" });
      expect(await readFile(file, "utf8")).toBe(before);
    }),
  );

  test("is reported by lint at the Landofile that needs the name", () =>
    withFolder("global", unnamed, async (root) => {
      const lint = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(services())));

      expect(lint.violations).toEqual([
        expect.objectContaining({
          path: ["name"],
          suggestion: expect.stringContaining("name: app-global"),
          source: expect.objectContaining({ file: join(root, ".lando.yml") }),
        }),
      ]);
    }));
});
