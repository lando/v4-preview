import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPlan, ProviderCapabilities } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Layer } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { besidesSecretApprovals } from "../approved-secrets.ts";
import { pathsServiceLayer } from "../paths-service.ts";

/** One secret per source kind; none of them exists. */
export const DEFINITIONS = `secrets:
  api_key:
    content: '\${secret:API_KEY}'
  dsn:
    content: 'postgres://app:\${secret:DB_PASSWORD}@db/app'
  cert:
    file: ./missing/cert.pem
  token:
    environment: LANDO_TEST_UNSET_TOKEN
`;

export interface App {
  readonly root: string;
  readonly plan: (capabilities?: Partial<ProviderCapabilities>) => Promise<AppPlan>;
  readonly lint: (
    capabilities?: Partial<ProviderCapabilities>,
  ) => Promise<Effect.Success<ReturnType<typeof appConfigLint>>>;
}

export const withApp = async (yaml: string, run: (app: App) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-secret-files-"));
  const file = join(root, ".lando.yml");
  const services = Layer.mergeAll(
    Plugins.layer,
    BunFileSystem.layer,
    pathsServiceLayer(),
    makeTestStateStore().layer,
  );
  try {
    await writeFile(file, `name: secretfiles\n${yaml}`);
    await writeFile(join(root, "Dockerfile"), "FROM alpine:3\n");
    await run({
      root,
      plan: (capabilities = {}) =>
        Effect.runPromise(
          loadLandofileLayers(root, file).pipe(
            Effect.flatMap((landofile) =>
              planWithCapabilities(landofile, { ...TestRuntimeProvider.capabilities, ...capabilities }),
            ),
            Effect.provide(Planner.layer.pipe(Layer.provideMerge(services))),
          ),
        ),
      lint: (capabilities = {}) =>
        Effect.runPromise(
          Effect.flatMap(PluginRegistry, (registry) =>
            appConfigLint({ cwd: root }).pipe(
              Effect.provideService(PluginRegistry, {
                ...registry,
                declaredProviderCapabilities: () => ({
                  ...TestRuntimeProvider.capabilities,
                  ...capabilities,
                }),
              }),
            ),
          ).pipe(Effect.map(besidesSecretApprovals), Effect.provide(services)),
        ),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

/** A service of the image-based type with nothing mounted, so only `extra` decides the outcome. */
export const web = (extra: string) => `services:
  web:
    type: lando
    image: alpine:3.22
    appMount: false
    home: false
${extra.replace(/^(?=.)/gmu, "    ")}
`;

/** Lint and planning both refuse the Landofile at `path`, and lint says what to do. */
export const expectRefusal = (yaml: string, path: ReadonlyArray<string | number>, advice: RegExp) =>
  withApp(emitYamlDocument(Bun.YAML.parse(yaml)), async ({ plan, lint }) => {
    const linted = await lint();
    const finding = linted.violations.find((issue) => Bun.deepEquals([...issue.path], [...path]));
    expect(linted.valid).toBe(false);
    expect(finding?.suggestion).toMatch(advice);
    const failure: unknown = await plan().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    });
  });
